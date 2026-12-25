/**
 * Prompt sets (../prompt/sets.ts) in a whole engine with the real prompt assembler: what a session
 * opened with each set sends and does, how the set is chosen, and that it holds while the session
 * is open. The folder has something for every part a set can leave out: a skill, a memory, an
 * agent, a language server and a client with a preview.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import { SessionSnapshotSchema } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandRegistry } from "../commands/index.ts";
import { type ChatHarness, MAIN, say, startChats, startOf } from "../dawgs/__fixtures__/chats.ts";
import { languageServerId } from "../lsp/trust.ts";
import { memoryDirectory } from "../memory/index.ts";
import { createModelClient } from "../model/index.ts";
import { sessionCommandRegistry } from "../skills/commands.ts";
import type { CodeTrust } from "../trust/index.ts";
import { fakeProfile } from "./__fixtures__/fakes.ts";
import type { SessionRuntime } from "./session.ts";
import type { EngineOptions } from "./types.ts";

let h: ChatHarness;
beforeEach(() => {
  // Whatever the machine running the tests has set.
  vi.stubEnv("DAWG_PROMPT_SET", undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  expect(h.problems).toEqual([]);
  await h.close();
});

const LEAN_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "TaskStop",
  "TodoWrite",
  "AskUserQuestion",
  "ExitPlanMode",
];

const KNOWN = {
  name: "fake-ls",
  label: "fake-ls",
  args: ["--fake"],
  extensions: { ".fake": "fakelang" },
  markers: ["fake.toml"],
  install: "it is a test",
};
/** The language server is approved; everything else of the project's is not. */
const trust: CodeTrust = {
  approval: async () => null,
  decide: async () => true,
  allows: async () => false,
  allowsDefinition: async (_source, id) =>
    id === languageServerId(KNOWN.name, process.execPath, KNOWN.args),
};

/** Models named "small…" have a lean profile, all others a full one. */
async function start(
  options: {
    script?: ScriptReply[];
    engine?: Partial<EngineOptions>;
    files?: Record<string, string>;
  } = {},
): Promise<ChatHarness> {
  h = await startChats(options.script ?? [], {
    files: {
      "fake.toml": "",
      "CLAUDE.md": "Use tabs.\n",
      ".dawg/skills/tidy/SKILL.md": "---\ndescription: Tidy the code\n---\nTidy it well.\n",
      ".dawg/skills/scout/SKILL.md":
        "---\ndescription: Look around\ncontext: fork\n---\nScout it all.\n",
      "sub/.dawg/skills/nested/SKILL.md": "---\ndescription: Nested\n---\nNested.\n",
      "sub/a.txt": "a\n",
      ...options.files,
    },
    engine: {
      trust,
      lsp: { known: [KNOWN], find: async () => process.execPath },
      profile: (endpoint) => ({
        ...fakeProfile,
        promptSet: endpoint.model.startsWith("small") ? "lean" : "full",
      }),
      models: {
        connect: async (model) => ({
          client: createModelClient({ ...h.mock.endpoint, model: model ?? "big" }),
        }),
      },
      ...options.engine,
    },
  });
  const memory = await memoryDirectory(h.storeRoot, h.project);
  await mkdir(memory, { recursive: true });
  await writeFile(path.join(memory, "MEMORY.md"), "- Fridays are off limits\n");
  return h;
}

const open = (model?: string, engine = h.engine): Promise<SessionRuntime> =>
  engine.createSession({
    cwd: h.project,
    capabilities: { preview: true, permissionPrompts: false },
    ...(model === undefined ? {} : { model }),
  });
const names = (session: SessionRuntime) => session.prefix.tools.map((tool) => tool.name);
const setOf = (session: SessionRuntime) => session.snapshot().promptSet;
const notices = (session: SessionRuntime) =>
  h
    .ofType(session.id, "error")
    .map((event) => (event.payload.error as { message: string }).message)
    .filter((message) => message.includes("DAWG_PROMPT_SET"));

/** Runs a slash command, one of the session's skills included. */
const command = (session: SessionRuntime, name: string, args = "") =>
  sessionCommandRegistry(createCommandRegistry(), session.skills).run(name, {
    args,
    session,
    engine: h.engine,
    homeDir: h.home,
    settingsFlags: undefined,
    capabilities: {},
    describeEndpoint: () => null,
  });
const outputOf = async (session: SessionRuntime, name: string, args = "") => {
  const result = await command(session, name, args);
  return result.kind === "output" ? result.text : "";
};

describe("a session with the full set", () => {
  it("starts with everything, and says nothing of sets", async () => {
    await start();
    const session = await open();
    expect(setOf(session)).toBe("full");
    for (const name of ["EnterPlanMode", "WebFetch", "Monitor", "LSP", "PreviewSnapshot"]) {
      expect(names(session)).toContain(name);
    }
    expect(names(session).slice(-4)).toEqual(["Skill", "Agent", "SendMessage", "Workflow"]);
    const system = session.prefix.system.content;
    for (const part of ["# Memory", "Fridays are off limits", "Tidy the code", "Use tabs."]) {
      expect(system).toContain(part);
    }
    expect(await outputOf(session, "status")).not.toContain("Prompt set");
    expect(await outputOf(session, "context")).not.toContain("Prompt set");
  });
});

