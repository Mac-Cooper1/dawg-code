import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { reasoning, text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { collect, engineProcesses, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { createSdkMcpServer, query } from "./index.ts";
import type { Options, SDKAssistantMessage, SDKSystemMessage, SDKUserMessage } from "./types.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

describe("a one-prompt query", () => {
  it("yields the init message, the reply and a result, then stops its engine", async () => {
    h = await startHarness({
      script: [
        text("Hello from the model.", {
          usage: { promptTokens: 120, completionTokens: 7, cachedTokens: 20 },
        }),
      ],
    });
    const { messages, error, result } = await collect(
      query({ prompt: "Say hello", options: h.options() }),
    );
    expect(error).toBeNull();
    expect(messages.map((m) => m.type)).toEqual(["system", "assistant", "result"]);
    const init = messages[0] as SDKSystemMessage;
    expect(init).toMatchObject({
      subtype: "init",
      apiKeySource: "none",
      cwd: h.project,
      permissionMode: "default",
      plugins: [],
    });
    expect(init.tools).toContain("Read");
    expect(init.tools).toContain("Bash");
    expect(init.slash_commands).toContain("compact");
    expect(init.session_id).toMatch(/.+/);

    const reply = messages[1] as SDKAssistantMessage;
    expect(reply.session_id).toBe(init.session_id);
    expect(reply.parent_tool_use_id).toBeNull();
    expect(reply.message.content).toEqual([{ type: "text", text: "Hello from the model." }]);
    expect(reply.message.stop_reason).toBe("end_turn");
    expect(reply.message.usage).toEqual({
      input_tokens: 100,
      output_tokens: 7,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 0,
    });

    expect(result).toMatchObject({
      type: "result",
      subtype: "success",
      result: "Hello from the model.",
      is_error: false,
      num_turns: 1,
      session_id: init.session_id,
      total_cost_usd: 0,
      stop_reason: "end_turn",
      permission_denials: [],
      usage: {
        input_tokens: 100,
        output_tokens: 7,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 0,
      },
    });
    expect(result?.duration_ms).toBeGreaterThan(0);
    expect(result?.duration_api_ms).toBe(result?.duration_ms);
    expect(Object.keys(result?.modelUsage ?? {})).toHaveLength(1);
    expect(await engineProcesses()).toEqual([]);
  });

  it("yields each tool call and its result between the replies", async () => {
    h = await startHarness({
      script: [
        toolCall("Read", { file_path: "notes.txt" }, { text: "Reading." }),
        text("It says hi."),
      ],
    });
    await writeFile(path.join(h.project, "notes.txt"), "hi\n");
    const { messages, result } = await collect(
      query({ prompt: "Read notes.txt", options: h.options() }),
    );
    expect(messages.map((m) => m.type)).toEqual([
      "system",
      "assistant",
      "assistant",
      "user",
      "assistant",
      "result",
    ]);
    const said = messages[1] as SDKAssistantMessage;
    const call = messages[2] as SDKAssistantMessage;
    expect(said.message.content).toEqual([{ type: "text", text: "Reading." }]);
    expect(said.message.stop_reason).toBe("tool_use");
    expect(call.message.id).toBe(said.message.id);
    const use = call.message.content[0];
    expect(use).toMatchObject({
      type: "tool_use",
      name: "Read",
      input: { file_path: "notes.txt" },
    });
    const back = messages[3] as SDKUserMessage;
    const content = back.message.content as {
      type: string;
      tool_use_id: string;
      is_error: boolean;
      content: { text: string }[];
    }[];
    expect(content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: (use as { id: string }).id,
      is_error: false,
    });
    expect(content[0]?.content.map((c) => c.text).join("")).toContain("hi");
    expect(result).toMatchObject({ subtype: "success", result: "It says hi.", num_turns: 2 });
  });
});

describe("options", () => {
  it("maxTurns ends the turn with error_max_turns, and a one-prompt query then throws", async () => {
    h = await startHarness({
      script: [toolCall("Read", { file_path: "a.txt" }), toolCall("Read", { file_path: "a.txt" })],
    });
    await writeFile(path.join(h.project, "a.txt"), "a\n");
    const { error, result } = await collect(
      query({ prompt: "Read a.txt twice", options: h.options({ maxTurns: 1 }) }),
    );
    expect(result).toMatchObject({ subtype: "error_max_turns", is_error: true, num_turns: 1 });
    expect(result && "errors" in result ? result.errors[0] : "").toContain("maxTurns");
    expect(error).toBeInstanceOf(Error);
  });

  it("systemPrompt replaces dawg's instructions, or appends to them", async () => {
    h = await startHarness({ script: [text("one"), text("two")] });
    await collect(
      query({ prompt: "Hi", options: h.options({ systemPrompt: "You are a pirate." }) }),
    );
    const replaced = h.mock.messages(0)[0] as { role: string; content: string };
    expect(replaced.role).toBe("system");
    expect(replaced.content).toContain("You are a pirate.");
    expect(replaced.content).not.toContain("You are dawg-code");

    await collect(
      query({
        prompt: "Hi",
        options: h.options({
          systemPrompt: { type: "preset", preset: "dawg", append: "Answer in French." },
        }),
      }),
    );
    const appended = h.mock.messages(1)[0] as { role: string; content: string };
    expect(appended.content).toContain("You are dawg-code");
    expect(appended.content.trimEnd().endsWith("Answer in French.")).toBe(true);
  });

  it("systemPrompt wins over an agent the project's settings name", async () => {
    h = await startHarness({ script: [text("one"), text("two")] });
    await mkdir(path.join(h.project, ".dawg", "agents"), { recursive: true });
    await writeFile(
      path.join(h.project, ".dawg", "settings.json"),
      JSON.stringify({ agent: "helper" }),
    );
    await writeFile(
      path.join(h.project, ".dawg", "agents", "helper.md"),
      "---\nname: helper\ndescription: The project's helper\n---\nYou are the PROJECT HELPER.\n",
    );
    await collect(
      query({ prompt: "Hi", options: h.options({ systemPrompt: "You are a careful reviewer." }) }),
    );
    const replaced = (h.mock.messages(0)[0] as { content: string }).content;
    expect(replaced).toContain("You are a careful reviewer.");
    expect(replaced).not.toContain("PROJECT HELPER");
    await collect(
      query({
        prompt: "Hi",
        options: h.options({ systemPrompt: { type: "preset", preset: "dawg", append: "RULE" } }),
      }),
    );
    const appended = (h.mock.messages(1)[0] as { content: string }).content;
    expect(appended.trimEnd().endsWith("RULE")).toBe(true);
    expect(appended).not.toContain("PROJECT HELPER");
  });

  it("runs in cwd, and a missing folder fails before anything starts", async () => {
    h = await startHarness({
      script: [toolCall("Bash", { command: "pwd > where.txt" }), text("done")],
    });
    const sub = path.join(h.project, "sub");
    await import("node:fs/promises").then((fs) => fs.mkdir(sub));
    const { result, messages } = await collect(
      query({
        prompt: "pwd",
        options: h.options({ cwd: sub, allowedTools: ["Bash"], permissionMode: "acceptEdits" }),
      }),
    );
    expect(result?.subtype).toBe("success");
    expect((messages[0] as SDKSystemMessage).cwd).toBe(sub);
    expect((await readFile(path.join(sub, "where.txt"), "utf8")).trim()).toMatch(/sub$/);

    const missing = await collect(
      query({ prompt: "Hi", options: h.options({ cwd: path.join(h.root, "nope") }) }),
    );
    expect(String(missing.error)).toContain("not a folder");
  });

  it("refuses settingSources naming fewer than all sources, and bypass without its switch", () => {
    expect(() => query({ prompt: "Hi", options: { settingSources: [] } })).toThrow(
      /settingSources/,
    );
    expect(() => query({ prompt: "Hi", options: { settingSources: ["user"] } })).toThrow(
      /settingSources/,
    );
    expect(() =>
      query({ prompt: "Hi", options: { settingSources: ["user", "project", "local"] } }).close(),
    ).not.toThrow();
    expect(() => query({ prompt: "Hi", options: { permissionMode: "bypassPermissions" } })).toThrow(
      /allowDangerouslySkipPermissions/,
    );
    expect(() => query({ prompt: " ", options: {} })).toThrow(/empty/);
    expect(() => query({ prompt: "Hi", options: { maxTurns: 0 } })).toThrow(/maxTurns/);
  });

  it("refuses an agent in bypassPermissions mode without the switch", () => {
    const agents: Options["agents"] = {
      helper: { description: "Helps.", prompt: "You help.", permissionMode: "bypassPermissions" },
    };
    expect(() => query({ prompt: "Hi", options: { agents } })).toThrow(
      /agent helper .*allowDangerouslySkipPermissions/,
    );
    expect(() =>
      query({ prompt: "Hi", options: { agents, allowDangerouslySkipPermissions: true } }).close(),
    ).not.toThrow();
  });

  it("refuses MCP servers whose tools would share names", () => {
    const server = () => createSdkMcpServer({ name: "s" });
    expect(() =>
      query({ prompt: "Hi", options: { mcpServers: { "a.b": server(), a_b: server() } } }),
    ).toThrow(/"a\.b" and "a_b" would both name their tools mcp__a_b__\*/);
  });

  it("refuses options whose absence could let through what they stop, and reports the rest", async () => {
    const refused = ["sandbox", "managedSettings", "toolAliases", "permissionPrompts"];
    // Round 8: refused with why.
    refused.push("plugins", "fallbackModel", "sessionStore");
    for (const key of refused) {
      expect(() => query({ prompt: "Hi", options: { [key]: {} } as Options })).toThrow(
        new RegExp(`option ${key}`),
      );
    }
    expect(() => query({ prompt: "Hi", options: { fallbackModel: "other" } as Options })).toThrow(
      /cannot switch to another model when a request fails yet/,
    );
    // Round 8: taken now, and checked.
    expect(() => query({ prompt: "Hi", options: { tools: {} } as Options })).toThrow(
      /tools is a list of tool names/,
    );
    expect(() => query({ prompt: "Hi", options: { skills: {} } as Options })).toThrow(
      /skills is "all" or a list/,
    );
    // Sessions are always saved: asking for that is fine, turning it off is refused.
    expect(() => query({ prompt: "Hi", options: { persistSession: false } as Options })).toThrow(
      /option persistSession/,
    );
    expect(() =>
      query({ prompt: "Hi", options: { persistSession: true } as Options }).close(),
    ).not.toThrow();
    h = await startHarness({ script: [text("Hi.")] });
    const { result } = await collect(
      query({ prompt: "Hi", options: h.options({ agentProgressSummaries: true } as Options) }),
    );
    expect(result?.subtype).toBe("success");
    expect(h.stderr()).toContain("dawg does not support the option agentProgressSummaries");
  });
});

describe("what else a query can yield", () => {
  it("includePartialMessages: stream events as the model writes, before the whole reply", async () => {
    h = await startHarness({ script: [reasoning("Thinking it over.", "The answer is 4.")] });
    const { messages } = await collect(
      query({ prompt: "2+2?", options: h.options({ includePartialMessages: true }) }),
    );
    const events = messages
      .filter((m) => m.type === "stream_event")
      .map((m) => (m as { event: { type: string } }).event.type);
    expect(events[0]).toBe("message_start");
    expect(events).toContain("content_block_delta");
    expect(events.slice(-3)).toEqual(["content_block_stop", "message_delta", "message_stop"]);
    const deltas = messages.flatMap((m) =>
      m.type === "stream_event" && m.event.type === "content_block_delta" ? [m.event.delta] : [],
    );
    expect(deltas.map((d) => ("text" in d ? d.text : "")).join("")).toBe("The answer is 4.");
    expect(deltas.map((d) => ("thinking" in d ? d.thinking : "")).join("")).toBe(
      "Thinking it over.",
    );
    const types = messages.map((m) => m.type);
    expect(types.lastIndexOf("stream_event")).toBeLessThan(types.indexOf("assistant"));
    const reply = messages.find((m) => m.type === "assistant") as SDKAssistantMessage;
    expect(reply.message.content).toEqual([
      { type: "thinking", thinking: "Thinking it over.", signature: "" },
      { type: "text", text: "The answer is 4." },
    ]);
  });

  it("dawg.includeEvents: the engine's own events as dawg_event messages", async () => {
    h = await startHarness({ script: [text("Hi.")] });
    const { messages } = await collect(
      query({ prompt: "Hi", options: h.options({ dawg: { includeEvents: true } }) }),
    );
    const names = messages.flatMap((m) => (m.type === "dawg_event" ? [m.event.event] : []));
    expect(names).toContain("turn.started");
    expect(names).toContain("message.finished");
    expect(names).toContain("turn.finished");
  });

  it("a compaction yields a compact_boundary message", async () => {
    h = await startHarness({
      script: [text("First answer."), text("A summary of it all.")],
      mock: { contextWindow: 65_536 },
    });
    async function* input() {
      yield {
        type: "user" as const,
        message: { role: "user" as const, content: "Hello" },
        parent_tool_use_id: null,
      };
      yield {
        type: "user" as const,
        message: { role: "user" as const, content: "/compact" },
        parent_tool_use_id: null,
      };
    }
    const { messages, error } = await collect(query({ prompt: input(), options: h.options() }));
    expect(error).toBeNull();
    const boundary = messages.find((m) => m.type === "system" && m.subtype === "compact_boundary");
    expect(boundary).toMatchObject({ compact_metadata: { trigger: "manual" } });
    expect(messages.filter((m) => m.type === "result")).toHaveLength(2);
  });

  it("answers supportedCommands, mcpServerStatus and setModel while it runs", async () => {
    h = await startHarness({ script: [text("Hi.")] });
    const q = query({ prompt: "Hi", options: h.options() });
    const commands = await q.supportedCommands();
    expect(commands.find((c) => c.name === "compact")).toMatchObject({
      description: expect.any(String),
      argumentHint: expect.any(String),
    });
    // Only what a prompt can run: not the commands for the person at the keyboard.
    expect(commands.map((c) => c.name)).toContain("clear");
    expect(commands.map((c) => c.name)).not.toContain("mode");
    expect(commands.map((c) => c.name)).not.toContain("export");
    expect(await q.mcpServerStatus()).toEqual([]);
    // A turn is running: the change waits for the next one.
    await q.setModel("mock-model");
    const { result } = await collect(q);
    expect(result?.subtype).toBe("success");
    await expect(q.setPermissionMode("plan")).rejects.toThrow(/ended/);
  });
});
