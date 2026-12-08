/**
 * Hooks, round 5 (Phase 4 spec, "Hooks"): FileChanged with its matcher's files and `watchPaths`,
 * `CLAUDE_ENV_FILE` reaching the session's later Bash commands, WorktreeCreate and WorktreeRemove
 * for the app's worktree sessions (with consent), and an agent's own hooks on events other than
 * its tool events. File watching runs on an injected watcher and short debounces, in temporary
 * folders; nothing here reads the person's real files.
 */
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Setup as HostSetup, setup as hostSetup } from "../host/__fixtures__/setup.ts";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import { type CodeTrust, NO_CODE_TRUST } from "../trust/index.ts";
import { createTrustStore } from "../trust/store.ts";
import { AppWorktreeHooks, HOOK_WORKTREES_FILE } from "./app-worktrees.ts";
import { type FileChangeEvent, FileWatcher, matcherFiles, type WatchFolder } from "./file-watch.ts";
import { interpretRun } from "./output.ts";
import { SessionHooks } from "./session-hooks.ts";

const roots: string[] = [];
let h: Harness | null = null;
let host: HostSetup | null = null;
afterEach(async () => {
  vi.useRealTimers();
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
  await host?.close();
  host = null;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  // The real path, as fs reports it (macOS's /var is /private/var).
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-hooks-r5-")));
  roots.push(root);
  return root;
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

/** Lets pending file-system promises settle (fs runs off the timer queue). */
async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Lets file-system promises settle until `done` holds, or five seconds pass; the assertion after
 * it then says what is missing. A busy machine can take longer than a fixed number of turns to
 * answer the watcher's look at the disk. The timers are fake, so this turns the event loop.
 */
async function settleUntil(done: () => boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!done() && Date.now() < end) await new Promise((resolve) => setImmediate(resolve));
  await settle();
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A watch function that records the folders watched and lets a test say a name changed. */
function fakeWatch() {
  const listeners = new Map<string, (name: string | null) => void>();
  const closed: string[] = [];
  const watch: WatchFolder = (folder, listener) => {
    listeners.set(folder, listener);
    return {
      close: () => {
        listeners.delete(folder);
        closed.push(folder);
      },
    };
  };
  return {
    watch,
    closed,
    get folders() {
      return [...listeners.keys()].sort();
    },
    touch(file: string) {
      listeners.get(path.dirname(file))?.(path.basename(file));
    },
  };
}

async function logged(file: string): Promise<Record<string, unknown>[]> {
  const content = await readFile(file, "utf8").catch(() => "");
  return content
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// -----------------------------------------------------------------------------------------------

describe("FileWatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  it("watches each file's folder, debounces, and tells add, change and unlink apart", async () => {
    const root = await tempRoot();
    const file = path.join(root, ".envrc");
    const other = path.join(root, "notes.txt");
    const w = fakeWatch();
    const seen: [string, FileChangeEvent][] = [];
    const watcher = new FileWatcher({
      onChange: (f, e) => seen.push([f, e]),
      watch: w.watch,
      debounceMs: 200,
    });
    watcher.setFixed([file]);
    await settle();
    expect(w.folders).toEqual([root]);
    expect(watcher.files).toEqual([file]);

    // Made: one `add`, however many times the folder says so within the debounce.
    await writeFile(file, "export A=1\n");
    w.touch(file);
    vi.advanceTimersByTime(150);
    w.touch(file);
    vi.advanceTimersByTime(150);
    await settle();
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(50);
    await settleUntil(() => seen.length >= 1);
    expect(seen).toEqual([[file, "add"]]);

    // Changed, then removed. The change is seen before the file goes, or it would read as gone.
    await writeFile(file, "export A=2\n");
    w.touch(file);
    vi.advanceTimersByTime(200);
    await settleUntil(() => seen.length >= 2);
    await rm(file);
    w.touch(file);
    vi.advanceTimersByTime(200);
    await settleUntil(() => seen.length >= 3);
    expect(seen.slice(1)).toEqual([
      [file, "change"],
      [file, "unlink"],
    ]);

    // Another name in the folder is not watched.
    await writeFile(other, "x");
    w.touch(other);
    vi.advanceTimersByTime(500);
    await settle();
    expect(seen).toHaveLength(3);

    watcher.close();
    expect(w.closed).toEqual([root]);
    w.touch(file);
    vi.advanceTimersByTime(500);
    await settle();
    expect(seen).toHaveLength(3);
  });

  it("replaces the watchPaths list, keeps the matcher's files, and stops watching unused folders", async () => {
    const root = await tempRoot();
    const w = fakeWatch();
    const watcher = new FileWatcher({ onChange: () => {}, watch: w.watch });
    const fixed = path.join(root, "a", ".env");
    const dynamicOne = path.join(root, "b", "one.json");
    const dynamicTwo = path.join(root, "c", "two.json");
    for (const folder of ["a", "b", "c"]) await mkdir(path.join(root, folder));
    watcher.setFixed([fixed]);
    watcher.setDynamic([dynamicOne]);
    expect(watcher.files).toEqual([fixed, dynamicOne]);
    expect(w.folders).toEqual([path.join(root, "a"), path.join(root, "b")]);
    watcher.setDynamic([dynamicTwo]);
    expect(watcher.files).toEqual([fixed, dynamicTwo]);
    expect(w.closed).toEqual([path.join(root, "b")]);
    // An empty list clears it.
    watcher.setDynamic([]);
    expect(watcher.files).toEqual([fixed]);
    watcher.close();
  });

  // Round 5 (review): a watchPaths entry whose folder is not there yet.
  it("watches a missing folder from the nearest one above, moving down as folders appear", async () => {
    const root = await tempRoot();
    const w = fakeWatch();
    const seen: [string, FileChangeEvent][] = [];
    const watcher = new FileWatcher({
      onChange: (f, e) => seen.push([f, e]),
      watch: w.watch,
      debounceMs: 200,
    });
    const file = path.join(root, "build", "out", "status.json");
    watcher.setDynamic([file]);
    await settle();
    expect(w.folders).toEqual([root]);

    // Another name above changes nothing.
    await mkdir(path.join(root, "src"));
    w.touch(path.join(root, "src"));
    expect(w.folders).toEqual([root]);

    // One folder on the way: the watch moves down a step.
    await mkdir(path.join(root, "build"));
    w.touch(path.join(root, "build"));
    expect(w.folders).toEqual([path.join(root, "build")]);
    expect(w.closed).toEqual([root]);

    // The file's folder appears with the file already in it: that counts as added.
    await mkdir(path.join(root, "build", "out"));
    await writeFile(file, "{}");
    w.touch(path.join(root, "build", "out"));
    expect(w.folders).toEqual([path.join(root, "build", "out")]);
    vi.advanceTimersByTime(200);
    await settleUntil(() => seen.length >= 1);
    expect(seen).toEqual([[file, "add"]]);

    // The folder goes with the file: watched from above again.
    await rm(path.join(root, "build"), { recursive: true });
    w.touch(file);
    vi.advanceTimersByTime(200);
    await settleUntil(() => seen.length >= 2);
    expect(seen.at(-1)).toEqual([file, "unlink"]);
    expect(w.folders).toEqual([root]);
    watcher.close();
  });

  it("does not watch a folder too far below any that exists", async () => {
    const root = await tempRoot();
    const w = fakeWatch();
    const watcher = new FileWatcher({ onChange: () => {}, watch: w.watch });
    const deep = path.join(root, ...Array.from({ length: 12 }, (_, i) => `d${i}`), "x.json");
    watcher.setDynamic([deep]);
    expect(w.folders).toEqual([]);
    watcher.close();
  });
});

