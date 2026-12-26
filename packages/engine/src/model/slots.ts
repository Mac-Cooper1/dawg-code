/**
 * Sharing a model's slots between the requests of several sessions (docs/specs/
 * phase-3-desktop-app.md: "With one local model they share it; the sidebar shows which are
 * queued") and, later, of several agents in one session (phase-4-compatibility.md, "Scheduling on
 * one model").
 *
 * llama-server keeps one prompt cache per slot. Two requests sent to one slot are served one at a
 * time anyway, and each evicts the other's cache, but the engine would not know who waits. So
 * every conversation request takes a slot here before it is sent and gives it back when its
 * stream ends, however it ends (finished, failed or aborted).
 *
 * - First come, first served. A request waits only when every slot is taken; the one that has
 *   waited longest gets the next slot that frees.
 * - Phase 6, milestone 10: foreground requests go before background ones, whichever came first,
 *   and a background one also waits for its gate (./gate.ts), free slot or not. A background reply
 *   stopped for a foreground request keeps its slot until its stream has ended, and its request,
 *   sent again, goes behind those already waiting. On a slot for side requests the gate is above
 *   the scheduler (`gatedClient`, ./background.ts), and only the order is left here.
 * - An owner (a session; later an agent within one) gets the slot it used last when that slot is
 *   free, since its prompt cache is there. Otherwise it gets the free slot used longest ago (a
 *   slot never used comes first), whose cache is the least likely to be wanted.
 * - A waiting request is told its place in line (1 = next) each time it moves, and stops waiting
 *   at once when its signal aborts.
 * - Work nobody waits for yet (a start read before its session's first turn, ./early.ts) may hold
 *   a slot and give way: it is told when another owner's request has to wait for one.
 */
import {
  type ModelClient,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type RequestPriority,
} from "../contracts/model.ts";
import { BackgroundReply } from "./background.ts";
import type { BackgroundGate } from "./gate.ts";

/**
 * The slots of one server that a kind of request may use. A model provider hands out the same
 * object for every connection to that server: the engine keeps one scheduler per object, so the
 * object's identity is what tells it that connections share slots.
 */
export interface SlotPool {
  /** llama-server slot ids (`id_slot`). At least one. */
  readonly slots: readonly number[];
}

export interface SlotRequest {
  /** Who asks: a session id, or an agent within a session. The slot it used last is preferred. */
  owner: string;
  /** Aborting stops the wait at once: `acquire` rejects with a `ModelError` of kind "aborted". */
  signal?: AbortSignal;
  /** Told the place in line (1 = next) when the request starts to wait and each time it moves. */
  onQueue?: (position: number) => void;
  /**
   * Another owner whose last slot this one would like when it has none of its own yet: a fork's
   * parent, whose prompt cache holds the fork's start.
   */
  prefer?: string;
  /** Phase 6, milestone 10: whose work it is. Default "foreground". */
  priority?: RequestPriority;
  /**
   * Phase 6, milestone 10: the gate a conversation's requests follow: it is told of a foreground
   * one while that waits and runs, and says when a background one may start. Absent (a slot for
   * side requests, which went through their gate already): priority only orders the line.
   */
  gate?: BackgroundGate;
  /**
   * Phase 6, milestone 10: called when a background request that holds its slot is to stop for a
   * foreground one. The slot is still the holder's to give back, once its stream has ended.
   */
  stop?: () => void;
  /**
   * For work that others go before: called each time another owner's request starts to wait for a
   * slot while this one holds one. The slot is still the holder's to give back. Those that give
   * way do not make each other do so: they take turns.
   */
  giveWay?: () => void;
}

export interface SlotLease {
  readonly slot: number;
  /** Gives the slot back. Safe to call more than once. */
  release(): void;
}

interface Waiter {
  request: SlotRequest;
  /** The place in line last reported; 0 before the first report. */
  position: number;
  grant(slot: number): void;
}

function isBackground(request: SlotRequest): boolean {
  return request.priority === "background";
}

function abortedWhileWaiting(): ModelError {
  return new ModelError("aborted", "The request was stopped while it waited for the model.");
}

export class SlotScheduler {
  readonly slots: readonly number[];
  readonly #free: Set<number>;
  /** Foreground requests, then background ones, each in order of arrival. */
  readonly #queue: Waiter[] = [];
  /** The slot each owner was given last. */
  readonly #lastSlot = new Map<string, number>();
  /** When each slot was last handed out, as a counter. */
  readonly #lastUse = new Map<number, number>();
  /** The requests that hold a slot and give way, by slot. */
  readonly #givingWay = new Map<number, SlotRequest>();
  #tick = 0;
  /** Stops waiting for the gate, while the first in line waits for it and not for a slot. */
  #leaveGate: (() => void) | null = null;

