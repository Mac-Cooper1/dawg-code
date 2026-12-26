/**
 * A new session's start, read before its first turn (../model/early.ts), in whole sessions. The
 * starts are the real store's (@dawg/models) over a server of a few lines, the reads of a start
 * alone are the test's to answer, and the turns go to the scripted model.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { stalled, text, toolCall } from "@dawg/mock-model";
import { createStartStore, type Endpoint } from "@dawg/models";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  type ModelClient,
  ModelError,
  type ModelReply,
  type ModelRequest,
  type ModelStreamEvent,
} from "../contracts/model.ts";
import { MAIN, startChats } from "../dawgs/__fixtures__/chats.ts";
import { TEST_SERVER } from "../mcp/__fixtures__/servers.ts";
import type { EarlyReadOptions } from "../model/early.ts";
import { createModelClient } from "../model/index.ts";
import { SlotScheduler } from "../model/slots.ts";
import type { SavedStarts, StartRequest } from "../model/starts.ts";
import { createPromptAssembler } from "../prompt/assembler.ts";
import { createTrustStore } from "../trust/index.ts";
import { fakeProfile } from "./__fixtures__/fakes.ts";
import { type Harness, type HarnessOptions, startHarness } from "./__fixtures__/harness.ts";
import type { LoggedEvent } from "./event-log.ts";
import type { SessionRuntime } from "./session.ts";
import type { ModelConnection } from "./types.ts";
import { SessionWork } from "./work.ts";

/** Who had an early read, in order: one is made at once or never. */
const made = vi.hoisted(() => [] as string[]);
vi.mock("../model/early.ts", async (load) => {
  const real = await load<typeof import("../model/early.ts")>();
  class Seen extends real.EarlyRead {
    constructor(options: EarlyReadOptions) {
      made.push(options.owner);
      super(options);
    }
  }
  return { ...real, EarlyRead: Seen };
});

