/**
 * The requests of background sessions (Phase 6, milestone 10; ./gate.ts holds the rule they
 * follow): marking them, stopping a reply being written, and sending one again.
 */
import {
  type ModelClient,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type RequestPriority,
} from "../contracts/model.ts";
import type { BackgroundGate, BackgroundKind } from "./gate.ts";

/** Whether a request failed only because it gave way to a foreground one. */
export function isPreempted(error: unknown): boolean {
  return error instanceof ModelError && error.kind === "preempted";
}

/**
 * `client` with a background session's priority on every request, so whatever orders requests
 * further down (a helper model's slot, ./side.ts) knows. A foreground session's is as it was.
 */
export function withPriority(client: ModelClient, priority: RequestPriority): ModelClient {
  if (priority === "foreground") return client;
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) => client.stream({ ...request, priority }),
    countTokens: (request) => client.countTokens(request),
  };
}

/**
 * One background reply, which a foreground request may stop. It ends one way only: with its last
 * event, or with a `ModelError` of kind "preempted"; never with both, whichever comes first.
 *
 * The stream below is ended before this one is, so a slot given back after it is not given to
 * the request that waits for it while the stream still runs.
 */
export class BackgroundReply {
  readonly #controller = new AbortController();
  #stopped = false;
  #finished = false;

  /** Stops the reply for a foreground request. Once its last event came, it does nothing. */
  readonly stop = (): void => {
    if (this.#stopped || this.#finished) return;
    this.#stopped = true;
    this.#controller.abort();
  };

  async *stream(client: ModelClient, request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
    // Listened to here rather than joined with `AbortSignal.any`: the turn's signal outlives
    // every reply that is stopped in it, and nothing may gather on it.
    const person = request.signal;
    const forward = () => this.#controller.abort();
    if (person?.aborted) forward();
    else person?.addEventListener("abort", forward, { once: true });
    try {
      // Stopped between getting its turn and being sent: nothing goes out.
      if (!this.#stopped) {
        const events = client.stream({ ...request, signal: this.#controller.signal });
        for await (const event of events) {
          if (event.type === "finished") this.#finished = true;
          yield event;
        }
      }
    } catch (error) {
      // What broke the stream here was stopping it, unless the person's own Stop did.
      if (!this.#stopped || person?.aborted) throw error;
    } finally {
      person?.removeEventListener("abort", forward);
    }
    if (!this.#stopped || this.#finished) return;
    if (person?.aborted) throw new ModelError("aborted", "The request was stopped.");
    // Without what had been written: it is written again, and nothing may keep it.
    throw new ModelError("preempted", "The reply gave way to the person's own work.", {
      retryable: true,
    });
  }
}

export interface GatedClientOptions {
  /** The gate of the server the next request goes to, asked for once per request. */
  gate(): BackgroundGate;
  /** What the client's background requests are. Foreground ones are all the same to the gate. */
  kind: BackgroundKind;
  /** As `ScheduledClientOptions.onQueue` (./slots.ts), for background requests. */
  onQueue?: (position: number | null) => void;
  /** As `ScheduledClientOptions.waiting` (./slots.ts). */
  waiting?: () => () => void;
}

/**
 * A client whose requests follow the gate and take no slot: those to a server whose slots are not
 * ours, and side requests, which have slots of their own. A foreground request goes straight
 * through, only counted; a background one waits for the gate.
 */
export function gatedClient(client: ModelClient, options: GatedClientOptions): ModelClient {
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) =>
      request.priority === "background"
        ? streamBehind(client, options, request)
        : streamAhead(client, options, request),
    countTokens: (request) => client.countTokens(request),
  };
}

async function* streamAhead(
  client: ModelClient,
  options: GatedClientOptions,
  request: ModelRequest,
): AsyncGenerator<ModelStreamEvent> {
  const ended = options.gate().foreground();
  try {
    yield* client.stream(request);
  } finally {
    ended();
  }
}

async function* streamBehind(
  client: ModelClient,
  options: GatedClientOptions,
  request: ModelRequest,
): AsyncGenerator<ModelStreamEvent> {
  const reply = options.kind === "reply" ? new BackgroundReply() : null;
  let queued = false;
  const entered = options.gate().enter({
    kind: options.kind,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    ...(reply === null ? {} : { stop: reply.stop }),
    onQueue: (position) => {
      queued = true;
      options.onQueue?.(position);
    },
  });
  const waited = options.waiting?.();
  let ended: () => void;
  try {
    ended = await entered;
  } finally {
    waited?.();
    if (queued) options.onQueue?.(null);
  }
  try {
    yield* reply === null ? client.stream(request) : reply.stream(client, request);
  } finally {
    ended();
  }
}

/**
 * A client that sends a request again each time it gave way, for a reader that only wants the
 * reply's last event (compaction). What had come of a stopped reply went out already, so a
 * reader that shows replies as they are written sends again itself (../loop/turn.ts).
 */
export function resendingClient(client: ModelClient): ModelClient {
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) => streamUntilDone(client, request),
    countTokens: (request) => client.countTokens(request),
  };
}

async function* streamUntilDone(
  client: ModelClient,
  request: ModelRequest,
): AsyncGenerator<ModelStreamEvent> {
  while (true) {
    try {
      yield* client.stream(request);
      return;
    } catch (error) {
      // Asking again waits for the gate, so this does not spin.
      if (!isPreempted(error)) throw error;
    }
  }
}
