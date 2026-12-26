/**
 * Saved starts, as the engine uses them (docs/specs/phase-2-engine-core.md, "Prompt assembly and
 * cache stability"). A conversation's requests all begin with its start: the system message and
 * the tool definitions, as the server renders them. Whoever runs the server may keep starts on
 * disk (`SavedStarts`; @dawg/models' store, which has the rule for when one is read, saved or
 * restored), and this client gives it the chance before each request goes out.
 *
 * It sits below what picks the slot and above what sends: a start is read on the slot its request
 * is about to use, counts as model time, and is stopped by whatever stops the request. A new
 * session's start may be read before there is a request at all: ./early.ts.
 */
import {
  type ModelClient,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolSchema,
} from "../contracts/model.ts";
import { toChatTools } from "./request.ts";

export interface StartRequest {
  slot: number;
  /**
   * What the request starts with, the same text whenever the server renders the same. Null when
   * that is not worth a file; the slot carries a request all the same, and whoever keeps the
   * starts must know, since nothing may be restored over the conversation it is in.
   */
  start: string | null;
  /** `ModelRequest.conversation`: a start is put over another conversation, never over its own. */
  conversation?: string;
  /**
   * The conversation's requests began with this text before, and only a setting is another one
   * (structured output asking for its call, the effort). Many templates render that the same or at
   * the end, and on a slot that holds the conversation a start read alone would then cut it off,
   * to be read again whole.
   */
  settingChanged?: boolean;
  /**
   * An early read (./early.ts): there is no request yet, so nothing is done on a slot that has
   * carried one since the model was loaded.
   */
  early?: boolean;
  /** Reads the start alone, on the slot. Rejects when that failed or `signal` stopped it. */
  read(): Promise<void>;
  signal?: AbortSignal;
  /** Told when the start is being read for the first time, and null once that is over. */
  onState?(state: "reading" | null): void;
}

export interface SavedStarts {
  /**
   * Called before each conversation request, on its slot; says what was done. It rejects only
   * with a `ModelError` of kind "unavailable", when there is no model to send the request to.
   */
  prepare(request: StartRequest): Promise<"restored" | "saved" | "none">;
}

/** Shorter starts are read again each time: about 2,000 tokens, not worth a file. */
export const MIN_START_CHARS = 8_000;

/** No tokenizer puts this many characters in a token: a smaller prompt left the start out. */
const MOST_CHARS_PER_TOKEN = 20;

export interface SavedStartOptions {
  /** Told while a start is read for the first time, which can take minutes. */
  onReading?(reading: boolean): void;
}

/** `client`, with the start of each request that has a slot prepared before it is sent. */
export function savedStartClient(
  client: ModelClient,
  starts: SavedStarts,
  options: SavedStartOptions = {},
): ModelClient {
  const startOf = startReader(client);
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) =>
      request.slot === undefined
        ? client.stream(request)
        : streamPrepared(client, starts, options, request, {
            slot: request.slot,
            ...startOf(request, request.slot),
          }),
    countTokens: (request) => client.countTokens(request),
  };
}

async function* streamPrepared(
  client: ModelClient,
  starts: SavedStarts,
  options: SavedStartOptions,
  request: ModelRequest,
  on: Pick<StartRequest, "slot" | "start" | "settingChanged">,
): AsyncGenerator<ModelStreamEvent> {
  const person = request.signal;
  const stop = new AbortController();
  // Listened to here rather than joined with `AbortSignal.any`, as in ./background.ts.
  const forward = () => stop.abort();
  if (person?.aborted) forward();
  else person?.addEventListener("abort", forward, { once: true });

  // How far the read is goes on to whoever shows it, as for any prompt.
  const progress: ModelStreamEvent[] = [];
  let wake = () => {};
  let over = false;
  let unavailable: ModelError | null = null;
  const prepared = prepareStart(client, starts, request, {
    ...on,
    signal: stop.signal,
    onReading: (reading) => options.onReading?.(reading),
    onProgress: (event) => {
      progress.push(event);
      wake();
    },
  })
    .catch((error: unknown) => {
      // Anything else is no reason not to send the request.
      if (error instanceof ModelError && error.kind === "unavailable") unavailable = error;
    })
    .finally(() => {
      over = true;
      wake();
    });
  try {
    while (true) {
      for (let next = progress.shift(); next !== undefined; next = progress.shift()) yield next;
      if (over) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    person?.removeEventListener("abort", forward);
    if (!over) {
      // The reader has gone. The slot is not free until the read has ended.
      stop.abort();
      await prepared;
    }
  }
  if (unavailable !== null) throw unavailable;
  if (person?.aborted) throw new ModelError("aborted", "The request was stopped.");
  yield* client.stream(request);
}

/** `client` with the conversation each request goes on with, read as it is sent. */
export function withConversation(client: ModelClient, current: () => string): ModelClient {
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request) => client.stream({ ...request, conversation: current() }),
    countTokens: (request) => client.countTokens(request),
  };
}

