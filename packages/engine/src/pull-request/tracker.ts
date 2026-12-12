/**
 * A main session's pull request status (Phase 5 spec, "PR and CI"): looked up with gh only while
 * a client watches the session, gently.
 *
 * - The first watch looks up at once, unless the last answer is fresh (`STALE_MS`).
 * - While watched, it looks again after `BASE_INTERVAL_MS`, doubling the wait each time nothing
 *   changed, up to `PENDING_MAX_MS` while checks are pending and `IDLE_MAX_MS` otherwise; a change
 *   goes back to the start.
 * - A problem the person has to fix (gh missing, signed out, no remote) stops the timer: looking
 *   again will not fix it. A refresh the person asks for, a new watch once the answer is stale, or
 *   a push starts it again. A failure that may pass (a timeout, no network) is tried again on the
 *   same backoff, so a status line that has no Refresh button never stays stale.
 * - When the status line finds another branch checked out (or another `origin`), the previous
 *   branch's pull request goes at once, and a lookup follows soon.
 * - Soon after the agent's Bash runs `git push` (or `gh pr create`, which pushes and opens one),
 *   it looks again, and from the start of the backoff, since checks are about to change.
 * - `pullRequest.updated` goes out when what a client shows changes, and around a refresh the
 *   person asked for (`checking`). A poll that finds the same answer sends nothing.
 *
 * Lookups run one at a time per session; a request while one runs shares it.
 *
 * Round 8: GitLab merge requests through glab (./gitlab.ts), with the same polling; `glab mr`
 * commands that change a merge request count as a push. The tracker also keeps the linked
 * worktree's name git gave, for the status line's `workspace.git_worktree`.
 *
 * Round 9: with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set (./traffic.ts), a lookup reads git
 * only, runs neither gh nor glab, and answers `disabled`; while watched it reads again every
 * `BASE_INTERVAL_MS`, locally, so unsetting the switch brings the status back.
 */
import path from "node:path";
import type { PullRequestLog, PullRequestStatus, Repository } from "@dawg/protocol";
import { RuntimeError } from "../runtime/errors.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import { quietEnv, readGitState } from "./git.ts";
import type { GitLabLogRef } from "./gitlab.ts";
import { fetchJobLog } from "./gitlab-log.ts";
import { findProgram, searchDirs } from "./locate.ts";
import { fetchFailedLog } from "./log.ts";
import { type LogRef, type LookupResult, lookUpPullRequest } from "./lookup.ts";
import { type ProcessRunner, runProcess } from "./run.ts";
import { trafficOffIn } from "./traffic.ts";

export const BASE_INTERVAL_MS = 30_000;
export const PENDING_MAX_MS = 5 * 60_000;
export const IDLE_MAX_MS = 15 * 60_000;
/** A watch after this long without an answer looks again at once. */
export const STALE_MS = 60_000;
/** How long after a push the next lookup runs. */
export const AFTER_PUSH_MS = 5_000;
/** How long the repository read for the status line is reused. */
export const REPO_FRESH_MS = 60_000;

/** What an engine may change about the lookup (tests give fakes). */
export interface PullRequestOptions {
  /** Runs gh and git. Default: a child process (./run.ts). */
  run?: ProcessRunner;
  /**
   * Finds gh, git or glab (round 8). Default: the PATH and the usual install folders, outside the
   * session's.
   */
  find?: (name: "gh" | "git" | "glab", exclude: readonly string[]) => Promise<string | null>;
  /** The folders gh and git are found in and get as their PATH. Default: ./locate.ts's. */
  dirs?: (env: NodeJS.ProcessEnv, exclude: readonly string[]) => Promise<string[]>;
  /** The environment gh and git run in. Default: the engine's own (never a settings file's). */
  env?: () => NodeJS.ProcessEnv;
  /**
   * Added (round 9): whether a settings file sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`
   * (./traffic.ts), asked before each lookup. The environment (`env`) is always asked too.
   */
  trafficOff?: () => Promise<boolean>;
}

export interface PullRequestTrackerInit extends PullRequestOptions {
  cwd: string;
  projectDir: string;
  /** The folders added to the session, read at each lookup (gh and git are never found there). */
  additionalDirectories?: () => readonly string[];
  /** Sends `pullRequest.updated`. */
  emit(status: PullRequestStatus): void;
  /** The session's events, to see a push. */
  subscribe(listener: (event: LoggedEvent) => void): () => void;
  now(): number;
}

/**
 * A Bash command that pushes (or opens a pull request, which pushes first), or (round 8) a
 * `glab mr` command that changes a merge request, as Claude Code documents for its badge.
 */
