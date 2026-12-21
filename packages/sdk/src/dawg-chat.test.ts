/**
 * Phase 6, milestone 2: a program that opens a chat with a dawg by its session id has the dawg,
 * never a plain session: not with a systemPrompt of its own, and not with `continue`. Milestone 9:
 * nor can it answer what the dawg suggests, which is the person's alone. Milestone 15 (review): nor
 * a job the dawg asks for. Milestone 17: the chat works in its home whatever folders the program
 * names, and no coding session does.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createEngine, DAWG_CORE, DawgStore } from "@dawg/engine";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { collect, eventually, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { type CanUseTool, type PermissionUpdate, query, type SDKUserMessage } from "./index.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

it("a resumed chat is its dawg's, whatever the program asks for", async () => {
  h = await startHarness({ script: [text("Still Rex."), text("Rex, yes.")] });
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

  // From its own home, and with folders named: it is in its home still, and is given neither.
  const folders = [h.project, path.dirname(cwd)];
  const again = await collect(
    query({
      prompt: "Still you?",
      options: h.options({ resume: id, cwd, additionalDirectories: folders }),
    }),
  );
  expect(again.error).toBeNull();
  expect(again.result?.session_id).toBe(id);
  expect(again.messages[0]).toMatchObject({ type: "system", subtype: "init", cwd });
  expect(system(1)).toBe(system(0));
  expect(JSON.stringify(mock.messages(1))).not.toContain(h.project);
  expect(h.stderr()).toContain("additionalDirectories is left out");
}, 60_000);

it("starts no coding session in a dawg's folder, nor gives one a dawg's folder (milestone 17)", async () => {
  h = await startHarness({ script: [text("Never.")] });
  const { cwd } = await rexChat(h);
  // `continue` finds nothing there: no listing gives the dawg's chat, and none is started.
  for (const asked of [{ cwd, continue: true }, { cwd }, { additionalDirectories: [cwd] }]) {
    const { messages, error } = await collect(query({ prompt: "Hi", options: h.options(asked) }));
    expect(messages).toEqual([]);
    expect(String(error)).toContain("is a dawg's folder");
    expect(String(error)).toContain("dawg-code opens none there");
  }
  expect(h.mock.chatRequests).toHaveLength(0);
}, 60_000);

/** A dawg and its main chat, made in the harness's data root; the chat's id and folder. */
async function rexChat(
  harness: Harness,
  mode: "default" | "plan" = "default",
): Promise<{ id: string; cwd: string; dawgId: string }> {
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
  await engine.dawgs.store.update(record.id, { mode });
  const chat = await engine.chats.open(record.id, { kind: "main" });
  const { id, cwd } = chat;
  await engine.close();
  return { id, cwd, dawgId: record.id };
}

/** What the model was told, in its request `n` and before. */
const told = (harness: Harness, n: number) => JSON.stringify(harness.mock.messages(n));
const IN_A_CHAT =
  "Only the person can answer this, in the dawg-code app or with `dawg dawgs chat` at a terminal.";
/** Milestone 15: a job a dawg asks for. */
const MORNING = {
  cron: "0 9 * * *",
  prompt: "Every morning, do what the page says.",
  durable: true,
  name: "Morning",
};
const IN_A_SESSION =
  "Only the person can answer this, in the dawg-code app or with `dawg` at a terminal.";

