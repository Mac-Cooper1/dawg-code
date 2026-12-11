/**
 * The status line: the runner's debounce, cancelling, timeout, output and consent (with fake
 * timers and a fake command), the JSON it reads, its consent definitions, and a real command on a
 * whole engine.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { StatusLineConfig } from "@dawg/compat";
import { text, toolCall } from "@dawg/mock-model";
import type { PullRequest, PullRequestStatus, SessionSnapshot, StatusLine } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandRun, CommandSpec } from "../hooks/command.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import { isStreamingEvent, type LoggedEvent } from "../runtime/event-log.ts";
import { SessionWork } from "../runtime/work.ts";
import { statusLineInput } from "./input.ts";
import {
  outputLines,
  STATUS_LINE_DEBOUNCE_MS,
  STATUS_LINE_MAX_LINES,
  StatusLineRunner,
} from "./runner.ts";
import { statusLineDefinitions, statusLineIdsIn } from "./trust.ts";

const config = (command = "line.sh", extra: Partial<StatusLineConfig> = {}): StatusLineConfig => ({
  command,
  padding: 0,
  refreshInterval: null,
  hideVimModeIndicator: false,
  source: { path: "/home/.dawg/settings.json", origin: "dawg", scope: "user" },
  status: "loaded",
  notes: [],
  ...extra,
});

function ok(stdout: string): CommandRun {
  return {
    exitCode: 0,
    stdout,
    stderr: "",
    timedOut: false,
    startError: null,
    aborted: false,
    durationMs: 1,
  };
}

interface Fake {
  runner: StatusLineRunner;
  shown: (StatusLine | null)[];
  runs: CommandSpec[];
  setting: { config: StatusLineConfig | null; allowed: boolean };
  /** How many times the setting and its consent were read. */
  loads(): number;
  /** Answers the latest run. */
  answer(result: CommandRun): void;
}

