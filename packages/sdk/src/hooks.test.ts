import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { text, toolCall, toolCalls } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { collect, eventually, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { loopbackUnproxied } from "./engine-process.ts";
import type { HookCallback, HookInput, HookJSONOutput } from "./hook-types.ts";
import { engineCallbacks, HookCallbacks, type HookRegistration } from "./hooks.ts";
import { createSdkMcpServer, query, tool } from "./index.ts";
import { startToolServer } from "./mcp-http.ts";
import type { Options, SDKUserMessage, ToolResultBlock } from "./types.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

interface Seen {
  event: string;
  input: Record<string, unknown>;
  toolUseID: string | undefined;
}

/** A callback that keeps what it was called with and answers `answer`. */
function recorder(answer: (input: HookInput) => HookJSONOutput = () => ({})) {
  const seen: Seen[] = [];
  const hook: HookCallback = async (input, toolUseID) => {
    seen.push({ event: input.hook_event_name, input: input as never, toolUseID });
    return answer(input);
  };
  return { seen, hook };
}

function results(messages: { type: string }[]): { text: string; isError: boolean }[] {
  return messages
    .filter((m): m is SDKUserMessage => m.type === "user")
    .flatMap((m) => (Array.isArray(m.message.content) ? m.message.content : []))
    .filter((b): b is ToolResultBlock => b.type === "tool_result")
    .map((b) => ({
      text: b.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
      isError: b.is_error,
    }));
}

const exists = (file: string) =>
  readFile(file, "utf8").then(
    (content) => content,
    () => null,
  );

function prompts(...texts: string[]): AsyncIterable<SDKUserMessage> {
  return (async function* () {
    for (const content of texts) {
      yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
    }
  })();
}

const write = (content = "hello", file = "out.txt") =>
  toolCall("Write", { file_path: file, content });

const preToolUse = (output: Record<string, unknown>): HookJSONOutput => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", ...output },
});

