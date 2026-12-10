/**
 * `dawg acp` end to end with an editor that lends its files and terminals (round 8), and the
 * rest of round 8: plans by id, compactions, and the unstable session methods. As in
 * ./acp.test.ts: the real command as a child process, driven by the ACP library's own client.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type AnyMessage, client, RequestError } from "@agentclientprotocol/sdk/unstable";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import {
  alive,
  allowOnce,
  closeEditor,
  editor,
  expectPureStdout,
  ofKind,
  withTitles,
} from "../__fixtures__/acp-editor.ts";
import { type Harness, startHarness, until } from "../__fixtures__/harness.ts";
import { parseArgs } from "../args.ts";
import { EXIT } from "../exit-codes.ts";
import { serveAcp } from "./agent.ts";

const onMac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const FILES = { fs: { readTextFile: true, writeTextFile: true } };

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

/** Everything dawg sent the model, as one string. */
const sent = (harness: Harness) => JSON.stringify(harness.mock.chatRequests.map((r) => r.body));
/**
 * The conversation's latest request to the model. A title is asked for on a lane of its own, and
 * on a slow machine that request can come after the turn's last one.
 */
const lastTurn = (harness: Harness) =>
  harness.mock.chatRequests.filter((r) => r.lane === "main").at(-1);

describe("dawg acp: the editor's files", () => {
  it("reads the editor's unsaved text, and an edit lands in the editor, not on the disk", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Read", { file_path: "notes.txt" }),
        toolCall("Edit", { file_path: "notes.txt", old_string: "unsaved", new_string: "edited" }),
        toolCall("Read", { file_path: "picture.png" }),
        text("Done."),
      ]),
    });
    const notes = path.join(h.project, "notes.txt");
    await writeFile(notes, "disk copy\n");
    // A one-pixel PNG: never asked of the editor.
    await writeFile(
      path.join(h.project, "picture.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const ed = editor(h);
    ed.answer = allowOnce;
    ed.io.buffers.set(notes, "unsaved buffer\n");
    await ed.initialize(FILES);
    const sessionId = await ed.newSession();
    const answer = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "edit the notes" }],
    });
    expect(answer.stopReason).toBe("end_turn");
    // The model saw the editor's text; the edit went to the editor's buffer.
    expect(sent(h)).toContain("unsaved buffer");
    expect(sent(h)).not.toContain("disk copy");
    expect(ed.io.buffers.get(notes)).toBe("edited buffer\n");
    expect(await readFile(notes, "utf8")).toBe("disk copy\n");
    const asked = ed.io.requests.map((r) => [r.method, r.params.path]);
    expect(asked).toContainEqual(["fs/read_text_file", notes]);
    expect(asked).toContainEqual(["fs/write_text_file", notes]);
    // Only absolute paths, and never the image.
    expect(asked.every(([, file]) => path.isAbsolute(String(file)))).toBe(true);
    expect(asked.some(([, file]) => String(file).endsWith(".png"))).toBe(false);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("never asks the editor for what was denied, or for a protected path it refused", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Read", { file_path: "secret.txt" }),
        toolCall("Write", { file_path: ".vscode/settings.json", content: "{}" }),
        toolCall("Write", { file_path: "plain.txt", content: "plain" }),
        text("Done."),
      ]),
    });
    await writeFile(path.join(h.project, "secret.txt"), "SECRET-4321\n");
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Read(./secret.txt)"] } }),
    );
    const ed = editor(h);
    // The protected path is asked about; the editor's person says no.
    ed.answer = () => ({ outcome: { outcome: "cancelled" } });
    ed.io.buffers.set(path.join(h.project, "secret.txt"), "SECRET-4321\n");
    await ed.initialize(FILES);
    const sessionId = await ed.newSession();
    await ed.agent.request("session/set_mode", { sessionId, modeId: "acceptEdits" });
    const answer = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "go" }],
    });
    expect(answer.stopReason).toBe("end_turn");
    expect(sent(h)).not.toContain("SECRET-4321");
    expect(ed.asked.map((a) => a.toolCall.rawInput)).toEqual([
      { file_path: ".vscode/settings.json", content: "{}" },
    ]);
    // Only the write acceptEdits allows reached the editor.
    expect(ed.io.requests.map((r) => [r.method, r.params.path])).toEqual([
      ["fs/write_text_file", path.join(h.project, "plain.txt")],
    ]);
    expect(ed.io.buffers.get(path.join(h.project, "plain.txt"))).toBe("plain");
    expect(existsSync(path.join(h.project, ".vscode"))).toBe(false);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
  });

  it("fails the call, not the session, on a malformed answer or an editor's error", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Read", { file_path: "bad.txt" }),
        toolCall("Read", { file_path: "locked.txt" }),
        text("Still here."),
      ]),
    });
    await writeFile(path.join(h.project, "bad.txt"), "bad\n");
    await writeFile(path.join(h.project, "locked.txt"), "locked\n");
    const ed = editor(h);
    ed.io.read = ({ path: file }) => {
      if (file.endsWith("bad.txt")) return { content: 42 };
      throw new RequestError(-32603, "The buffer is locked\nby another window");
    };
    await ed.initialize(FILES);
    const sessionId = await ed.newSession();
    const answer = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "read them" }],
    });
    expect(answer.stopReason).toBe("end_turn");
    const failed = ofKind(ed.updates, "tool_call_update").filter((u) => u.status === "failed");
    expect(failed).toHaveLength(2);
    expect(sent(h)).toContain("answer to reading");
    expect(sent(h)).toContain("was not its text");
    expect(sent(h)).toContain("The editor could not read");
    expect(sent(h)).toContain("The buffer is locked by another window");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });
});

