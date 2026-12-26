/**
 * What a session's requests say of the slot they use, so that the store knows when a start is to
 * be restored: whose conversation goes on, through forks, compactions and subagents, and that an
 * early read never takes a conversation's slot. The store is the real one (@dawg/models), over a
 * server of a few lines, whose rule has its own tests there.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { Endpoint } from "@dawg/models";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelClient } from "../contracts/model.ts";
import { createModelClient } from "../model/index.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import { fakeCompactor } from "./__fixtures__/fakes.ts";
import { type Harness, type HarnessOptions, startHarness } from "./__fixtures__/harness.ts";
import { FILES, Reads, storeIn } from "./__fixtures__/starts.ts";
import type { SessionRuntime } from "./session.ts";
import type { ModelConnection } from "./types.ts";

let h: Harness | null = null;
beforeEach(() => {
  // Each request finds the slot as the one before left it, until a test says otherwise.
  vi.stubEnv("DAWG_EARLY_START", "0");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  expect(h?.problems ?? []).toEqual([]);
  expect(h?.mock.unanswered ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/**
 * One slot for every conversation. `did` is all the server was asked for, in order: "save 0" and
 * "restore 0", "start" for a start read alone, "request" for a conversation's request.
 */
async function start(options: HarnessOptions = {}, template?: Endpoint["template"]) {
  const harness = await startHarness({ files: FILES, ...options });
  h = harness;
  const store = await storeIn(path.join(harness.root, "runtime"));
  const reads = new Reads({ atOnce: true });
  const read = reads.wrap(createModelClient(harness.mock.endpoint));
  const client: ModelClient = {
    ...read,
    endpoint: { ...read.endpoint, ...(template === undefined ? {} : { template }) },
    stream(request) {
      store.did.push(request.maxOutputTokens === 1 ? "start" : "request");
      return read.stream(request);
    },
  };
  const connection: ModelConnection = { client, pool: { slots: [0] }, starts: store.starts };
  const other = path.join(harness.root, "other");
  await mkdir(other);
  await writeFile(path.join(other, "CLAUDE.md"), "Take your time.\n".repeat(700));
  const engine = harness.newEngine({ models: { connect: async () => connection } });
  /** One turn, and all it had the server do. */
  const turn = async (session: SessionRuntime, words = "Go on"): Promise<string[]> => {
    store.did.length = 0;
    await session.run(ask(words));
    return [...store.did];
  };
  return { h: harness, engine, store, reads, other, turn };
}

const FIRST = ["start", "save 0", "request"];
const RESTORED = ["restore 0", "request"];
const AS_IT_WAS = ["request"];
const replies = (n: number) => Array.from({ length: n }, (_, i) => text(`Reply ${i + 1}.`));

describe("two chats on one slot", () => {
  it("each has its start restored before its first request there, and never within its turns", async () => {
    const w = await start({
      script: [text("One."), text("Two."), toolCall("Glob", { pattern: "*.md" }), ...replies(3)],
    });
    const a = await w.engine.createSession({ cwd: w.h.project });
    const b = await w.engine.createSession({ cwd: w.h.project });
    expect(await w.turn(a)).toEqual(FIRST);
    expect(await w.turn(b)).toEqual(RESTORED);
    // Two requests of one turn.
    expect(await w.turn(b)).toEqual(["request", "request"]);
    expect(await w.turn(a)).toEqual(RESTORED);
    expect(await w.turn(a)).toEqual(AS_IT_WAS);
    expect(w.reads.all).toHaveLength(1);
  });

  it("a chat of another project has its own start, read once and restored after that", async () => {
    const w = await start({ script: replies(4) });
    const a = await w.engine.createSession({ cwd: w.h.project });
    const b = await w.engine.createSession({ cwd: w.other });
    expect(await w.turn(a)).toEqual(FIRST);
    expect(await w.turn(b)).toEqual(FIRST);
    expect(await w.turn(a)).toEqual(RESTORED);
    expect(await w.turn(b)).toEqual(RESTORED);
  });

  it("closed and opened again, a chat goes on where it was", async () => {
    const w = await start({ script: replies(3) });
    const a = await w.engine.createSession({ cwd: w.h.project });
    await w.turn(a);
    await a.close();
    expect(await w.turn(await w.engine.resumeSession(a.id))).toEqual(AS_IT_WAS);
  });

  it("an effort changed in mid-conversation reads nothing, until another chat had the slot", async () => {
    const w = await start({ script: replies(6) }, { reasoningEffortLevels: ["low", "high"] });
    const a = await w.engine.createSession({ cwd: w.h.project });
    const b = await w.engine.createSession({ cwd: w.h.project });
    expect(await w.turn(a)).toEqual(FIRST);
    a.setEffort("high");
    expect(await w.turn(a)).toEqual(AS_IT_WAS);
    expect(await w.turn(b)).toEqual(RESTORED);
    // Its start is another one by now, which nobody has read yet.
    expect(await w.turn(a)).toEqual(FIRST);
    expect(await w.turn(b)).toEqual(RESTORED);
    expect(await w.turn(a)).toEqual(RESTORED);
  });
});