describe("a session with the lean set", () => {
  it("starts with ten tools, without memory, skills, preview, LSP or agents", async () => {
    await start({ script: [text("Hi.")] });
    const session = await open("small");
    expect(names(session)).toEqual(LEAN_TOOLS);
    const system = session.prefix.system.content;
    expect(system).toContain("Use tabs.");
    for (const part of ["# Memory", "Fridays", "Tidy the code", "EnterPlanMode"]) {
      expect(system).not.toContain(part);
    }
    expect(session.memory).toBeNull();
    // What is sent is that, and nothing joins it later.
    await session.run(say("hello"));
    expect(h.bodies()[0]?.tools.map((tool) => tool.function.name)).toEqual(LEAN_TOOLS);
    expect(names(session)).toEqual(LEAN_TOOLS);

    const snapshot = SessionSnapshotSchema.parse(session.snapshot());
    expect(snapshot.promptSet).toBe("lean");
    const full = (await open()).snapshot().contextPrefix;
    const total = (p = full) => (p ? p.systemPrompt + p.instructions + p.tools : 0);
    expect(total(snapshot.contextPrefix)).toBeLessThan(total() / 1.8);
  });

  it("does not take up a language server approved later", async () => {
    let approved = false;
    await start({ engine: { trust: { ...trust, allowsDefinition: async () => approved } } });
    const lean = await open("small");
    const full = await open();
    expect(names(full)).not.toContain("LSP");
    approved = true;
    await h.engine.lsp?.refresh(h.project);
    expect(names(full)).toContain("LSP");
    expect(names(lean)).toEqual(LEAN_TOOLS);
  });

  it("answers a call to a tool it leaves out as one to a tool there never was", async () => {
    await start({
      script: [
        toolCall("WebFetch", { url: "https://example.com", prompt: "x" }),
        toolCall("Frobnicate", { url: "https://example.com", prompt: "x" }),
        text("Ok."),
      ],
    });
    const session = await open("small");
    await session.run(say("go"));
    const answers = (h.bodies()[2]?.messages ?? [])
      .filter((message) => message.role === "tool")
      .map((message) => String(message.content));
    expect(answers).toHaveLength(2);
    expect(answers[0]).toContain('There is no tool named "WebFetch"');
    expect(answers[0]?.replace("WebFetch", "Frobnicate")).toBe(answers[1]);
  });

  it("tells the model of no skills found on the way", async () => {
    const script = () => [toolCall("Read", { file_path: "sub/a.txt" }), text("Done.")];
    await start({ script: [...script(), ...script()] });
    await (await open("small")).run(say("read it"));
    await (await open()).run(say("read it"));
    expect(JSON.stringify(h.bodies()[1]?.messages)).not.toContain("More skills apply");
    expect(JSON.stringify(h.bodies()[3]?.messages)).toContain("More skills apply");
  });

  it("keeps the person's own commands: a skill by name, one that would fork included", async () => {
    await start({ script: [] });
    const lean = await open("small");
    const sent = async (session: SessionRuntime, name: string) => {
      const result = await command(session, name, "now");
      return result.kind === "prompt" ? JSON.stringify(result.prompt.content) : "";
    };
    expect(await sent(lean, "tidy")).toContain("Tidy it well.");
    // No Agent tool to hand it to: the session's own model does it.
    expect(await sent(lean, "scout")).toContain("Scout it all.");
    expect(await sent(lean, "scout")).not.toContain("Agent tool");
    expect(await sent(await open(), "scout")).toContain("Agent tool");
  });

  it("says so in /status, /context, /memory, /loop and /effort ultracode", async () => {
    await start({ script: [] });
    const session = await open("small");
    const line = "Prompt set: lean (fewer instructions and tools, for a small model)";
    expect(await outputOf(session, "status")).toContain(line);
    expect(await outputOf(session, "context")).toContain(line);
    const memory = await outputOf(session, "memory");
    expect(memory).toContain("Memory is left out of this session");
    expect(memory).toContain("CLAUDE.md");
    await expect(command(session, "loop", "check the deploy")).rejects.toThrow("Give an interval");
    expect(await command(session, "loop", "10m check the deploy")).toMatchObject({
      kind: "prompt",
    });
    expect(await outputOf(session, "effort", "ultracode")).toContain("Ultracode is not available");
  });

  it("points a scheduled skill at its file, having no Skill tool to load it with", async () => {
    await start({ script: [text("First."), text("Again.")] });
    const session = await open("small");
    const loop = await command(session, "loop", "10m /tidy");
    if (loop.kind !== "prompt") throw new Error("no prompt");
    await session.run(loop.prompt);
    h.advanceClock(21 * 60_000);
    await vi.waitFor(() => expect(h.bodies()).toHaveLength(2), { timeout: 10_000 });
    const messages = JSON.stringify(h.bodies()[1]?.messages);
    expect(messages).toContain("tidy/SKILL.md with Read and follow it");
    expect(messages).not.toContain("Skill tool");
    await session.waitForIdle();
  });

  it("stays lean through a compaction and /reload-plugins", async () => {
    await start({ script: [text("Hi."), text("A summary."), text("Hi.")] });
    const session = await open("small");
    await session.run(say("hello"));
    const before = JSON.stringify(session.prefix);
    await session.compact();
    expect(JSON.stringify(session.prefix)).toBe(before);
    await session.reloadPlugins();
    expect(JSON.stringify(session.prefix)).toBe(before);
  });

  it("keeps structured output, and gives an agent it runs as the set first", async () => {
    await start({
      files: {
        ".dawg/agents/narrow.md":
          "---\nname: narrow\ndescription: Narrow\ntools: Read, WebFetch, Agent\n---\nBe narrow.\n",
      },
    });
    const structured = await h.engine.createSession({
      cwd: h.project,
      model: "small",
      outputFormat: { type: "json_schema", schema: { type: "object", properties: {} } },
    });
    expect(names(structured)).toEqual([...LEAN_TOOLS, "StructuredOutput"]);
    const agent = await h.engine.createSession({ cwd: h.project, model: "small", agent: "narrow" });
    expect(names(agent)).toEqual(["Read"]);
    expect(agent.prefix.system.content).toContain("Be narrow.");
  });
});

