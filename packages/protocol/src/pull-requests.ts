/**
 * A session's pull request and its CI status (Phase 5 spec, "Browser preview, split view, PR
 * status"; added in round 6). Additive to protocol version 2: three methods, one event and an
 * optional snapshot field, all new.
 *
 * The engine looks the pull request up with the GitHub CLI (`gh pr view` in the session's folder,
 * so a worktree session's branch is the worktree's), because both the app's header and the
 * status line's `pr` and `workspace.repo` fields need it, and the status line runs in the engine.
 * It looks only while a client watches the session (the app: while its window is focused and the
 * session shown), backing off while nothing changes, and soon after the agent's Bash runs
 * `git push`. Nothing here pushes, merges, re-runs or comments.
 *
 * Round 8, additive: GitLab merge requests through the GitLab CLI (glab) when `origin` is on a
 * GitLab host, told apart by new optional `kind: "mr"` fields rather than new enum values.
 */
import { z } from "zod";
import { SessionIdSchema, TimestampSchema } from "./common.ts";

/** A repository as its `origin` remote names it: the status line's `workspace.repo`. */
export const RepositorySchema = z.object({
  /** "github.com", or a GitHub Enterprise or other host. */
  host: z.string().min(1),
  /** The owner, or a GitLab group's whole path with slashes ("group/subgroup"). */
  owner: z.string().min(1),
  name: z.string().min(1),
});
export type Repository = z.infer<typeof RepositorySchema>;

/** One check on the pull request's latest commit. */
export const PullRequestCheckSchema = z.object({
  /** Names the check in this status for `pullRequest.failedLog`; means nothing else. */
  id: z.string().min(1),
  /** The check's name ("test (macos-latest)") or a commit status's context. */
  name: z.string(),
  /** The GitHub Actions workflow it belongs to; null for other kinds of check. */
  workflow: z.string().nullable(),
  /**
   * - passing: succeeded (or ended neutral);
   * - failing: failed, timed out, errored or needs action;
   * - pending: queued, waiting or running;
   * - skipped: skipped or stale;
   * - cancelled: stopped before it finished.
   */
  status: z.enum(["passing", "failing", "pending", "skipped", "cancelled"]),
  /** Its page on the web (https only); null when gh gives none. */
  url: z.string().nullable(),
  /**
   * True for a failing GitHub Actions job, whose failed steps' log `pullRequest.failedLog` can
   * fetch; other checks keep their logs elsewhere.
   *
   * Round 8, a deliberate widening: also true for a failed GitLab job, and for one still running
   * (`logPartial`), of the merge request's own project. dawg's app, CLI and engine ship together,
   * and the button's words follow `logPartial`.
   */
  logAvailable: z.boolean(),
  /**
   * Added (round 8): true when the log on offer is of a job still running, so it is what the job
   * has printed so far (a GitLab job). Absent otherwise.
   */
  logPartial: z.literal(true).optional(),
});
export type PullRequestCheck = z.infer<typeof PullRequestCheckSchema>;

/** The pull request whose head is the session's branch. */
export const PullRequestSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  /** Its page on the web (https only). */
  url: z.string(),
  state: z.enum(["open", "draft", "merged", "closed"]),
  /**
   * GitHub's review decision; null when the repository requires no review.
   *
   * Round 9: for a GitLab merge request, its approvals as a review decision: changes-requested
   * when a reviewer asked for changes, approved when its approval rules are met (or, with no
   * rules, someone approved it), review-required while approvals are missing, and null when
   * GitLab asks for none and nobody approved.
   */
  reviewDecision: z.enum(["approved", "changes-requested", "review-required"]).nullable(),
  headBranch: z.string(),
  baseBranch: z.string(),
  /**
   * The latest run of each check: failing, pending, cancelled, passing, then skipped, each group
   * by name. For a GitLab merge request, the jobs of its head pipeline, `workflow` their stage.
   * Round 9: also its trigger jobs, and the jobs of the pipelines they started (child and
   * multi-project), `workflow` then naming the trigger job and the stage ("deploy › test").
   */
  checks: z.array(PullRequestCheckSchema),
  /**
   * Added (round 8): "mr" when this is a GitLab merge request (found with glab), as the status
   * line's `pr.kind` says; absent for a GitHub pull request. `number` is then the merge request's
   * number in its project (GitLab's `!N`), and (round 9) `reviewDecision` its approvals.
   */
  kind: z.literal("mr").optional(),
  /**
   * Added (round 8), merge requests only: whether GitLab reports it mergeable now (its detailed
   * merge status: approvals, pipeline and conflicts allowing). Absent for a pull request.
   */
  mergeable: z.boolean().optional(),
});
export type PullRequest = z.infer<typeof PullRequestSchema>;

/** Why there is no answer, in one quiet sentence and, where there is one, how to fix it. */
export const PullRequestProblemSchema = z.object({
  /**
   * - gh-missing: the GitHub CLI is not installed (or not where dawg looks);
   * - signed-out: gh is not signed in to the repository's host;
   * - not-a-repository: the session's folder is not in a git repository;
   * - no-github-remote: no remote of the repository is on a host gh knows;
   * - no-branch: no branch is checked out (a detached HEAD);
   * - failed: anything else (no network, a timeout, an answer dawg could not read).
   */
  kind: z.enum([
    "gh-missing",
    "signed-out",
    "not-a-repository",
    "no-github-remote",
    "no-branch",
    "failed",
  ]),
  message: z.string(),
  /** What the person can do, as a sentence ("Run gh auth login in a terminal."); null if nothing. */
  fix: z.string().nullable(),
});
export type PullRequestProblem = z.infer<typeof PullRequestProblemSchema>;