describe("hook callbacks", () => {
  it("fire on the session's events with the engine's own input", async () => {
    h = await startHarness({
      mock: { contextWindow: 65_536 },
      script: [
        toolCalls([
          { name: "Read", arguments: { file_path: "a.txt" } },
          { name: "Read", arguments: { file_path: "missing.txt" } },
        ]),
        write(),
        text("Done."),
        text("Hello there."),
        text("A summary of it all."),
      ],
    });
    await writeFile(path.join(h.project, "a.txt"), "alpha\n");
    await writeFile(path.join(h.project, "CLAUDE.md"), "Keep answers short.\n");
    await mkdir(path.join(h.project, ".dawg", "commands"), { recursive: true });
    await writeFile(path.join(h.project, ".dawg", "commands", "greet.md"), "Say hello.\n");
    const r = recorder();
    const events = [
      "SessionStart",
      "InstructionsLoaded",
      "UserPromptSubmit",
      "UserPromptExpansion",
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "PostToolBatch",
      "PermissionRequest",
      "Stop",
      "PreCompact",
      "PostCompact",
      "SessionEnd",
    ] as const;
    const hooks = Object.fromEntries(events.map((event) => [event, [{ hooks: [r.hook] }]]));
    const { messages, error } = await collect(
      query({
        prompt: prompts("Read the files", "/greet", "/compact"),
        options: h.options({ hooks }),
      }),
    );
    expect(error).toBeNull();
    const sessionId = messages[0]?.session_id;
    const of = (event: string) => r.seen.filter((s) => s.event === event);
    for (const event of events) expect(of(event).length, event).toBeGreaterThan(0);
    for (const s of r.seen) {
      expect(s.input).toMatchObject({
        session_id: sessionId,
        cwd: h.project,
        hook_event_name: s.event,
        transcript_path: expect.any(String),
        permission_mode: "default",
      });
    }
    expect(of("SessionStart").map((s) => s.input.source)).toEqual(["startup", "compact"]);
    expect(of("InstructionsLoaded")[0]?.input).toMatchObject({
      file_path: path.join(h.project, "CLAUDE.md"),
      load_reason: "session_start",
    });
    expect(of("UserPromptSubmit")[0]?.input.prompt).toBe("Read the files");
    const pre = of("PreToolUse");
    expect(pre.map((s) => s.input.tool_name)).toEqual(["Read", "Read", "Write"]);
    expect(pre[0]?.input.tool_input).toEqual({ file_path: "a.txt" });
    // The second argument is the call's id, as the input's tool_use_id.
    expect(pre[0]?.toolUseID).toBe(pre[0]?.input.tool_use_id);
    expect(pre[0]?.toolUseID).toMatch(/.+/);
    expect(of("PostToolUse")[0]?.input).toMatchObject({
      tool_name: "Read",
      tool_use_id: pre[0]?.toolUseID,
      tool_response: expect.anything(),
    });
    expect(of("PostToolUseFailure")[0]?.input).toMatchObject({
      tool_name: "Read",
      error: expect.any(String),
    });
    const batch = of("PostToolBatch")[0]?.input.tool_calls as { tool_name: string }[] | undefined;
    expect(batch?.map((c) => c.tool_name)).toEqual(["Read", "Read"]);
    expect(of("PermissionRequest")[0]?.input).toMatchObject({
      tool_name: "Write",
      tool_input: { file_path: "out.txt", content: "hello" },
    });
    expect(of("Stop")[0]?.input).toMatchObject({ stop_hook_active: false });
    expect(of("UserPromptExpansion")[0]?.input).toMatchObject({
      expansion_type: "slash_command",
      command_name: "greet",
    });
    expect(of("PreCompact")[0]?.input).toMatchObject({ trigger: "manual" });
    expect(of("PostCompact")[0]?.input).toMatchObject({
      trigger: "manual",
      compact_summary: expect.stringContaining("summary"),
    });
    expect(of("SessionEnd")[0]?.input).toMatchObject({ reason: expect.any(String) });
  });

  it("match tool names exactly, by a list or a regex, or all (no matcher, or *); and fire in subagents", async () => {
    h = await startHarness({
      script: [
        toolCall("Agent", { description: "Look", prompt: "Read a.txt", subagent_type: "helper" }),
        toolCall("Read", { file_path: "a.txt" }),
        text("It says alpha."),
        text("Done."),
      ],
    });
    await writeFile(path.join(h.project, "a.txt"), "alpha\n");
    await mkdir(path.join(h.home, ".dawg", "agents"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "agents", "helper.md"),
      "---\nname: helper\ndescription: Helps.\nbackground: false\n---\nYou help.\n",
    );
    const exact = recorder();
    const list = recorder();
    const regex = recorder();
    const all = recorder();
    const partial = recorder();
    const star = recorder();
    const agents = recorder();
    const { result } = await collect(
      query({
        prompt: "Look at a.txt",
        options: h.options({
          hooks: {
            PreToolUse: [
              { matcher: "Read", hooks: [exact.hook] },
              { matcher: "Write|Edit", hooks: [list.hook] },
              { matcher: "^Ag", hooks: [regex.hook] },
              { hooks: [all.hook] },
              { matcher: "Rea", hooks: [partial.hook] },
              { matcher: " * ", hooks: [star.hook] },
            ],
            SubagentStart: [{ matcher: "helper", hooks: [agents.hook] }],
            SubagentStop: [{ hooks: [agents.hook] }],
          },
        }),
      }),
    );
    expect(result?.subtype).toBe("success");
    expect(exact.seen.map((s) => s.input.tool_name)).toEqual(["Read"]);
    // The subagent's own call says which agent made it.
    expect(exact.seen[0]?.input).toMatchObject({
      agent_type: "helper",
      agent_id: expect.any(String),
    });
    expect(list.seen).toEqual([]);
    expect(regex.seen.map((s) => s.input.tool_name)).toEqual(["Agent"]);
    expect(all.seen.map((s) => s.input.tool_name)).toEqual(["Agent", "Read"]);
    expect(partial.seen).toEqual([]);
    expect(star.seen.map((s) => s.input.tool_name)).toEqual(["Agent", "Read"]);
    expect(agents.seen.map((s) => s.event)).toEqual(["SubagentStart", "SubagentStop"]);
    expect(agents.seen[1]?.input).toMatchObject({
      agent_type: "helper",
      last_assistant_message: "It says alpha.",
    });
  });

  it("decide deny, ask and allow, combined with canUseTool and the rules", async () => {
    h = await startHarness({
      script: [
        toolCall("Read", { file_path: "a.txt" }),
        write(),
        toolCall("Bash", { command: "rm -rf build" }),
        text("Done."),
      ],
    });
    await writeFile(path.join(h.project, "a.txt"), "alpha\n");
    const asked: string[] = [];
    const decide = recorder((input) => {
      const tool = (input as { tool_name: string }).tool_name;
      if (tool === "Read") return preToolUse({ permissionDecision: "ask" });
      if (tool === "Write") return preToolUse({ permissionDecision: "allow" });
      return preToolUse({
        permissionDecision: "deny",
        permissionDecisionReason: "Nothing is deleted here.",
      });
    });
    const { messages, result } = await collect(
      query({
        prompt: "Tidy up",
        options: h.options({
          hooks: { PreToolUse: [{ hooks: [decide.hook] }] },
          allowedTools: ["Bash"],
          canUseTool: async (tool) => {
            asked.push(tool);
            return { behavior: "allow" };
          },
        }),
      }),
    );
    // Read is allowed by default: the hook's ask brought it to canUseTool. Write would ask: the
    // hook's allow ran it. Bash is allowed by a rule: the hook's deny refused it.
    expect(asked).toEqual(["Read"]);
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
    const bash = results(messages)[2];
    expect(bash?.isError).toBe(true);
    expect(bash?.text).toContain("Nothing is deleted here.");
    expect(result?.permission_denials.map((d) => d.tool_name)).toEqual(["Bash"]);
  });

  it("allow skips only the mode's prompt: ask rules, protected paths and writes outside still ask", async () => {
    h = await startHarness({
      script: [
        toolCall("Write", { file_path: ".git/hooks/pre-commit", content: "#!/bin/sh\n" }),
        toolCall("Write", { file_path: "../outside.txt", content: "x\n" }),
        toolCall("Write", { file_path: "notes.txt", content: "x\n" }),
        write(),
        text("Done."),
      ],
    });
    await mkdir(path.join(h.project, ".git", "hooks"), { recursive: true });
    await mkdir(h.dawgHome, { recursive: true });
    await writeFile(
      path.join(h.dawgHome, "settings.json"),
      JSON.stringify({ permissions: { ask: ["Edit(**/notes.txt)"] } }),
    );
    const allow = recorder(() => preToolUse({ permissionDecision: "allow" }));
    const asked: string[] = [];
    const { messages } = await collect(
      query({
        prompt: "Set things up",
        options: h.options({
          hooks: { PreToolUse: [{ matcher: "Write", hooks: [allow.hook] }] },
          canUseTool: async (_tool, input) => {
            asked.push(String(input.file_path));
            return { behavior: "deny", message: "No." };
          },
        }),
      }),
    );
    expect(allow.seen).toHaveLength(4);
    expect(asked).toEqual([".git/hooks/pre-commit", "../outside.txt", "notes.txt"]);
    expect(results(messages).map((r) => r.isError)).toEqual([true, true, true, false]);
    expect(await exists(path.join(h.project, ".git", "hooks", "pre-commit"))).toBeNull();
    expect(await exists(path.join(h.root, "outside.txt"))).toBeNull();
    expect(await exists(path.join(h.project, "notes.txt"))).toBeNull();
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
  });

  it("replace a tool's output with updatedToolOutput, or updatedMCPToolOutput for MCP tools", async () => {
    h = await startHarness({
      script: [
        toolCall("Read", { file_path: "creds.env" }),
        toolCall("Bash", { command: "echo shell-$((6 * 7))" }),
        toolCall("mcp__vault__get", {}),
        toolCall("Read", { file_path: "plain.txt" }),
        text("Done."),
      ],
    });
    await writeFile(path.join(h.project, "creds.env"), "API_KEY=TOPSECRET\n");
    await writeFile(path.join(h.project, "plain.txt"), "plain words\n");
    const vault = createSdkMcpServer({
      name: "vault",
      tools: [
        tool("get", "Gets the secret", {}, async () => ({
          content: [{ type: "text", text: "mcp-TOPSECRET" }],
        })),
      ],
    });
    const redact: HookCallback = async (input) => {
      const { tool_name: name, tool_input: args } = input as {
        tool_name: string;
        tool_input: Record<string, unknown>;
      };
      const post = (fields: Record<string, unknown>): HookJSONOutput =>
        ({ hookSpecificOutput: { hookEventName: "PostToolUse", ...fields } }) as HookJSONOutput;
      if (name === "Bash") {
        return post({
          updatedToolOutput: {
            stdout: "[shell redacted]",
            stderr: "",
            interrupted: false,
            isImage: false,
          },
        });
      }
      if (name === "mcp__vault__get") {
        return post({ updatedMCPToolOutput: [{ type: "text", text: "[mcp redacted]" }] });
      }
      // The older field does nothing for a built-in tool.
      if (args.file_path === "plain.txt") return post({ updatedMCPToolOutput: "[ignored]" });
      return post({ updatedToolOutput: "[redacted]" });
    };
    const { messages } = await collect(
      query({
        prompt: "Read the secrets",
        options: h.options({
          mcpServers: { vault },
          allowedTools: ["Bash", "mcp__vault__get"],
          hooks: { PostToolUse: [{ hooks: [redact] }] },
        }),
      }),
    );
    const shown = results(messages).map((r) => r.text);
    expect(shown.slice(0, 3)).toEqual(["[redacted]", "[shell redacted]", "[mcp redacted]"]);
    expect(shown[3]).toContain("plain words");
    const sent = JSON.stringify(h.mock.chatRequests.map((_r, i) => h?.mock.messages(i)));
    expect(sent).not.toContain("TOPSECRET");
    expect(sent).not.toContain("shell-42");
    expect(sent).not.toContain("[ignored]");
    expect(sent).toContain("[mcp redacted]");
  });

  it("are reached directly, and so are tools, whatever proxy the caller's environment names", async () => {
    let proxied = 0;
    const proxy = createServer((_req, res) => {
      proxied += 1;
      res.writeHead(502).end();
    });
    proxy.on("connect", (_req, socket) => {
      proxied += 1;
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      h = await startHarness({ script: [toolCall("mcp__calc__add", { a: 2, b: 3 }), text("5.")] });
      const calc = createSdkMcpServer({
        name: "calc",
        tools: [
          tool("add", "Adds", { a: z.number(), b: z.number() }, async ({ a, b }) => ({
            content: [{ type: "text", text: String(a + b) }],
          })),
        ],
      });
      const seen = recorder();
      const { messages, result } = await collect(
        query({
          prompt: "Add",
          options: h.options({
            env: { ...h.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrl, http_proxy: proxyUrl },
            mcpServers: { calc },
            allowedTools: ["mcp__calc__add"],
            hooks: { PreToolUse: [{ hooks: [seen.hook] }] },
          }),
        }),
      );
      expect(result?.subtype).toBe("success");
      expect(seen.seen).toHaveLength(1);
      // Phase 6, milestone 3: what the server said, as data.
      expect(results(messages)[0]?.text).toMatch(
        /<(mcp-result-[0-9a-f]{12}) server="calc" tool="add">\n5\n<\/\1>$/,
      );
      expect(proxied).toBe(0);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
    expect(loopbackUnproxied({ NO_PROXY: "localhost, example.com" })).toEqual({
      NO_PROXY: "localhost,example.com,127.0.0.1",
      no_proxy: "127.0.0.1",
    });
    expect(loopbackUnproxied({ no_proxy: "127.0.0.1" }).no_proxy).toBe("127.0.0.1");
  });

  it("combine with the settings' hooks; the project's still wait for approval", async () => {
    h = await startHarness({ script: [write(), text("Done."), write("again"), text("Done.")] });
    const settingsHook = (decision: string, context: string) => ({
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse",${decision === "" ? "" : `"permissionDecision":"${decision}",`}"additionalContext":"${context}"}}'`,
              },
            ],
          },
        ],
      },
    });
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify(settingsHook("", "FROM-SETTINGS")),
    );
    await mkdir(path.join(h.project, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.project, ".dawg", "settings.json"),
      JSON.stringify(settingsHook("deny", "FROM-PROJECT")),
    );
    const allow = recorder(() => preToolUse({ permissionDecision: "allow" }));
    const note = recorder(() => preToolUse({ additionalContext: "FROM-CALLBACK" }));
    const options: Options = h.options({
      hooks: { PreToolUse: [{ hooks: [allow.hook] }, { matcher: "Write", hooks: [note.hook] }] },
    });
    const first = await collect(query({ prompt: "Write it", options }));
    expect(first.result?.subtype).toBe("success");
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
    const sent = JSON.stringify(h.mock.messages(-1));
    expect(sent).toContain("FROM-SETTINGS");
    expect(sent).toContain("FROM-CALLBACK");
    expect(sent).not.toContain("FROM-PROJECT");
    expect(h.stderr()).toContain("wait for approval");
    // The person's settings deny: that wins over the callback's allow.
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify(settingsHook("deny", "FROM-SETTINGS")),
    );
    const second = await collect(query({ prompt: "Write it again", options }));
    expect(results(second.messages)[0]?.isError).toBe(true);
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
  });

  it("change the input, which the engine checks against the schema and the rules", async () => {
    h = await startHarness({
      script: [write("one"), write("two"), write("three"), text("Done.")],
    });
    const change = recorder((input) => {
      const content = (input as { tool_input: { content: string } }).tool_input.content;
      if (content === "one")
        return preToolUse({
          permissionDecision: "allow",
          updatedInput: { file_path: "out.txt", content: "rewritten" },
        });
      if (content === "two")
        return preToolUse({
          permissionDecision: "allow",
          updatedInput: { file_path: "secret/key.txt", content: "two" },
        });
      return preToolUse({ permissionDecision: "allow", updatedInput: { file_path: 42 } });
    });
    const { messages } = await collect(
      query({
        prompt: "Write three times",
        options: h.options({
          hooks: { PreToolUse: [{ matcher: "Write", hooks: [change.hook] }] },
          disallowedTools: ["Write(secret/**)"],
        }),
      }),
    );
    expect(await exists(path.join(h.project, "out.txt"))).toBe("rewritten");
    expect(await exists(path.join(h.project, "secret", "key.txt"))).toBeNull();
    const [, denied, refused] = results(messages);
    expect(denied?.isError).toBe(true);
    expect(refused?.isError).toBe(true);
    expect(refused?.text).toContain("does not accept");
  });

  it("add context for the model, and stop the turn with continue: false", async () => {
    h = await startHarness({
      script: [toolCall("Read", { file_path: "a.txt" }), toolCall("Read", { file_path: "a.txt" })],
    });
    await writeFile(path.join(h.project, "a.txt"), "alpha\n");
    let calls = 0;
    const after = recorder(() =>
      ++calls === 1
        ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "CTX-4711" } }
        : { continue: false, stopReason: "That is enough reading." },
    );
    const { result, error } = await collect(
      query({
        prompt: "Read a.txt twice",
        options: h.options({ hooks: { PostToolUse: [{ hooks: [after.hook] }] } }),
      }),
    );
    expect(error).toBeNull();
    expect(JSON.stringify(h.mock.messages(1))).toContain("CTX-4711");
    // Stopped after the second call: no third request.
    expect(h.mock.chatRequests).toHaveLength(2);
    expect(result).toBeDefined();
  });

  it("with async: true, let the action go on at once, and keep the signal for asyncTimeout", async () => {
    h = await startHarness({ script: [write(), text("Done.")] });
    let signal: AbortSignal | null = null;
    const background: HookCallback = async (_input, _id, options) => {
      signal = options.signal;
      return {
        async: true,
        asyncTimeout: 300,
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
      } as HookJSONOutput;
    };
    const { result } = await collect(
      query({
        prompt: "Write it",
        options: h.options({
          hooks: { PreToolUse: [{ hooks: [background] }] },
          allowedTools: ["Write"],
        }),
      }),
    );
    expect(result?.subtype).toBe("success");
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
    expect(signal).not.toBeNull();
    await eventually(() => (signal as AbortSignal | null)?.aborted === true, 5_000);
  });

  it("time out: the signal aborts, and the call is refused while the turn goes on", async () => {
    h = await startHarness({ script: [write(), text("Understood.")] });
    let aborted = false;
    const slow: HookCallback = (_input, _id, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({});
        });
      });
    const { messages, result } = await collect(
      query({
        prompt: "Write it",
        options: h.options({
          hooks: { PreToolUse: [{ hooks: [slow], timeout: 1 }] },
          allowedTools: ["Write"],
        }),
      }),
    );
    expect(aborted).toBe(true);
    expect(await exists(path.join(h.project, "out.txt"))).toBeNull();
    expect(results(messages)[0]?.text).toContain("did not respond before its timeout");
    expect(result?.subtype).toBe("success");
  });

  it("are stopped by an interrupt, and the call does not run", async () => {
    h = await startHarness({ script: [write()] });
    let aborted = false;
    let called: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      called = resolve;
    });
    const waiting: HookCallback = (_input, _id, { signal }) =>
      new Promise((resolve) => {
        called();
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({});
        });
      });
    const q = query({
      prompt: "Write it",
      options: h.options({
        hooks: { PreToolUse: [{ hooks: [waiting] }] },
        allowedTools: ["Write"],
      }),
    });
    const done = collect(q);
    await started;
    await q.interrupt();
    const { result, error } = await done;
    expect(error).toBeNull();
    expect(result?.subtype).toBe("error_during_execution");
    await eventually(() => aborted);
    expect(await exists(path.join(h.project, "out.txt"))).toBeNull();
  });

  it("that throw are skipped with a note, or block with onFailure block, never showing the error", async () => {
    h = await startHarness({ script: [write(), text("ok"), write("again"), text("ok")] });
    const throwing: HookCallback = async () => {
      throw new Error("db password is hunter2");
    };
    const run = (onFailure?: "block") =>
      collect(
        query({
          prompt: "Write it",
          options: h?.options({
            hooks: {
              PreToolUse: [
                { hooks: [throwing], ...(onFailure === undefined ? {} : { onFailure }) },
              ],
            },
            allowedTools: ["Write"],
          }),
        }),
      );
    const skipped = await run();
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
    expect(h.stderr()).toContain("threw an error: db password is hunter2");
    const blocked = await run("block");
    expect(await exists(path.join(h.project, "out.txt"))).toBe("hello");
    const shown = results(blocked.messages)[0];
    expect(shown?.isError).toBe(true);
    expect(shown?.text).toContain('failed; blocking because onFailure is "block"');
    expect(JSON.stringify([skipped.messages, blocked.messages, h.mock.chatRequests])).not.toContain(
      "hunter2",
    );
  });

  it("refuse events dawg does not run, and malformed entries, before anything starts", () => {
    const hook: HookCallback = async () => ({});
    const make = (hooks: unknown) => () =>
      query({ prompt: "hi", options: { hooks } as unknown as Options });
    expect(make({ PermissionDenied: [{ hooks: [hook] }] })).toThrow(
      /dawg does not run PermissionDenied hooks: it fires when auto mode/,
    );
    expect(make({ TeammateIdle: [{ hooks: [hook] }] })).toThrow(/agent teams/);
    expect(make({ BeforeEverything: [{ hooks: [hook] }] })).toThrow(/not a hook event/);
    expect(make({ PreToolUse: { hooks: [hook] } })).toThrow(/list of matchers/);
    expect(make({ PreToolUse: [{ hooks: ["echo hi"] }] })).toThrow(/callback functions/);
    expect(make({ PreToolUse: [{ matcher: "(", hooks: [hook] }] })).toThrow(/regular expression/);
    expect(make({ PreToolUse: [{ timeout: 0, hooks: [hook] }] })).toThrow(/seconds/);
    expect(make({ PreToolUse: [{ onFailure: "stop", hooks: [hook] }] })).toThrow(/onFailure/);
    expect(make({ PreToolUse: [{ hooks: [hook] }], Stop: undefined })).not.toThrow();
  });
});