function fake(): Fake {
  const shown: (StatusLine | null)[] = [];
  const runs: CommandSpec[] = [];
  const waiting: ((result: CommandRun) => void)[] = [];
  const setting = { config: config() as StatusLineConfig | null, allowed: true };
  let loads = 0;
  const runner = new StatusLineRunner({
    load: async () => {
      loads += 1;
      return setting;
    },
    input: () => ({ session_id: "s" }),
    cwd: () => "/project",
    env: () => ({ HOME: "/home" }),
    emit: (line) => shown.push(line),
    now: () => 1000,
    run: (spec) =>
      new Promise<CommandRun>((resolve) => {
        runs.push(spec);
        const settle = (result: CommandRun) => resolve(result);
        spec.signal?.addEventListener("abort", () =>
          resolve({ ...ok(""), exitCode: null, aborted: true }),
        );
        waiting.push(settle);
      }),
  });
  return {
    runner,
    shown,
    runs,
    setting,
    loads: () => loads,
    answer: (result) => waiting.at(-1)?.(result),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the runner", () => {
  it("runs once after a burst of triggers settles, 300 ms after the last", async () => {
    vi.useFakeTimers();
    const f = fake();
    f.runner.trigger();
    await vi.advanceTimersByTimeAsync(200);
    f.runner.trigger();
    await vi.advanceTimersByTimeAsync(200);
    f.runner.trigger();
    expect(f.runs).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(STATUS_LINE_DEBOUNCE_MS);
    expect(f.runs).toHaveLength(1);
    expect(JSON.parse(f.runs[0]?.stdin ?? "")).toEqual({ session_id: "s" });
    expect(f.runs[0]?.env.COLUMNS).toBe("100");
    f.answer(ok("\u001b[32mmain\u001b[0m ready\n\n"));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.shown).toEqual([
      {
        command: "line.sh",
        source: config().source,
        padding: 0,
        lines: ["\u001b[32mmain\u001b[0m ready"],
        problem: null,
        needsApproval: false,
        updatedAt: 1000,
      },
    ]);
    f.runner.close();
  });

  it("stops a run still going when the next one starts", async () => {
    const f = fake();
    const first = f.runner.runNow();
    await vi.waitFor(() => expect(f.runs).toHaveLength(1));
    const second = f.runner.runNow();
    await first;
    await vi.waitFor(() => expect(f.runs).toHaveLength(2));
    expect(f.runs[0]?.signal?.aborted).toBe(true);
    f.answer(ok("two"));
    await second;
    expect(f.shown.map((line) => line?.lines)).toEqual([["two"]]);
    f.runner.close();
  });

  it("blanks the line and says why on a timeout, a failure or no output", async () => {
    const f = fake();
    const run = f.runner.runNow();
    await vi.waitFor(() => expect(f.runs).toHaveLength(1));
    expect(f.runs[0]?.timeoutMs).toBe(5000);
    f.answer({ ...ok("late"), exitCode: null, timedOut: true });
    await run;
    expect(f.shown.at(-1)).toMatchObject({
      lines: [],
      problem: "The status line command took longer than 5 seconds, so it was stopped.",
    });
    const failed = f.runner.runNow();
    await vi.waitFor(() => expect(f.runs).toHaveLength(2));
    f.answer({ ...ok("half"), exitCode: 2 });
    await failed;
    expect(f.shown.at(-1)?.problem).toBe("The status line command exited with code 2.");
    const empty = f.runner.runNow();
    await vi.waitFor(() => expect(f.runs).toHaveLength(3));
    f.answer(ok(""));
    await empty;
    expect(f.shown.at(-1)).toMatchObject({ lines: [], problem: null, updatedAt: null });
    f.runner.close();
  });

  it("waits for consent without running anything", async () => {
    const f = fake();
    f.setting.allowed = false;
    await f.runner.runNow();
    expect(f.runs).toEqual([]);
    expect(f.shown).toEqual([
      expect.objectContaining({ needsApproval: true, lines: [], updatedAt: null }),
    ]);
    // Approved: the next run goes ahead.
    f.setting.allowed = true;
    const run = f.runner.runNow();
    await vi.waitFor(() => expect(f.runs).toHaveLength(1));
    f.answer(ok("now"));
    await run;
    expect(f.shown.at(-1)).toMatchObject({ needsApproval: false, lines: ["now"] });
    f.runner.close();
  });

  it("goes away when the setting does, and runs a new command at once", async () => {
    vi.useFakeTimers();
    const f = fake();
    f.setting.config = null;
    await f.runner.runNow();
    expect(f.shown).toEqual([]);
    f.setting.config = config("other.sh");
    const refreshed = f.runner.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.runs.map((r) => r.command)).toEqual(["other.sh"]);
    f.answer(ok("hi"));
    await refreshed;
    f.setting.config = null;
    await f.runner.runNow();
    expect(f.shown.at(-1)).toBeNull();
    f.runner.close();
  });

  it("runs on its refreshInterval as well", async () => {
    vi.useFakeTimers();
    const f = fake();
    f.setting.config = config("clock.sh", { refreshInterval: 2 });
    const first = f.runner.runNow();
    await vi.advanceTimersByTimeAsync(0);
    f.answer(ok("1"));
    await first;
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.runs).toHaveLength(2);
    f.runner.close();
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.runs).toHaveLength(2);
  });

  it("tells clients only when what shows changes, not when it was printed", async () => {
    let now = 1000;
    let output = "same";
    const shown: (StatusLine | null)[] = [];
    const runner = new StatusLineRunner({
      load: async () => ({ config: config(), allowed: true }),
      input: () => ({}),
      cwd: () => "/project",
      env: () => ({}),
      emit: (line) => shown.push(line),
      now: () => now,
      run: async () => ok(output),
    });
    await runner.runNow();
    now = 2000;
    await runner.runNow();
    expect(shown).toHaveLength(1);
    expect(runner.current()?.updatedAt).toBe(1000);
    output = "new";
    await runner.runNow();
    expect(shown.map((line) => [line?.lines, line?.updatedAt])).toEqual([
      [["same"], 1000],
      [["new"], 2000],
    ]);
    runner.close();
  });

  it("keeps a huge refreshInterval to an hour, where a timer would fire every millisecond", async () => {
    vi.useFakeTimers();
    const f = fake();
    // As a reader that did not cap it would hand it over: past a timer's 24.8-day limit.
    f.setting.config = config("clock.sh", { refreshInterval: 3_000_000 });
    const first = f.runner.runNow();
    await vi.advanceTimersByTimeAsync(0);
    f.answer(ok("1"));
    await first;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.runs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3600 * 1000);
    expect(f.runs).toHaveLength(2);
    f.runner.close();
  });

  it("sets no refresh timer while the command waits for consent", async () => {
    vi.useFakeTimers();
    const f = fake();
    f.setting.config = config("clock.sh", { refreshInterval: 1 });
    f.setting.allowed = false;
    await f.runner.runNow();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.loads()).toBe(1);
    expect(f.runs).toHaveLength(0);
    // Once it may run, the timer starts with the next run.
    f.setting.allowed = true;
    const next = f.runner.runNow();
    await vi.advanceTimersByTimeAsync(0);
    f.answer(ok("1"));
    await next;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.runs).toHaveLength(2);
    f.runner.close();
  });

  it("keeps at most 16 lines", () => {
    const many = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    expect(outputLines(many)).toHaveLength(STATUS_LINE_MAX_LINES);
    expect(outputLines("a\r\nb\r\n")).toEqual(["a", "b"]);
  });
});