describe("a fork", () => {
  it("goes on with its parent's conversation, whichever of them is next, and so does its own fork", async () => {
    const w = await start({ script: replies(6) });
    const a = await w.engine.createSession({ cwd: w.h.project });
    await w.turn(a);
    const fork = await w.engine.forkSession(a.id);
    expect(await w.turn(fork)).toEqual(AS_IT_WAS);
    expect(await w.turn(a)).toEqual(AS_IT_WAS);
    const second = await w.engine.forkSession(fork.id);
    expect(await w.turn(second)).toEqual(AS_IT_WAS);
    expect(await w.turn(a)).toEqual(AS_IT_WAS);
    // Opened again too, whatever its parent has become meanwhile.
    await fork.close();
    await a.compact();
    expect(await w.turn(await w.engine.resumeSession(fork.id))).toEqual(AS_IT_WAS);
  });

  it("is on its own once one of them is compacted, or was made from before that", async () => {
    const w = await start({ script: replies(9) });
    const a = await w.engine.createSession({ cwd: w.h.project });
    await w.turn(a, "First");
    await w.turn(a, "Second");
    const second = (await a.checkpoints()).checkpoints[1]?.turnId as string;
    const fork = await w.engine.forkSession(a.id);
    await w.turn(fork);
    await a.compact();
    await fork.compact();
    // Both were compacted: their views begin alike, and go on differently.
    expect(await w.turn(a)).toEqual(RESTORED);
    expect(await w.turn(fork)).toEqual(RESTORED);
    expect(await w.turn(a)).toEqual(RESTORED);
    // A fork of what was there before the compaction, and one of what is there now.
    const old = await w.engine.forkSession(a.id, {
      point: { position: "beforeTurn", turnId: second },
    });
    expect(await w.turn(old)).toEqual(RESTORED);
    expect(await w.turn(a)).toEqual(RESTORED);
    expect(await w.turn(await w.engine.forkSession(a.id))).toEqual(AS_IT_WAS);
  });
});

describe("a compaction", () => {
  it("is the conversation's own request, and what comes after it is another conversation", async () => {
    const w = await start({
      engine: { compactor: fakeCompactor({ useModel: true }) },
      script: replies(5),
    });
    const a = await w.engine.createSession({ cwd: w.h.project });
    await w.turn(a);
    w.store.did.length = 0;
    await a.compact();
    expect(w.store.did).toEqual(AS_IT_WAS);
    expect(await w.turn(a)).toEqual(RESTORED);
    expect(await w.turn(a)).toEqual(AS_IT_WAS);
    // Opened again, it is still the one after the compaction.
    await a.close();
    expect(await w.turn(await w.engine.resumeSession(a.id))).toEqual(AS_IT_WAS);
    expect(w.reads.all).toHaveLength(1);
  });

  it("that fails changes nothing", async () => {
    const w = await start({
      engine: { compactor: fakeCompactor({ fail: true }) },
      script: replies(2),
    });
    const a = await w.engine.createSession({ cwd: w.h.project });
    await w.turn(a);
    expect(await a.compact()).toMatchObject({ outcome: "failed" });
    expect(await w.turn(a)).toEqual(AS_IT_WAS);
  });

  it("that only shortens one large result leaves it the same one", async () => {
    const w = await start({
      files: { ...FILES, "big.txt": `${"word ".repeat(30)}\n`.repeat(300) },
      mock: { contextWindow: 16_000 },
      engine: { compactor: fakeCompactor({ trim: true }) },
      script: [toolCall("Read", { file_path: "big.txt" }), ...replies(2)],
    });
    const a = await w.engine.createSession({ cwd: w.h.project });
    // Shortened before the turn's second request.
    expect(await w.turn(a)).toEqual([...FIRST, ...AS_IT_WAS]);
    expect(await w.turn(a)).toEqual(AS_IT_WAS);
    expect(w.h.ofType(a.id, "compaction.finished")).toHaveLength(1);
  });

  it("of the end of a conversation leaves it the same one, unless nothing of it is left", async () => {
    const w = await start({ script: replies(6) });
    for (const [prompt, after] of [
      [1, AS_IT_WAS],
      [0, RESTORED],
    ] as const) {
      const a = await w.engine.createSession({ cwd: w.h.project });
      await w.turn(a, "First");
      await w.turn(a, "Second");
      const { checkpoints } = await a.checkpoints();
      await a.summarizeFrom(checkpoints[prompt]?.id as string, null);
      await a.waitForIdle();
      expect(await w.turn(a, "Third")).toEqual(after);
    }
  });
});