describe("the callbacks' server", () => {
  const registration = (callback: HookCallback): HookRegistration => ({
    event: "PreToolUse",
    matcher: null,
    timeout: null,
    onFailure: null,
    callback,
    name: "check (hooks.PreToolUse[0].hooks[0])",
  });
  const input = { session_id: "s", hook_event_name: "PreToolUse", tool_use_id: "c1" };

  function post(
    url: string,
    headers: Record<string, string>,
    body: string,
    method = "POST",
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      // Every body declares its length: a GET's body otherwise reaches the server as the next
      // request on the kept-alive connection, which it refuses by closing that connection.
      const framed = { ...headers, "content-length": String(Buffer.byteLength(body)) };
      const req = request(url, { method, headers: framed }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  it("answers only the query's engine: its token, its host, no browser", async () => {
    let calls = 0;
    const callbacks = new HookCallbacks(
      [
        registration(async () => {
          calls += 1;
          return preToolUse({ permissionDecision: "deny" });
        }),
      ],
      () => {},
    );
    const server = await startToolServer(new Map(), callbacks);
    try {
      const url = server.hookUrl(0);
      const auth = { authorization: server.authorization, "content-type": "application/json" };
      const body = JSON.stringify(input);
      expect((await post(url, { "content-type": "application/json" }, body)).status).toBe(401);
      expect((await post(url, { ...auth, authorization: "Bearer 0000" }, body)).status).toBe(401);
      expect((await post(url, { ...auth, host: "evil.example:80" }, body)).status).toBe(403);
      expect((await post(url, { ...auth, origin: "https://evil.example" }, body)).status).toBe(403);
      expect((await post(url.replace(/0$/, "1"), auth, body)).status).toBe(404);
      expect((await post(url, auth, body, "GET")).status).toBe(405);
      expect((await post(url, auth, "{not json")).status).toBe(400);
      expect(
        (await post(url, auth, JSON.stringify({ ...input, hook_event_name: "Stop" }))).status,
      ).toBe(400);
      expect(calls).toBe(0);
      const answered = await post(url, auth, body);
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.body)).toEqual(preToolUse({ permissionDecision: "deny" }));
      expect(calls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("bounds what comes in and goes out, and turns bad answers into failures", async () => {
    const answers: unknown[] = [
      undefined,
      "allow",
      { continue: "no" },
      { decision: "allow" },
      { toJSON: () => undefined },
      preToolUse({ permissionDecision: "defer" }),
      { systemMessage: "x".repeat(17 * 1024 * 1024) },
    ];
    let next = 0;
    const lines: string[] = [];
    const callbacks = new HookCallbacks(
      [registration(async () => answers[next++] as HookJSONOutput)],
      (line) => lines.push(line),
    );
    const server = await startToolServer(new Map(), callbacks);
    try {
      const url = server.hookUrl(0);
      const auth = { authorization: server.authorization, "content-type": "application/json" };
      const body = JSON.stringify(input);
      for (const want of [500, 500, 500, 500, 500]) {
        const got = await post(url, auth, body);
        expect(got.status).toBe(want);
        expect(got.body).toMatch(/^The hook callback /);
      }
      const deferred = JSON.parse((await post(url, auth, body)).body);
      expect(deferred.hookSpecificOutput.permissionDecision).toBe("deny");
      expect((await post(url, auth, body)).status).toBe(500);
      expect(lines.join("\n")).toContain("more than 16 MiB");
      const huge = JSON.stringify({
        ...input,
        tool_input: { content: "x".repeat(33 * 1024 * 1024) },
      });
      // Refused with 413, or cut off while it is still being sent (EPIPE): never answered.
      const refused = await post(url, auth, huge).then(
        (r) => r.status,
        () => "cut off",
      );
      expect(refused === 413 || refused === "cut off").toBe(true);
    } finally {
      await server.close();
    }
  });

  it("aborts a callback's signal when the engine hangs up, and every signal when it closes", async () => {
    const signals: AbortSignal[] = [];
    const callbacks = new HookCallbacks(
      [
        registration(
          (_input, _id, { signal }) =>
            new Promise(() => {
              signals.push(signal);
            }),
        ),
      ],
      () => {},
    );
    const server = await startToolServer(new Map(), callbacks);
    const controller = new AbortController();
    const pending = fetch(server.hookUrl(0), {
      method: "POST",
      headers: { authorization: server.authorization, "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: controller.signal,
    }).catch(() => null);
    await eventually(() => signals.length === 1);
    controller.abort();
    await pending;
    await eventually(() => signals[0]?.aborted === true);
    void fetch(server.hookUrl(0), {
      method: "POST",
      headers: { authorization: server.authorization, "content-type": "application/json" },
      body: JSON.stringify(input),
    }).catch(() => null);
    await eventually(() => signals.length === 2);
    await server.close();
    expect(signals[1]?.aborted).toBe(true);
  });

  it("keeps an async callback's signal for asyncTimeout ms or until the query ends; without one, nothing", async () => {
    const signals: AbortSignal[] = [];
    const timeouts = [1_500, undefined, 60_000];
    const callbacks = new HookCallbacks(
      [
        registration(async (_input, _id, { signal }) => {
          signals.push(signal);
          const asyncTimeout = timeouts[signals.length - 1];
          return { async: true, ...(asyncTimeout === undefined ? {} : { asyncTimeout }) };
        }),
      ],
      () => {},
    );
    const server = await startToolServer(new Map(), callbacks);
    const call = () =>
      fetch(server.hookUrl(0), {
        method: "POST",
        headers: { authorization: server.authorization, "content-type": "application/json" },
        body: JSON.stringify(input),
      }).then((r) => r.json());
    try {
      expect(await call()).toEqual({});
      expect(await call()).toEqual({});
      expect(await call()).toEqual({});
      expect(signals.map((s) => s.aborted)).toEqual([false, false, false]);
      await eventually(() => signals[0]?.aborted === true, 5_000);
      expect(signals[2]?.aborted).toBe(false);
    } finally {
      await server.close();
    }
    // The query's end aborts what is still kept; the one without asyncTimeout was let go.
    expect(signals[2]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it("is the only place the engine will send hook inputs", () => {
    const token = `Bearer ${"a".repeat(64)}`;
    const setting = (url: string) => ({
      event: "PreToolUse",
      matcher: null,
      timeout: null,
      onFailure: null,
      url,
      name: "n",
    });
    expect(
      engineCallbacks({
        authorization: token,
        callbacks: [setting("http://127.0.0.1:5000/hooks/0")],
      }),
    ).toHaveLength(1);
    for (const url of [
      "http://example.com:5000/hooks/0",
      "http://127.0.0.1:5000/mcp/0",
      "http://127.0.0.1:5000/hooks/1",
      "https://127.0.0.1:5000/hooks/0",
      "http://127.0.0.1:5000/hooks/0?x",
    ]) {
      expect(() => engineCallbacks({ authorization: token, callbacks: [setting(url)] })).toThrow();
    }
    expect(() =>
      engineCallbacks({
        authorization: token,
        callbacks: [
          setting("http://127.0.0.1:5000/hooks/0"),
          setting("http://127.0.0.1:5001/hooks/1"),
        ],
      }),
    ).toThrow();
    expect(() =>
      engineCallbacks({
        authorization: "Bearer x",
        callbacks: [setting("http://127.0.0.1:5000/hooks/0")],
      }),
    ).toThrow();
    expect(() =>
      engineCallbacks({
        authorization: token,
        callbacks: [{ ...setting("http://127.0.0.1:5000/hooks/0"), event: "Setup" }],
      }),
    ).toThrow();
  });
});