describe("a FileChanged matcher's files", () => {
  it("are the literal names it splits on |, in the working folder", () => {
    expect(matcherFiles(".envrc|.env", "/work")).toEqual(["/work/.envrc", "/work/.env"]);
    // `*` is a file named `*`, as documented; paths and empty names name nothing.
    expect(matcherFiles("*", "/work")).toEqual(["/work/*"]);
    expect(matcherFiles(" a.json | sub/b.json | .. |", "/work")).toEqual(["/work/a.json"]);
    expect(matcherFiles(null, "/work")).toEqual([]);
    expect(matcherFiles("", "/work")).toEqual([]);
  });
});

describe("watchPaths in a hook's output", () => {
  it("is read for SessionStart, CwdChanged and FileChanged only, absolute paths kept", () => {
    const json = (event: string, extra: Record<string, unknown>) =>
      interpretRun(event, {} as never, {
        exitCode: 0,
        stdout: JSON.stringify(extra),
        stderr: "",
        timedOut: false,
        startError: null,
        aborted: false,
        durationMs: 1,
      });
    const out = json("SessionStart", {
      hookSpecificOutput: { hookEventName: "SessionStart", watchPaths: ["/a/b.json", "rel.json"] },
    });
    expect(out.watchPaths).toEqual(["/a/b.json"]);
    expect(json("CwdChanged", { watchPaths: [] }).watchPaths).toEqual([]);
    expect(json("FileChanged", { watchPaths: ["/x"] }).watchPaths).toEqual(["/x"]);
    expect(json("Stop", { watchPaths: ["/x"] }).watchPaths).toBeNull();
    expect(json("SessionStart", {}).watchPaths).toBeNull();
  });
});