describe("dawg acp: an editor that stops answering (round 8 review)", () => {
  it("lets cancel end the turn at once, though the editor never answers a read", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Edit", { file_path: "a.txt", old_string: "one", new_string: "two" }),
        text("never"),
      ]),
    });
    await writeFile(path.join(h.project, "a.txt"), "one\n");
    const ed = editor(h);
    ed.answer = allowOnce;
    ed.io.read = () => new Promise(() => {});
    await ed.initialize(FILES);
    const sessionId = await ed.newSession();
    const prompting = ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "go" }],
    });
    await until(
      () => ed.io.requests.some((r) => r.method === "fs/read_text_file"),
      "a read through the editor",
    );
    const cancelled = Date.now();
    await ed.agent.notify("session/cancel", { sessionId });
    expect((await prompting).stopReason).toBe("cancelled");
    expect(Date.now() - cancelled).toBeLessThan(10_000);
    expect(await readFile(path.join(h.project, "a.txt"), "utf8")).toBe("one\n");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
  });
});

describe("dawg acp: the editor's terminals", () => {
  it("runs a command in the editor's terminal: its argv, exit code and bounded output", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Bash", { command: "echo out; echo err >&2; exit 3" }),
        toolCall("Bash", { command: "head -c 3000000 /dev/zero | tr '\\0' a; echo; echo END" }),
        text("Done."),
      ]),
    });
    const ed = editor(h);
    ed.answer = allowOnce;
    await ed.initialize({ terminal: true });
    const sessionId = await ed.newSession();
    const answer = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "run it" }],
    });
    expect(answer.stopReason).toBe("end_turn");
    const created = ed.io.requests.filter((r) => r.method === "terminal/create");
    expect(created).toHaveLength(2);
    const first = created[0]?.params as {
      command: string;
      args: string[];
      cwd: string;
      env: { name: string; value: string }[];
      outputByteLimit: number;
    };
    // The shell, -c and dawg's script around the approved command, never a string of its own.
    expect(path.isAbsolute(first.command)).toBe(true);
    expect(first.args[0]).toBe("-c");
    expect(first.args[1]).toContain("echo out; echo err >&2; exit 3");
    expect(first.cwd).toBe(h.project);
    expect(first.outputByteLimit).toBe(1024 * 1024);
    // Only what dawg adds to its own environment.
    for (const variable of first.env) expect(h.env[variable.name]).not.toBe(variable.value);
    // Each terminal was waited on, read and released, in that order.
    for (const id of ["term-1", "term-2"]) {
      expect(ed.io.requests.filter((r) => r.params.terminalId === id).map((r) => r.method)).toEqual(
        ["terminal/wait_for_exit", "terminal/output", "terminal/release"],
      );
    }
    // The call shows the terminal, while it runs and once it ended.
    const shown = ofKind(ed.updates, "tool_call_update").filter((u) =>
      (u.content ?? []).some((c) => c.type === "terminal" && c.terminalId === "term-1"),
    );
    expect(shown.map((u) => u.status)).toEqual(["in_progress", "failed"]);
    // The model got the output and the exit code, and no more than Bash ever gives it.
    const body = lastTurn(h)?.body as {
      messages: { role: string; content: unknown }[];
    };
    const results = body.messages.filter((m) => m.role === "tool");
    const [one, two] = results.map((m) => JSON.stringify(m.content));
    expect(one).toContain("out");
    expect(one).toContain("err");
    expect(one).toContain("3");
    expect(two).toContain("END");
    expect(two).toContain("kept only the last 1 MiB");
    expect(two?.length ?? 0).toBeLessThan(40_000);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("kills and releases the terminal when the prompt is cancelled", async () => {
    h = await startHarness({
      script: withTitles([toolCall("Bash", { command: "sleep 30" }), text("never")]),
    });
    const ed = editor(h);
    ed.answer = allowOnce;
    await ed.initialize({ terminal: true });
    const sessionId = await ed.newSession();
    const prompting = ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "wait" }],
    });
    await until(() => ed.io.terminals.has("term-1"), "the terminal");
    const terminal = ed.io.terminals.get("term-1");
    const pid = terminal?.process.pid ?? 0;
    expect(alive(pid)).toBe(true);
    await ed.agent.notify("session/cancel", { sessionId });
    expect((await prompting).stopReason).toBe("cancelled");
    await until(() => terminal?.released === true, "the release");
    expect(terminal?.killed).toBe(true);
    const methods = ed.io.requests.map((r) => r.method);
    expect(methods.indexOf("terminal/kill")).toBeLessThan(methods.indexOf("terminal/release"));
    await until(() => !alive(pid), "the command to end");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
  });

  it.skipIf(!onMac)("runs the sandbox's wrapper in the editor's terminal (--sandbox)", async () => {
    expect(parseArgs(["acp", "--sandbox"])).toMatchObject({ options: { sandbox: true } });
    h = await startHarness({
      script: withTitles([toolCall("Bash", { command: "echo inside" }), text("Done.")]),
    });
    const ed = editor(h, ["--sandbox"]);
    ed.answer = allowOnce;
    await ed.initialize({ terminal: true });
    const sessionId = await ed.newSession();
    await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "run it" }],
    });
    const create = ed.io.requests.find((r) => r.method === "terminal/create");
    const args = (create?.params.args ?? []) as string[];
    expect(args[0]).toBe("-c");
    expect(args[1]).toContain("sandbox-exec");
    expect(args[1]).toContain("echo inside");
    expect(sent(h)).toContain("inside");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
  });

  it("keeps commands on this Mac for an editor without terminals", async () => {
    h = await startHarness({
      script: withTitles([toolCall("Bash", { command: "echo here" }), text("Done.")]),
    });
    const ed = editor(h);
    ed.answer = allowOnce;
    await ed.initialize(FILES);
    const sessionId = await ed.newSession();
    await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "run it" }],
    });
    expect(ed.io.requests.filter((r) => r.method.startsWith("terminal/"))).toEqual([]);
    expect(sent(h)).toContain("here");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
  });
});

