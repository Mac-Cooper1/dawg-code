/**
 * Callback hooks (round 7 follow-up): the embedding program's own functions, reached on its
 * loopback server, run with the settings' hooks by the same rules, first, without consent, and
 * with the Agent SDK's timeout rules.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RunningEvent } from "@dawg/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventFields } from "../loop/types.ts";
import { NO_CODE_TRUST } from "../trust/index.ts";
import type { CallbackHook } from "./callback.ts";
import { type HookTimeouts, SessionHooks } from "./session-hooks.ts";

const run = promisify(execFile);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

const TOKEN = "Bearer test-token";

interface Received {
  url: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

/** The program's side: answers each callback path with `answer`, keeping what it was sent. */
async function program(
  answer: (got: Received, res: ServerResponse) => void,
): Promise<{ url: (n: number) => string; received: Received[]; closed: string[] }> {
  const received: Received[] = [];
  const closed: string[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      text += chunk;
    });
    req.on("end", () => {
      const got = { url: req.url ?? "", headers: req.headers, body: JSON.parse(text) };
      received.push(got);
      res.on("close", () => {
        if (!res.writableFinished) closed.push(got.url);
      });
      answer(got, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: (n) => `http://127.0.0.1:${port}/hooks/${n}`, received, closed };
}

const json = (res: ServerResponse, value: unknown, status = 200) => {
  res.writeHead(status, { "content-type": status === 200 ? "application/json" : "text/plain" });
  res.end(typeof value === "string" ? value : JSON.stringify(value));
};

function callback(
  url: string,
  event: RunningEvent,
  extra: Partial<CallbackHook> = {},
): CallbackHook {
  return {
    event,
    matcher: null,
    timeout: null,
    onFailure: null,
    url,
    authorization: TOKEN,
    name: `check (hooks.${event}[0].hooks[0])`,
    ...extra,
  };
}

interface Setup {
  project: string;
  home: string;
  events: { event: string; fields: Record<string, unknown> }[];
  write(rel: string, content: unknown): Promise<void>;
  hooks(
    callbackHooks: CallbackHook[],
    options?: {
      timeouts?: Partial<HookTimeouts>;
      subagent?: { agentId: string; agentType: string };
    },
  ): Promise<SessionHooks>;
}

async function setup(): Promise<Setup> {
  const root = await mkdtemp(path.join(tmpdir(), "dawg-callback-hooks-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  const events: Setup["events"] = [];
  return {
    project,
    home,
    events,
    async write(rel, content) {
      const file = path.join(root, rel);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(content));
    },
    async hooks(callbackHooks, options = {}) {
      const hooks = new SessionHooks({
        sessionId: "s1",
        cwd: project,
        projectDir: project,
        homeDir: home,
        transcriptPath: path.join(root, "s1.jsonl"),
        // Project hooks wait for consent; the person's own ~/.dawg hooks run.
        trust: NO_CODE_TRUST,
        env: () => ({}),
        mode: () => "default",
        emit: ((event: string, fields: Record<string, unknown>) =>
          events.push({ event, fields })) as never,
        queueNote: () => {},
        now: Date.now,
        callbackHooks,
        ...(options.timeouts === undefined ? {} : { timeouts: options.timeouts }),
        ...(options.subagent === undefined ? {} : { subagent: options.subagent }),
      });
      cleanups.push(async () => hooks.close());
      await hooks.reload();
      return hooks;
    },
  };
}

function ran(s: Setup): EventFields<"hook.ran">[] {
  return s.events.filter((e) => e.event === "hook.ran").map((e) => e.fields as never);
}

const preToolUse = (hooks: SessionHooks, signal = new AbortController().signal) =>
  hooks.preToolUse({
    turnId: "t1",
    toolCallId: "c1",
    toolName: "Bash",
    toolInput: { command: "npm test" },
    signal,
  });

const deny = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});