/** What the engine knows of a session's pull request. */
export const PullRequestStatusSchema = z.object({
  /** The branch last looked up; null before the first lookup or with no branch checked out. */
  branch: z.string().nullable(),
  /** The repository the `origin` remote names; null outside a repository or without `origin`. */
  repo: RepositorySchema.nullable(),
  /** The branch's pull request; null when it has none, or before the first lookup. */
  pullRequest: PullRequestSchema.nullable(),
  /** Why the last lookup has no answer; null when it worked or none has run. */
  problem: PullRequestProblemSchema.nullable(),
  /** When the last lookup finished; null before the first. */
  checkedAt: TimestampSchema.nullable(),
  /** A lookup is running now. */
  checking: z.boolean(),
  /**
   * Added (round 8): "mr" when the last lookup was GitLab's (`origin` on a GitLab host, asked
   * with glab), so `pullRequest` is a merge request and a `problem` is about glab: `gh-missing`
   * then means glab is missing, `signed-out` that glab is signed out, `no-github-remote` that glab
   * knows no GitLab host among the remotes. Absent for GitHub.
   *
   * Reusing the problem kinds is deliberate (a new enum value would break older clients): dawg's
   * app, CLI and engine ship together, and a problem's `message` and `fix`, which name glab, come
   * from the engine.
   */
  kind: z.literal("mr").optional(),
  /**
   * Added (round 9): true when the lookups are off because
   * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set (in the environment or a settings file's
   * `env`), as Claude Code documents for its PR and MR badge. gh and glab are then not run:
   * `pullRequest` and `problem` are null, while `branch` and `repo`, which git reads locally,
   * are still filled. A client shows nothing. Absent otherwise.
   */
  disabled: z.literal(true).optional(),
});
export type PullRequestStatus = z.infer<typeof PullRequestStatusSchema>;

/** A failing check's log, ready to hand to the agent once the person sends it. */
export const PullRequestLogSchema = z.object({
  checkName: z.string(),
  workflow: z.string().nullable(),
  /** The pull request's number. */
  number: z.number().int().positive(),
  /** The check's page (https only), or null. */
  url: z.string().nullable(),
  /**
   * The failed steps' output (a GitLab job's: its log, a heading per section), a heading per
   * step, without timestamps or colour, with the keys
   * and tokens the engine recognises taken out (not every shape: a client lets the person read
   * it before sending), cut to its last lines when long.
   */
  text: z.string(),
  /** Lines in `text`. */
  lines: z.number().int().nonnegative(),
  /**
   * Lines left out from the start to keep it short; 0 when it is whole. When gh printed more than
   * is read, at least this many.
   */
  omittedLines: z.number().int().nonnegative(),
  /** Added (round 8): "mr" when it is a GitLab job's log; `number` is the merge request's. */
  kind: z.literal("mr").optional(),
  /**
   * Added (round 8): true for a job still running: what it printed so far, the whole of it
   * rather than the failed steps. Absent otherwise.
   */
  partial: z.literal(true).optional(),
});
export type PullRequestLog = z.infer<typeof PullRequestLogSchema>;

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

export const PullRequestStatusParamsSchema = z.object({
  sessionId: SessionIdSchema,
  /** Look again now (a lookup already running is shared), rather than answer what is known. */
  refresh: z.boolean().optional(),
});
export const PullRequestStatusResultSchema = z.object({ status: PullRequestStatusSchema });
export const PullRequestStatusMethod = {
  params: PullRequestStatusParamsSchema,
  result: PullRequestStatusResultSchema,
};

export const PullRequestWatchParamsSchema = z.object({
  sessionId: SessionIdSchema,
  /**
   * True while this connection shows the session to the person (the app: its window focused and
   * the session in view). The engine looks up while any connection watches, and stops when none
   * does or the connection closes.
   */
  watching: z.boolean(),
});
export const PullRequestWatchResultSchema = z.object({ status: PullRequestStatusSchema });
export const PullRequestWatchMethod = {
  params: PullRequestWatchParamsSchema,
  result: PullRequestWatchResultSchema,
};

export const PullRequestFailedLogParamsSchema = z.object({
  sessionId: SessionIdSchema,
  /**
   * A check's `id` from the session's latest status: one whose `logAvailable` is true (a failing
   * GitHub Actions job; a failed or running GitLab job of the merge request's own project).
   */
  checkId: z.string().min(1),
});
export const PullRequestFailedLogResultSchema = z.object({ log: PullRequestLogSchema });
export const PullRequestFailedLogMethod = {
  params: PullRequestFailedLogParamsSchema,
  result: PullRequestFailedLogResultSchema,
};

// ---------------------------------------------------------------------------------------------
// Event
// ---------------------------------------------------------------------------------------------

/**
 * The session's pull request status changed: a lookup started or finished with a different
 * answer. Not stored: a replay leaves it out, and a snapshot carries the latest. The common fields
 * are written out here rather than taken from events.ts, which imports this file.
 */
export const PullRequestUpdatedEventSchema = z.object({
  sessionId: SessionIdSchema,
  seq: z.number().int().positive(),
  time: TimestampSchema,
  status: PullRequestStatusSchema,
});