describe("the JSON it reads", () => {
  const snapshot = (over: Partial<SessionSnapshot["session"]> = {}): SessionSnapshot => ({
    session: {
      id: "s-1",
      title: null,
      cwd: "/p/wt",
      projectDir: "/p",
      createdAt: 0,
      lastActivityAt: 0,
      status: "idle",
      queuePosition: null,
      mode: "default",
      model: "qwen",
      effort: "high",
      archived: false,
      forkedFrom: null,
      lastSeq: 1,
      ...over,
    },
    modelInfo: {
      id: "qwen",
      contextWindow: 100_000,
      vision: false,
      reasoning: true,
      effortLevels: ["low", "high"],
    },
    additionalDirectories: ["/extra"],
    tasks: [],
    usage: null,
    pending: [],
    activeTurnId: null,
    commands: [],
    background: [],
  });

  it("fills what dawg knows and follows the docs for what it does not", () => {
    const input = statusLineInput({
      snapshot: snapshot(),
      transcriptPath: "/store/s-1.jsonl",
      version: "1.2.3",
      outputStyle: "Concise",
      openedAt: 1000,
      now: 4000,
    });
    expect(input).toMatchObject({
      cwd: "/p/wt",
      session_id: "s-1",
      transcript_path: "/store/s-1.jsonl",
      model: { id: "qwen", display_name: "qwen" },
      workspace: { current_dir: "/p/wt", project_dir: "/p", added_dirs: ["/extra"] },
      version: "1.2.3",
      output_style: { name: "Concise" },
      cost: { total_cost_usd: 0, total_duration_ms: 3000 },
      context_window: {
        total_input_tokens: 0,
        context_window_size: 100_000,
        used_percentage: null,
        remaining_percentage: null,
        current_usage: null,
      },
      exceeds_200k_tokens: false,
      effort: { level: "high" },
      thinking: { enabled: true },
      worktree: { name: "wt", path: "/p/wt", original_cwd: "/p" },
    });
    for (const absent of ["session_name", "rate_limits", "prompt_cache", "vim", "pr", "agent"]) {
      expect(input, absent).not.toHaveProperty(absent);
    }
  });

  it("fills workspace.repo and pr from the pull request lookup (round 6)", () => {
    const base = snapshot();
    const pullRequest: PullRequest = {
      number: 12,
      title: "Fix it",
      url: "https://github.com/me/tally/pull/12",
      state: "open",
      reviewDecision: "changes-requested",
      headBranch: "fix",
      baseBranch: "main",
      checks: [],
    };
    const status: PullRequestStatus = {
      branch: "fix",
      repo: { host: "github.com", owner: "me", name: "tally" },
      pullRequest,
      problem: null,
      checkedAt: 1,
      checking: false,
    };
    const read = (over: Partial<PullRequestStatus>) =>
      statusLineInput({
        snapshot: { ...base, pullRequest: { ...status, ...over } },
        transcriptPath: "/t.jsonl",
        version: "1",
        outputStyle: "default",
        openedAt: 0,
        now: 0,
      });
    const input = read({});
    expect(input.workspace).toEqual({
      current_dir: "/p/wt",
      project_dir: "/p",
      added_dirs: ["/extra"],
      repo: { host: "github.com", owner: "me", name: "tally" },
    });
    // GitHub's pull requests have no `kind`: the docs give it for GitLab merge requests only.
    expect(input.pr).toEqual({
      number: 12,
      url: "https://github.com/me/tally/pull/12",
      review_state: "changes_requested",
    });
    const pr = (over: Partial<PullRequest>) =>
      read({ pullRequest: { ...pullRequest, ...over } }).pr as Record<string, unknown> | undefined;
    expect(pr({ reviewDecision: "approved" })?.review_state).toBe("approved");
    expect(pr({ reviewDecision: "review-required" })?.review_state).toBe("pending");
    expect(pr({ state: "draft" })?.review_state).toBe("draft");
    expect(pr({ reviewDecision: null })).not.toHaveProperty("review_state");
    // Gone once merged or closed, and absent until found.
    expect(pr({ state: "merged" })).toBeUndefined();
    expect(pr({ state: "closed" })).toBeUndefined();
    expect(read({ pullRequest: null })).not.toHaveProperty("pr");
    expect(read({ repo: null, pullRequest: null }).workspace).not.toHaveProperty("repo");
  });

  it("fills pr with kind mr for a GitLab merge request, and git_worktree (round 8)", () => {
    const base = snapshot();
    const mergeRequest: PullRequest = {
      number: 7,
      title: "Fix it",
      url: "https://gitlab.com/group/sub/tally/-/merge_requests/7",
      state: "open",
      reviewDecision: null,
      headBranch: "fix",
      baseBranch: "main",
      checks: [],
      kind: "mr",
      mergeable: false,
    };
    const read = (over: Partial<PullRequest>, gitWorktree: string | null = null) =>
      statusLineInput({
        snapshot: {
          ...base,
          pullRequest: {
            branch: "fix",
            repo: { host: "gitlab.com", owner: "group/sub", name: "tally" },
            pullRequest: { ...mergeRequest, ...over },
            problem: null,
            checkedAt: 1,
            checking: false,
            kind: "mr",
          },
        },
        transcriptPath: "/t.jsonl",
        version: "1",
        outputStyle: "default",
        openedAt: 0,
        now: 0,
        gitWorktree,
      });
    // As documented: approved when GitLab reports it mergeable, pending otherwise, draft for one.
    expect(read({}).pr).toEqual({
      number: 7,
      url: "https://gitlab.com/group/sub/tally/-/merge_requests/7",
      review_state: "pending",
      kind: "mr",
    });
    expect((read({ mergeable: true }).pr as { review_state?: string }).review_state).toBe(
      "approved",
    );
    expect(
      (read({ state: "draft", mergeable: true }).pr as { review_state?: string }).review_state,
    ).toBe("draft");
    expect(read({ state: "merged" })).not.toHaveProperty("pr");
    // Only inside a linked worktree.
    expect(read({}).workspace).not.toHaveProperty("git_worktree");
    expect(read({}, "feature-xyz").workspace).toMatchObject({ git_worktree: "feature-xyz" });
  });

  it("counts the context from the last reply", () => {
    const base = snapshot({ title: "Fix it", agent: "reviewer" });
    const input = statusLineInput({
      snapshot: {
        ...base,
        usage: {
          contextWindow: 100_000,
          contextUsed: 30_000,
          last: {
            promptTokens: 25_000,
            completionTokens: 500,
            cachedTokens: 20_000,
            promptTokensPerSecond: null,
            completionTokensPerSecond: null,
          },
          totals: {
            requests: 2,
            promptTokens: 40_000,
            completionTokens: 900,
            cachedTokens: 30_000,
            malformedToolCalls: 0,
          },
          compactAt: 50_000,
          breakdown: null,
        } as unknown as SessionSnapshot["usage"],
      },
      transcriptPath: "/t",
      version: "1",
      outputStyle: "default",
      openedAt: 0,
      now: 0,
    });
    expect(input).toMatchObject({
      session_name: "Fix it",
      agent: { name: "reviewer" },
      context_window: {
        total_input_tokens: 25_000,
        total_output_tokens: 500,
        used_percentage: 50,
        remaining_percentage: 50,
        current_usage: {
          input_tokens: 5000,
          output_tokens: 500,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 20_000,
        },
      },
    });
  });

  it("fills the API duration and the lines the edits changed (round 9), and no rate_limits", () => {
    const input = statusLineInput({
      snapshot: snapshot(),
      transcriptPath: "/t",
      version: "1",
      outputStyle: "default",
      openedAt: 0,
      now: 9000,
      apiDurationMs: 2310.6,
      linesAdded: 156,
      linesRemoved: 23,
    });
    expect(input.cost).toEqual({
      total_cost_usd: 0,
      total_duration_ms: 9000,
      total_api_duration_ms: 2311,
      total_lines_added: 156,
      total_lines_removed: 23,
    });
    expect(input).not.toHaveProperty("rate_limits");
    // Nonsense never reaches the command.
    const odd = statusLineInput({
      snapshot: snapshot(),
      transcriptPath: "/t",
      version: "1",
      outputStyle: "default",
      openedAt: 0,
      now: 0,
      apiDurationMs: Number.NaN,
      linesAdded: -4,
    });
    expect(odd.cost).toMatchObject({
      total_api_duration_ms: 0,
      total_lines_added: 0,
      total_lines_removed: 0,
    });
  });

  it("counts an edit's added and removed lines from its diff, and nothing else (round 9)", () => {
    const parent = new SessionWork();
    const counts = new SessionWork(parent);
    const finished = (display: unknown): LoggedEvent =>
      ({ event: "tool.finished", payload: { display } }) as unknown as LoggedEvent;
    counts.countEdit(finished({ kind: "diff", additions: 3, deletions: 1 }));
    counts.countEdit(finished({ kind: "diff", additions: 2, deletions: 0 }));
    counts.countEdit(finished({ kind: "command", additions: 50 }));
    counts.countEdit(finished({ kind: "diff", additions: "9", deletions: -1 }));
    counts.countEdit(finished(null));
    counts.countEdit({
      event: "tool.started",
      payload: { display: { kind: "diff", additions: 7 } },
    } as unknown as LoggedEvent);
    expect([counts.linesAdded, counts.linesRemoved]).toEqual([5, 1]);
    // A subagent's work is the session's too (round 9 review).
    expect([parent.linesAdded, parent.linesRemoved]).toEqual([5, 1]);
  });
});