describe("dawg acp: plans and compactions (round 8)", () => {
  it("sends TodoWrite's list as plan_update to an editor that takes plans by id", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("TodoWrite", {
          todos: [{ content: "Fix the bug", status: "in_progress", activeForm: "Fixing the bug" }],
        }),
        text("On it."),
      ]),
    });
    const ed = editor(h);
    await ed.initialize({ plan: {} });
    const sessionId = await ed.newSession();
    await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "fix it" }],
    });
    expect(ofKind(ed.updates, "plan")).toEqual([]);
    expect(ofKind(ed.updates, "plan_update").at(-1)?.plan).toEqual({
      type: "items",
      planId: "tasks",
      entries: [{ content: "Fixing the bug", priority: "medium", status: "in_progress" }],
    });
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
  });

  it("tells an editor that takes compactions when /compact starts and ends", async () => {
    h = await startHarness({
      script: withTitles([text("Hello there."), text("The person said hello.")]),
      // Room for dawg's own instructions and tools after compacting.
      mock: { contextWindow: 200_000 },
    });
    const ed = editor(h);
    await ed.initialize({ session: { compaction: {} } });
    const sessionId = await ed.newSession();
    await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "hello" }],
    });
    const answer = await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "/compact" }],
    });
    expect(answer.stopReason).toBe("end_turn");
    const compactions = ofKind(ed.updates, "compaction_update");
    expect(compactions.map((c) => [c.status, c.error ?? null])).toEqual([
      ["in_progress", null],
      ["completed", null],
    ]);
    expect(compactions[0]?.compactionId).toBe(compactions[1]?.compactionId);
    expect(compactions[1]?.summary?.[0]).toMatchObject({ type: "text" });
    // Never a pretend tool call.
    expect(ofKind(ed.updates, "tool_call")).toEqual([]);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
  });
});

