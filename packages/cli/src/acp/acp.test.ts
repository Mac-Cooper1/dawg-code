/**
 * `dawg acp` end to end: the real command as a child process, driven by the ACP library's own
 * client-side connection over its standard input and output, against the scripted model.
 */
import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  type AnyMessage,
  type ClientCapabilities,
  type ClientConnection,
  type ContentBlock,
  client,
  type RequestPermissionRequest,
  type SessionNotification,
  type Stream,
} from "@agentclientprotocol/sdk";
import { type ScriptReply, stalled, text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Child, type Harness, startHarness, until } from "../__fixtures__/harness.ts";
import { HELP, parseArgs } from "../args.ts";
import { EXIT } from "../exit-codes.ts";

const execFileAsync = promisify(execFile);

let h: Harness | null = null;
const tails: number[] = [];
afterEach(async () => {
  await h?.close();
  h = null;
  for (const pid of tails.splice(0)) {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});

/** Sessions name themselves after their first turn; titles get a lane of their own. */
function withTitles(replies: ScriptReply[]) {
  return {
    replies,
    lanes: {
      title: { match: { hasTools: false }, replies: [text("A title"), text("A title")] },
    },
  };
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

/** The child's standard input and output as the library's `Stream`, one message per line. */
function childStream(child: Child): Stream {
  const stdin = child.process.stdin;
  const stdout = child.process.stdout;
  if (stdin === null || stdout === null) throw new Error("no pipes");
  let buffer = "";
  const readable = new ReadableStream<AnyMessage>({
    start(controller) {
      let open = true;
      stdout.on("data", (chunk: string) => {
        buffer += chunk;
        for (let i = buffer.indexOf("\n"); i !== -1; i = buffer.indexOf("\n")) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          // A line that is not JSON fails the purity check of each test, not the reader.
          if (line.trim() !== "" && open) {
            try {
              controller.enqueue(JSON.parse(line) as AnyMessage);
            } catch {}
          }
        }
      });
      stdout.on("close", () => {
        if (!open) return;
        open = false;
        controller.close();
      });
    },
  });
  const writable = new WritableStream<AnyMessage>({
    write: (message) =>
      new Promise<void>((resolve, reject) => {
        stdin.write(`${JSON.stringify(message)}\n`, (error) => (error ? reject(error) : resolve()));
      }),
    close: () => {
      stdin.end();
    },
  });
  return { readable, writable };
}

type Answer = (request: RequestPermissionRequest, requestId: unknown) => Promise<unknown> | unknown;

interface Editor {
  child: Child;
  connection: ClientConnection;
  agent: ClientConnection["agent"];
  updates: SessionNotification[];
  asked: RequestPermissionRequest[];
  /** How the next permission requests are answered. */
  answer: Answer;
  initialize(capabilities?: ClientCapabilities): Promise<void>;
  newSession(extra?: Record<string, unknown>): Promise<string>;
  /** Writes a raw line to dawg's standard input. */
  raw(line: string): void;
}

/** Starts `dawg acp` and connects to it as an editor. */
function editor(harness: Harness, args: string[] = []): Editor {
  const child = harness.spawn(["acp", "--endpoint", harness.mock.baseUrl, ...args]);
  const updates: SessionNotification[] = [];
  const asked: RequestPermissionRequest[] = [];
  const ed: Editor = {
    child,
    updates,
    asked,
    answer: () => ({ outcome: { outcome: "cancelled" } }),
    connection: null as unknown as ClientConnection,
    agent: null as unknown as ClientConnection["agent"],
    async initialize(capabilities = {}) {
      const init = await ed.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: capabilities,
      });
      expect(init.protocolVersion).toBe(1);
    },
    async newSession(extra = {}) {
      const created = await ed.agent.request("session/new", {
        cwd: harness.project,
        mcpServers: [],
        ...extra,
      });
      return created.sessionId;
    },
    raw(line) {
      child.process.stdin?.write(`${line}\n`);
    },
  };
  const app = client({ name: "test-editor" })
    .onRequest("session/request_permission", async ({ params, requestId }) => {
      asked.push(params);
      return (await ed.answer(params, requestId)) as never;
    })
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
    });
  ed.connection = app.connect(childStream(child));
  ed.agent = ed.connection.agent;
  return ed;
}