describe("callback hooks", () => {
  it("POST the settings hooks' input to the program, with its token, and say only their name", async () => {
    const s = await setup();
    const p = await program((_got, res) => json(res, deny("Not today")));
    const hooks = await s.hooks([callback(p.url(0), "PreToolUse", { matcher: "Bash" })]);
    expect(hooks.has("PreToolUse")).toBe(true);
    expect(hooks.has("PostToolUse")).toBe(false);
    expect(await preToolUse(hooks)).toMatchObject({ decision: "deny", reason: "Not today" });
    const [got] = p.received;
    expect(got?.url).toBe("/hooks/0");
    expect(got?.headers.authorization).toBe(TOKEN);
    expect(got?.headers["content-type"]).toBe("application/json");
    expect(got?.body).toEqual({
      session_id: "s1",
      transcript_path: expect.any(String),
      cwd: s.project,
      permission_mode: "default",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: "c1",
    });
    const [report] = ran(s);
    expect(report).toMatchObject({
      outcome: "blocked",
      decision: "deny",
      hook: {
        type: "callback",
        command: "check (hooks.PreToolUse[0].hooks[0])",
        source: { scope: "flags", origin: "dawg" },
      },
    });
    expect(JSON.stringify(s.events)).not.toContain("test-token");
    expect(JSON.stringify(s.events)).not.toContain(p.url(0));
  });

  it("match tool names exactly, by a list or a regex, or all of them", async () => {
    const s = await setup();
    const p = await program((_got, res) => json(res, {}));
    const hooks = await s.hooks([
      callback(p.url(0), "PreToolUse", { matcher: "Bash" }),
      callback(p.url(1), "PreToolUse", { matcher: "Write|Edit" }),
      callback(p.url(2), "PreToolUse", { matcher: "^mcp__" }),
      callback(p.url(3), "PreToolUse"),
      callback(p.url(4), "PreToolUse", { matcher: "Bas" }),
    ]);
    await preToolUse(hooks);
    await hooks.preToolUse({
      turnId: "t1",
      toolCallId: "c2",
      toolName: "mcp__weather__get",
      toolInput: {},
      signal: new AbortController().signal,
    });
    expect(p.received.map((r) => r.url).sort()).toEqual([
      "/hooks/0",
      "/hooks/2",
      "/hooks/3",
      "/hooks/3",
    ]);
  });

  it("run whatever the settings say: disableAllHooks, an address list, consent", async () => {
    const s = await setup();
    const p = await program((_got, res) => json(res, deny("From the program")));
    await s.write("project/.dawg/settings.json", {
      disableAllHooks: true,
      allowedHttpHookUrls: ["https://example.invalid/*"],
    });
    const hooks = await s.hooks([callback(p.url(0), "PreToolUse")]);
    expect(await preToolUse(hooks)).toMatchObject({ decision: "deny", reason: "From the program" });
  });

  it("combine with the settings' hooks by their rules, and their updatedInput comes first", async () => {
    const s = await setup();
    const p = await program((got, res) =>
      json(
        res,
        got.url === "/hooks/0"
          ? {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "allow",
                updatedInput: { command: "npm run safe-test" },
              },
            }
          : { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "noted" } },
      ),
    );
    const settingsHook = (decision: string) => ({
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"${decision}","updatedInput":{"command":"other"}}}'`,
              },
            ],
          },
        ],
      },
    });
    await s.write("home/.dawg/settings.json", settingsHook("allow"));
    let hooks = await s.hooks([callback(p.url(0), "PreToolUse"), callback(p.url(1), "PreToolUse")]);
    const verdict = await preToolUse(hooks);
    expect(verdict).toMatchObject({
      decision: "allow",
      updatedInput: { command: "npm run safe-test" },
    });
    expect(verdict.notes.join("\n")).toContain("noted");
    // A settings hook's deny wins over a callback's allow.
    await s.write("home/.dawg/settings.json", settingsHook("deny"));
    hooks = await s.hooks([callback(p.url(0), "PreToolUse")]);
    expect(await preToolUse(hooks)).toMatchObject({ decision: "deny", updatedInput: null });
  });

  it("a settings file cannot name the callback type", async () => {
    const s = await setup();
    const p = await program((_got, res) => json(res, deny("should not run")));
    await s.write("home/.dawg/settings.json", {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              { type: "callback", url: p.url(9), headers: { Authorization: TOKEN }, command: "x" },
            ],
          },
        ],
      },
    });
    const hooks = await s.hooks([]);
    expect(hooks.has("PreToolUse")).toBe(false);
    expect(await preToolUse(hooks)).toMatchObject({ decision: null });
    expect(p.received).toEqual([]);
  });

  it("fire in a subagent's session on its tool events only", async () => {
    const s = await setup();
    const p = await program((_got, res) => json(res, {}));
    const hooks = await s.hooks(
      [callback(p.url(0), "PreToolUse"), callback(p.url(1), "UserPromptSubmit")],
      { subagent: { agentId: "agent-1", agentType: "Explore" } },
    );
    expect(hooks.has("UserPromptSubmit")).toBe(false);
    await preToolUse(hooks);
    expect(p.received.map((r) => r.url)).toEqual(["/hooks/0"]);
    expect(p.received[0]?.body).toMatchObject({ agent_id: "agent-1", agent_type: "Explore" });
  });

  describe("a failure", () => {
    it("lets the action go on, or blocks it with onFailure block, without the program's words", async () => {
      const s = await setup();
      const p = await program((_got, res) => json(res, "The callback threw an error.", 500));
      let hooks = await s.hooks([callback(p.url(0), "PreToolUse")]);
      expect(await preToolUse(hooks)).toMatchObject({ decision: null });
      expect(ran(s)[0]).toMatchObject({
        outcome: "error",
        message: "The callback threw an error.",
      });
      hooks = await s.hooks([callback(p.url(0), "PreToolUse", { onFailure: "block" })]);
      const verdict = await preToolUse(hooks);
      expect(verdict.decision).toBe("deny");
      expect(verdict.reason).toContain('failed; blocking because onFailure is "block"');
    });

    it("of an answer that is not JSON is a failure too", async () => {
      const s = await setup();
      const p = await program((_got, res) => json(res, "allow it"));
      const hooks = await s.hooks([callback(p.url(0), "PreToolUse")]);
      expect(await preToolUse(hooks)).toMatchObject({ decision: null });
      expect(ran(s)[0]?.outcome).toBe("error");
    });
  });

  describe("a timeout", () => {
    const quick = { timeout: 0.2 };
    const never = () => {};

    it("blocks a tool call, and the program sees the request go", async () => {
      const s = await setup();
      const p = await program(never);
      const hooks = await s.hooks([callback(p.url(0), "PreToolUse", quick)]);
      const verdict = await preToolUse(hooks);
      expect(verdict.decision).toBe("deny");
      expect(verdict.reason).toContain("did not respond before its timeout");
      expect(ran(s)[0]).toMatchObject({ outcome: "timeout", decision: "deny" });
      // The program sees the connection close a moment later, later still on a busy machine.
      await vi.waitFor(() => expect(p.closed).toEqual(["/hooks/0"]), { timeout: 10_000 });
    });

    it("blocks a prompt, and never blocks after a tool ran, whatever onFailure says", async () => {
      const s = await setup();
      const p = await program(never);
      const hooks = await s.hooks([
        callback(p.url(0), "UserPromptSubmit", quick),
        callback(p.url(1), "PostToolUse", { ...quick, onFailure: "block" }),
      ]);
      const prompt = await hooks.userPromptSubmit({
        text: "hi",
        signal: new AbortController().signal,
      });
      expect(prompt.blocked?.reason).toContain("did not respond before its timeout");
      const after = await hooks.postToolUse({
        turnId: "t1",
        toolCallId: "c1",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: "ok",
        durationMs: 1,
        signal: new AbortController().signal,
      });
      expect(after.notes).toEqual([]);
    });

    it("leaves Stop to the other hooks, and blocks a compaction only with onFailure block", async () => {
      const s = await setup();
      const p = await program((got, res) => {
        if (got.url === "/hooks/1") json(res, { decision: "block", reason: "Run the tests" });
      });
      let hooks = await s.hooks([
        callback(p.url(0), "Stop", quick),
        callback(p.url(1), "Stop"),
        callback(p.url(2), "PreCompact", quick),
      ]);
      const stop = await hooks.stop({
        turnId: "t1",
        lastMessage: "done",
        signal: new AbortController().signal,
      });
      expect(stop).toContain("Run the tests");
      const compact = () =>
        hooks.preCompact({
          trigger: "manual",
          customInstructions: null,
          turnId: null,
          signal: new AbortController().signal,
        });
      expect((await compact()).blocked).toBeNull();
      hooks = await s.hooks([callback(p.url(2), "PreCompact", { ...quick, onFailure: "block" })]);
      expect((await compact()).blocked).not.toBeNull();
    });

    it("follows command hooks' defaults", async () => {
      const s = await setup();
      const p = await program(never);
      const hooks = await s.hooks([callback(p.url(0), "UserPromptSubmit")], {
        timeouts: { promptSubmitMs: 150, commandMs: 60_000 },
      });
      const started = Date.now();
      const prompt = await hooks.userPromptSubmit({
        text: "hi",
        signal: new AbortController().signal,
      });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(prompt.blocked).not.toBeNull();
    });
  });

  it("stop waiting, and let the program know, when the turn is stopped", async () => {
    const s = await setup();
    const p = await program(() => {});
    const hooks = await s.hooks([callback(p.url(0), "PreToolUse")]);
    const controller = new AbortController();
    const pending = preToolUse(hooks, controller.signal);
    // Stopped once the program has the request, not after a fixed time a busy machine can miss.
    await vi.waitFor(() => expect(p.received).toHaveLength(1), { timeout: 10_000 });
    controller.abort();
    expect(await pending).toMatchObject({ decision: null });
    await vi.waitFor(() => expect(p.closed).toEqual(["/hooks/0"]), { timeout: 10_000 });
  });

  it("go straight to the program, whatever proxy the environment names", async () => {
    const p = await program((_got, res) => json(res, {}));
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
    cleanups.push(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    // Node reads NODE_USE_ENV_PROXY when it starts, so the send runs in a process of its own.
    const module = new URL("./callback.ts", import.meta.url).href;
    const code = `const { runCallbackHook } = await import(${JSON.stringify(module)});
const run = await runCallbackHook({ url: ${JSON.stringify(p.url(0))}, authorization: "Bearer x", body: "{}", timeoutMs: 10000 });
process.stdout.write(run.kind);`;
    const env = {
      PATH: process.env.PATH ?? "",
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: proxyUrl,
      http_proxy: proxyUrl,
    };
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code], { env });
    expect(stdout).toBe("output");
    expect(p.received).toHaveLength(1);
    expect(proxied).toBe(0);
  });
});