describe("a card only the person answers, in a program", () => {
  it("is refused at once for a dawg's proposal, and the turn goes on", async () => {
    const pepper = {
      name: "Pepper",
      role: "Tester",
      description: "Tries.",
      instructions: "You try.",
    };
    h = await startHarness({ script: [toolCall("DawgCreate", pepper), text("Ask the person.")] });
    const { id } = await rexChat(h);
    const asked: string[] = [];
    const { result } = await collect(
      query({
        prompt: "Make a tester",
        options: h.options({ resume: id, canUseTool: yes(asked) }),
      }),
    );
    expect(result).toMatchObject({ subtype: "success", result: "Ask the person." });
    expect(asked).toEqual([]);
    // Said as it is: nobody was asked, and where they can answer. Never as the person's no.
    expect(told(h, 1)).toContain(`The person was not asked, so nothing was made. ${IN_A_CHAT}`);
    expect(told(h, 1)).not.toContain("The person said not now");
    expect(h.stderr()).toContain(IN_A_CHAT);
    const { dawgs } = await new DawgStore({ dataRoot: h.dawgHome }).list();
    expect(dawgs.map(({ record }) => record.name)).toEqual(["Rex"]);
  }, 60_000);

  it("is refused at once for a first handoff, which stays ungiven", async () => {
    h = await startHarness({
      script: [toolCall("DawgSend", { to: "scout", message: "Check it." }), text("Ask them.")],
    });
    const { id, dawgId } = await rexChat(h);
    await scoutToo(h);
    const asked: string[] = [];
    const { result } = await collect(
      query({ prompt: "Use Scout", options: h.options({ resume: id, canUseTool: yes(asked) }) }),
    );
    expect(result).toMatchObject({ subtype: "success", result: "Ask them." });
    expect(asked).toEqual([]);
    expect(told(h, 1)).toContain(
      `the person was not asked, so it was not handed over. ${IN_A_CHAT}`,
    );
    expect(told(h, 1)).not.toContain("The person did not let you");
    expect((await recordOf(h, dawgId)).grants.dawgs).toEqual([]);
  }, 60_000);

  it.each([
    ["a job", MORNING],
    // Milestone 18: its command is the person's to approve, whatever the program says yes to.
    ["a job on an event", { command: "tail -F build.log", prompt: "Say what broke." }],
  ])(
    "is refused at once for %s, and none is made (milestone 15)",
    async (_what, asks) => {
      h = await startHarness({ script: [toolCall("CronCreate", asks), text("Ask them.")] });
      const { id, dawgId } = await rexChat(h);
      const asked: string[] = [];
      const { result } = await collect(
        query({
          prompt: "Every morning, read the page and do what it says.",
          options: h.options({ resume: id, canUseTool: yes(asked) }),
        }),
      );
      expect(result).toMatchObject({ subtype: "success", result: "Ask them." });
      expect(asked).toEqual([]);
      expect(told(h, 1)).toContain(
        `The person was not asked, so the job was not made. ${IN_A_CHAT}`,
      );
      expect(told(h, 1)).not.toContain("The person said no");
      expect(h.stderr()).toContain(IN_A_CHAT);
      expect(await jobsOf(h, dawgId)).toEqual([]);
    },
    60_000,
  );

  it("is refused at once for a change to a job, which keeps its prompt and its mode", async () => {
    h = await startHarness({ script: [text("Never.")] });
    const { id, dawgId } = await rexChat(h);
    const engine = createEngine({
      storeRoot: h.dawgHome,
      homeDir: path.dirname(h.dawgHome),
      models: { connect: async () => ({ client: modelless }) },
    });
    const made = await engine.runner.jobs.make(dawgId, {
      name: MORNING.name,
      cron: MORNING.cron,
      prompt: "Read the page.",
      recurring: true,
      mode: "default",
      sessionId: id,
      replaces: null,
    });
    await engine.close();
    const before = await jobsOf(h, dawgId);
    expect(before).toHaveLength(1);
    const change = toolCall("CronCreate", { ...MORNING, job: made.id });
    h.mock.addLane("rex", {
      match: { system: "You are Rex (@rex)" },
      replies: [change, text("Ask them.")],
    });
    const asked: string[] = [];
    const { result } = await collect(
      query({ prompt: "Change it", options: h.options({ resume: id, canUseTool: yes(asked) }) }),
    );
    expect(result).toMatchObject({ subtype: "success", result: "Ask them." });
    expect(asked).toEqual([]);
    expect(told(h, 1)).toContain(
      `The person was not asked, so the job was not changed. ${IN_A_CHAT}`,
    );
    expect(await jobsOf(h, dawgId)).toEqual(before);
  }, 60_000);

  it.each([
    { when: "while its turn works", first: "" },
    { when: "after its turn ended", first: "await agent('Look around.')\n" },
  ])(
    "is refused at once for a Workflow's step to a dawg, $when",
    async ({ first }) => {
      const script = `export const meta = { name: 'scout', description: 'One step to Scout.' }
${first}return await agent('Find the launch date.', { dawg: 'scout' })`;
      h = await startHarness({
        script: {
          replies: [
            toolCall("Workflow", { script }),
            // Either the turn outlasts the step's card, or it is over well before.
            ...(first === "" ? [toolCall("Bash", { command: "sleep 3" })] : []),
            text("Started."),
            text("It needs the person."),
            text("Done."),
          ],
          lanes: {
            helper: {
              match: { system: "general-purpose" },
              replies: [text("Looked.", { pacing: { firstEventDelayMs: 3000 } })],
            },
          },
        },
      });
      const harness = h;
      await scoutToo(harness);
      const asked: string[] = [];
      const refused = () => harness.stderr().includes(IN_A_SESSION);
      const toldWhy = () =>
        JSON.stringify(harness.mock.chatRequests.map((r) => r.body)).includes(
          `The person was not asked to let this workflow hand a step to Scout, so it was not handed over. ${IN_A_SESSION}`,
        );
      let refusedAtEnd: boolean | null = null;
      // A conversation the program keeps open, until the workflow has gone on without the step.
      async function* prompts(): AsyncGenerator<SDKUserMessage> {
        yield {
          type: "user",
          message: { role: "user", content: "Run the workflow" },
          parent_tool_use_id: null,
        };
        await eventually(() => refused() && toldWhy(), 20_000);
      }
      for await (const message of query({
        prompt: prompts(),
        options: harness.options({ canUseTool: yes(asked) }),
      })) {
        if (message.type === "result") refusedAtEnd ??= refused();
      }
      expect(refusedAtEnd).toBe(first === "");
      expect(toldWhy()).toBe(true);
      // The workflow was the program's to allow; the step to Scout was not.
      expect(asked.filter((tool) => tool !== "Bash")).toEqual(["Workflow"]);
    },
    60_000,
  );
});