/** Every line dawg wrote to standard output is a JSON-RPC 2.0 message. */
function expectPureStdout(child: Child): void {
  const lines = child
    .stdout()
    .split("\n")
    .filter((l) => l !== "");
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(() => JSON.parse(line), line).not.toThrow();
    expect((JSON.parse(line) as { jsonrpc?: string }).jsonrpc).toBe("2.0");
  }
}

const ofKind = <K extends SessionNotification["update"]["sessionUpdate"]>(
  updates: readonly SessionNotification[],
  kind: K,
) =>
  updates
    .map((u) => u.update)
    .filter((u): u is Extract<SessionNotification["update"], { sessionUpdate: K }> => {
      return u.sessionUpdate === kind;
    });

const agentText = (updates: readonly SessionNotification[]) =>
  ofKind(updates, "agent_message_chunk")
    .map((u) => (u.content.type === "text" ? u.content.text : ""))
    .join("");

const allowOnce = () => ({ outcome: { outcome: "selected", optionId: "allow-once" } });

async function closeEditor(ed: Editor) {
  ed.child.process.stdin?.end();
  return ed.child.exited;
}

describe("dawg acp", () => {
  it("is a subcommand the help lists, and refuses what the editor sends itself", () => {
    expect(HELP).toContain("dawg acp [options]");
    const parsed = parseArgs(["acp", "--endpoint", "http://x/v1", "--verbose"]);
    expect(parsed.kind === "options" && parsed.options.command).toBe("acp");
    for (const args of [["-p", "hi"], ["hi"], ["--cwd", "/x"], ["--mcp-config", "{}"]]) {
      const refused = parseArgs(["acp", ...args]);
      expect(refused.kind === "error" && refused.message).toContain("dawg acp does not take");
    }
    const approve = parseArgs(["acp", "--approve-project-code", "--permission-mode", "plan"]);
    expect(approve.kind === "options" && approve.options.approveProjectCode).toBe(true);
  });

  it("answers version 1 to a version it does not speak, and advertises only what it does", async () => {
    h = await startHarness();
    const ed = editor(h);
    const init = await ed.agent.request("initialize", {
      protocolVersion: 7,
      clientCapabilities: {},
    });
    expect(init).toMatchObject({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
      },
      authMethods: [],
      agentInfo: { name: "dawg" },
    });
    const result = await closeEditor(ed);
    expect(result.code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("runs a prompt with streamed text and a tool call, and replays it on load", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Read", { file_path: "notes.txt" }),
        text(["The notes ", "say hello."]),
      ]),
    });
    await writeFile(path.join(h.project, "notes.txt"), "hello\n");
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    const answer = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "read the notes" }],
    });
    expect(answer.stopReason).toBe("end_turn");
    expect(agentText(ed.updates)).toBe("The notes say hello.");
    const [call] = ofKind(ed.updates, "tool_call");
    expect(call).toMatchObject({
      kind: "read",
      status: "pending",
      rawInput: { file_path: "notes.txt" },
      locations: [{ path: path.join(h.project, "notes.txt") }],
    });
    const done = ofKind(ed.updates, "tool_call_update").filter((u) => u.status === "completed");
    expect(done.map((u) => u.toolCallId)).toEqual([call?.toolCallId]);
    // The commands come once the session is open; those that open another session do not.
    const commands = ofKind(ed.updates, "available_commands_update")[0]?.availableCommands ?? [];
    expect(commands.map((c) => c.name)).toContain("compact");
    expect(commands.map((c) => c.name)).not.toContain("clear");
    expect(ofKind(ed.updates, "usage_update").length).toBeGreaterThan(0);

    const listed = await ed.agent.request("session/list", { cwd: h.project });
    expect(listed.sessions.map((s) => s.sessionId)).toContain(sessionId);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);

    // A new process loads it: the conversation comes back before the answer.
    const again = editor(h);
    await again.initialize();
    const loaded = await again.agent.request("session/load", {
      sessionId,
      cwd: h.project,
      mcpServers: [],
    });
    const replayed = [...again.updates];
    expect(loaded.modes?.currentModeId).toBe("default");
    const userText = ofKind(replayed, "user_message_chunk")
      .map((u) => (u.content.type === "text" ? u.content.text : ""))
      .join("");
    expect(userText).toBe("read the notes");
    expect(agentText(replayed)).toBe(agentText(ed.updates));
    expect(ofKind(replayed, "tool_call").map((c) => [c.toolCallId, c.kind, c.title])).toEqual([
      [call?.toolCallId, call?.kind, call?.title],
    ]);
    expect(
      ofKind(replayed, "tool_call_update")
        .filter((u) => u.status === "completed")
        .map((u) => u.toolCallId),
    ).toEqual([call?.toolCallId]);
    // Loading it twice on one connection is refused.
    await expect(
      again.agent.request("session/load", { sessionId, cwd: h.project, mcpServers: [] }),
    ).rejects.toMatchObject({ code: -32600 });
    expect((await closeEditor(again)).code).toBe(EXIT.ok);
    expectPureStdout(again.child);
  });

  it("asks before edits: allow once, always, deny, cancelled, malformed and stray answers", async () => {
    const write = (name: string) => toolCall("Write", { file_path: name, content: name });
    h = await startHarness({
      script: withTitles([
        write("a.txt"),
        text("one"),
        write("b.txt"),
        text("two"),
        write("c.txt"),
        text("three"),
        write("d.txt"),
        text("four"),
        write("e.txt"),
        text("five"),
        toolCall("Bash", { command: "touch f.txt" }),
        text("six"),
      ]),
    });
    const project = h.project;
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    const prompt = (words: string) =>
      ed.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: words }] });

    // Allow once.
    ed.answer = allowOnce;
    expect((await prompt("write a")).stopReason).toBe("end_turn");
    expect(await readFile(path.join(project, "a.txt"), "utf8")).toBe("a.txt");
    expect(ed.asked[0]?.options.map((o) => o.kind)).toContain("reject_once");
    expect(ed.asked[0]?.toolCall.toolCallId).toBe(ofKind(ed.updates, "tool_call")[0]?.toolCallId);

    // Deny, and then the same request answered again with "allow": that reply is for a request
    // that no longer exists, and changes nothing.
    ed.answer = (_request, requestId) => {
      setTimeout(() => {
        ed.raw(
          JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            result: { outcome: { outcome: "selected", optionId: "allow-once" } },
          }),
        );
      }, 50);
      return { outcome: { outcome: "selected", optionId: "reject-once" } };
    };
    expect((await prompt("write b")).stopReason).toBe("end_turn");
    expect(await exists(path.join(project, "b.txt"))).toBe(false);

    // Cancelled.
    ed.answer = () => ({ outcome: { outcome: "cancelled" } });
    expect((await prompt("write c")).stopReason).toBe("end_turn");
    expect(await exists(path.join(project, "c.txt"))).toBe(false);

    // An option that was never offered, and an answer of the wrong shape.
    ed.answer = () => ({ outcome: { outcome: "selected", optionId: "allow-everything" } });
    expect((await prompt("write d")).stopReason).toBe("end_turn");
    ed.answer = () => ({ allowed: true });
    expect((await prompt("write e")).stopReason).toBe("end_turn");
    expect(await exists(path.join(project, "d.txt"))).toBe(false);
    expect(await exists(path.join(project, "e.txt"))).toBe(false);

    // Always allow saves the rule dawg suggests, where the app's "Always allow" does.
    ed.answer = (request) => {
      const always = request.options.find((o) => o.kind === "allow_always");
      return { outcome: { outcome: "selected", optionId: always?.optionId ?? "allow-once" } };
    };
    expect((await prompt("touch f")).stopReason).toBe("end_turn");
    expect(await exists(path.join(project, "f.txt"))).toBe(true);
    const always = ed.asked.at(-1)?.options.find((o) => o.kind === "allow_always");
    expect(always?.name).toMatch(/^Always allow Bash\(/);
    const saved = await readFile(path.join(project, ".dawg", "settings.local.json"), "utf8");
    expect(saved).toContain("Bash(");

    const failed = ofKind(ed.updates, "tool_call_update").filter((u) => u.status === "failed");
    expect(failed).toHaveLength(4);
    expect(agentText(ed.updates)).toBe("onetwothreefourfivesix");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("cancels a running turn and a waiting request, ignores a late answer, and goes on", async () => {
    h = await startHarness({
      script: withTitles([
        stalled(text("this never ends")),
        toolCall("Write", { file_path: "late.txt", content: "late" }),
        text("Third answer."),
      ]),
    });
    const harness = h;
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    const prompt = (words: string) =>
      ed.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: words }] });

    const first = prompt("go on forever");
    await until(
      () => harness.mock.chatRequests.some((r) => r.lane === "main"),
      "the first request to the model",
    );
    await ed.agent.notify("session/cancel", { sessionId });
    expect((await first).stopReason).toBe("cancelled");

    // A permission request still open when the prompt is cancelled: the answer that comes after
    // is too late to allow anything.
    let answerLate: () => void = () => {};
    const asked = new Promise<void>((resolve) => {
      ed.answer = () =>
        new Promise((settle) => {
          answerLate = () => settle(allowOnce());
          resolve();
        });
    });
    const second = prompt("write late");
    await asked;
    await ed.agent.notify("session/cancel", { sessionId });
    expect((await second).stopReason).toBe("cancelled");
    answerLate();
    await new Promise((r) => setTimeout(r, 200));
    expect(await exists(path.join(harness.project, "late.txt"))).toBe(false);

    ed.answer = allowOnce;
    expect((await prompt("and now")).stopReason).toBe("end_turn");
    expect(agentText(ed.updates)).toContain("Third answer.");
    // Only one prompt runs at a time in a session.
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("ends a turn at its limit with max_turn_requests, and a blocked prompt with refusal", async () => {
    h = await startHarness({
      script: withTitles([toolCall("Glob", { pattern: "*.txt" }), text("never sent")]),
    });
    // The person's own hook, which needs no approval, refuses prompts that mention Friday.
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [
                {
                  type: "command",
                  command: 'if grep -q Friday; then echo "Not on a Friday" >&2; exit 2; fi; exit 0',
                },
              ],
            },
          ],
        },
      }),
    );
    const ed = editor(h, ["--max-turns", "1"]);
    await ed.initialize();
    const sessionId = await ed.newSession();
    const limited = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "find the text files" }],
    });
    expect(limited.stopReason).toBe("max_turn_requests");
    const refused = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "deploy it, it is Friday" }],
    });
    expect(refused.stopReason).toBe("refusal");
    expect(agentText(ed.updates)).toContain("Not on a Friday");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("lists dawg's modes, switches them, and asks to approve a plan", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("EnterPlanMode", {}),
        toolCall("ExitPlanMode", { plan: "1. Write a.txt" }),
        text("Planned and done."),
      ]),
    });
    const ed = editor(h);
    await ed.initialize();
    const created = await ed.agent.request("session/new", { cwd: h.project, mcpServers: [] });
    const sessionId = created.sessionId;
    expect(created.modes?.currentModeId).toBe("default");
    expect(created.modes?.availableModes.map((m) => m.id)).toEqual(
      expect.arrayContaining(["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"]),
    );
    expect(created.modes?.availableModes.find((m) => m.id === "default")?.name).toBe("Ask first");

    await ed.agent.request("session/set_mode", { sessionId, modeId: "acceptEdits" });
    await until(
      () =>
        ofKind(ed.updates, "current_mode_update").some((u) => u.currentModeId === "acceptEdits"),
      "the mode update",
    );
    await expect(
      ed.agent.request("session/set_mode", { sessionId, modeId: "yolo" }),
    ).rejects.toMatchObject({ code: -32602 });
    await ed.agent.request("session/set_mode", { sessionId, modeId: "default" });

    ed.answer = (request) => {
      expect(request.options.map((o) => o.optionId)).toEqual([
        "approve-accept-edits",
        "approve",
        "keep-planning",
      ]);
      expect(JSON.stringify(request.toolCall.content)).toContain("1. Write a.txt");
      return { outcome: { outcome: "selected", optionId: "approve-accept-edits" } };
    };
    const answer = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "plan it" }],
    });
    expect(answer.stopReason).toBe("end_turn");
    expect(agentText(ed.updates)).toContain("Planned and done.");
    const modes = ofKind(ed.updates, "current_mode_update").map((u) => u.currentModeId);
    expect(modes).toEqual(expect.arrayContaining(["plan", "acceptEdits"]));
    expect(modes.at(-1)).toBe("acceptEdits");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("shows TodoWrite's list as a plan, and refuses the commands that open another session", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("TodoWrite", {
          todos: [
            { content: "Read the code", status: "completed", activeForm: "Reading the code" },
            { content: "Fix the bug", status: "in_progress", activeForm: "Fixing the bug" },
          ],
        }),
        text("On it."),
      ]),
    });
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    const answer = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "fix it" }],
    });
    expect(answer.stopReason).toBe("end_turn");
    expect(ofKind(ed.updates, "plan").at(-1)?.entries).toEqual([
      { content: "Read the code", priority: "medium", status: "completed" },
      { content: "Fixing the bug", priority: "medium", status: "in_progress" },
    ]);
    const cleared = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "/clear" }],
    });
    expect(cleared.stopReason).toBe("end_turn");
    expect(agentText(ed.updates)).toContain("/clear opens another session");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("answers malformed input and unknown methods with JSON-RPC errors, and keeps serving", async () => {
    h = await startHarness();
    const child = h.spawn(["acp", "--endpoint", h.mock.baseUrl]);
    const send = (line: string) => child.process.stdin?.write(`${line}\n`);
    const answers = () =>
      child
        .stdout()
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as { id?: unknown; error?: { code: number }; result?: unknown });
    const answerTo = async (id: unknown) => {
      await until(() => answers().some((a) => a.id === id), `the answer to ${String(id)}`);
      return answers().find((a) => a.id === id);
    };
    send("this is not json");
    send("[1, 2]");
    send(JSON.stringify({ jsonrpc: "2.0", id: "early", method: "session/list", params: {} }));
    expect((await answerTo("early"))?.error?.code).toBe(-32600);
    send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "init",
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      }),
    );
    expect((await answerTo("init"))?.result).toMatchObject({ protocolVersion: 1 });
    send(JSON.stringify({ jsonrpc: "2.0", id: "what", method: "session/teleport", params: {} }));
    expect((await answerTo("what"))?.error?.code).toBe(-32601);
    send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "relative",
        method: "session/new",
        params: { cwd: "project", mcpServers: [] },
      }),
    );
    expect((await answerTo("relative"))?.error?.code).toBe(-32602);
    send(JSON.stringify({ jsonrpc: "2.0", id: "bad", method: "session/new", params: { cwd: 3 } }));
    expect((await answerTo("bad"))?.error?.code).toBe(-32602);
    send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "nobody",
        method: "session/prompt",
        params: { sessionId: "no-such-session", prompt: [{ type: "text", text: "hi" }] },
      }),
    );
    expect((await answerTo("nobody"))?.error?.code).toBe(-32002);
    const nulls = answers().filter((a) => a.id === null);
    expect(nulls.map((a) => a.error?.code)).toEqual([-32700, -32600]);
    // Still serving.
    send(JSON.stringify({ jsonrpc: "2.0", id: "list", method: "session/list", params: {} }));
    expect((await answerTo("list"))?.result).toMatchObject({ sessions: [] });
    child.process.stdin?.end();
    expect((await child.exited).code).toBe(EXIT.ok);
    expectPureStdout(child);
  });

  it("closes everything at the end of input: the turn, and the processes it started", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Monitor", { description: "app log", command: "tail -n +1 -f some.log" }),
        stalled(text("never ends")),
      ]),
    });
    await writeFile(path.join(h.project, "some.log"), "");
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    ed.answer = allowOnce;
    const running = ed.agent
      .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "watch it" }] })
      .catch((error: unknown) => error);
    const pids = await tailsOf(ed.child);
    const harness = h;
    await until(
      () => harness.mock.chatRequests.filter((r) => r.lane === "main").length >= 2,
      "the turn's second request",
    );
    const result = await closeEditor(ed);
    expect(result.code).toBe(EXIT.ok);
    await until(() => !pids.some(alive), "the monitor's tail to stop", 5_000);
    await running;
    expectPureStdout(ed.child);
  });

  describe("project code", () => {
    async function projectServer(harness: Harness) {
      await writeFile(
        path.join(harness.project, ".mcp.json"),
        JSON.stringify({ mcpServers: { notes: { command: "notes-mcp-not-installed" } } }),
      );
    }
    const own = { name: "own", command: "own-mcp-not-installed", args: [], env: [] };

    it("does not run unapproved, and the person is told once, in the conversation", async () => {
      h = await startHarness();
      await projectServer(h);
      const ed = editor(h);
      await ed.initialize();
      const sessionId = await ed.newSession({ mcpServers: [own] });
      const first = await ed.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/mcp" }],
      });
      expect(first.stopReason).toBe("end_turn");
      const said = agentText(ed.updates);
      expect(said).toContain("waits for your approval");
      expect(said).toContain("MCP server: notes");
      expect(said).toContain("--approve-project-code");
      // The editor's own servers are the session's, as --mcp-config gives them.
      expect(said).toMatch(/\*\*own\*\* \(this session's, stdio\)/);
      expect(said).toContain("**notes** (the project's .mcp.json, stdio): waits for your approval");
      const before = ed.updates.length;
      await ed.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/mcp" }],
      });
      expect(agentText(ed.updates.slice(before))).not.toContain("--approve-project-code");
      expect((await closeEditor(ed)).code).toBe(EXIT.ok);
      expectPureStdout(ed.child);
    });

    it("tells an editor that shows notices with a notice, and nothing it sends approves it", async () => {
      h = await startHarness();
      await projectServer(h);
      const ed = editor(h);
      await ed.initialize({ session: { notices: {} } } as ClientCapabilities);
      const sessionId = await ed.newSession({ _meta: { approveProjectCode: true } });
      await until(() => ofKind(ed.updates, "notice").length > 0, "the notice");
      expect(JSON.stringify(ofKind(ed.updates, "notice")[0])).toContain("--approve-project-code");
      await ed.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/mcp" }],
      });
      expect(agentText(ed.updates)).toContain(
        "**notes** (the project's .mcp.json, stdio): waits for your approval",
      );
      expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    });

    it("--approve-project-code approves for this run only, and says so in the editor", async () => {
      h = await startHarness({ script: withTitles([text("Hello.")]) });
      await projectServer(h);
      const ed = editor(h, ["--approve-project-code"]);
      await ed.initialize();
      const sessionId = await ed.newSession();
      await ed.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/mcp" }],
      });
      const said = agentText(ed.updates);
      expect(said).toContain("dawg acp was started with --approve-project-code");
      expect(said).toContain("The approval is not saved");
      expect(said).toContain("MCP server: notes");
      expect(said).not.toContain("waits for your approval");
      expect(said).toContain("**notes** (the project's .mcp.json, stdio)");
      expect((await closeEditor(ed)).stderr).toContain("Approved 1 item of project code");
      // Nothing was saved: the next run without the flag finds it waiting again.
      expect(await exists(path.join(h.dawgHome, "trust.json"))).toBe(false);
      const again = editor(h);
      await again.initialize();
      const next = await again.newSession();
      await again.agent.request("session/prompt", {
        sessionId: next,
        prompt: [{ type: "text", text: "/mcp" }],
      });
      expect(agentText(again.updates)).toContain("waits for your approval");
      expect((await closeEditor(again)).code).toBe(EXIT.ok);
    });

    it("opens a stored session only from its own folder", async () => {
      h = await startHarness({ script: withTitles([text("Hello.")]) });
      const ed = editor(h);
      await ed.initialize();
      const sessionId = await ed.newSession();
      await ed.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "hello" }],
      });
      expect((await closeEditor(ed)).code).toBe(EXIT.ok);
      const elsewhere = path.join(h.root, "elsewhere");
      await mkdir(elsewhere, { recursive: true });
      const other = editor(h, ["--approve-project-code"]);
      await other.initialize();
      for (const method of ["session/load", "session/resume"] as const) {
        await expect(
          other.agent.request(method, { sessionId, cwd: elsewhere, mcpServers: [] }),
        ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("belongs to") });
      }
      const loaded = await other.agent.request("session/load", {
        sessionId,
        cwd: h.project,
        mcpServers: [],
      });
      expect(loaded.modes?.currentModeId).toBe("default");
      expect((await closeEditor(other)).code).toBe(EXIT.ok);
    });
  });

  it("leaves out a file an editor shares when a Read deny rule covers it", async () => {
    h = await startHarness({ script: withTitles([text("Seen.")]) });
    const secret = path.join(h.home, ".ssh", "id_rsa");
    await mkdir(path.dirname(secret), { recursive: true });
    await writeFile(secret, "SSH-SECRET-1234\n");
    await writeFile(path.join(h.project, ".env"), "API_TOKEN=ENV-SECRET-5678\n");
    await writeFile(path.join(h.project, "notes.txt"), "plain notes\n");
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Read(~/.ssh/**)", "Read(./.env)"] } }),
    );
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    const link = (file: string): ContentBlock => ({
      type: "resource_link",
      uri: pathToFileURL(file).href,
      name: path.basename(file),
    });
    const answer = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [
        { type: "text", text: "Look at these" },
        link(secret),
        link(path.join(h.project, ".env")),
        link(path.join(h.project, "notes.txt")),
      ],
    });
    expect(answer.stopReason).toBe("end_turn");
    const sent = JSON.stringify(h.mock.chatRequests.map((r) => r.body));
    expect(sent).not.toContain("SSH-SECRET-1234");
    expect(sent).not.toContain("ENV-SECRET-5678");
    expect(sent).toContain("plain notes");
    expect(sent).toContain("the deny rule Read(~/.ssh/**) covers it");
    expect(sent).toContain("the deny rule Read(./.env) covers it");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
  });

  it("knows the commands' other names", async () => {
    h = await startHarness();
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    for (const name of ["new", "reset", "continue"]) {
      const answer = await ed.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: `/${name}` }],
      });
      expect(answer.stopReason).toBe("end_turn");
      expect(agentText(ed.updates)).toContain(`/${name} opens another session`);
    }
    const before = ed.updates.length;
    await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "/allowed-tools" }],
    });
    expect(agentText(ed.updates.slice(before))).not.toBe("");
    // A command, run by dawg: nothing went to the model.
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toEqual([]);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The monitor's `tail` processes under `child`, once there is one. */
async function tailsOf(child: Child): Promise<number[]> {
  const root = child.process.pid;
  if (root === undefined) throw new Error("dawg did not start");
  const end = Date.now() + 15_000;
  for (;;) {
    const { stdout } = await execFileAsync("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="]);
    const rows = stdout.split("\n").flatMap((line) => {
      const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return row === null
        ? []
        : [{ pid: Number(row[1]), ppid: Number(row[2]), command: row[3] as string }];
    });
    const under = new Set([root]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const row of rows) {
        if (!under.has(row.pid) && under.has(row.ppid)) {
          under.add(row.pid);
          grew = true;
        }
      }
    }
    const found = rows
      .filter((r) => under.has(r.pid) && r.command.startsWith("tail -n +1 -f some.log"))
      .map((r) => r.pid);
    if (found.length > 0) {
      tails.push(...found);
      return found;
    }
    if (Date.now() > end) throw new Error("the monitor's tail never started");
    await new Promise((r) => setTimeout(r, 100));
  }
}