const PUSHES =
  /(?:^|[;&|(\s])git\s+(?:-[A-Za-z]\s+\S+\s+|--?[\w-]+(?:=\S+)?\s+)*push\b|(?:^|[;&|(\s])gh\s+pr\s+(?:create|ready|reopen)\b|(?:^|[;&|(\s])glab\s+mr\s+(?:create|new|merge|accept|update|reopen|close|approve|revoke|unapprove|rebase)\b/;

export function pushesCommand(command: string): boolean {
  return PUSHES.test(command);
}

/** Whether looking again on a timer can change the answer: not while the person has to act. */
function polls(status: PullRequestStatus): boolean {
  return status.problem === null || status.problem.kind === "failed";
}

function shownKey(status: PullRequestStatus): string {
  const { checkedAt: _, checking: __, ...rest } = status;
  return JSON.stringify(rest);
}

export class PullRequestTracker {
  readonly #o: PullRequestTrackerInit;
  readonly #run: ProcessRunner;
  #status: PullRequestStatus = {
    branch: null,
    repo: null,
    pullRequest: null,
    problem: null,
    checkedAt: null,
    checking: false,
  };
  #logs = new Map<string, LogRef | GitLabLogRef>();
  /** Round 8: hosts glab said it does not know, until the person refreshes (../lookup.ts). */
  readonly #notGitLab = new Set<string>();
  /** Round 9: the trigger job route each GitLab host answers (./gitlab-pipeline.ts). */
  readonly #gitlabRoutes = new Map<string, string>();
  /** Round 8: the linked worktree's name from the last read of git, or null. */
  #worktree: string | null = null;
  readonly #watchers = new Set<unknown>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #interval = BASE_INTERVAL_MS;
  /** The running lookup, shared by everyone who asks meanwhile. */
  #inFlight: Promise<PullRequestStatus> | null = null;
  #controller: AbortController | null = null;
  /** Set by a push while nobody watched: the next watch looks at once. */
  #stale = false;
  #repoReadAt: number | null = null;
  #repoRead: Promise<void> | null = null;
  readonly #pushCalls = new Set<string>();
  readonly #logsInFlight = new Map<string, Promise<PullRequestLog>>();
  readonly #stop: () => void;
  #closed = false;

  constructor(init: PullRequestTrackerInit) {
    this.#o = init;
    this.#run = init.run ?? runProcess;
    this.#stop = init.subscribe((event) => this.#onEvent(event));
  }

  /** What is known now. */
  status(): PullRequestStatus {
    return this.#status;
  }

  /** Added (round 8): the status line's `workspace.git_worktree`; null in the main checkout. */
  get gitWorktree(): string | null {
    return this.#worktree;
  }

  get watched(): boolean {
    return this.#watchers.size > 0;
  }

  /** A client shows the session to the person (true), or no longer does (false). */
  watch(holder: unknown, watching: boolean): void {
    if (this.#closed) return;
    const before = this.watched;
    if (watching) this.#watchers.add(holder);
    else this.#watchers.delete(holder);
    if (this.watched === before) return;
    if (!this.watched) {
      this.#clearTimer();
      return;
    }
    const checkedAt = this.#status.checkedAt;
    if (this.#stale || checkedAt === null || this.#o.now() - checkedAt >= STALE_MS) {
      void this.#lookUp(false);
    } else if (polls(this.#status)) {
      this.#schedule(Math.max(0, checkedAt + this.#interval - this.#o.now()));
    }
  }

  /** Looks up now (the person asked), sharing a lookup that is already running. */
  refresh(): Promise<PullRequestStatus> {
    if (this.#closed) return Promise.resolve(this.#status);
    this.#interval = BASE_INTERVAL_MS;
    // glab may have been signed in to another host since.
    this.#notGitLab.clear();
    // Round 9 (review): the instance may have been upgraded or fixed; try trigger_jobs again.
    this.#gitlabRoutes.clear();
    return this.#lookUp(true);
  }

  /**
   * Reads the repository `origin` names, for the status line's `workspace.repo`, when no lookup
   * has in the last minute. Sends nothing unless the branch or the repository changed since the
   * last lookup: then the old pull request goes, and a lookup follows.
   */
  async ensureRepo(): Promise<void> {
    if (this.#closed) return;
    const fresh = (at: number | null) => at !== null && this.#o.now() - at < REPO_FRESH_MS;
    if (fresh(this.#repoReadAt) || fresh(this.#status.checkedAt)) return;
    this.#repoRead ??= (async () => {
      try {
        const programs = await this.#programs();
        const git = (await programs.find("git")) ?? "git";
        const state = await readGitState({
          git,
          cwd: this.#o.cwd,
          env: programs.env,
          run: this.#run,
        });
        this.#repoReadAt = this.#o.now();
        if (state.problem === null) {
          this.#worktree = state.worktree;
          this.#setRepo(state.repo, state.branch);
        }
      } finally {
        this.#repoRead = null;
      }
    })();
    await this.#repoRead;
  }

  /** The failed steps' log of a failing check in the latest answer. */
  async failedLog(checkId: string): Promise<PullRequestLog> {
    // Round 9 (review): the switch is read again here, not taken from the last lookup, so a
    // settings file saved since then stops "Send log" at once rather than at the next poll.
    if (this.#status.disabled === true || (await this.#trafficOff())) {
      throw new RuntimeError(
        "InvalidState",
        "Pull request lookups are off: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set.",
      );
    }
    const running = this.#logsInFlight.get(checkId);
    if (running !== undefined) return running;
    const ref = this.#logs.get(checkId);
    const pullRequest = this.#status.pullRequest;
    const check = pullRequest?.checks.find((candidate) => candidate.id === checkId);
    if (ref === undefined || pullRequest === null || check === undefined) {
      return Promise.reject(
        new RuntimeError(
          "InvalidParams",
          "That check has no log to fetch in the latest status (a failing GitHub Actions job, or a failed or running GitLab job). Refresh and try again.",
        ),
      );
    }
    const job = (async (): Promise<PullRequestLog> => {
      const programs = await this.#programs();
      if ("projectId" in ref) {
        // Round 8: a GitLab job of the merge request's own project (./gitlab-log.ts).
        const glab = await programs.find("glab");
        if (glab === null) {
          throw new RuntimeError("InvalidState", "The GitLab CLI (glab) is not installed.");
        }
        const log = await fetchJobLog(ref, {
          glab,
          cwd: this.#o.cwd,
          env: programs.env,
          run: this.#run,
        });
        return {
          checkName: check.name,
          workflow: check.workflow,
          number: pullRequest.number,
          url: check.url,
          ...log,
          kind: "mr",
          ...(ref.partial ? { partial: true } : {}),
        };
      }
      const gh = await programs.find("gh");
      if (gh === null) {
        throw new RuntimeError("InvalidState", "The GitHub CLI (gh) is not installed.");
      }
      const log = await fetchFailedLog(ref, {
        gh,
        cwd: this.#o.cwd,
        env: programs.env,
        run: this.#run,
      });
      return {
        checkName: check.name,
        workflow: check.workflow,
        number: pullRequest.number,
        url: check.url,
        ...log,
      };
    })().finally(() => this.#logsInFlight.delete(checkId));
    this.#logsInFlight.set(checkId, job);
    return job;
  }

  close(): void {
    this.#closed = true;
    this.#clearTimer();
    this.#controller?.abort();
    this.#watchers.clear();
    this.#stop();
  }

  // -------------------------------------------------------------------------------------------

  /**
   * The environment gh and git run in, and where they are found: the engine's own environment
   * (never a settings file's), quiet, with a PATH of only the folders they may be found in.
   */
  async #programs(): Promise<{
    env: NodeJS.ProcessEnv;
    find: (name: "gh" | "git" | "glab") => Promise<string | null>;
  }> {
    const base = (this.#o.env ?? (() => process.env))();
    const exclude = [this.#o.cwd, this.#o.projectDir, ...(this.#o.additionalDirectories?.() ?? [])];
    const dirs = await (this.#o.dirs ?? searchDirs)(base, exclude);
    const find = this.#o.find;
    return {
      env: { ...quietEnv(base), PATH: dirs.join(path.delimiter) },
      find: (name) => (find !== undefined ? find(name, exclude) : findProgram(name, dirs)),
    };
  }

  /**
   * Round 9: whether `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set in the engine's
   * environment or a settings file (./traffic.ts). A settings file that cannot be read leaves it
   * as the environment says.
   */
  async #trafficOff(): Promise<boolean> {
    const base = (this.#o.env ?? (() => process.env))();
    if (trafficOffIn(base)) return true;
    return (await this.#o.trafficOff?.().catch(() => false)) ?? false;
  }

  #setRepo(repo: Repository | null, branch: string | null): void {
    const previous = this.#status;
    if (JSON.stringify(repo) === JSON.stringify(previous.repo) && branch === previous.branch) {
      return;
    }
    // What was found was for another branch (or repository): none of it holds now.
    // The host may have changed too: the next lookup says again whether it is GitLab's.
    const { kind: _, ...rest } = previous;
    const next: PullRequestStatus = { ...rest, repo, branch, pullRequest: null, problem: null };
    this.#logs = new Map();
    if (previous.checkedAt === null) {
      this.#status = next;
      return;
    }
    this.#publish(next);
    this.#interval = BASE_INTERVAL_MS;
    if (this.watched && this.#inFlight === null) this.#schedule(AFTER_PUSH_MS);
    else if (!this.watched) this.#stale = true;
  }

  #onEvent(event: LoggedEvent): void {
    const payload = event.payload as Record<string, unknown>;
    if (event.event === "tool.started" && payload.toolName === "Bash") {
      const input = payload.input as { command?: unknown } | undefined;
      if (typeof input?.command === "string" && pushesCommand(input.command)) {
        this.#pushCalls.add(String(payload.toolCallId));
      }
      return;
    }
    if (event.event === "tool.finished" && this.#pushCalls.delete(String(payload.toolCallId))) {
      this.#pushed();
      return;
    }
    // A push the agent left running in the background, once it ends.
    if (event.event === "background.updated") {
      const task = payload.task as { command?: unknown; status?: unknown } | undefined;
      if (
        task?.status === "completed" &&
        typeof task.command === "string" &&
        pushesCommand(task.command)
      ) {
        this.#pushed();
      }
    }
  }

  #pushed(): void {
    if (this.#closed) return;
    this.#interval = BASE_INTERVAL_MS;
    if (!this.watched) {
      this.#stale = true;
      return;
    }
    this.#schedule(AFTER_PUSH_MS);
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #schedule(delayMs: number): void {
    this.#clearTimer();
    if (this.#closed || !this.watched) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#lookUp(false);
    }, delayMs);
    // A timer alone never keeps the engine's process alive.
    this.#timer.unref?.();
  }

  #lookUp(asked: boolean): Promise<PullRequestStatus> {
    if (this.#inFlight !== null) return this.#inFlight;
    this.#clearTimer();
    this.#stale = false;
    if (asked) this.#publish({ ...this.#status, checking: true });
    const controller = new AbortController();
    this.#controller = controller;
    const job = (async () => {
      let result: LookupResult;
      try {
        const programs = await this.#programs();
        result = await lookUpPullRequest({
          cwd: this.#o.cwd,
          env: programs.env,
          run: this.#run,
          find: programs.find,
          notGitLab: this.#notGitLab,
          gitlabRoutes: this.#gitlabRoutes,
          // Round 9: asked at each lookup, so a change to the environment's files applies.
          trafficOff: await this.#trafficOff(),
          signal: controller.signal,
        });
      } catch (error) {
        result = {
          branch: this.#status.branch,
          repo: this.#status.repo,
          pullRequest: null,
          logs: new Map(),
          worktree: this.#worktree,
          problem: {
            kind: "failed",
            message: `The pull request could not be looked up: ${error instanceof Error ? error.message : String(error)}`,
            fix: null,
          },
        };
      }
      return result;
    })().then((result) => {
      this.#inFlight = null;
      this.#controller = null;
      if (this.#closed) return this.#status;
      const previous = this.#status;
      const next: PullRequestStatus = {
        branch: result.branch,
        repo: result.repo,
        pullRequest: result.pullRequest,
        problem: result.problem,
        checkedAt: this.#o.now(),
        checking: false,
        ...(result.kind === undefined ? {} : { kind: result.kind }),
        ...(result.disabled === true ? { disabled: true as const } : {}),
      };
      this.#logs = result.logs;
      this.#worktree = result.worktree;
      this.#repoReadAt = next.checkedAt;
      const changed = shownKey(previous) !== shownKey(next);
      if (changed || previous.checking) this.#publish(next);
      else this.#status = next;
      this.#next(changed);
      return this.#status;
    });
    this.#inFlight = job;
    return job;
  }

  /** The next poll, after a lookup. */
  #next(changed: boolean): void {
    const status = this.#status;
    if (!polls(status)) {
      this.#clearTimer();
      return;
    }
    // Round 9: while the lookups are off, only git and the settings are read, at the base pace,
    // so unsetting the switch shows the pull request again soon, with nothing to click.
    if (status.disabled === true) {
      this.#interval = BASE_INTERVAL_MS;
      this.#schedule(this.#interval);
      return;
    }
    const pending = status.pullRequest?.checks.some((check) => check.status === "pending") ?? false;
    const max = pending ? PENDING_MAX_MS : IDLE_MAX_MS;
    this.#interval = changed ? BASE_INTERVAL_MS : Math.min(this.#interval * 2, max);
    this.#schedule(this.#interval);
  }

  #publish(status: PullRequestStatus): void {
    this.#status = status;
    this.#o.emit(status);
  }
}