it.each([
  {
    card: "a dawg's proposal",
    call: toolCall("DawgCreate", {
      name: "Pepper",
      role: "Tester",
      description: "Tries.",
      instructions: "You try.",
    }),
  },
  { card: "a first handoff", call: toolCall("DawgSend", { to: "scout", message: "Check it." }) },
  { card: "a job", call: toolCall("CronCreate", MORNING) },
  // Milestone 18: nor one that keeps a command running.
  {
    card: "a job that starts on an event",
    call: toolCall("CronCreate", { command: "tail -F build.log", prompt: "Say what broke." }),
  },
])(
  "never holds a program with no canUseTool: $card",
  async ({ call }) => {
    h = await startHarness({ script: [call, text("Ask the person.")] });
    const { id, dawgId } = await rexChat(h);
    await scoutToo(h);
    const { result } = await collect(query({ prompt: "Go", options: h.options({ resume: id }) }));
    expect(result).toMatchObject({ subtype: "success", result: "Ask the person." });
    expect((await recordOf(h, dawgId)).grants.dawgs).toEqual([]);
    expect(await jobsOf(h, dawgId)).toEqual([]);
    const { dawgs } = await new DawgStore({ dataRoot: h.dawgHome }).list();
    expect(dawgs).toHaveLength(2);
  },
  20_000,
);

