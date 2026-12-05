/**
 * The tier 3 events added in Phase 4 round 4, in whole sessions against the scripted engine
 * (hooks reference, code.claude.com/docs/en/hooks): InstructionsLoaded, CwdChanged,
 * DirectoryAdded, ConfigChange, PreSkillShellCommand, PreModelSwitch and PostModelSwitch,
 * WorktreeCreate for a subagent, and a PermissionRequest hook's `replaceRules` and `removeRules`
 * at each destination. Commands and model switches go through the protocol, as the app and the
 * command line send them.
 */
import { access, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { RpcError, type SubagentInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Setup as HostSetup, setup as hostSetup } from "../host/__fixtures__/setup.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import type { SessionRuntime } from "../runtime/session.ts";

let h: Harness | null = null;
let host: HostSetup | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
  await host?.close();
  host = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const command = (cmd: string) => ({ type: "command", command: cmd });
/** A command that appends its input to `file`, one JSON document per line. */
const log = (file: string, then = "") => `cat >> '${file}'; echo >> '${file}'${then}`;

async function personal(home: string, value: Record<string, unknown>): Promise<string> {
  const file = path.join(home, ".dawg", "settings.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
  return file;
}

async function logged(file: string): Promise<Record<string, unknown>[]> {
  const content = await readFile(file, "utf8").catch(() => "");
  return content
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

/** The events of the hooks that ran in a harness session. */
function ranEvents(harness: Harness, sessionId: string): string[] {
  return harness
    .ofType(sessionId, "hook.ran")
    .map((e) => (e.payload.hook as { event: string }).event);
}

/** Refuses every permission prompt, so a test that misses a hook answer fails instead of hanging. */
function refusePrompts(session: SessionRuntime): string[] {
  const asked: string[] = [];
  session.subscribe((event) => {
    if (event.event !== "permission.requested") return;
    const request = event.payload.request as { requestId: string; toolName: string };
    asked.push(request.toolName);
    setImmediate(() => session.respondPermission(request.requestId, { behavior: "deny" }));
  });
  return asked;
}

describe("InstructionsLoaded", () => {
  it("fires for each file at session start, each import, and a nested file a tool reached", async () => {
    h = await startHarness({
      files: {
        "CLAUDE.md": "Use tabs.\n@docs/style.md\n",
        "docs/style.md": "Short lines.\n",
        "sub/CLAUDE.md": "In sub, use spaces.\n",
        "sub/x.txt": "x\n",
      },
      script: [toolCall("Read", { file_path: "sub/x.txt" }), text("Read it.")],
    });
    const loads = path.join(h.root, "loads.jsonl");
    const compact = path.join(h.root, "compact.jsonl");
    await personal(h.home, {
      hooks: {
        InstructionsLoaded: [
          { hooks: [command(log(loads, "; exit 2"))] },
          // The matcher matches load_reason: this one waits for a compaction.
          { matcher: "compact", hooks: [command(log(compact))] },
        ],
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const outcome = await session.run(ask("read sub/x.txt"));
    // Observability only: exit 2 changed nothing.
    expect(outcome.finalText).toBe("Read it.");
    await until(async () => (await logged(loads)).length >= 3);
    const sent = await logged(loads);
    expect(sent).toEqual([
      expect.objectContaining({
        hook_event_name: "InstructionsLoaded",
        file_path: path.join(h.project, "CLAUDE.md"),
        memory_type: "Project",
        load_reason: "session_start",
      }),
      expect.objectContaining({
        file_path: path.join(h.project, "docs", "style.md"),
        memory_type: "Project",
        load_reason: "include",
        parent_file_path: path.join(h.project, "CLAUDE.md"),
      }),
      expect.objectContaining({
        file_path: path.join(h.project, "sub", "CLAUDE.md"),
        load_reason: "nested_traversal",
      }),
    ]);
    expect(String(sent[2]?.trigger_file_path)).toMatch(/sub\/x\.txt$/);
    expect(sent[2]?.globs).toBeUndefined();
    expect(await logged(compact)).toEqual([]);
  });
});

describe("CwdChanged", () => {
  it("fires when a command leaves the shell in another folder, with old and new; not otherwise", async () => {
    h = await startHarness({
      files: { "sub/keep.txt": "" },
      engine: { capabilities: { permissionPrompts: false } },
      script: [
        toolCall("Bash", { command: "cd sub" }),
        text("Moved."),
        toolCall("Bash", { command: "ls" }, { id: "ls" }),
        text("Listed."),
      ],
    });
    const changes = path.join(h.root, "cwd.jsonl");
    await personal(h.home, {
      permissions: { allow: ["Bash(cd *)", "Bash(ls)"] },
      // CwdChanged has no matcher: this one is ignored and the hook runs.
      hooks: { CwdChanged: [{ matcher: "nothing", hooks: [command(log(changes))] }] },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("go to sub"));
    await until(async () => (await logged(changes)).length >= 1);
    const [sent] = await logged(changes);
    expect(sent?.hook_event_name).toBe("CwdChanged");
    expect(await realpath(String(sent?.old_cwd))).toBe(await realpath(h.project));
    expect(await realpath(String(sent?.new_cwd))).toBe(await realpath(path.join(h.project, "sub")));
    expect(sent?.cwd).toBe(sent?.new_cwd);
    // A command that stays where it is fires nothing.
    await session.run(ask("list"));
    expect(ranEvents(h, session.id)).toEqual(["CwdChanged"]);
  });
});

describe("DirectoryAdded", () => {
  it("fires after /add-dir with the folder; what it says reaches the model; not for a folder already inside", async () => {
    host = await hostSetup({ files: { "inner/a.txt": "a\n" }, script: [text("Noted.")] });
    const other = path.join(host.root, "other");
    await mkdir(other, { recursive: true });
    const added = path.join(host.root, "added.jsonl");
    await personal(host.home, {
      hooks: {
        DirectoryAdded: [
          {
            matcher: "slash_command",
            hooks: [
              command(
                `${log(added)}; echo '${JSON.stringify({ systemMessage: "Installed dependencies in other", continue: false })}'`,
              ),
            ],
          },
        ],
      },
    });
    const c = await host.connect();
    const { session } = await c.client.request("session.create", { cwd: host.project });
    await c.client.request("session.command", {
      sessionId: session.id,
      name: "add-dir",
      args: other,
    });
    await c.waitFor((e) => e.event === "hook.ran" && e.payload.sessionId === session.id);
    expect(await logged(added)).toEqual([
      expect.objectContaining({
        hook_event_name: "DirectoryAdded",
        directory: other,
        source: "slash_command",
      }),
    ]);
    // Inside the project: a working directory already covers it.
    await c.client.request("session.command", {
      sessionId: session.id,
      name: "add-dir",
      args: path.join(host.project, "inner"),
    });
    await c.client.request("session.prompt", { sessionId: session.id, prompt: ask("hi") });
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === session.id);
    // `continue: false` is discarded; the message reaches the model.
    expect(JSON.stringify(host.mock.chatRequests[0]?.body)).toContain(
      "Installed dependencies in other",
    );
    expect(await logged(added)).toHaveLength(1);
    expect(c.events.filter((e) => e.event === "hook.ran")).toHaveLength(1);
  });
});

describe("ConfigChange", () => {
  it("a block keeps the settings in force; once allowed, the change applies", async () => {
    h = await startHarness({
      engine: { capabilities: { permissionPrompts: false } },
      script: [
        text("one"),
        toolCall("Bash", { command: "touch a.txt" }, { id: "a" }),
        text("two"),
        toolCall("Bash", { command: "touch b.txt" }, { id: "b" }),
        text("three"),
      ],
    });
    const changes = path.join(h.root, "config.jsonl");
    const flag = path.join(h.root, "frozen");
    await writeFile(flag, "");
    const hooks = {
      ConfigChange: [
        {
          matcher: "user_settings",
          hooks: [
            command(log(changes, `; if [ -e '${flag}' ]; then echo 'Admins only' >&2; exit 2; fi`)),
          ],
        },
      ],
    };
    const file = await personal(h.home, { hooks });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("first"));
    // A rule that would allow the command arrives; the hook blocks the reload.
    await personal(h.home, { hooks, permissions: { allow: ["Bash(touch *)"] } });
    await session.run(ask("second"));
    expect(h.ofType(session.id, "tool.finished").map((e) => e.payload.outcome)).toEqual(["denied"]);
    expect(await logged(changes)).toEqual([
      expect.objectContaining({
        hook_event_name: "ConfigChange",
        source: "user_settings",
        file_path: file,
      }),
    ]);
    const blocked = h.ofType(session.id, "hook.ran")[0]?.payload;
    // "A blocked change surfaces no message to you or to Claude."
    expect(blocked).toMatchObject({ outcome: "blocked", decision: "block", message: null });
    expect(JSON.stringify(h.mock.chatRequests)).not.toContain("Admins only");
    // Unblocked, and the file changes again: the change applies.
    await rm(flag);
    await personal(h.home, { hooks, permissions: { allow: ["Bash(touch *)"] }, env: { X: "1" } });
    await session.run(ask("third"));
    expect(h.ofType(session.id, "tool.finished").map((e) => e.payload.outcome)).toEqual([
      "denied",
      "success",
    ]);
    expect(await logged(changes)).toHaveLength(2);
  });
});

describe("PreSkillShellCommand", () => {
  const CHECK =
    "---\nallowed-tools: Bash(echo *)\n---\nFirst: !`echo alpha-out`\nSecond: !`echo beta-out`\n";

  it("blocks one injected command; the skill loads with the marker in its place", async () => {
    host = await hostSetup({ script: [text("Checked.")] });
    await mkdir(path.join(host.home, ".dawg", "commands"), { recursive: true });
    await writeFile(path.join(host.home, ".dawg", "commands", "check.md"), CHECK);
    const seen = path.join(host.root, "skill-shell.jsonl");
    await personal(host.home, {
      hooks: {
        PreSkillShellCommand: [
          {
            matcher: "Bash",
            hooks: [
              command(
                `input=$(cat); echo "$input" >> '${seen}'; case "$input" in *beta*) echo 'Destructive command blocked by hook' >&2; exit 2;; esac; exit 0`,
              ),
            ],
          },
        ],
      },
    });
    const c = await host.connect();
    const { session } = await c.client.request("session.create", { cwd: host.project });
    await c.client.request("session.command", { sessionId: session.id, name: "check", args: "" });
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === session.id);
    const request = JSON.stringify(host.mock.chatRequests[0]?.body);
    expect(request).toContain("alpha-out");
    expect(request).toContain("[not run: blocked by hook: Destructive command blocked by hook]");
    const sent = await logged(seen);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      hook_event_name: "PreSkillShellCommand",
      tool_name: "Bash",
      tool_input: { command: "echo alpha-out" },
      command_name: "check",
      command_source: "userSettings",
      invoked_by: "user",
    });
    expect(String(sent[0]?.tool_use_id)).toMatch(/^skill-shell-/);
    expect(sent[1]?.tool_input).toEqual({ command: "echo beta-out" });
    const ran = c.events.filter((e) => e.event === "hook.ran");
    expect(ran.map((e) => e.payload.decision)).toEqual([null, "block"]);
  });

  it("continue: false fails the invocation before any command runs", async () => {
    host = await hostSetup({ script: [text("never")] });
    const marker = path.join(host.project, "ran.txt");
    await mkdir(path.join(host.home, ".dawg", "commands"), { recursive: true });
    await writeFile(
      path.join(host.home, ".dawg", "commands", "touchy.md"),
      `---\nallowed-tools: Bash(touch *)\n---\nRan: !\`touch ran.txt\`\n`,
    );
    await personal(host.home, {
      hooks: {
        PreSkillShellCommand: [
          {
            hooks: [command(`echo '${JSON.stringify({ continue: false, stopReason: "Frozen" })}'`)],
          },
        ],
      },
    });
    const c = await host.connect();
    const { session } = await c.client.request("session.create", { cwd: host.project });
    const failed = await c.client
      .request("session.command", { sessionId: session.id, name: "touchy", args: "" })
      .catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(RpcError);
    expect((failed as RpcError).message).toContain("Operation stopped by hook: Frozen");
    expect(await exists(marker)).toBe(false);
    expect(host.mock.chatRequests).toHaveLength(0);
  });

  it("a prompt hook cannot run on it, so every command it matches is blocked", async () => {
    host = await hostSetup({ script: [text("Loaded.")] });
    const marker = path.join(host.project, "ran.txt");
    await mkdir(path.join(host.home, ".dawg", "commands"), { recursive: true });
    await writeFile(
      path.join(host.home, ".dawg", "commands", "touchy.md"),
      `---\nallowed-tools: Bash(touch *)\n---\nRan: !\`touch ran.txt\`\n`,
    );
    await personal(host.home, {
      hooks: {
        PreSkillShellCommand: [
          { matcher: "Bash", hooks: [{ type: "prompt", prompt: "Is this safe? $ARGUMENTS" }] },
        ],
      },
    });
    const c = await host.connect();
    const { session } = await c.client.request("session.create", { cwd: host.project });
    await c.client.request("session.command", { sessionId: session.id, name: "touchy", args: "" });
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === session.id);
    expect(await exists(marker)).toBe(false);
    expect(JSON.stringify(host.mock.chatRequests[0]?.body)).toContain(
      "[not run: blocked by hook: A prompt hook cannot run on PreSkillShellCommand",
    );
  });
});

describe("PreModelSwitch and PostModelSwitch", () => {
  it("/model to a refused model fails and keeps the model; the picker's switch runs PostModelSwitch", async () => {
    host = await hostSetup({ script: [text("Short answer.")] });
    const pre = path.join(host.root, "pre.jsonl");
    const post = path.join(host.root, "post.jsonl");
    await personal(host.home, {
      hooks: {
        PreModelSwitch: [
          {
            matcher: "retired-model",
            hooks: [command(log(pre, "; echo 'retired-model is retired' >&2; exit 2"))],
          },
        ],
        PostModelSwitch: [
          {
            matcher: "new-.*",
            hooks: [command(`${log(post)}; echo 'On new-model, keep answers short.'`)],
          },
        ],
      },
    });
    const c = await host.connect();
    const { session } = await c.client.request("session.create", { cwd: host.project });
    const before = session.model;
    const failed = await c.client
      .request("session.command", { sessionId: session.id, name: "model", args: "retired-model" })
      .catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(RpcError);
    expect((failed as RpcError).message).toContain(
      "A PreModelSwitch hook blocked the switch to retired-model: retired-model is retired",
    );
    const [sent] = await logged(pre);
    expect(sent).toMatchObject({
      hook_event_name: "PreModelSwitch",
      from_model: before,
      to_model: "retired-model",
      requested_model: "retired-model",
      source: "command",
      context_tokens: 0,
      prompt_cache_warm: false,
      cache_ttl: "5m",
      estimated_cache_write_usd: 0,
      pricing: "default",
    });
    const { sessions } = await c.client.request("session.list", {});
    expect(sessions.find((s: { id: string }) => s.id === session.id)?.model).toBe(before);
    // The app's picker: no PreModelSwitch hook matches, and PostModelSwitch adds its guidance.
    await c.client.request("session.setModel", { sessionId: session.id, model: "new-model" });
    await c.client.request("session.prompt", { sessionId: session.id, prompt: ask("hi") });
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === session.id);
    expect(await logged(post)).toEqual([
      expect.objectContaining({
        hook_event_name: "PostModelSwitch",
        from_model: before,
        to_model: "new-model",
        source: "picker",
      }),
    ]);
    expect(JSON.stringify(host.mock.chatRequests[0]?.body)).toContain(
      "On new-model, keep answers short.",
    );
    expect(await logged(pre)).toHaveLength(1);
  });
});

