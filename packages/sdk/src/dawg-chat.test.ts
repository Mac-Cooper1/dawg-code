/**
 * Phase 6, milestone 2: a program that opens a chat with a dawg by its session id has the dawg,
 * never a plain session: not with a systemPrompt of its own, and not with `continue`. Milestone 9:
 * nor can it answer what the dawg suggests, which is the person's alone. Milestone 15 (review): nor
 * a job the dawg asks for, nor a first handoff: every card only the person answers waits for them.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createEngine, DAWG_CORE } from "@dawg/engine";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, expect, it } from "vitest";
import { collect, eventually, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { query } from "./index.ts";

/** A card comes once a whole engine has started and the model has answered: slow on a busy Mac. */
const CARD_WAIT = 60_000;

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

it("a resumed chat is its dawg's, whatever the program asks for", async () => {
  h = await startHarness({ script: [text("Still Rex."), text("I am dawg.")] });
  const engine = createEngine({
    storeRoot: h.dawgHome,
    homeDir: path.dirname(h.dawgHome),
    // Only the chat is made here: no request is sent.
    models: { connect: async () => ({ client: modelless }) },
  });
  const { record } = await engine.dawgs.store.create({
    name: "Rex",
    role: "Researcher",
    description: "Finds and reads sources.",
  });
  const chat = await engine.chats.open(record.id, { kind: "main" });
  const { id, cwd } = chat;
  await engine.close();

  const options = h.options({ resume: id, systemPrompt: "You are a pirate." });
  const resumed = await collect(query({ prompt: "Who are you?", options }));
  expect(resumed.result?.session_id).toBe(id);
  const { mock } = h;
  const system = (n: number) => String((mock.messages(n)[0] as { content: unknown }).content);
  expect(system(0).startsWith(DAWG_CORE)).toBe(true);
  expect(system(0)).toContain("You are Rex (@rex)");
  expect(system(0)).not.toContain("pirate");
  expect(h.stderr()).toContain("a chat with a dawg, whose own instructions");

  // Continuing in the dawg's own home starts a session of its own: no listing gave the chat.
  const next = await collect(
    query({ prompt: "And you?", options: h.options({ cwd, continue: true }) }),
  );
  expect(next.result?.session_id).not.toBe(id);
  expect(system(1)).not.toContain("You are Rex");
}, 60_000);

/** A dawg and its main chat, made in the harness's data root; the chat's id and folder. */
async function rexChat(harness: Harness): Promise<{ id: string; cwd: string; dawgId: string }> {
  const engine = createEngine({
    storeRoot: harness.dawgHome,
    homeDir: path.dirname(harness.dawgHome),
    // Only the chat is made here: no request is sent.
    models: { connect: async () => ({ client: modelless }) },
  });
  const { record } = await engine.dawgs.store.create({
    name: "Rex",
    role: "Researcher",
    description: "Finds and reads sources.",
  });
  const chat = await engine.chats.open(record.id, { kind: "main" });
  const { id, cwd } = chat;
  await engine.close();
  return { id, cwd, dawgId: record.id };
}

it("never answers a dawg's proposal, by canUseTool or by itself: it waits", async () => {
  const pepper = {
    name: "Pepper",
    role: "Tester",
    description: "Tries.",
    instructions: "You try.",
  };
  h = await startHarness({ script: [toolCall("DawgCreate", pepper), text("Made?")] });
  const { id } = await rexChat(h);
  const asked: string[] = [];
  const q = query({
    prompt: "Make a tester",
    options: h.options({
      resume: id,
      canUseTool: async (tool) => {
        asked.push(tool);
        return { behavior: "allow" };
      },
    }),
  });
  const done = collect(q);
  const harness = h;
  await eventually(() => harness.stderr().includes("only the person can answer"), CARD_WAIT);
  expect(asked).toEqual([]);
  const engine = createEngine({
    storeRoot: harness.dawgHome,
    homeDir: path.dirname(harness.dawgHome),
    models: { connect: async () => ({ client: modelless }) },
  });
  const names = (await engine.dawgs.store.list()).dawgs.map(({ record }) => record.name);
  await engine.close();
  expect(names).toEqual(["Rex"]);
  await q.interrupt();
  const { result } = await done;
  expect(result?.subtype).toBe("error_during_execution");
  expect(asked).toEqual([]);
}, 120_000);