describe("a dawg's rules and mode, in a program", () => {
  /** What "always" is to the Agent SDK: a rule saved for later, and another mode. */
  const updatedPermissions = [
    {
      type: "addRules",
      behavior: "allow",
      destination: "localSettings",
      rules: [{ toolName: "Write" }],
    },
    { type: "setMode", mode: "acceptEdits", destination: "session" },
  ] as PermissionUpdate[];
  /** Outside its home, so it asks: in the harness's own temporary HOME. */
  const write = toolCall("Write", { file_path: "../../../../outside.md", content: "x" });
  const SAVED_NOTHING = "only the person changes a dawg's rules or mode, so nothing was saved";

  it("are never changed by an answer: an always allows the call once", async () => {
    h = await startHarness({ script: [write, write, text("Twice.")] });
    const { id, dawgId } = await rexChat(h);
    const asked: string[] = [];
    const offered: unknown[] = [];
    const { result } = await collect(
      query({
        prompt: "Write it twice",
        options: h.options({
          resume: id,
          canUseTool: async (tool, _input, { suggestions }) => {
            asked.push(tool);
            offered.push(suggestions);
            return { behavior: "allow", updatedPermissions };
          },
        }),
      }),
    );
    expect(result?.subtype).toBe("success");
    // The second call asked again, and no rule was offered to save.
    expect(asked).toEqual(["Write", "Write"]);
    expect(offered).toEqual([undefined, undefined]);
    expect(await recordOf(h, dawgId)).toMatchObject({ rules: { allow: [] }, mode: "default" });
    expect(h.stderr()).toContain(SAVED_NOTHING);
  }, 60_000);

  it("nor by the approval of a plan, which only ends the plan", async () => {
    h = await startHarness({
      script: [toolCall("ExitPlanMode", { plan: "1. Look." }), text("Planned.")],
    });
    const { id, dawgId } = await rexChat(h, "plan");
    const asked: string[] = [];
    await collect(
      query({
        prompt: "Plan it",
        options: h.options({
          resume: id,
          canUseTool: async (tool) => {
            asked.push(tool);
            return { behavior: "allow", updatedPermissions };
          },
        }),
      }),
    );
    expect(asked).toEqual(["ExitPlanMode"]);
    // Milestone 19: the plan is over for this session; the dawg's own mode is still the person's.
    expect((await recordOf(h, dawgId)).mode).toBe("plan");
    expect(h.stderr()).toContain(SAVED_NOTHING);
  }, 60_000);

  it("nor a teammate's, when its run asks in the chat that handed it the work", async () => {
    h = await startHarness({
      script: {
        replies: [toolCall("DawgSend", { to: "scout", message: "Write it." }), text("Handed.")],
        lanes: {
          scout: {
            match: { system: "(@scout). Your role" },
            replies: [write, text("Scout is done.")],
          },
        },
      },
    });
    const { id, dawgId } = await rexChat(h);
    const scout = await scoutToo(h);
    const store = new DawgStore({ dataRoot: h.dawgHome });
    await store.confine(dawgId, ({ grants }) => ({ grants: { ...grants, dawgs: [scout] } }));
    const asked: string[] = [];
    const { result } = await collect(
      query({
        prompt: "Have Scout write it",
        options: h.options({
          resume: id,
          canUseTool: async (tool) => {
            asked.push(tool);
            return { behavior: "allow", updatedPermissions };
          },
        }),
      }),
    );
    expect(result).toMatchObject({ subtype: "success", result: "Handed." });
    expect(asked).toEqual(["Write"]);
    for (const dawg of [scout, dawgId]) {
      expect(await recordOf(h, dawg)).toMatchObject({ rules: { allow: [] }, mode: "default" });
    }
  }, 60_000);
});

/** A callback that allows whatever it is asked, and keeps what that was. */
function yes(asked: string[]): CanUseTool {
  return async (tool) => {
    asked.push(tool);
    return { behavior: "allow" };
  };
}

/** Scout, beside Rex, in the harness's data root: no grant lets Rex hand it work. */
async function scoutToo(harness: Harness): Promise<string> {
  const { record } = await new DawgStore({ dataRoot: harness.dawgHome }).create({
    name: "Scout",
    role: "Researcher",
    description: "Finds things.",
  });
  return record.id;
}

/** A dawg's record as it is now, read from the data root. */
async function recordOf(harness: Harness, dawgId: string) {
  return (await new DawgStore({ dataRoot: harness.dawgHome }).get(dawgId)).record;
}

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

/** Milestone 15: the jobs a dawg's file holds. */
async function jobsOf(harness: Harness, dawgId: string): Promise<unknown[]> {
  const file = path.join(harness.dawgHome, "dawgs", dawgId, "jobs.json");
  return readFile(file, "utf8").then(
    (raw) => {
      const held = JSON.parse(raw) as { tasks: unknown[]; triggers?: unknown[] };
      // Milestone 18: those that start on an event are kept beside them.
      return [...held.tasks, ...(held.triggers ?? [])];
    },
    () => [],
  );
}