  constructor(slots: readonly number[]) {
    this.slots = [...new Set(slots)];
    if (this.slots.length === 0) throw new Error("A slot pool needs at least one slot.");
    this.#free = new Set(this.slots);
  }

  /** Requests waiting for a slot. */
  get waiting(): number {
    return this.#queue.length;
  }

  /** Slots handed out and not given back yet. */
  get inUse(): number {
    return this.slots.length - this.#free.size;
  }

  /** Whether a request that goes before those that give way waits for a slot now. */
  get wanted(): boolean {
    return this.#queue.some((waiter) => this.#wantsSlot(waiter.request));
  }

  /** Resolves with a slot as soon as one is free and every request before it has one. */
  acquire(request: SlotRequest): Promise<SlotLease> {
    const signal = request.signal;
    if (signal?.aborted) return Promise.reject(abortedWhileWaiting());
    // From here until its stream ends the gate knows a foreground request is there, so background
    // replies stop now, before it is known whether one of them is on the slot it gets.
    const ended = isBackground(request) ? undefined : request.gate?.foreground();
    // The queue holds foreground requests only while every slot is taken.
    const first = this.#queue[0];
    if (this.#free.size > 0 && (first === undefined || isBackground(first.request))) {
      if (!isBackground(request) || (first === undefined && this.#admits(request))) {
        const slot = this.#pick(request.owner, request.prefer);
        return Promise.resolve(this.#lease(request, slot, ended));
      }
    }
    return new Promise<SlotLease>((resolve, reject) => {
      const onAbort = () => {
        const index = this.#queue.indexOf(waiter);
        if (index < 0) return;
        this.#queue.splice(index, 1);
        reject(abortedWhileWaiting());
        this.#announce();
        ended?.();
        this.#awaitGate();
      };
      const waiter: Waiter = {
        request,
        position: 0,
        grant: (slot) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(this.#lease(request, slot, ended));
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const behind = this.#queue.findIndex((w) => isBackground(w.request));
      if (isBackground(request) || behind < 0) this.#queue.push(waiter);
      else this.#queue.splice(behind, 0, waiter);
      this.#announce();
      // A background request may be first in line with a slot free: it waits for the gate, or
      // goes at once when the gate has opened since the last look (the behaviour changed).
      if (isBackground(request)) this.#dispatch();
      if (this.#queue.includes(waiter) && this.#wantsSlot(request)) {
        for (const holder of [...this.#givingWay.values()]) {
          if (holder.owner !== request.owner) holder.giveWay?.();
        }
      }
    });
  }

  /** Drops what is remembered about an owner (its last slot), once it is gone for good. */
  forget(owner: string): void {
    this.#lastSlot.delete(owner);
  }

  #lease(request: SlotRequest, slot: number, ended?: () => void): SlotLease {
    this.#free.delete(slot);
    this.#tick += 1;
    this.#lastSlot.set(request.owner, slot);
    this.#lastUse.set(slot, this.#tick);
    if (request.giveWay !== undefined) this.#givingWay.set(slot, request);
    const { gate, stop } = request;
    const left =
      isBackground(request) && gate !== undefined && stop !== undefined ? gate.sent(stop) : ended;
    let released = false;
    return {
      slot,
      release: () => {
        if (released) return;
        released = true;
        this.#givingWay.delete(slot);
        this.#free.add(slot);
        left?.();
        this.#dispatch();
      },
    };
  }

  #dispatch(): void {
    let granted = false;
    while (this.#free.size > 0) {
      const next = this.#queue[0];
      if (next === undefined || !this.#admits(next.request)) break;
      this.#queue.shift();
      next.grant(this.#pick(next.request.owner, next.request.prefer));
      granted = true;
    }
    if (granted) this.#announce();
    this.#awaitGate();
  }

  /** Whether a request may have a free slot now: a background one when its gate says so. */
  #admits(request: SlotRequest): boolean {
    return !isBackground(request) || request.gate === undefined || request.gate.open;
  }

  /** Whether a request in line waits for a slot alone, and goes before those that give way. */
  #wantsSlot(request: SlotRequest): boolean {
    return request.giveWay === undefined && this.#admits(request);
  }

  /** Waits for the gate while only it keeps the first in line from a free slot. */
  #awaitGate(): void {
    const gate = this.#free.size === 0 ? undefined : this.#queue[0]?.request.gate;
    if (gate === undefined) {
      this.#leaveGate?.();
      this.#leaveGate = null;
      return;
    }
    this.#leaveGate ??= gate.whenOpen(() => {
      this.#leaveGate = null;
      this.#dispatch();
    });
  }

