/**
 * Phase 6, milestone 2: a program that opens a chat with a dawg by its session id has the dawg,
 * never a plain session: not with a systemPrompt of its own, and not with `continue`. Milestone 9:
 * nor can it answer what the dawg suggests, which is the person's alone.
 */
import path from "node:path";
import { createEngine, DAWG_CORE } from "@dawg/engine";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, expect, it } from "vitest";
import { collect, eventually, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { query } from "./index.ts";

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
  await eventually(() => harness.stderr().includes("only the person can answer"));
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
}, 60_000);

/** Scout, beside Rex, in the harness's data root: no grant lets Rex hand it work. */
async function scoutToo(harness: Harness): Promise<string> {
  const engine = createEngine({
    storeRoot: harness.dawgHome,
    homeDir: path.dirname(harness.dawgHome),
    models: { connect: async () => ({ client: modelless }) },
  });
  const { record } = await engine.dawgs.store.create({
    name: "Scout",
    role: "Researcher",
    description: "Finds things.",
  });
  await engine.close();
  return record.id;
}

/** Rex's record as it is now, read from the data root. */
async function grantsOf(harness: Harness, dawgId: string) {
  const engine = createEngine({
    storeRoot: harness.dawgHome,
    homeDir: path.dirname(harness.dawgHome),
    models: { connect: async () => ({ client: modelless }) },
  });
  const { record } = await engine.dawgs.store.get(dawgId);
  await engine.close();
  return record.grants.dawgs;
}

it("never answers a first handoff's card, by canUseTool or by itself: it waits", async () => {
  h = await startHarness({
    script: [toolCall("DawgSend", { to: "scout", message: "Check the sources." }), text("Handed?")],
  });
  const { id, dawgId } = await rexChat(h);
  await scoutToo(h);
  const asked: string[] = [];
  const q = query({
    prompt: "Have Scout check the sources",
    options: h.options({
      resume: id,
      canUseTool: async (tool) => {
        asked.push(tool);
        return { behavior: "allow", updatedPermissions: [] };
      },
    }),
  });
  const done = collect(q);
  const harness = h;
  await eventually(() => harness.stderr().includes("only the person can answer"));
  expect(asked).toEqual([]);
  // Nobody gave Rex the grant: not once, not always.
  expect(await grantsOf(harness, dawgId)).toEqual([]);
  await q.interrupt();
  await done;
  expect(asked).toEqual([]);
  expect(await grantsOf(harness, dawgId)).toEqual([]);
}, 60_000);

it("never answers a coding session's card for a Workflow's step to a dawg", async () => {
  const script = `export const meta = { name: 'scout', description: 'One step to Scout.' }
return await agent('Find the launch date.', { dawg: 'scout' })`;
  h = await startHarness({
    script: [
      toolCall("Workflow", { script }),
      // The turn goes on a while, so the step's card is raised before it ends.
      toolCall("Bash", { command: "sleep 4" }),
      text("Waited."),
      text("Done."),
    ],
  });
  await rexChat(h);
  await scoutToo(h);
  const asked: string[] = [];
  const q = query({
    prompt: "Run the workflow",
    options: h.options({
      canUseTool: async (tool) => {
        asked.push(tool);
        return { behavior: "allow" };
      },
    }),
  });
  const done = collect(q);
  const harness = h;
  await eventually(() => harness.stderr().includes("only the person can answer"));
  await done;
  // The workflow was the program's to allow; the step to Scout was not.
  expect(asked).toEqual(["Workflow"]);
}, 60_000);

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