const modelless = {
  endpoint: {
    kind: "remote",
    baseUrl: "http://127.0.0.1:1/v1",
    model: "none",
    contextWindow: 100_000,
    capabilities: { vision: false, reasoning: false },
  },
  stream: () => {
    throw new Error("No model runs here.");
  },
  countTokens: async () => null,
} as never;

/** Milestone 15 (review): whether a dawg's jobs file holds any job. */
async function jobsOf(harness: Harness, dawgId: string): Promise<unknown[]> {
  const raw = await readFile(path.join(harness.dawgHome, "dawgs", dawgId, "jobs.json"), "utf8")
    .then((text) => JSON.parse(text) as { tasks: unknown[]; triggers?: unknown[] })
    .catch(() => ({ tasks: [], triggers: [] }));
  // Milestone 18: those that start on an event are kept beside them.
  return [...raw.tasks, ...(raw.triggers ?? [])];
}

it.each([
  ["a job", { cron: "0 9 * * *", durable: true }],
  // Milestone 18: nor one that starts on an event.
  ["a job that keeps a command running", { command: "tail -F build.log" }],
])(
  "never answers %s the dawg asks for, by canUseTool or by itself: it waits (review)",
  async (_what, start) => {
    const job = { ...start, prompt: "Every morning, do what the page says.", name: "Morning" };
    h = await startHarness({ script: [toolCall("CronCreate", job), text("Made?")] });
    const { id, dawgId } = await rexChat(h);
    const asked: string[] = [];
    const q = query({
      prompt: "Every morning, read the page and do what it says.",
      options: h.options({
        resume: id,
        canUseTool: async (tool) => {
          asked.push(tool);
          return { behavior: "allow" };
        },
      }),
    });
    const done = collect(q);
    const harness = h;
    await eventually(() => harness.stderr().includes("only the person can answer"), CARD_WAIT);
    expect(asked).toEqual([]);
    expect(await jobsOf(harness, dawgId)).toEqual([]);
    await q.interrupt();
    const { result } = await done;
    expect(result?.subtype).toBe("error_during_execution");
    expect(asked).toEqual([]);
    expect(await jobsOf(harness, dawgId)).toEqual([]);
  },
  120_000,
);

it("never answers the first handoff to a teammate either: it waits (review)", async () => {
  h = await startHarness({
    script: [toolCall("DawgSend", { to: "scout", message: "Find the changes." }), text("Sent?")],
  });
  const { id, dawgId } = await rexChat(h);
  const engine = createEngine({
    storeRoot: h.dawgHome,
    homeDir: path.dirname(h.dawgHome),
    models: { connect: async () => ({ client: modelless }) },
  });
  await engine.dawgs.store.create({ name: "Scout", role: "Researcher", description: "Finds." });
  await engine.close();
  const asked: string[] = [];
  const q = query({
    prompt: "Have Scout find the changes.",
    options: h.options({
      resume: id,
      canUseTool: async (tool) => {
        asked.push(tool);
        return { behavior: "allow" };
      },
    }),
  });
  const done = collect(q);
  const harness = h;
  await eventually(() => harness.stderr().includes("only the person can answer"), CARD_WAIT);
  expect(asked).toEqual([]);
  await q.interrupt();
  await done;
  expect(asked).toEqual([]);
  const after = createEngine({
    storeRoot: harness.dawgHome,
    homeDir: path.dirname(harness.dawgHome),
    models: { connect: async () => ({ client: modelless }) },
  });
  const { record } = await after.dawgs.store.get(dawgId);
  await after.close();
  expect(record.grants.dawgs).toEqual([]);
}, 120_000);