describe("dawg acp: unstable session methods (round 8)", () => {
  it("forks, retitles, reports, archives and unarchives sessions", async () => {
    h = await startHarness({ script: withTitles([text("First."), text("Forked.")]) });
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    await ed.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "remember the word otter" }],
    });

    // A fork carries the conversation into a new session, open here.
    const forked = await ed.agent.request("session/fork", {
      sessionId,
      cwd: h.project,
      mcpServers: [],
    });
    expect(forked.sessionId).not.toBe(sessionId);
    expect(forked.configOptions?.length ?? 0).toBeGreaterThan(0);
    await ed.agent.request("session/prompt", {
      sessionId: forked.sessionId,
      prompt: [{ type: "text", text: "which word?" }],
    });
    expect(JSON.stringify(lastTurn(h)?.body)).toContain("otter");
    // With the editor's MCP servers: the fork is opened again with them, and stays open here.
    const withServers = await ed.agent.request("session/fork", {
      sessionId,
      cwd: h.project,
      mcpServers: [{ type: "http", name: "nowhere", url: "http://127.0.0.1:9/mcp", headers: [] }],
    });
    expect(await ed.agent.request("session/status", { sessionId: withServers.sessionId })).toEqual({
      status: "open",
    });
    await expect(
      ed.agent.request("session/fork", { sessionId, cwd: h.project, cursorId: "c1" }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      ed.agent.request("session/fork", { sessionId, cwd: h.root }),
    ).rejects.toMatchObject({ code: -32602 });

    // Titles: normalized, and refused when empty.
    expect(await ed.agent.request("session/set_title", { sessionId, title: "  Otters  " })).toEqual(
      { title: "Otters" },
    );
    await expect(
      ed.agent.request("session/set_title", { sessionId, title: "   " }),
    ).rejects.toMatchObject({ code: -32602 });

    expect(await ed.agent.request("session/status", { sessionId })).toEqual({ status: "open" });
    await expect(
      ed.agent.request("session/status", { sessionId: "no-such-session" }),
    ).rejects.toMatchObject({ code: -32002 });

    // Archiving closes it here, and the list leaves it out unless asked.
    await ed.agent.request("session/archive", { sessionId });
    expect(await ed.agent.request("session/status", { sessionId })).toEqual({ status: "saved" });
    const ids = async (archived?: string) =>
      (
        await ed.agent.request("session/list", {
          cwd: h?.project ?? "",
          ...(archived === undefined ? {} : { archived }),
        })
      ).sessions.map((s) => [s.sessionId, s.archived]);
    expect((await ids()).sort()).toEqual(
      [
        [forked.sessionId, false],
        [withServers.sessionId, false],
      ].sort(),
    );
    expect(await ids("only")).toEqual([[sessionId, true]]);
    expect((await ids("include")).length).toBe(3);
    await expect(ids("sometimes")).rejects.toMatchObject({ code: -32602 });
    await expect(
      ed.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }),
    ).rejects.toMatchObject({ code: -32002 });
    await ed.agent.request("session/unarchive", { sessionId });
    expect((await ids()).length).toBe(3);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });
});

describe("session/list's archived filter (round 8 review)", () => {
  it("filters before paging: no page is short but the last", async () => {
    // The engine's pages: 100 unarchived, then 50 and 50, then 60 archived, then 10 archived.
    const pages: { archived: boolean }[][] = [
      Array.from({ length: 100 }, () => ({ archived: false })),
      Array.from({ length: 100 }, (_, i) => ({ archived: i % 2 === 0 })),
      Array.from({ length: 60 }, () => ({ archived: true })),
      Array.from({ length: 10 }, () => ({ archived: true })),
    ];
    const engine = {
      async request(method: string, params: { cursor?: string }) {
        if (method !== "session.list") throw new Error(method);
        const at = Number(params.cursor ?? "0");
        return {
          sessions: (pages[at] ?? []).map((s, i) => ({
            id: `s-${at}-${i}`,
            title: null,
            cwd: "/p",
            projectDir: "/p",
            lastActivityAt: 0,
            archived: s.archived,
          })),
          nextCursor: at + 1 < pages.length ? String(at + 1) : null,
        };
      },
      onEvent: () => () => {},
    };
    const toAgent = new TransformStream<AnyMessage>();
    const toEditor = new TransformStream<AnyMessage>();
    const parsed = parseArgs(["acp", "--endpoint", "http://127.0.0.1:9/v1"]);
    if (parsed.kind !== "options") throw new Error("not parsed");
    const served = serveAcp(
      { readable: toAgent.readable, writable: toEditor.writable },
      {
        client: engine as never,
        options: parsed.options,
        homeDir: "/nowhere",
        version: "0",
        images: async () => false,
        models: async () => [],
        closeSession: async () => {},
        answering: () => {},
        clientAccess: () => {},
        roots: () => [],
        approveForNow: async () => null,
        log: () => {},
        verbose: () => {},
      },
    );
    const ed = client({ name: "test" }).connect({
      readable: toEditor.readable,
      writable: toAgent.writable,
    });
    await ed.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const first = await ed.agent.request("session/list", { archived: "only" });
    expect(first.sessions.length).toBe(110);
    expect(first.sessions.every((s) => s.archived === true)).toBe(true);
    expect(first.nextCursor).toBe("3");
    const second = await ed.agent.request("session/list", { archived: "only", cursor: "3" });
    expect(second.sessions.length).toBe(10);
    expect(second.nextCursor).toBeNull();
    const all = await ed.agent.request("session/list", {});
    expect(all.sessions.length).toBe(100);
    served.close();
  });
});