  /** Tells every waiting request whose place in line changed. */
  #announce(): void {
    // A listener may abort another wait, which changes the queue: work from a copy.
    for (const waiter of [...this.#queue]) {
      const position = this.#queue.indexOf(waiter) + 1;
      if (position === 0 || waiter.position === position) continue;
      waiter.position = position;
      try {
        waiter.request.onQueue?.(position);
      } catch {
        // A listener's failure must not stop the others or the scheduler.
      }
    }
  }

  /** A free slot for an owner: its last one when free, else the free slot used longest ago. */
  #pick(owner: string, prefer?: string): number {
    const last = this.#lastSlot.get(owner);
    if (last !== undefined && this.#free.has(last)) return last;
    const preferred =
      last === undefined && prefer !== undefined ? this.#lastSlot.get(prefer) : undefined;
    if (preferred !== undefined && this.#free.has(preferred)) return preferred;
    let best: number | null = null;
    let bestUse = Number.POSITIVE_INFINITY;
    for (const slot of this.slots) {
      if (!this.#free.has(slot)) continue;
      const use = this.#lastUse.get(slot) ?? -1;
      if (use < bestUse) {
        best = slot;
        bestUse = use;
      }
    }
    if (best === null) throw new Error("No slot is free.");
    return best;
  }
}

export interface ScheduledClientOptions {
  /** Who the requests are for (see `SlotRequest.owner`). */
  owner: string;
  /**
   * Told the place in line (1 = next) while a request waits for a slot, and null when it stops
   * waiting (given a slot, or aborted). Never called for a request that did not have to wait.
   */
  onQueue?: (position: number | null) => void;
  /** See `SlotRequest.prefer`. */
  prefer?: string;
  /** Phase 6, milestone 10: see `SlotRequest.gate`. With it, background replies can be stopped. */
  gate?: BackgroundGate;
  /**
   * A slot the owner holds already for what this request begins with, asked for before one is
   * taken: resolves with it once it is ready (events on the way go to the reader), or with null.
   * It is given back when the request's stream ends, as one from the scheduler is.
   */
  held?: (request: ModelRequest) => AsyncGenerator<ModelStreamEvent, SlotLease | null> | undefined;
}

/**
 * A client whose every `stream` first takes a slot from `scheduler`, sends the request on that
 * slot (`slot` is set to it, whatever the request said), and gives the slot back when the stream
 * ends: after the last event, on an error, on an abort, or when the reader stops early.
 * `countTokens` goes straight to `client`, since counting holds no slot.
 */
export function scheduledClient(
  client: ModelClient,
  scheduler: SlotScheduler,
  options: ScheduledClientOptions,
): ModelClient {
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) => streamOnSlot(client, scheduler, options, request),
    countTokens: (request) => client.countTokens(request),
  };
}

async function* streamOnSlot(
  client: ModelClient,
  scheduler: SlotScheduler,
  options: ScheduledClientOptions,
  request: ModelRequest,
): AsyncGenerator<ModelStreamEvent> {
  const { priority } = request;
  const { gate } = options;
  const reply = priority === "background" && gate !== undefined ? new BackgroundReply() : null;
  const ready = options.held?.(request);
  const lease =
    (ready === undefined ? null : yield* ready) ??
    (await waitForSlot(scheduler, options, request, reply));
  try {
    const onSlot = { ...request, slot: lease.slot };
    yield* reply === null ? client.stream(onSlot) : reply.stream(client, onSlot);
  } finally {
    lease.release();
  }
}

async function waitForSlot(
  scheduler: SlotScheduler,
  options: ScheduledClientOptions,
  request: ModelRequest,
  reply: BackgroundReply | null,
): Promise<SlotLease> {
  let queued = false;
  const { priority } = request;
  const { gate } = options;
  const wait = scheduler.acquire({
    owner: options.owner,
    ...(options.prefer === undefined ? {} : { prefer: options.prefer }),
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    ...(priority === undefined ? {} : { priority }),
    ...(gate === undefined ? {} : { gate }),
    ...(reply === null ? {} : { stop: reply.stop }),
    onQueue: (position) => {
      queued = true;
      options.onQueue?.(position);
    },
  });
  const waited = request.waits?.waiting();
  try {
    return await wait;
  } finally {
    waited?.();
    if (queued) options.onQueue?.(null);
  }
}