// -----------------------------------------------------------------------------------------------

describe("FileChanged and CLAUDE_ENV_FILE in a session's hooks", () => {
  async function prepare(hooksValue: Record<string, unknown>) {
    const root = await tempRoot();
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    const elsewhere = path.join(root, "elsewhere");
    const envDir = path.join(root, "session", "hook-env");
    await mkdir(project, { recursive: true });
    await mkdir(elsewhere, { recursive: true });
    await mkdir(path.join(home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(home, ".dawg", "settings.json"),
      JSON.stringify({ hooks: hooksValue }),
    );
    const w = fakeWatch();
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const make = async (watchFiles: boolean) => {
      const hooks = new SessionHooks({
        sessionId: "s1",
        cwd: project,
        projectDir: project,
        homeDir: home,
        transcriptPath: path.join(root, "s1.jsonl"),
        trust: NO_CODE_TRUST,
        env: () => ({}),
        mode: () => "default",
        emit: ((event: string, fields: Record<string, unknown>) =>
          events.push({ event, fields })) as never,
        queueNote: () => {},
        now: Date.now,
        envDir,
        ...(watchFiles ? { watchFiles: { watch: w.watch, debounceMs: 20 } } : {}),
      });
      await hooks.reload();
      return hooks;
    };
    return { root, home, project, elsewhere, envDir, w, events, make };
  }

  it("watches the matcher's files and watchPaths, runs on a change, and writes the env files", async () => {
    const root = await tempRoot();
    const log = path.join(root, "file-changed.jsonl");
    const extra = path.join(root, "extra", "config.json");
    const s = await prepare({
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: `echo 'export FROM_START=yes' >> "$CLAUDE_ENV_FILE"; echo '${JSON.stringify({
                hookSpecificOutput: { hookEventName: "SessionStart", watchPaths: [extra] },
              })}'`,
            },
          ],
        },
      ],
      FileChanged: [
        {
          matcher: ".envrc|.env",
          hooks: [
            {
              type: "command",
              command: `cat >> '${log}'; echo >> '${log}'; echo 'export FROM_ENVRC=1' >> "$CLAUDE_ENV_FILE"`,
            },
          ],
        },
      ],
      CwdChanged: [{ hooks: [{ type: "command", command: "true" }] }],
    });
    const hooks = await s.make(true);
    expect(hooks.watchedFiles).toEqual([
      path.join(s.project, ".envrc"),
      path.join(s.project, ".env"),
    ]);

    await hooks.resetEnvFiles("startup");
    await hooks.sessionStart({ source: "startup", model: null });
    expect(hooks.watchedFiles).toContain(extra);
    const sessionFile = path.join(s.envDir, "session.sh");
    expect(hooks.envFiles()).toEqual([sessionFile]);
    expect(await readFile(sessionFile, "utf8")).toContain("export FROM_START=yes");

    await writeFile(path.join(s.project, ".envrc"), "export A=1\n");
    s.w.touch(path.join(s.project, ".envrc"));
    await until(async () => (await logged(log)).length === 1);
    expect((await logged(log))[0]).toMatchObject({
      hook_event_name: "FileChanged",
      file_path: path.join(s.project, ".envrc"),
      event: "add",
      session_id: "s1",
    });
    const cwdFile = path.join(s.envDir, "cwd.sh");
    // The hook writes its log line before the env file: wait for the rest of its command.
    await until(async () =>
      (await readFile(cwdFile, "utf8").catch(() => "")).includes("export FROM_ENVRC=1"),
    );
    expect(hooks.envFiles()).toEqual([sessionFile, cwdFile]);

    // A change of folder: the matcher's names are watched there, and the cwd env file is emptied.
    await hooks.cwdChanged({ oldCwd: s.project, newCwd: s.elsewhere, turnId: null });
    expect(hooks.watchedFiles).toEqual([
      path.join(s.elsewhere, ".envrc"),
      path.join(s.elsewhere, ".env"),
      extra,
    ]);
    expect(await readFile(cwdFile, "utf8")).toBe("");

    // A new opening starts the env files again; a compaction keeps them.
    await hooks.resetEnvFiles("compact");
    expect(await exists(sessionFile)).toBe(true);
    await hooks.resetEnvFiles("resume");
    expect(await exists(sessionFile)).toBe(false);

    hooks.close();
    expect(s.w.folders).toEqual([]);
  });

  it("watches nothing in a session that does not watch, or until something names a file", async () => {
    const s = await prepare({ FileChanged: [{ hooks: [{ type: "command", command: "true" }] }] });
    const unwatched = await s.make(false);
    expect(unwatched.watchedFiles).toEqual([]);
    unwatched.close();
    // No matcher and no watchPaths yet: no watcher at all.
    const watching = await s.make(true);
    expect(watching.watchedFiles).toEqual([]);
    expect(s.w.folders).toEqual([]);
    watching.close();
  });
});

