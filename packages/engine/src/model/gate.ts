/**
 * Coding comes first (Phase 6, milestone 10; docs/specs/phase-6-dawgs.md, "Sharing the model").
 * A background session's requests wait for the person's own on the same model, and a background
 * reply being written is stopped for one.
 *
 * A `BackgroundGate` holds the rule for one server. It is told of every foreground request from
 * the moment it arrives, waiting or running, until it ends, and decides when a background one may
 * start:
 *
 * - While a foreground request is there, none starts. Replies in flight are stopped at once (the
 *   "stop" behaviour), and their requests are sent again later.
 * - Background replies start again once no foreground request has been there for `QUIET_MS` and
 *   nobody is typing (`Drafts`), so a person in a back-and-forth is not interleaved with them.
 * - Side requests (titles, page summaries, auto mode's checks) are short. A background one waits
 *   only while a foreground request is there, and is never stopped.
 *
 * The behaviour is asked for at each decision, so it can change while the engine runs: a change
 * applies from the next one. With no background session a gate only counts: it starts no timer
 * and holds nothing back.
 *
 * The gate says when. Who goes first, and on which slot, is the slot scheduler's (./slots.ts),
 * or nobody's on a server whose slots are not ours (./background.ts).
 */
import type { Endpoint } from "@dawg/models";
import { ModelError } from "../contracts/model.ts";

/**
 * What a foreground request does to background replies in flight:
 * - "stop" (the default): they are stopped at once.
 * - "finish": they go on to their end; nothing new starts meanwhile.
 * - "share": nothing is held back or stopped. Foreground requests only go first in the line.
 */
export type BackgroundBehaviour = "stop" | "finish" | "share";

/** A background request: a conversation's own reply, or a side request. */
export type BackgroundKind = "reply" | "side";

/** Time, made replaceable for tests: one clock for every wait here. */
export interface GateClock {
  /** Milliseconds from any fixed point, never going back. */
  now(): number;
  /** Calls `fn` after `ms`; returns a function that cancels it. Must not keep the process alive. */
  after(ms: number, fn: () => void): () => void;
}