let h: Harness | null = null;
/** The scheduler of the one pool of slots each test has. */
let acquire: MockInstance<SlotScheduler["acquire"]>;
beforeEach(() => {
  made.length = 0;
  vi.stubEnv("DAWG_EARLY_START", undefined);
  acquire = vi.spyOn(SlotScheduler.prototype, "acquire");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  acquire.mockRestore();
  expect(h?.problems ?? []).toEqual([]);
  expect(h?.mock.unanswered ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const inUse = () => (acquire.mock.contexts[0] as SlotScheduler | undefined)?.inUse ?? 0;
/** Looks until it is so, however slow the machine. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const TURN = "Reading its instructions for the first time. Later chats start sooner.";
const EARLY = "Reading its instructions, so the first reply comes sooner.";
/** Instructions long enough for a start worth saving. */
const FILES = { "CLAUDE.md": "Keep it short.\n".repeat(700) };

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
class Read {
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
class Reads {
  readonly all: Read[] = [];
  readonly #waiting: ((read: Read) => void)[] = [];
  #given = 0;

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
async function storeIn(folder: string) {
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

type Store = Awaited<ReturnType<typeof storeIn>>;

interface World {
  h: Harness;
  engine: Harness["engine"];
  reads: Reads;
  store: Store;
  connection: ModelConnection;
  /** Another project, whose sessions start with something else. */
  other: string;
}

async function start(
  options: HarnessOptions = {},
  connect: (parts: { client: ModelClient; starts: SavedStarts }) => Partial<ModelConnection> = (
    parts,
  ) => ({ pool: { slots: [0] }, starts: parts.starts }),
): Promise<World> {
  const harness = await startHarness({ files: FILES, ...options });
  h = harness;
  const reads = new Reads();
  const store = await storeIn(path.join(harness.root, "runtime"));
  const client = reads.wrap(createModelClient(harness.mock.endpoint));
  const connection = { client, ...connect({ client, starts: store.starts }) };
  const other = path.join(harness.root, "other");
  await mkdir(other);
  await writeFile(path.join(other, "CLAUDE.md"), "Take your time.\n".repeat(700));
  const engine = harness.newEngine({ models: { connect: async () => connection } });
  return { h: harness, reads, store, connection, other, engine };
}

const statuses = (harness: Harness, id: string) =>
  harness
    .ofType(id, "session.status")
    .map((e) => [e.payload.status, e.payload.message, e.payload.queuePosition ?? null]);
const saying =
  (id: string, status: string, message: string | null) =>
  (e: LoggedEvent): boolean =>
    e.event === "session.status" &&
    e.payload.sessionId === id &&
    e.payload.status === status &&
    e.payload.message === message;
/** The session's latest status is this one, not only one of those before. */
const now = (harness: Harness, id: string, status: string, message: string | null) =>
  until(() => expect(statuses(harness, id).at(-1)?.slice(0, 2)).toEqual([status, message]));
const waits = (id: string) => (e: LoggedEvent) =>
  e.event === "session.status" && e.payload.sessionId === id && e.payload.queuePosition === 1;

interface Body {
  id_slot?: number;
  messages: { role: string; content: unknown }[];
  tools: unknown[];
}
const bodies = (harness: Harness) => harness.mock.chatRequests.map((r) => r.body as Body);

describe("a new session", () => {
  it("has its start read and saved without a turn, and its first turn finds it ready", async () => {
    // Everything of a request that a template may render.
    const w = await start(
      {
        engine: {
          profile: {
            ...fakeProfile,
            defaultEffort: "high",
            parallelToolCalls: true,
            chatTemplateKwargs: { thinking: true },
          },
        },
        script: [text("Here.")],
      },
      ({ client, starts }) => ({
        client: {
          ...client,
          endpoint: {
            ...client.endpoint,
            template: { parallelToolCalls: true, reasoningEffortLevels: ["low", "high"] },
          },
        },
        pool: { slots: [0] },
        starts,
      }),
    );
    const time = vi.spyOn(SessionWork.prototype, "addApiTime");
    const session = await w.engine.createSession({ cwd: w.h.project });
    const view = structuredClone(session.view);
    const read = await w.reads.next();
    await now(w.h, session.id, "idle", EARLY);
    // The person may send at any time, and nothing was said in the conversation.
    expect([session.busy, session.status, session.statusMessage]).toEqual([false, "idle", EARLY]);
    expect(inUse()).toBe(1);
    read.finish();
    await now(w.h, session.id, "idle", null);
    await until(() => expect(inUse()).toBe(0));
    expect(w.store.did).toEqual(["save 0"]);
    // Model time, as when a turn reads it.
    expect(time).toHaveBeenCalledTimes(1);
    time.mockRestore();
    expect(statuses(w.h, session.id)).toEqual([
      ["idle", EARLY, null],
      ["idle", null, null],
    ]);
    expect(session.view).toEqual(view);
    expect(w.h.names(session.id).filter((name) => name !== "session.status")).toEqual([]);
    expect(w.h.mock.chatRequests).toHaveLength(0);

    expect(await session.run(ask("Hello"))).toMatchObject({ finalText: "Here." });
    // The same start, text and settings, and nothing left to do.
    const [early, turn] = w.store.asked;
    expect(early?.start).toEqual(expect.stringContaining("Keep it short."));
    expect(early?.start).toEqual(expect.stringContaining('"high",true,{"thinking":true}'));
    expect(turn?.start).toBe(early?.start);
    expect(w.store.outcomes).toEqual(["saved", "none"]);
    expect([w.reads.all.length, w.store.did]).toEqual([1, ["save 0"]]);
    expect(read.request.messages).toEqual([session.prefix.system]);
    expect(read.request.tools).toEqual(session.prefix.tools);
    const [sent] = bodies(w.h);
    expect(sent?.messages[0]).toEqual(session.prefix.system);
    expect(statuses(w.h, session.id).slice(2)).toEqual([
      ["working", "Working", null],
      ["idle", null, null],
    ]);
    expect(made).toEqual([session.id]);
  });

  it("has a start that is on disk put back, with nothing read and nothing to say", async () => {
    const w = await start({ script: [text("Here.")] });
    const first = await w.engine.createSession({ cwd: w.h.project });
    (await w.reads.next()).finish();
    await now(w.h, first.id, "idle", null);
    await w.engine.close();
    // Another launch of the server: the files are there, and the slots are empty.
    const store = await storeIn(path.join(w.h.root, "runtime"));
    const engine = w.h.newEngine({
      models: { connect: async () => ({ ...w.connection, starts: store.starts }) },
    });
    const session = await engine.createSession({ cwd: w.h.project });
    await until(() => expect(store.outcomes).toEqual(["restored"]));
    expect(await session.run(ask("Hello"))).toMatchObject({ finalText: "Here." });
    expect(store.outcomes).toEqual(["restored", "none"]);
    expect([w.reads.all.length, store.did]).toEqual([1, ["restore 0"]]);
    expect(statuses(w.h, session.id)).toEqual([
      ["working", "Working", null],
      ["idle", null, null],
    ]);
  });

  it("has its first turn on the slot its start was read on", async () => {
    const w = await start({ script: [text("other"), text("Here.")] }, ({ starts }) => ({
      pool: { slots: [3, 5] },
      starts,
    }));
    const session = await w.engine.createSession({ cwd: w.h.project });
    const read = await w.reads.next();
    expect(read.request.slot).toBe(3);
    read.finish();
    await now(w.h, session.id, "idle", null);
    const other = await w.engine.createSession({ cwd: w.other });
    (await w.reads.next()).finish();
    await other.run(ask("one"));
    await session.run(ask("two"));
    expect(bodies(w.h).map((b) => b.id_slot)).toEqual([5, 3]);
    expect(w.reads.all).toHaveLength(2);
  });

  it("after /clear starts with what was read for the one before", async () => {
    const w = await start({ script: [text("Here.")] });
    const old = await w.engine.createSession({ cwd: w.h.project });
    (await w.reads.next()).finish();
    await now(w.h, old.id, "idle", null);
    const session = await w.engine.clearSession(old.id);
    expect(made).toEqual([old.id, session.id]);
    await session.run(ask("Hello"));
    expect(w.reads.all).toHaveLength(1);
    expect(statuses(w.h, session.id)).toEqual([
      ["working", "Working", null],
      ["idle", null, null],
    ]);
  });

  it("has its MCP servers' tools in what is read, and still gets those of a server that comes later", async () => {
    const stdio = { command: process.execPath, args: [TEST_SERVER] };
    const trustOf = (harness: Harness) =>
      createTrustStore({ storeRoot: harness.storeRoot, homeDir: harness.home });
    const w = await start({ script: [text("Here.")] });
    await mkdir(path.join(w.h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(w.h.home, ".dawg", "mcp.json"),
      JSON.stringify({ mcpServers: { mine: stdio } }),
    );
    await writeFile(
      path.join(w.h.project, ".mcp.json"),
      JSON.stringify({ mcpServers: { theirs: stdio } }),
    );
    const trust = trustOf(w.h);
    const engine = w.h.newEngine({
      models: { connect: async () => w.connection },
      assembler: createPromptAssembler(),
      trust,
      mcp: { restartDelaysMs: [50], lingerMs: 0, connectTimeoutMs: 10_000 },
    });
    const session = await engine.createSession({ cwd: w.h.project });
    const early = await w.reads.next();
    const names = (request: ModelRequest) => request.tools.map((tool) => tool.name);
    expect(names(early.request)).toContain("mcp__mine__echo");
    expect(names(early.request)).not.toContain("mcp__theirs__echo");
    early.finish();
    await now(w.h, session.id, "idle", null);
    // The project's server is approved before the first message: the list is decided only then.
    const approval = await trust.approval(w.h.project);
    await trust.decide(w.h.project, approval?.hash ?? "", true);
    const turn = session.run(ask("Hello"));
    const own = await w.reads.next();
    expect(names(own.request)).toEqual(
      expect.arrayContaining(["mcp__mine__echo", "mcp__theirs__echo"]),
    );
    own.finish();
    expect(await turn).toMatchObject({ finalText: "Here." });
    expect(w.store.outcomes).toEqual(["saved", "saved"]);
  });
});

describe("no early read", () => {
  /** A whole turn of the session: had anything been read for it before, the store was asked. */
  async function readsItself(w: World, session: SessionRuntime) {
    const asked = w.store.asked.length;
    await session.run(ask("Hello"));
    expect(w.store.asked.length).toBe(asked + 1);
  }

  it("on resume, or for a fork", async () => {
    const w = await start({ script: [text("one"), text("two"), text("three")] });
    const session = await w.engine.createSession({ cwd: w.h.project });
    (await w.reads.next()).finish();
    await session.run(ask("Hello"));
    expect(made).toEqual([session.id]);
    const fork = await w.engine.forkSession(session.id);
    await readsItself(w, fork);
    await session.close();
    const engine = w.h.newEngine({ models: { connect: async () => w.connection } });
    await readsItself(w, await engine.resumeSession(session.id));
    expect(made).toEqual([session.id]);
  });

  it("on resume, even of a session that never had a turn", async () => {
    const w = await start({ script: [text("one")] });
    const session = await w.engine.createSession({ cwd: w.h.project });
    (await w.reads.next()).finish();
    await now(w.h, session.id, "idle", null);
    await session.close();
    await readsItself(w, await w.engine.resumeSession(session.id));
    expect(made).toEqual([session.id]);
  });

  it("for a subagent", async () => {
    const w = await start({
      engine: { subagents: true, assembler: createPromptAssembler() },
      script: {
        replies: [toolCall("Agent", { description: "Look", prompt: "TASK-A" }), text("Done.")],
        lanes: { agent: { match: { lastUser: "TASK-A" }, replies: [text("It is so.")] } },
      },
    });
    const session = await w.engine.createSession({ cwd: w.h.project });
    (await w.reads.next()).finish();
    const turn = session.run(ask("Ask one"));
    // The subagent's own start is read when it has something to do.
    (await w.reads.next()).finish();
    expect(await turn).toMatchObject({ finalText: "Done." });
    expect(session.agents?.list()).toHaveLength(1);
    expect(made).toEqual([session.id]);
  });

  it("for a dawg's chat, or a session that works in the background", async () => {
    const reads = new Reads();
    let connection: ModelConnection | null = null;
    const chats = await startChats([], {
      engine: { models: { connect: async () => connection as ModelConnection } },
    });
    h = chats;
    const store = await storeIn(path.join(chats.root, "runtime"));
    const client = reads.wrap(createModelClient(chats.mock.endpoint));
    connection = { client, pool: { slots: [0] }, starts: store.starts };
    const chat = await chats.engine.chats.open(await chats.make(), MAIN);
    expect(chat.dawg).not.toBeNull();
    const background = await chats.engine.createSession({
      cwd: chats.project,
      priority: "background",
    });
    expect(background.priority).toBe("background");
    expect(made).toEqual([]);
    // The same engine does it for the person's own session.
    const mine = await chats.engine.createSession({ cwd: chats.project });
    expect(made).toEqual([mine.id]);
  });

  it.each([
    ["saved starts", () => ({ pool: { slots: [0] } })],
    ["slots of ours", ({ starts }: { starts: SavedStarts }) => ({ slot: 0, starts })],
  ])("without %s", async (_what, connect) => {
    const w = await start({ script: [text("one")] }, connect);
    const session = await w.engine.createSession({ cwd: w.h.project });
    expect(made).toEqual([]);
    const turn = session.run(ask("Hello"));
    if (w.connection.starts !== undefined) (await w.reads.next()).finish();
    expect(await turn).toMatchObject({ finalText: "one" });
    expect(statuses(w.h, session.id)[0]).toEqual(["working", "Working", null]);
  });

  it("with DAWG_EARLY_START=0, in the environment or the settings", async () => {
    const w = await start({
      files: {
        ...FILES,
        ".dawg/settings.json": JSON.stringify({ env: { DAWG_EARLY_START: "0" } }),
      },
    });
    await w.engine.createSession({ cwd: w.h.project });
    expect(made).toEqual([]);
    const session = await w.engine.createSession({ cwd: w.other });
    expect(made).toEqual([session.id]);
    vi.stubEnv("DAWG_EARLY_START", "0");
    await w.engine.createSession({ cwd: w.other });
    expect(made).toEqual([session.id]);
  });
});

describe("another session that needs the model", () => {
  it("stops the read and has the slot; the first turn then reads its start itself", async () => {
    const w = await start({ script: [text("theirs"), text("mine")] });
    const session = await w.engine.createSession({ cwd: w.h.project });
    const early = await w.reads.next();
    await now(w.h, session.id, "idle", EARLY);
    const other = await w.engine.createSession({ cwd: w.other });
    // Its own early read only waits for its turn.
    await until(() => expect(acquire).toHaveBeenCalledTimes(2));
    expect(early.stopped).toBe(false);

    const theirs = other.run(ask("Now, please"));
    const next = await w.reads.next();
    expect(early.stopped).toBe(true);
    expect(next.request.messages[0]?.content).toContain("Take your time.");
    expect(w.store.did).toEqual([]);
    await now(w.h, session.id, "idle", null);
    next.finish();
    expect(await theirs).toMatchObject({ finalText: "theirs" });
    // It is not tried again: only the turn asks.
    expect(w.store.asked).toHaveLength(2);
    expect(made.filter((id) => id === session.id)).toHaveLength(1);

    const mine = session.run(ask("And mine"));
    const own = await w.reads.next();
    expect(own.request.messages).toEqual(early.request.messages);
    await w.h.waitFor(saying(session.id, "working", TURN));
    own.finish();
    expect(await mine).toMatchObject({ finalText: "mine" });
    expect(w.store.outcomes).toEqual(["none", "saved", "saved"]);
    expect(inUse()).toBe(0);
  });
});

describe("the session's own first turn", () => {
  it("waits for the read, says so, and is not stopped by another session that waits", async () => {
    const w = await start({ script: [text("mine"), text("theirs")] });
    const session = await w.engine.createSession({ cwd: w.h.project });
    const early = await w.reads.next();
    early.progress(1_000);
    await now(w.h, session.id, "idle", EARLY);
    const mine = session.run(ask("Hello"));
    await now(w.h, session.id, "working", TURN);
    const told = (processed: number) => (e: LoggedEvent) =>
      e.event === "prompt.progress" &&
      e.payload.sessionId === session.id &&
      e.payload.processed === processed;
    // How far it is reaches the person, what was read before the turn included.
    expect((await w.h.waitFor(told(1_000))).payload).toMatchObject({
      turnId: session.activeTurnId,
      total: 5_000,
    });
    const other = await w.engine.createSession({ cwd: w.other });
    const theirs = other.run(ask("Now, please"));
    await w.h.waitFor(waits(other.id));
    early.progress(4_000);
    await w.h.waitFor(told(4_000));
    expect(early.stopped).toBe(false);
    expect(w.h.mock.chatRequests).toHaveLength(0);

    early.finish();
    expect(await mine).toMatchObject({ finalText: "mine" });
    (await w.reads.next()).finish();
    expect(await theirs).toMatchObject({ finalText: "theirs" });
    // Its start was read once, and it did not go behind the one that waited.
    expect(w.store.outcomes).toEqual(["saved", "none", "saved"]);
    expect(w.reads.all).toHaveLength(2);
    expect(statuses(w.h, session.id)).toEqual([
      ["idle", EARLY, null],
      ["working", TURN, null],
      ["working", "Working", null],
      ["idle", null, null],
    ]);
    expect(inUse()).toBe(0);
  });

  it("stopped by the person leaves the read going, and the next turn finds it done", async () => {
    const w = await start({ script: [text("Here.")] });
    const session = await w.engine.createSession({ cwd: w.h.project });
    const early = await w.reads.next();
    await session.prompt(ask("Hello"));
    await now(w.h, session.id, "working", TURN);
    session.interrupt();
    expect(await session.waitForIdle()).toMatchObject({ stopReason: "interrupted" });
    expect(early.stopped).toBe(false);
    expect([session.status, session.statusMessage]).toEqual(["idle", EARLY]);
    early.finish();
    await now(w.h, session.id, "idle", null);
    expect(await session.run(ask("Again"))).toMatchObject({ finalText: "Here." });
    expect(w.store.outcomes).toEqual(["saved", "none"]);
    expect(w.reads.all).toHaveLength(1);
    expect(w.h.ofType(session.id, "error")).toEqual([]);
  });

  it("stopped by the person lets the read give way again, to one that waits already too", async () => {
    for (const waitsFirst of [true, false]) {
      const w = await start({ script: [text("theirs")] });
      const session = await w.engine.createSession({ cwd: w.h.project });
      const early = await w.reads.next();
      const other = await w.engine.createSession({ cwd: w.other });
      await session.prompt(ask("Hello"));
      await now(w.h, session.id, "working", TURN);
      const stop = async () => {
        session.interrupt();
        await session.waitForIdle();
      };
      if (!waitsFirst) await stop();
      const theirs = other.run(ask("Now, please"));
      if (waitsFirst) {
        await w.h.waitFor(waits(other.id));
        expect(early.stopped).toBe(false);
        await stop();
      }
      (await w.reads.next()).finish();
      expect(early.stopped).toBe(true);
      expect(await theirs).toMatchObject({ finalText: "theirs" });
      expect(w.store.outcomes).toEqual(["none", "saved"]);
      await now(w.h, session.id, "idle", null);
      await h?.close();
      made.length = 0;
      acquire.mockClear();
    }
  });

  /** A hook that sees each message first: a script of the person's own. */
  async function hook(harness: Harness, command: string) {
    await mkdir(path.join(harness.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(harness.home, ".dawg", "settings.json"),
      JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] } }),
    );
  }

  it("keeps the read from the moment it starts, before it has anything to send", async () => {
    const w = await start({ script: [text("mine"), text("theirs")] });
    const go = path.join(w.h.root, "go");
    await hook(w.h, `if grep -q Hello; then until [ -e '${go}' ]; do sleep 0.01; done; fi`);
    const session = await w.engine.createSession({ cwd: w.h.project });
    const early = await w.reads.next();
    const other = await w.engine.createSession({ cwd: w.other });
    // The hook holds the message back while another session comes to wait.
    const mine = session.run(ask("Hello"));
    const theirs = other.run(ask("Now, please"));
    await w.h.waitFor(waits(other.id));
    expect([early.stopped, w.h.ofType(session.id, "turn.started").length]).toEqual([false, 0]);
    await writeFile(go, "");
    await now(w.h, session.id, "working", TURN);
    early.finish();
    // Whoever is first now, both are answered, and each start was read once.
    (await w.reads.next()).finish();
    expect(await mine).toMatchObject({ finalText: "mine" });
    expect(await theirs).toMatchObject({ finalText: "theirs" });
    expect(w.reads.all).toHaveLength(2);
  });

  it("refused by a hook leaves the read as it was, to give way like before", async () => {
    const w = await start({ script: [text("theirs")] });
    await hook(w.h, "grep -q secret && exit 2 || exit 0");
    const session = await w.engine.createSession({ cwd: w.h.project });
    const early = await w.reads.next();
    await expect(session.prompt(ask("the secret"))).rejects.toThrow();
    expect([early.stopped, session.busy, session.statusMessage]).toEqual([false, false, EARLY]);
    const other = await w.engine.createSession({ cwd: w.other });
    const theirs = other.run(ask("Now, please"));
    (await w.reads.next()).finish();
    expect(early.stopped).toBe(true);
    expect(await theirs).toMatchObject({ finalText: "theirs" });
  });
});

describe("the read ends with what it was for", () => {
  it.each([
    ["closed", (_w, session) => session.close()],
    ["deleted", (w, session) => w.engine.deleteSession(session.id)],
    ["left with the engine", (w) => w.engine.close()],
  ] satisfies [string, (w: World, session: SessionRuntime) => Promise<void>][])(
    "when the session is %s",
    async (_how, end) => {
      const w = await start();
      const session = await w.engine.createSession({ cwd: w.h.project });
      const early = await w.reads.next();
      await now(w.h, session.id, "idle", EARLY);
      await end(w, session);
      expect(early.stopped).toBe(true);
      expect(w.store.outcomes).toEqual(["none"]);
      expect([inUse(), w.store.did, session.closed]).toEqual([0, [], true]);
      expect(w.h.ofType(session.id, "error")).toEqual([]);
    },
  );

  it("and closing waits for a save that cannot be stopped, of a read that was replaced too", async () => {
    let reached = () => {};
    let release = () => {};
    const saving = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const saved = new Promise<void>((resolve) => {
      release = resolve;
    });
    const starts: SavedStarts = {
      prepare: async () => {
        reached();
        await saved;
        return "saved";
      },
    };
    const w = await start({}, ({ client }) => ({
      client: {
        ...client,
        endpoint: { ...client.endpoint, template: { reasoningEffortLevels: ["low", "high"] } },
      },
      pool: { slots: [0] },
      starts,
    }));
    const session = await w.engine.createSession({ cwd: w.h.project });
    await saving;
    session.setEffort("low");
    session.setEffort("high");
    const closing = session.close();
    expect(made).toHaveLength(3);
    // The server is still busy with the slot, so the session is not closed yet.
    const ended = vi.fn();
    void closing.then(ended);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect([ended.mock.calls.length, session.closed, inUse()]).toEqual([0, false, 1]);
    release();
    await closing;
    expect([session.closed, inUse()]).toEqual([true, 0]);
  });

  it("when its model is changed; the new model reads it", async () => {
    const w = await start({ script: [text("Here.")] });
    const second = await storeIn(path.join(w.h.root, "second"));
    const client = {
      ...w.connection.client,
      endpoint: { ...w.connection.client.endpoint, model: "second" },
    };
    /** Whether the read had stopped, and its slot was free, when the other model was asked for. */
    const free: boolean[] = [];
    const engine = w.h.newEngine({
      models: {
        connect: async (id) => {
          if (id !== "second") return w.connection;
          free.push(w.reads.all[0]?.stopped === true && inUse() === 0);
          return { ...w.connection, client, starts: second.starts };
        },
      },
    });
    const session = await engine.createSession({ cwd: w.h.project });
    const early = await w.reads.next();
    await now(w.h, session.id, "idle", EARLY);
    await session.setModel("second");
    expect([early.stopped, free, w.store.outcomes]).toEqual([true, [true], ["none"]]);
    const next = await w.reads.next();
    expect(made).toEqual([session.id, session.id]);
    // The same model again changes nothing.
    await session.setModel("second");
    expect(next.stopped).toBe(false);
    next.finish();
    await now(w.h, session.id, "idle", null);
    expect(await session.run(ask("Hello"))).toMatchObject({ finalText: "Here." });
    expect(second.outcomes).toEqual(["saved", "none"]);
    // After its first turn a change of model reads nothing early.
    await session.setModel("first");
    expect(made).toHaveLength(2);
    expect(w.h.ofType(session.id, "error")).toEqual([]);
  });

  it("when its effort is changed, which a template may write into the start", async () => {
    const w = await start({ script: [text("Here.")] }, ({ client, starts }) => ({
      client: {
        ...client,
        endpoint: { ...client.endpoint, template: { reasoningEffortLevels: ["low", "high"] } },
      },
      pool: { slots: [0] },
      starts,
    }));
    const session = await w.engine.createSession({ cwd: w.h.project });
    const early = await w.reads.next();
    session.setEffort("low");
    session.setEffort("high");
    const next = await w.reads.next();
    expect([early.stopped, next.request.reasoningEffort]).toEqual([true, "high"]);
    next.finish();
    await now(w.h, session.id, "idle", null);
    await session.run(ask("Hello"));
    expect(w.store.outcomes).toEqual(["none", "saved", "none"]);
  });
});

describe("what goes wrong", () => {
  it("in the read is logged with the starts, and the session is as it always was", async () => {
    const w = await start({ script: [text("Here.")] });
    const session = await w.engine.createSession({ cwd: w.h.project });
    const early = await w.reads.next();
    early.finish(new ModelError("connection", "the server went away"));
    await now(w.h, session.id, "idle", null);
    expect(w.store.log).toEqual(["A conversation's start was not saved: the server went away"]);
    expect(await session.run(ask("Hello"))).toMatchObject({ finalText: "Here." });
    expect(w.h.ofType(session.id, "error")).toEqual([]);
    expect(inUse()).toBe(0);
  });

  it("with a server that has no model to give is no early read at all", async () => {
    let asked = () => {};
    const reached = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const starts: SavedStarts = {
      prepare: async () => {
        asked();
        throw new ModelError("unavailable", "No model is loaded.");
      },
    };
    const w = await start({}, () => ({ pool: { slots: [0] }, starts }));
    const session = await w.engine.createSession({ cwd: w.h.project });
    await reached;
    await until(() => expect(inUse()).toBe(0));
    expect([session.status, session.statusMessage]).toEqual(["idle", null]);
    expect(w.h.names(session.id)).toEqual([]);
  });
});

it("a turn stopped in the read's place never leaves the slot taken", async () => {
  const w = await start({ script: [stalled(), text("Here.")] });
  const session = await w.engine.createSession({ cwd: w.h.project });
  const early = await w.reads.next();
  await session.prompt(ask("Hello"));
  await now(w.h, session.id, "working", TURN);
  early.finish();
  // Its request went out on the slot the read had.
  await until(() => expect(w.h.mock.chatRequests).toHaveLength(1));
  expect(inUse()).toBe(1);
  session.interrupt();
  await session.waitForIdle();
  expect(inUse()).toBe(0);
  expect(await session.run(ask("Again"))).toMatchObject({ finalText: "Here." });
});