describe("CLAUDE_ENV_FILE in a session", () => {
  it("reaches the session's later Bash commands", async () => {
    h = await startHarness({
      script: [
        toolCall("Bash", { command: 'echo "value=$DAWG_R5_FROM_HOOK"', description: "Show it" }),
        text("done"),
      ],
    });
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: `echo 'export DAWG_R5_FROM_HOOK=hello' >> "$CLAUDE_ENV_FILE"`,
                },
              ],
            },
          ],
        },
      }),
    );
    const session = await h.engine.createSession({ cwd: h.project, mode: "bypassPermissions" });
    await session.run({ content: [{ type: "text", text: "Show it" }] });
    const result = h
      .ofType(session.id, "tool.finished")
      .map((e) =>
        ((e.payload.content ?? []) as { text?: string }[]).map((p) => p.text ?? "").join(""),
      )
      .join("\n");
    expect(result).toContain("value=hello");
  });
});

// -----------------------------------------------------------------------------------------------

describe("WorktreeCreate and WorktreeRemove for the app's worktree sessions", () => {
  async function prepare(trust: (root: string) => CodeTrust | Promise<CodeTrust>) {
    const root = await tempRoot();
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    const storeRoot = path.join(root, "store");
    const made = path.join(root, "made", "feature");
    await mkdir(home, { recursive: true });
    await mkdir(path.join(project, ".claude"), { recursive: true });
    const log = path.join(root, "hooks.jsonl");
    await writeFile(
      path.join(project, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          WorktreeCreate: [
            {
              hooks: [
                {
                  type: "command",
                  command: `cat >> '${log}'; echo >> '${log}'; mkdir -p '${made}'; echo '${made}'`,
                },
              ],
            },
          ],
          WorktreeRemove: [
            {
              hooks: [
                {
                  type: "command",
                  command: `cat >> '${log}'; echo >> '${log}'; rm -rf '${made}'`,
                },
              ],
            },
          ],
        },
      }),
    );
    const hooks = new AppWorktreeHooks({
      homeDir: home,
      storeRoot,
      trust: await trust(root),
      now: Date.now,
    });
    return { root, home, project, storeRoot, made, log, hooks };
  }

  it("wait for approval of the project's code, and git makes the worktree meanwhile", async () => {
    const s = await prepare(() => NO_CODE_TRUST);
    expect(await s.hooks.create(s.project, "feature")).toEqual({
      path: null,
      waitingForApproval: true,
    });
    expect(await exists(s.made)).toBe(false);
    // Nothing a hook made: removal is git's, as before.
    expect(await s.hooks.remove(s.project, s.made, null)).toEqual({
      handled: false,
      removed: false,
      reason: null,
    });
  });

  it("replace git once approved, and remove only what they made", async () => {
    const s = await prepare(async (root) => {
      const store = createTrustStore({
        storeRoot: path.join(root, "store"),
        homeDir: path.join(root, "home"),
      });
      return store;
    });
    // Approve the project's code as the person would.
    const trust = createTrustStore({ storeRoot: s.storeRoot, homeDir: s.home });
    const approval = await trust.approval(s.project);
    expect(approval?.approved).toBe(false);
    await trust.decide(s.project, approval?.hash ?? "", true);

    const created = await s.hooks.create(s.project, "feature");
    expect(created).toEqual({ path: s.made, waitingForApproval: false });
    expect(await exists(s.made)).toBe(true);
    const record = JSON.parse(await readFile(path.join(s.storeRoot, HOOK_WORKTREES_FILE), "utf8"));
    expect(record.worktrees).toEqual([{ projectDir: s.project, path: s.made }]);

    // Another folder the app made with git: not the hooks' to remove.
    const other = path.join(s.root, "other");
    await mkdir(other);
    expect((await s.hooks.remove(s.project, other, "session-1")).handled).toBe(false);
    expect(await exists(other)).toBe(true);

    // Round 5 (review): archiving or deleting the session keeps it, saying where it is.
    expect(await s.hooks.remove(s.project, s.made, "session-1")).toEqual({
      handled: true,
      removed: false,
      reason: `a project hook made it, so it stays at ${s.made} for you to remove when you are done with it.`,
    });
    expect(await exists(s.made)).toBe(true);
    expect(await s.hooks.remove(s.project, s.made, "session-1", true)).toEqual({
      handled: true,
      removed: true,
      reason: null,
    });
    expect(await exists(s.made)).toBe(false);
    const inputs = await logged(s.log);
    expect(inputs.map((i) => i.hook_event_name)).toEqual(["WorktreeCreate", "WorktreeRemove"]);
    expect(inputs[0]).toMatchObject({ name: "feature", session_id: "" });
    expect(inputs[1]).toMatchObject({ worktree_path: s.made, session_id: "session-1" });
    // Forgotten once removed.
    expect((await s.hooks.remove(s.project, s.made, null)).handled).toBe(false);
  });

  it("fail the creation when a hook prints no path, and keep a folder a remove hook leaves", async () => {
    const root = await tempRoot();
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    const made = path.join(root, "made");
    await mkdir(path.join(home, ".dawg"), { recursive: true });
    await mkdir(project, { recursive: true });
    const write = (create: string, remove: string) =>
      writeFile(
        path.join(home, ".dawg", "settings.json"),
        JSON.stringify({
          hooks: {
            WorktreeCreate: [{ hooks: [{ type: "command", command: create }] }],
            WorktreeRemove: [{ hooks: [{ type: "command", command: remove }] }],
          },
        }),
      );
    const hooks = new AppWorktreeHooks({
      homeDir: home,
      storeRoot: path.join(root, "store"),
      trust: NO_CODE_TRUST,
      now: Date.now,
    });
    await write("true", "true");
    await expect(hooks.create(project, "x")).rejects.toMatchObject({ code: "InvalidState" });

    await write(`mkdir -p '${made}'; echo '${made}'`, "true");
    expect((await hooks.create(project, "x")).path).toBe(made);
    const kept = await hooks.remove(project, made, null, true);
    expect(kept).toMatchObject({ handled: true, removed: false });
    expect(kept.reason).toContain("left the folder in place");
    expect(await exists(made)).toBe(true);
  });

  it("travel as worktreeHooks.create and worktreeHooks.remove", async () => {
    host = await hostSetup({});
    const made = path.join(host.root, "made");
    await mkdir(path.join(host.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(host.home, ".dawg", "settings.json"),
      JSON.stringify({
        hooks: {
          WorktreeCreate: [
            { hooks: [{ type: "command", command: `mkdir -p '${made}'; echo '${made}'` }] },
          ],
          WorktreeRemove: [{ hooks: [{ type: "command", command: `rm -rf '${made}'` }] }],
        },
      }),
    );
    const c = await host.connect();
    const created = await c.client.request("worktreeHooks.create", {
      projectDir: host.project,
      name: "feature",
    });
    expect(created).toEqual({ path: made, waitingForApproval: false });
    const kept = await c.client.request("worktreeHooks.remove", {
      projectDir: host.project,
      worktreePath: created.path ?? "",
    });
    expect(kept).toMatchObject({ handled: true, removed: false });
    expect(await exists(made)).toBe(true);
    const removed = await c.client.request("worktreeHooks.remove", {
      projectDir: host.project,
      worktreePath: created.path ?? "",
      confirmed: true,
    });
    expect(removed).toEqual({ handled: true, removed: true, reason: null });
    expect(await exists(made)).toBe(false);
  });
});