export const realGateClock: GateClock = {
  now: () => performance.now(),
  after(ms, fn) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/** How long no foreground request may have been there before a background reply starts. */
export const QUIET_MS = 30_000;
/**
 * How long one draft holds background replies back, from when it was first reported: a message
 * left half-typed overnight must not keep them from working.
 */
export const DRAFT_HOLD_MS = 5 * 60_000;

/** Who is typing: the foreground sessions with a draft, in any window of this engine. */
export class Drafts {
  readonly #clock: GateClock;
  /** When each session's draft was first reported. */
  readonly #since = new Map<string, number>();
  readonly #listeners = new Set<() => void>();

  constructor(clock: GateClock) {
    this.#clock = clock;
  }

  /** A session has a draft, or has none any more (sent, cleared, its window or itself closed). */
  set(sessionId: string, drafting: boolean): void {
    if (drafting) {
      // Reported again: its time still counts from the first report.
      if (!this.#since.has(sessionId)) this.#since.set(sessionId, this.#clock.now());
      return;
    }
    if (!this.#since.delete(sessionId)) return;
    for (const listener of [...this.#listeners]) listener();
  }

  /** When the last draft stops holding background replies back; null when none does now. */
  holdsUntil(): number | null {
    const now = this.#clock.now();
    let last: number | null = null;
    for (const since of this.#since.values()) {
      const until = since + DRAFT_HOLD_MS;
      if (until > now && (last === null || until > last)) last = until;
    }
    return last;
  }

  /** Told when a draft goes. Returns what stops it. */
  onGone(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
}

interface Waiter {
  kind: BackgroundKind;
  go(): void;
}

/** A background request to a server whose slots are not ours. */
export interface GateRequest {
  kind: BackgroundKind;
  /** Aborting stops the wait at once: `enter` rejects with a `ModelError` of kind "aborted". */
  signal?: AbortSignal;
  /** Told the place in line (1 = next) when the request starts to wait and each time it moves. */
  onQueue?: (position: number) => void;
  /** Called when a foreground request arrives and the reply is to stop. Absent: never stopped. */
  stop?: () => void;
}

interface InLine {
  request: GateRequest;
  position: number;
}

export class BackgroundGate {
  readonly #clock: GateClock;
  readonly #drafts: Drafts;
  readonly #behaviour: () => BackgroundBehaviour;
  /** Foreground requests that wait or run now. */
  #foreground = 0;
  /** When the last of them ended; null before the first. */
  #quietSince: number | null = null;
  /** What stops each background reply in flight. */
  readonly #replies = new Set<() => void>();
  readonly #waiting = new Set<Waiter>();
  /** Those of `enter`, in order of arrival. */
  readonly #line: InLine[] = [];
  #cancelTimer: (() => void) | null = null;
  #stopListening: (() => void) | null = null;

  constructor(options: {
    clock: GateClock;
    drafts: Drafts;
    behaviour: () => BackgroundBehaviour;
  }) {
    this.#clock = options.clock;
    this.#drafts = options.drafts;
    this.#behaviour = options.behaviour;
  }

  /**
   * A foreground request is here, about to wait or to be sent. Returns what says it has ended,
   * however it ended; calling that again does nothing.
   */
  foreground(): () => void {
    this.#foreground += 1;
    // Counted first, so a request that asks again as it is stopped finds the gate shut.
    if (this.#behaviour() === "stop") for (const stop of [...this.#replies]) stop();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.#foreground -= 1;
      if (this.#foreground === 0) this.#quietSince = this.#clock.now();
      this.#check();
    };
  }

  /** Whether a background request may start now. */
  admits(kind: BackgroundKind): boolean {
    if (this.#behaviour() === "share") return true;
    if (this.#foreground > 0) return false;
    return kind === "side" || this.#opensAt() <= this.#clock.now();
  }

  /** Calls `go` once, when a request of this kind may start. Returns what cancels it. */
  whenOpen(kind: BackgroundKind, go: () => void): () => void {
    const waiter: Waiter = { kind, go };
    this.#waiting.add(waiter);
    this.#arm();
    return () => {
      if (this.#waiting.delete(waiter)) this.#arm();
    };
  }

  /** A background reply is in flight until the returned function is called. */
  replying(stop: () => void): () => void {
    this.#replies.add(stop);
    return () => {
      this.#replies.delete(stop);
    };
  }

  /**
   * For a server whose slots are not ours: resolves once the request may be sent, with what says
   * it has ended. All that wait go together when the gate opens: how many such a server answers
   * at once is its own affair, as it is for foreground requests.
   */
  enter(request: GateRequest): Promise<() => void> {
    const { kind, signal, stop } = request;
    if (signal?.aborted) return Promise.reject(stoppedWaiting());
    const start = () => (stop === undefined ? () => {} : this.replying(stop));
    if (this.admits(kind)) {
      // Whoever waited may go too: the behaviour changed, and nothing else has looked since.
      this.#check();
      return Promise.resolve(start());
    }
    return new Promise((resolve, reject) => {
      const entry: InLine = { request, position: 0 };
      const leave = () => {
        signal?.removeEventListener("abort", onAbort);
        this.#line.splice(this.#line.indexOf(entry), 1);
      };
      const cancel = this.whenOpen(kind, () => {
        leave();
        resolve(start());
      });
      const onAbort = () => {
        cancel();
        leave();
        reject(stoppedWaiting());
        this.#announce();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#line.push(entry);
      this.#announce();
    });
  }

  /** When a background reply may start, with no foreground request there meanwhile. */
  #opensAt(): number {
    const quiet = this.#quietSince === null ? 0 : this.#quietSince + QUIET_MS;
    return Math.max(quiet, this.#drafts.holdsUntil() ?? 0);
  }

  #check(): void {
    for (const waiter of [...this.#waiting]) {
      if (!this.#waiting.has(waiter) || !this.admits(waiter.kind)) continue;
      this.#waiting.delete(waiter);
      waiter.go();
    }
    this.#arm();
  }

  /** One timer, and only while something waits on time alone. */
  #arm(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    if (this.#waiting.size === 0) {
      this.#stopListening?.();
      this.#stopListening = null;
      return;
    }
    this.#stopListening ??= this.#drafts.onGone(() => this.#check());
    // The end of the last foreground request looks again.
    if (this.#foreground > 0) return;
    const wait = Math.max(0, this.#opensAt() - this.#clock.now());
    this.#cancelTimer = this.#clock.after(wait, () => {
      this.#cancelTimer = null;
      this.#check();
    });
  }

  /** Tells every request in line whose place changed. */
  #announce(): void {
    // A listener may abort another wait, which changes the line: work from a copy.
    for (const entry of [...this.#line]) {
      const index = this.#line.indexOf(entry);
      if (index < 0 || entry.position === index + 1) continue;
      entry.position = index + 1;
      try {
        entry.request.onQueue?.(entry.position);
      } catch {
        // A listener's failure must not stop the others or the gate.
      }
    }
  }
}

function stoppedWaiting(): ModelError {
  return new ModelError("aborted", "The request was stopped while it waited for the model.");
}

/** The parts of a model connection that say which server a request goes to. */
interface ConnectionServers {
  client: { readonly endpoint: Endpoint };
  pool?: object;
  utility?: { client: { readonly endpoint: Endpoint } };
}

/** One engine's gates: one per pool of slots, and one per server whose slots are not ours. */
export class BackgroundGates {
  readonly clock: GateClock;
  readonly drafts: Drafts;
  readonly #behaviour: () => BackgroundBehaviour;
  readonly #pools = new WeakMap<object, BackgroundGate>();
  readonly #servers = new Map<string, BackgroundGate>();

  constructor(options: { clock?: GateClock; behaviour?: () => BackgroundBehaviour } = {}) {
    this.clock = options.clock ?? realGateClock;
    this.drafts = new Drafts(this.clock);
    const asked = options.behaviour;
    this.#behaviour = () => {
      try {
        const behaviour = asked?.();
        if (behaviour === "finish" || behaviour === "share") return behaviour;
      } catch {
        // A setting that cannot be read is the default, which is the promise to the person.
      }
      return "stop";
    };
  }

  /**
   * The gate of a connection's conversation requests. A pool is its server's, whatever address
   * the server has now: the bundled runtime takes another port when it starts again.
   */
  of(connection: ConnectionServers): BackgroundGate {
    const { pool } = connection;
    if (pool === undefined) return this.#ofServer(connection.client.endpoint);
    let gate = this.#pools.get(pool);
    if (gate === undefined) {
      gate = this.#make();
      this.#pools.set(pool, gate);
    }
    return gate;
  }

  /**
   * The gate of a connection's side requests: its conversation's when they go to the same server,
   * else that of their own (a helper model's). Asked for each request: a helper comes and goes.
   */
  ofSide(connection: ConnectionServers): BackgroundGate {
    const side = connection.utility?.client.endpoint;
    if (side === undefined || serverOf(side) === serverOf(connection.client.endpoint)) {
      return this.of(connection);
    }
    return this.#ofServer(side);
  }

  #ofServer(endpoint: Endpoint): BackgroundGate {
    const server = serverOf(endpoint);
    let gate = this.#servers.get(server);
    if (gate === undefined) {
      gate = this.#make();
      this.#servers.set(server, gate);
    }
    return gate;
  }

  #make(): BackgroundGate {
    return new BackgroundGate({
      clock: this.clock,
      drafts: this.drafts,
      behaviour: this.#behaviour,
    });
  }
}

/** Names of this machine: one server may be reached by any of them. */
const THIS_MACHINE = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

/** The server an endpoint is on: scheme, host and port. Two models of one server share it. */
function serverOf(endpoint: Endpoint): string {
  try {
    const url = new URL(endpoint.baseUrl);
    const host = THIS_MACHINE.has(url.hostname) ? "localhost" : url.hostname;
    return `${url.protocol}//${host}:${url.port}`;
  } catch {
    return endpoint.baseUrl;
  }
}