/** Gives the server's starts the chance to put the start of `request` on a slot. */
export function prepareStart(
  client: ModelClient,
  starts: SavedStarts,
  request: ModelRequest,
  on: Pick<StartRequest, "slot" | "start" | "settingChanged" | "early"> & {
    signal: AbortSignal;
    onReading(reading: boolean): void;
    /** How far the read is. */
    onProgress(event: ModelStreamEvent): void;
  },
): ReturnType<SavedStarts["prepare"]> {
  const { slot, signal, onReading, onProgress, ...what } = on;
  const { conversation } = request;
  return starts.prepare({
    slot,
    ...what,
    ...(conversation === undefined ? {} : { conversation }),
    signal,
    read: () => readAlone(client, { ...request, slot, signal }, onProgress),
    onState: (state) => onReading(state === "reading"),
  });
}

/**
 * Works out each request's start. A session's requests share the objects their system message
 * and tools are in, so the text is made once and only compared after that.
 */
export function startReader(
  client: ModelClient,
): (request: ModelRequest, slot: number) => Pick<StartRequest, "start" | "settingChanged"> {
  let made: { system: string; tools: readonly ToolSchema[]; text: string } | null = null;
  const textOf = (system: string, tools: readonly ToolSchema[]): string => {
    if (made === null || made.system !== system || made.tools !== tools) {
      // The tools as they are sent (./request.ts), their keys in the order they are sent in.
      const sent = toChatTools(tools, client.endpoint.kind === "bundled");
      made = { system, tools, text: JSON.stringify([system, sent]) };
    }
    return made.text;
  };
  /** What this client's requests last started with on each slot. */
  const last = new Map<number, { text: string; start: string }>();
  return (request, slot) => {
    const first = request.messages[0];
    if (first?.role !== "system") return { start: null };
    const text = textOf(first.content, request.tools);
    if (text.length < MIN_START_CHARS) return { start: null };
    const start = `${renderedSettings(request)}\n${text}`;
    const before = last.get(slot);
    if (before?.text === text) {
      return before.start === start ? { start } : { start, settingChanged: true };
    }
    last.set(slot, { text, start });
    return { start };
  };
}

/**
 * The request settings a chat template may render, and no others: sampling, the output limit, a
 * grammar or a response format change the reply and not the prompt.
 */
function renderedSettings(request: ModelRequest): string {
  return JSON.stringify([
    request.toolChoice ?? null,
    request.reasoningEffort ?? null,
    request.parallelToolCalls ?? null,
    request.extraBody?.chat_template_kwargs ?? null,
  ]);
}

/**
 * Sends the start by itself and drains the reply, one token. Some templates refuse a conversation
 * without a user message, and some put the system message into the first one and so render
 * nothing: those get the shortest user message there is. It comes after the start, so what the
 * real request shares with it is the same.
 */
async function readAlone(
  client: ModelClient,
  request: ModelRequest,
  onProgress: (event: ModelStreamEvent) => void,
): Promise<void> {
  const system = request.messages[0];
  if (system?.role !== "system") throw new Error("the request has no system message");
  const alone: ModelRequest = { ...request, messages: [system], maxOutputTokens: 1 };
  const readsIt = async (sent: ModelRequest): Promise<boolean> => {
    let promptTokens: number | null = null;
    for await (const event of client.stream(sent)) {
      if (event.type === "prompt_progress") onProgress(event);
      else if (event.type === "finished") promptTokens = event.reply.usage.promptTokens;
    }
    return promptTokens === null || promptTokens * MOST_CHARS_PER_TOKEN >= system.content.length;
  };
  try {
    if (await readsIt(alone)) return;
  } catch (error) {
    if (!(error instanceof ModelError) || error.kind !== "http") throw error;
  }
  const user = {
    role: "user",
    kind: "prompt",
    content: [{ type: "text", text: "." }],
  } as const;
  if (!(await readsIt({ ...alone, messages: [system, { ...user, content: [...user.content] }] }))) {
    throw new Error("the server left the system message out of the prompt");
  }
}