// -----------------------------------------------------------------------------------------------

describe("an agent's own hooks on events other than its tool events", () => {
  it("run inside the agent's session, while the settings' hooks stay on tool events", async () => {
    h = await startHarness({
      engine: { subagents: true },
      mock: { contextWindow: 200_000 },
      script: {
        lanes: {
          child: { match: { lastUser: "TASK" }, replies: [text("child done")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [
              toolCall("Agent", { description: "Child", prompt: "TASK", subagent_type: "batcher" }),
              text("done"),
            ],
          },
        },
      },
    });
    const log = path.join(h.root, "agent-hooks.jsonl");
    const dir = path.join(h.home, ".dawg", "agents");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "batcher.md"),
      [
        "---",
        "name: batcher",
        "description: Batches",
        "background: false",
        "hooks:",
        "  InstructionsLoaded:",
        "    - hooks:",
        `        - type: command`,
        `          command: "cat >> '${log}'; echo >> '${log}'"`,
        // The agent's session closes as soon as its turn ends, which stops a hook still running
        // in the background; the mock answers faster than a busy machine starts one. Its Stop
        // hook (run as SubagentStop, before the close) waits until the log has an entry.
        "  Stop:",
        "    - hooks:",
        `        - type: command`,
        `          command: "until [ -s '${log}' ]; do sleep 0.02; done"`,
        "          timeout: 10",
        "---",
        "Do the task.",
        "",
      ].join("\n"),
    );
    // The settings' InstructionsLoaded hook is the main session's, not the agent's.
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    const settingsLog = path.join(h.root, "settings-hooks.jsonl");
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({
        hooks: {
          InstructionsLoaded: [
            {
              hooks: [
                { type: "command", command: `cat >> '${settingsLog}'; echo >> '${settingsLog}'` },
              ],
            },
          ],
        },
      }),
    );
    await writeFile(path.join(h.project, "CLAUDE.md"), "Use tabs.\n");
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run({ content: [{ type: "text", text: "Go" }] });
    await until(async () => (await logged(log)).length > 0);
    const own = await logged(log);
    expect(own.every((i) => i.hook_event_name === "InstructionsLoaded")).toBe(true);
    expect(own[0]).toMatchObject({ agent_type: "batcher" });
    // The settings' hook ran for the main session only.
    const fromSettings = await logged(settingsLog);
    expect(fromSettings.every((i) => i.agent_id === undefined)).toBe(true);
  });
});
