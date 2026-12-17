/**
 * The requests of background sessions (Phase 6, milestone 10; ./gate.ts holds the rule they
 * follow): marking them, stopping a reply being written, and sending one again.
 */
import type { Endpoint } from "@dawg/models";
import {
  type ModelClient,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type RequestPriority,
  type RequestWaits,
} from "../contracts/model.ts";
import type { BackgroundGate } from "./gate.ts";

/**
 * Phase 6, milestone 14 (review): `client` with the priority of the turn at work, where it may be
 * other than the session's: a foreground session's turn that is its dawg's own work (a wake) is
 * background work on the model. `current` is read at each request.
 */
export function withTurnPriority(
  client: ModelClient,
  current: () => RequestPriority | null,
): ModelClient {
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) => {
      const priority = current();
      return client.stream(priority === null ? request : { ...request, priority });
    },
    countTokens: (request) => client.countTokens(request),
  };
}

/** Whether a request failed only because it gave way to a foreground one. */
export function isPreempted(error: unknown): boolean {
  return error instanceof ModelError && error.kind === "preempted";
}

/**
 * `client` with a background session's priority on every request, so whatever orders requests
 * further down (a helper model's slot, ./side.ts) knows. A foreground session's is as it was.
 * `waits` is told of the waits of requests that name nobody of their own to tell.
 */
export function withPriority(
  client: ModelClient,
  priority: RequestPriority,
  waits?: RequestWaits,
): ModelClient {
  if (priority === "foreground") return client;
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) =>
      client.stream({
        ...request,
        priority,
        ...(request.waits !== undefined || waits === undefined ? {} : { waits }),
      }),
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
    const thrownAway = request.waits?.sent();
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
    thrownAway?.();
    // Without what had been written: it is written again, and nothing may keep it.
    throw new ModelError("preempted", "The reply gave way to the person's own work.", {
      retryable: true,
    });
  }
}

export interface GatedClientOptions {
  /** The gate of the server a request goes to, asked for each request as it goes there. */
  gate(endpoint: Endpoint): BackgroundGate;
  /** As `ScheduledClientOptions.onQueue` (./slots.ts), for background requests. */
  onQueue?: (position: number | null) => void;
  /** Put around the server's client for a background request, below its wait for the gate. */
  sending?: (server: ModelClient) => ModelClient;
}

/**
 * A client whose requests follow the gate and take no slot: those to a server whose slots are not
 * ours, and side requests, which have slots of their own below. A foreground request goes
 * straight through, only counted; a background one waits for the gate, and is stopped by it.
 *
 * A client that picks a server for each request (a helper model, else the main one) is sent the
 * gate with the request, and puts it before the server it picked. So a request that a failed
 * helper passes on is counted on the main model's server, or waits there.
 */
export function gatedClient(client: ModelClient, options: GatedClientOptions): ModelClient {
  const atServer = (server: ModelClient): ModelClient => ({
    get endpoint() {
      return server.endpoint;
    },
    stream: (request) =>
      request.priority === "background"
        ? streamBehind(server, options, request)
        : streamAhead(server, options, request),
    countTokens: (request) => server.countTokens(request),
  });
  if (client.picksServer !== true) return atServer(client);
  return {
    picksServer: true,
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) => client.stream({ ...request, through: atServer }),
    countTokens: (request) => client.countTokens(request),
  };
}

async function* streamAhead(
  client: ModelClient,
  options: GatedClientOptions,
  request: ModelRequest,
): AsyncGenerator<ModelStreamEvent> {
  const ended = options.gate(client.endpoint).foreground();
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
  const reply = new BackgroundReply();
  let queued = false;
  const entered = options.gate(client.endpoint).enter({
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    stop: reply.stop,
    onQueue: (position) => {
      queued = true;
      options.onQueue?.(position);
    },
  });
  const waited = request.waits?.waiting();
  let ended: () => void;
  try {
    ended = await entered;
  } finally {
    waited?.();
    if (queued) options.onQueue?.(null);
  }
  try {
    yield* reply.stream(options.sending?.(client) ?? client, request);
  } finally {
    ended();
  }
}

/**
 * A client for readers that take a reply whole (compaction, and every side request): a request
 * that gave way is sent again until it is answered, and only the last event of the one reply that
 * came to its end is passed on. Its reader sees one answer, once, and never that there were
 * others. One that shows a reply as it is written sends again itself (../loop/turn.ts).
 */
export function wholeReplyClient(client: ModelClient): ModelClient {
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) => wholeReply(client, request),
    countTokens: (request) => client.countTokens(request),
  };
}

async function* wholeReply(
  client: ModelClient,
  request: ModelRequest,
): AsyncGenerator<ModelStreamEvent> {
  while (true) {
    try {
      for await (const event of client.stream(request)) {
        if (event.type === "finished") yield event;
      }
      return;
    } catch (error) {
      // Asking again waits for the gate, so this does not spin.
      if (!isPreempted(error)) throw error;
    }
  }
}
