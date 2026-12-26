/**
 * Saved starts for tests of whole sessions: the real store (@dawg/models) over a server of a few
 * lines, and reads of a start alone that the test answers.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createStartStore, type Endpoint } from "@dawg/models";
import {
  type ModelClient,
  ModelError,
  type ModelReply,
  type ModelRequest,
  type ModelStreamEvent,
} from "../../contracts/model.ts";
import type { SavedStarts, StartRequest } from "../../model/starts.ts";

/** Instructions long enough for a start worth saving. */
export const FILES = { "CLAUDE.md": "Keep it short.\n".repeat(700) };

const REPLY: ModelReply = {
  content: "x",
  reasoning: "",
  toolCalls: [],
  finishReason: "length",
  usage: {
    promptTokens: 5_000,
    completionTokens: 1,
    cachedTokens: 0,
    promptTokensPerSecond: null,
    completionTokensPerSecond: null,
    promptMs: null,
    completionMs: null,
  },
  model: null,
};

/** One read of a start alone, on its way at the model. */
export class Read {
  readonly request: ModelRequest;
  readonly #events: ModelStreamEvent[] = [];
  #failure: Error | null = null;
  #over = false;
  #wake = () => {};

  constructor(request: ModelRequest) {
    this.request = request;
    request.signal?.addEventListener("abort", () => this.#wake(), { once: true });
  }

  get stopped(): boolean {
    return this.request.signal?.aborted === true;
  }

  progress(processed: number): void {
    this.#events.push({ type: "prompt_progress", processed, total: 5_000, cached: 0 });
    this.#wake();
  }

  finish(failure: Error | null = null): void {
    this.#failure = failure;
    this.#over = true;
    this.#wake();
  }

  async *events(): AsyncGenerator<ModelStreamEvent> {
    while (true) {
      for (let next = this.#events.shift(); next; next = this.#events.shift()) yield next;
      if (this.stopped) throw new ModelError("aborted", "the request was aborted");
      if (this.#failure !== null) throw this.#failure;
      if (this.#over) break;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
    yield { type: "finished", reply: REPLY };
  }
}

/** Every read there was, and the next one as it reaches the model. */
export class Reads {
  readonly all: Read[] = [];
  readonly #waiting: ((read: Read) => void)[] = [];
  #given = 0;
  readonly #atOnce: boolean;

  /** `atOnce`: each read is over as soon as it is asked for, for tests of what comes after. */
  constructor(options: { atOnce?: boolean } = {}) {
    this.#atOnce = options.atOnce === true;
  }

  next(): Promise<Read> {
    const read = this.all[this.#given];
    this.#given += 1;
    if (read !== undefined) return Promise.resolve(read);
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  wrap(client: ModelClient, endpoint: Endpoint = client.endpoint): ModelClient {
    const start = (request: ModelRequest) => {
      const read = new Read(request);
      this.all.push(read);
      if (this.#atOnce) read.finish();
      this.#waiting.shift()?.(read);
      return read.events();
    };
    return {
      endpoint,
      stream: (request) =>
        request.maxOutputTokens === 1 ? start(request) : client.stream(request),
      countTokens: (request) => client.countTokens(request),
    };
  }
}

/** The real store over a server that saves and restores slots, and what each `prepare` came to. */
export async function storeIn(folder: string) {
  const model = path.join(folder, "model.gguf");
  const slotSaveDir = path.join(folder, "slots");
  await mkdir(slotSaveDir, { recursive: true });
  // Written once: a start is the start of one file, as it was.
  await writeFile(model, "GGUF", { flag: "wx" }).catch(() => {});
  const did: string[] = [];
  const log: string[] = [];
  const answer = async (url: string, body: string | undefined): Promise<unknown> => {
    if (url.endsWith("/props")) {
      return {
        default_generation_settings: { n_ctx: 32_768 },
        total_slots: 8,
        model_path: model,
        chat_template: "t",
        build_info: "b1",
      };
    }
    const action = /\/slots\/(\d+)\?action=(save|restore)$/.exec(url);
    if (action === null) return [];
    did.push(`${action[2]} ${action[1]}`);
    if (action[2] === "restore") return { n_restored: 10, n_read: 4 };
    const { filename } = JSON.parse(body ?? "{}") as { filename: string };
    await writeFile(path.join(slotSaveDir, filename), "slot");
    return { n_saved: 10, n_written: 4 };
  };
  const store = createStartStore({
    origin: "http://127.0.0.1:1",
    apiKey: "none",
    totalSlots: 8,
    slotSaveDir,
    log: (line) => log.push(line),
    fetchImpl: async (url, init) =>
      new Response(JSON.stringify(await answer(String(url), init?.body as string | undefined))),
  });
  const asked: StartRequest[] = [];
  const outcomes: string[] = [];
  const starts: SavedStarts = {
    async prepare(request) {
      asked.push(request);
      const outcome = await store.prepare(request);
      outcomes.push(outcome);
      return outcome;
    },
  };
  return { starts, asked, outcomes, did, log };
}

export type Store = Awaited<ReturnType<typeof storeIn>>;