describe("choosing the set", () => {
  it("goes by the engine's option before the environment and the model", async () => {
    vi.stubEnv("DAWG_PROMPT_SET", "full");
    await start({ engine: { promptSet: "lean" } });
    expect(setOf(await open("big"))).toBe("lean");
  });

  it("goes by DAWG_PROMPT_SET in the environment, then in the settings, before the model", async () => {
    await start({
      files: { ".dawg/settings.json": JSON.stringify({ env: { DAWG_PROMPT_SET: "full" } }) },
    });
    expect(setOf(await open("small"))).toBe("full");
    vi.stubEnv("DAWG_PROMPT_SET", "lean");
    expect(setOf(await open("big"))).toBe("lean");
    vi.stubEnv("DAWG_PROMPT_SET", "auto");
    const session = await open("small");
    expect(setOf(session)).toBe("lean");
    expect(notices(session)).toEqual([]);
  });

  it("ignores a value it does not know, and says so once", async () => {
    vi.stubEnv("DAWG_PROMPT_SET", "tiny");
    await start();
    const session = await open("small");
    expect(setOf(session)).toBe("lean");
    expect(notices(session)).toEqual([
      'DAWG_PROMPT_SET was ignored: it is set to "tiny", not to one of full, lean, auto.',
    ]);
  });

  it("keeps the set through a model switch, and chooses again when the session is resumed", async () => {
    await start({ script: [text("One."), text("Two."), text("Three.")] });
    const session = await open("big");
    await session.run(say("one"));
    await session.setModel("small");
    await session.run(say("two"));
    expect(setOf(session)).toBe("full");
    expect(startOf(h.bodies()[1])).toBe(startOf(h.bodies()[0]));

    await h.engine.close();
    const again = await h.newEngine().resumeSession(session.id);
    expect(setOf(again)).toBe("lean");
    await again.run(say("three"));
    expect(h.bodies()[2]?.tools.map((tool) => tool.function.name)).toEqual(LEAN_TOOLS);
  });
});

describe("sessions without a set", () => {
  it("a dawg's chat starts the same whatever is chosen", async () => {
    await start({ script: [text("Hi."), text("Hi.")] });
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("hello"));
    expect(chat.snapshot().promptSet).toBeUndefined();
    const usual = names(chat);
    expect(usual).toContain("Agent");
    await h.engine.close();

    vi.stubEnv("DAWG_PROMPT_SET", "lean");
    const engine = h.newEngine({ promptSet: "lean" });
    const other = await engine.chats.open(await h.make({ name: "Scout" }, engine), MAIN);
    expect(other.snapshot().promptSet).toBeUndefined();
    expect(names(other)).toEqual(usual);
    expect(other.prefix.system.content).toContain("memory");
  });

  it("a subagent and a fork have what they always had", async () => {
    await start({
      script: [
        toolCall("Agent", {
          description: "Look",
          prompt: "TASK",
          subagent_type: "general-purpose",
          run_in_background: false,
        }),
        text("Looked."),
        toolCall("Agent", {
          description: "Fork",
          prompt: "TASK",
          subagent_type: "fork",
          run_in_background: false,
        }),
        text("Forked."),
        text("Done."),
      ],
    });
    const session = await open("big");
    // From here on, a session that had a set of its own would be lean.
    vi.stubEnv("DAWG_PROMPT_SET", "lean");
    await session.run(say("go"));
    const [parent, child, , fork] = h.bodies();
    expect(startOf(fork)).toBe(startOf(parent));
    const childTools = child?.tools.map((tool) => tool.function.name) ?? [];
    for (const name of ["WebFetch", "NotebookEdit", "PreviewSnapshot", "Skill"]) {
      expect(childTools).toContain(name);
    }
  });
});