describe("a subagent", () => {
  const agents = { subagents: true, assembler: createPromptAssembler() };
  const mock = { contextWindow: 200_000 };
  const task = (type: string) =>
    toolCall("Agent", {
      description: "Look",
      prompt: "TASK",
      subagent_type: type,
      run_in_background: false,
    });

  it("has a start and a conversation of its own; its parent has its start back after it", async () => {
    const w = await start({
      mock,
      engine: agents,
      script: [task("general-purpose"), text("Looked."), text("Done.")],
    });
    const a = await w.engine.createSession({ cwd: w.h.project });
    expect(await w.turn(a)).toEqual([...FIRST, ...FIRST, ...RESTORED]);
  });

  it("that is a fork shares its parent's, as that is by then", async () => {
    const forks = [task("fork"), text("Forked."), text("Done.")];
    const w = await start({ mock, engine: agents, script: [...forks, ...forks] });
    const a = await w.engine.createSession({ cwd: w.h.project });
    expect(await w.turn(a)).toEqual([...FIRST, ...AS_IT_WAS, ...AS_IT_WAS]);
    await a.compact();
    expect(await w.turn(a)).toEqual([...RESTORED, ...AS_IT_WAS, ...AS_IT_WAS]);
  });
});

describe("a new session opened while the slot holds a conversation", () => {
  beforeEach(() => {
    vi.stubEnv("DAWG_EARLY_START", undefined);
  });

  /** The early read of a session made now has been to the store, and is over. */
  async function openedBeside(w: Awaited<ReturnType<typeof start>>, cwd: string) {
    const asked = w.store.asked.length;
    const session = await w.engine.createSession({ cwd });
    await vi.waitFor(() => expect(w.store.outcomes).toHaveLength(asked + 1), { timeout: 10_000 });
    expect(w.store.asked.at(-1)).toMatchObject({ early: true });
    expect(w.store.outcomes.at(-1)).toBe("none");
    return session;
  }

  it("leaves an idle conversation there, whether its own start has a file or not", async () => {
    const w = await start({ script: replies(4) });
    const a = await w.engine.createSession({ cwd: w.h.project });
    // Its start was read early, or as it was sent: once in any case.
    await w.turn(a);
    w.store.did.length = 0;
    const b = await openedBeside(w, w.h.project);
    const c = await openedBeside(w, w.other);
    expect(w.store.did).toEqual([]);
    expect([b, c].map((s) => w.h.names(s.id))).toEqual([[], []]);
    expect(await w.turn(a)).toEqual(AS_IT_WAS);
    // Their first turns do what a first turn does.
    expect(await w.turn(b)).toEqual(RESTORED);
    expect(await w.turn(c)).toEqual(FIRST);
  });

  it("leaves one alone that is in mid-turn, between two requests", async () => {
    const w = await start({
      script: [
        toolCall("Write", { file_path: "a.txt", content: "a" }),
        text("Written."),
        text("Hello."),
      ],
    });
    const a = await w.engine.createSession({ cwd: w.h.project });
    const turn = a.run(ask("Write it"));
    // The slot is free while the person decides.
    const asked = await w.h.waitFor((e) => e.event === "permission.requested");
    w.store.did.length = 0;
    const c = await openedBeside(w, w.other);
    expect(w.store.did).toEqual([]);
    const { requestId } = asked.payload.request as PermissionRequest;
    a.respondPermission(requestId, { behavior: "allow", scope: "once" });
    expect(await turn).toMatchObject({ finalText: "Written." });
    expect(w.store.did).toEqual(AS_IT_WAS);
    expect(await w.turn(c)).toEqual(FIRST);
  });
});