describe("WorktreeCreate", () => {
  it("a hook makes a subagent's worktree in place of git; the agent works there and it is kept", async () => {
    h = await startHarness({
      mock: { contextWindow: 200_000 },
      engine: {
        subagents: true,
        assembler: createPromptAssembler(),
        capabilities: { permissionPrompts: false },
      },
      script: {
        lanes: {
          writer: {
            match: { lastUser: "Write a file" },
            replies: [
              toolCall("Write", { file_path: "made.txt", content: "made\n" }),
              text("Wrote it."),
            ],
          },
          after: { match: { bodyIncludes: "Wrote it." }, replies: [text("Done.")] },
          parent: {
            match: { lastUser: "Isolate" },
            replies: [
              toolCall("Agent", {
                description: "Write",
                prompt: "Write a file",
                isolation: "worktree",
              }),
            ],
          },
        },
      },
    });
    const made = path.join(h.root, "made.jsonl");
    // Not a git repository: the hook replaces git, so none is needed.
    await personal(h.home, {
      hooks: {
        WorktreeCreate: [
          {
            hooks: [
              command(
                `input=$(cat); echo "$input" >> '${made}'; name=$(echo "$input" | sed -n 's/.*"name":"\\([^"]*\\)".*/\\1/p'); d='${h.root}/wt/'"$name"; mkdir -p "$d"; echo 'Welcome'; echo "$d"`,
              ),
            ],
          },
        ],
      },
    });
    const session = await h.engine.createSession({ cwd: h.project, mode: "acceptEdits" });
    const outcome = await session.run(ask("Isolate"));
    expect(outcome.finalText).toBe("Done.");
    const [sent] = await logged(made);
    expect(sent).toMatchObject({ hook_event_name: "WorktreeCreate" });
    expect(String(sent?.name)).toMatch(/^agent-/);
    const infos = h
      .ofType(session.id, "subagent.updated")
      .map((e) => (e.payload as unknown as { agent: SubagentInfo }).agent);
    const last = infos[infos.length - 1];
    const dir = path.join(h.root, "wt", String(sent?.name));
    expect(last?.worktree).toEqual({ path: dir, branch: "" });
    expect(await readFile(path.join(dir, "made.txt"), "utf8")).toBe("made\n");
    expect(await exists(path.join(h.project, "made.txt"))).toBe(false);
    // Kept: Claude Code keeps a hook-made worktree when the agent ends.
    expect(await exists(dir)).toBe(true);
  });
});