describe("consent", () => {
  let h: Harness | null = null;
  afterEach(async () => {
    await h?.close();
    h = null;
  });

  async function put(file: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(value));
  }

  it("asks for the project's command and Claude Code's user one, never ~/.dawg's", async () => {
    h = await startHarness();
    const line = { type: "command", command: "./line.sh" };
    await put(path.join(h.project, ".claude", "settings.json"), { statusLine: line });
    await put(path.join(h.home, ".claude", "settings.json"), { statusLine: line });
    await put(path.join(h.home, ".dawg", "settings.json"), { statusLine: line });
    const defs = await statusLineDefinitions({ projectDir: h.project, homeDir: h.home });
    expect(defs.map((d) => [d.scope, d.item.name, d.item.source.origin])).toEqual([
      ["project", "Status line", "claude"],
      ["user", "Status line", "claude"],
    ]);
    // The same command in another file is another definition.
    expect(new Set(defs.map((d) => d.hash)).size).toBe(2);
    expect(
      await statusLineIdsIn({
        path: path.join(h.home, ".dawg", "settings.json"),
        origin: "dawg",
        scope: "user",
      }),
    ).toEqual([]);
    expect(
      await statusLineIdsIn({
        path: path.join(h.project, ".claude", "settings.json"),
        origin: "claude",
        scope: "project",
      }),
    ).toEqual([defs[0]?.hash]);
  });

  it("runs ~/.dawg's command in a session and shows its output", async () => {
    h = await startHarness();
    const script = path.join(h.home, ".dawg", "line.sh");
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(
      script,
      '#!/bin/sh\nread input\nprintf "dawg %s\\n" "$(echo "$input" | sed -n \'s/.*"output_style":{"name":"\\([^"]*\\)".*/\\1/p\')"\n',
      { mode: 0o755 },
    );
    await put(path.join(h.home, ".dawg", "settings.json"), {
      statusLine: { type: "command", command: script },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const event = await h.waitFor(
      (e) =>
        e.event === "statusLine.updated" &&
        e.payload.sessionId === session.id &&
        (e.payload.statusLine as StatusLine | null)?.lines.length === 1,
      10_000,
    );
    expect((event.payload.statusLine as StatusLine).lines).toEqual(["dawg default"]);
    expect(session.snapshot().statusLine?.lines).toEqual(["dawg default"]);
    // Not stored on disk, as streaming events are not.
    expect(isStreamingEvent("statusLine.updated")).toBe(true);
    expect(h.problems).toEqual([]);
  });

  it("runs as soon as a settings file is saved, without waiting for a turn (round 9)", async () => {
    h = await startHarness();
    const script = path.join(h.home, ".dawg", "line.sh");
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, "#!/bin/sh\necho first\n", { mode: 0o755 });
    const session = await h.engine.createSession({ cwd: h.project });
    const settings = path.join(h.home, ".dawg", "settings.json");
    // Saves the file, then waits for a status line event after the save that `wanted` accepts.
    // A watcher only just started may miss a save on a busy machine, so the save is made again
    // (still no turn) if nothing came within 3 s.
    const saveAndSee = async (value: unknown, wanted: (line: StatusLine | null) => boolean) => {
      const harness = h;
      if (harness === null) throw new Error("no harness");
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const from = harness.events.length;
        await put(settings, value);
        const until = Date.now() + 3000;
        while (Date.now() < until) {
          const seen = harness.events
            .slice(from)
            .some(
              (e) =>
                e.event === "statusLine.updated" &&
                e.payload.sessionId === session.id &&
                wanted(e.payload.statusLine as StatusLine | null),
            );
          if (seen) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      throw new Error("the saved settings never ran the status line");
    };
    // No status line yet; saving one runs it at once.
    await saveAndSee(
      { statusLine: { type: "command", command: script } },
      (line) => line?.lines[0] === "first",
    );
    // A new command runs at once too, skipping the debounce.
    const second = path.join(h.home, ".dawg", "second.sh");
    await writeFile(second, "#!/bin/sh\necho second\n", { mode: 0o755 });
    await saveAndSee(
      { statusLine: { type: "command", command: second } },
      (line) => line?.lines[0] === "second",
    );
    // Taken out of the file: the line goes.
    await saveAndSee({}, (line) => line === null);
    expect(h.ofType(session.id, "turn.started")).toEqual([]);
    expect(h.problems).toEqual([]);
  });

  it("gives the command the session's request time and lines, its agents' included, from a server without timings (round 9)", async () => {
    h = await startHarness({
      // An OpenAI-compatible server (Ollama, LM Studio): no llama.cpp `timings` at all.
      mock: { flavor: "openai", contextWindow: 200_000 },
      engine: { subagents: true, assembler: createPromptAssembler() },
      script: {
        lanes: {
          agent: {
            match: { system: "You are a general-purpose agent" },
            replies: [
              toolCall("Write", { file_path: "agent.txt", content: "a\nb\n" }),
              text("Wrote agent.txt."),
            ],
          },
          after: { match: { bodyIncludes: "Wrote agent.txt" }, replies: [text("Done.")] },
          parent: {
            match: { lastUser: "write notes" },
            replies: [
              toolCall("Write", { file_path: "notes.txt", content: "one\ntwo\nthree\n" }),
              toolCall("Agent", { description: "Write agent.txt", prompt: "Write agent.txt." }),
            ],
          },
        },
      },
    });
    const seen = path.join(h.root, "seen.json");
    const script = path.join(h.home, ".dawg", "line.sh");
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, `#!/bin/sh\ncat > '${seen}'\necho ok\n`, { mode: 0o755 });
    await put(path.join(h.home, ".dawg", "settings.json"), {
      statusLine: { type: "command", command: script },
    });
    const session = await h.engine.createSession({ cwd: h.project, mode: "bypassPermissions" });
    const outcome = await session.run({ content: [{ type: "text", text: "write notes" }] });
    expect(outcome.finalText).toBe("Done.");
    // The run after the reply (300 ms debounce) sees the parent's edit and its agent's.
    const until = Date.now() + 10_000;
    let cost: Record<string, number> = {};
    while (Date.now() < until) {
      const text = await readFile(seen, "utf8").catch(() => "");
      try {
        cost = (JSON.parse(text) as { cost: Record<string, number> }).cost;
      } catch {
        cost = {};
      }
      if ((cost.total_lines_added ?? 0) >= 5) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(cost.total_lines_added).toBe(5);
    expect(cost.total_lines_removed).toBe(0);
    expect(cost.total_api_duration_ms).toBeGreaterThan(0);
    expect(cost.total_cost_usd).toBe(0);
  });

  it("never starts the command on an engine without a status line (dawg -p)", async () => {
    h = await startHarness();
    const marker = path.join(h.root, "ran.txt");
    const script = path.join(h.home, ".dawg", "line.sh");
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, `#!/bin/sh\necho ran >> '${marker}'\necho shown\n`, { mode: 0o755 });
    await put(path.join(h.home, ".dawg", "settings.json"), {
      statusLine: { type: "command", command: script },
    });
    const quiet = h.newEngine({ statusLine: false });
    const silent = await quiet.createSession({ cwd: h.project });
    expect("statusLine" in silent.snapshot()).toBe(false);
    // The same setting on an engine that has one runs at once. By the time its output shows, the
    // first session has had as long to start the command, and has not.
    const session = await h.engine.createSession({ cwd: h.project });
    await h.waitFor(
      (e) =>
        e.event === "statusLine.updated" &&
        e.payload.sessionId === session.id &&
        (e.payload.statusLine as StatusLine | null)?.lines.length === 1,
      10_000,
    );
    expect((await readFile(marker, "utf8")).trim().split("\n")).toEqual(["ran"]);
    expect(h.ofType(silent.id, "statusLine.updated")).toEqual([]);
  });
});