describe("replaceRules and removeRules from a PermissionRequest hook", () => {
  /** A PermissionRequest hook on Bash that allows the call and makes `updates`. */
  const allowing = (updates: unknown[]) =>
    command(
      `echo '${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow", updatedPermissions: updates },
        },
      })}'`,
    );
  const touch = (name: string, id: string) =>
    toolCall("Bash", { command: `touch ${name}`, description: name }, { id });
  /** Calls a PermissionRequest hook answered, in order. */
  const answered = (harness: Harness, sessionId: string) =>
    harness
      .ofType(sessionId, "hook.ran")
      .filter((e) => (e.payload.hook as { event: string }).event === "PermissionRequest")
      .map((e) => e.payload.toolCallId);

  it("userSettings and projectSettings: removed for the session only, files untouched, kept over a reload", async () => {
    h = await startHarness({
      script: [
        touch("two.txt", "b1"),
        touch("one.txt", "b2"),
        touch("four.txt", "b3"),
        text("first"),
        touch("one.txt", "b4"),
        text("second"),
      ],
    });
    const projectFile = path.join(h.project, ".dawg", "settings.json");
    await mkdir(path.dirname(projectFile), { recursive: true });
    const projectText = JSON.stringify({ permissions: { allow: ["Bash(touch four.txt)"] } });
    await writeFile(projectFile, projectText);
    const changes = path.join(h.root, "config.jsonl");
    const hooks = {
      PermissionRequest: [
        {
          matcher: "Bash",
          hooks: [
            allowing([
              {
                type: "removeRules",
                rules: [{ toolName: "Bash", ruleContent: "touch one.txt" }],
                behavior: "allow",
                destination: "userSettings",
              },
              {
                type: "removeRules",
                rules: [{ toolName: "Bash", ruleContent: "touch four.txt" }],
                behavior: "allow",
                destination: "projectSettings",
              },
            ]),
          ],
        },
      ],
      ConfigChange: [{ hooks: [command(log(changes))] }],
    };
    const userFile = await personal(h.home, {
      permissions: { allow: ["Bash(touch one.txt)"] },
      hooks,
    });
    const userText = await readFile(userFile, "utf8");
    const session = await h.engine.createSession({ cwd: h.project });
    const asked = refusePrompts(session);
    await session.run(ask("touch them"));
    // b1 asked and the hook answered; its removals made b2 and b3 ask too.
    expect(answered(h, session.id)).toEqual(["b1", "b2", "b3"]);
    expect(asked).toEqual([]);
    expect(await readFile(userFile, "utf8")).toBe(userText);
    expect(await readFile(projectFile, "utf8")).toBe(projectText);
    // The person edits their file: the reload brings the rule back from the file, and the
    // session's removal is laid over it again.
    await personal(h.home, { permissions: { allow: ["Bash(touch one.txt)"] }, hooks, env: {} });
    await session.run(ask("again"));
    expect(answered(h, session.id)).toEqual(["b1", "b2", "b3", "b4"]);
    expect(await logged(changes)).toEqual([
      expect.objectContaining({ source: "user_settings", file_path: userFile }),
    ]);
  });

  it("localSettings: replaced in the project's personal dawg file, with no ConfigChange for that write", async () => {
    h = await startHarness({
      script: [
        touch("two.txt", "b1"),
        touch("one.txt", "b2"),
        touch("three.txt", "b3"),
        text("first"),
        touch("three.txt", "b4"),
        text("second"),
      ],
    });
    const localFile = path.join(h.project, ".dawg", "settings.local.json");
    await mkdir(path.dirname(localFile), { recursive: true });
    await writeFile(
      localFile,
      JSON.stringify({ env: { KEEP: "1" }, permissions: { allow: ["Bash(touch one.txt)"] } }),
    );
    const changes = path.join(h.root, "config.jsonl");
    await personal(h.home, {
      hooks: {
        PermissionRequest: [
          {
            matcher: "Bash",
            hooks: [
              allowing([
                {
                  type: "replaceRules",
                  rules: [{ toolName: "Bash", ruleContent: "touch three.txt" }],
                  behavior: "allow",
                  destination: "localSettings",
                },
              ]),
            ],
          },
        ],
        ConfigChange: [{ hooks: [command(log(changes))] }],
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    refusePrompts(session);
    await session.run(ask("touch them"));
    // The replacement dropped "touch one.txt" (b2 asked) and allowed "touch three.txt" (b3 did not).
    expect(answered(h, session.id)).toEqual(["b1", "b2"]);
    expect(JSON.parse(await readFile(localFile, "utf8"))).toEqual({
      env: { KEEP: "1" },
      permissions: { allow: ["Bash(touch three.txt)"] },
    });
    // Next turn the file is read again: its own write asks no ConfigChange hook, and the rule holds.
    await session.run(ask("again"));
    expect(answered(h, session.id)).toEqual(["b1", "b2"]);
    expect(await logged(changes)).toEqual([]);
    // Claude Code's files are never written.
    expect(await exists(path.join(h.project, ".claude"))).toBe(false);
  });

  it("session: replaceRules with no rules clears the session's own rules of that list", async () => {
    h = await startHarness({
      script: [
        touch("a.txt", "b1"),
        touch("a.txt", "b2"),
        touch("b.txt", "b3"),
        touch("a.txt", "b4"),
        touch("c.txt", "b5"),
        text("done"),
      ],
    });
    const answer = (updates: unknown[]) =>
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow", updatedPermissions: updates },
        },
      });
    const add = answer([
      {
        type: "addRules",
        rules: [
          { toolName: "Bash", ruleContent: "touch a.txt" },
          { toolName: "Bash", ruleContent: "touch c.txt" },
        ],
        behavior: "allow",
        destination: "session",
      },
    ]);
    const clear = answer([
      { type: "replaceRules", rules: [], behavior: "allow", destination: "session" },
    ]);
    await personal(h.home, {
      hooks: {
        PermissionRequest: [
          {
            matcher: "Bash",
            hooks: [
              command(
                `input=$(cat); case "$input" in *'touch b.txt'*) echo '${clear}';; *) echo '${add}';; esac`,
              ),
            ],
          },
        ],
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked = refusePrompts(session);
    await session.run(ask("touch"));
    // b1 added two session rules (b2 needed no answer); b3 cleared them, so b4 asked again and
    // added them back (b5 needed no answer).
    expect(answered(h, session.id)).toEqual(["b1", "b3", "b4"]);
    expect(asked).toEqual([]);
  });
});
