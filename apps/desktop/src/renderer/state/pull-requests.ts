/**
 * A session's pull request and CI checks in the header (Phase 5 spec, "PR and CI", round 6). The
 * engine looks them up with gh while a window watches (engine/src/pull-request); the store keeps
 * the latest status from the snapshot and `pullRequest.updated`.
 *
 * A failing check's log goes into the composer as an attachment: fetched (`pullRequest.failedLog`,
 * already short and redacted by the engine), shown as a chip above the message, and sent only
 * when the person sends the message. Nothing reaches the agent by itself.
 *
 * Round 8: a GitLab merge request (`kind: "mr"`, found with glab) reads as "!12" and "merge
 * request", its jobs as checks, and a running job's log is offered as what it printed so far.
 *
 * Round 9: nothing shows while the lookups are off (`disabled`), and a merge request's approvals
 * read as a review.
 */
import type {
  MethodName,
  MethodParams,
  MethodResult,
  PullRequest,
  PullRequestCheck,
  PullRequestLog,
  PullRequestProblem,
  PullRequestStatus,
  SessionId,
} from "@dawg/protocol";
import type { UiState } from "./types.ts";

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

/** A failing check's log attached to a session's message, until it is sent. */
export interface CheckLogAttachment extends PullRequestLog {
  id: string;
  /** The check it came from, so attaching it again replaces it. */
  checkId: string;
}

export interface PullRequestActions {
  /**
   * A view of the session shows its pull request to the person (true: the window is focused and
   * the session in view), or no longer does. Counted per session, so two views of one session
   * watch once; the engine looks up while any watches (`pullRequest.watch`).
   */
  watchPullRequest(sessionId: SessionId, watching: boolean): void;
  /** Looks up now (`pullRequest.status` with `refresh`). Never throws: a failure is a notice. */
  refreshPullRequest(sessionId: SessionId): Promise<void>;
  /**
   * Fetches a failing check's log and attaches it to the session's message; an empty message gets
   * a first line the person can change. `{ error }`, a sentence, when it could not.
   */
  attachCheckLog(sessionId: SessionId, checkId: string): Promise<true | { error: string }>;
  /** Takes an attached log off the message. */
  removeCheckLog(sessionId: SessionId, id: string): void;
}

export interface PullRequestDeps {
  request: Request;
  sentence(error: unknown): string;
  setUi(update: (ui: UiState) => UiState): void;
  notice(text: string): void;
  nextId(prefix: string): string;
}

/** What an empty message says when a log is attached; the person may change it before sending. */
export const CHECK_LOG_DRAFT = "This check failed on the pull request. Find the cause and fix it.";
/** Round 8: the same for a GitLab job that failed, and for one still running. */
export const JOB_LOG_DRAFT = "This job failed on the merge request. Find the cause and fix it.";
export const RUNNING_JOB_LOG_DRAFT =
  "This job is still running on the merge request. Check its log so far for problems.";

/** The first line an empty message gets for a log. */
export function checkLogDraft(log: Pick<PullRequestLog, "kind" | "partial">): string {
  if (log.partial === true) return RUNNING_JOB_LOG_DRAFT;
  return log.kind === "mr" ? JOB_LOG_DRAFT : CHECK_LOG_DRAFT;
}

export function pullRequestActions(deps: PullRequestDeps): PullRequestActions {
  const watchers = new Map<SessionId, number>();
  const watch = (sessionId: SessionId, watching: boolean) => {
    deps.request("pullRequest.watch", { sessionId, watching }).catch(() => {
      // The session closed or the engine restarted: the next open watches again.
    });
  };
  return {
    watchPullRequest(sessionId, watching) {
      const count = watchers.get(sessionId) ?? 0;
      const next = Math.max(0, count + (watching ? 1 : -1));
      if (next === 0) watchers.delete(sessionId);
      else watchers.set(sessionId, next);
      if (count === 0 && next === 1) watch(sessionId, true);
      if (count > 0 && next === 0) watch(sessionId, false);
    },
    async refreshPullRequest(sessionId) {
      try {
        await deps.request("pullRequest.status", { sessionId, refresh: true });
      } catch (error) {
        deps.notice(`Could not look up the pull request: ${deps.sentence(error)}`);
      }
    },
    async attachCheckLog(sessionId, checkId) {
      let log: PullRequestLog;
      try {
        log = (await deps.request("pullRequest.failedLog", { sessionId, checkId })).log;
      } catch (error) {
        return { error: deps.sentence(error) };
      }
      const attachment: CheckLogAttachment = { ...log, id: deps.nextId("check-log"), checkId };
      deps.setUi((ui) => {
        const others = (ui.checkLogs[sessionId] ?? []).filter((item) => item.checkId !== checkId);
        const draft = ui.drafts[sessionId] ?? "";
        return {
          ...ui,
          checkLogs: { ...ui.checkLogs, [sessionId]: [...others, attachment] },
          drafts:
            draft.trim() === "" ? { ...ui.drafts, [sessionId]: checkLogDraft(log) } : ui.drafts,
        };
      });
      return true;
    },
    removeCheckLog(sessionId, id) {
      deps.setUi((ui) => detachCheckLogs(ui, sessionId, [id]));
    },
  };
}

/** The UI state without the given logs of a session (sent, or removed by the person). */
export function detachCheckLogs(
  ui: UiState,
  sessionId: SessionId,
  ids: readonly string[],
): UiState {
  const current = ui.checkLogs[sessionId];
  if (current === undefined || ids.length === 0) return ui;
  const kept = current.filter((item) => !ids.includes(item.id));
  if (kept.length === current.length) return ui;
  const checkLogs = { ...ui.checkLogs };
  if (kept.length === 0) delete checkLogs[sessionId];
  else checkLogs[sessionId] = kept;
  return { ...ui, checkLogs };
}

// ---------------------------------------------------------------------------------------------
// The log in a prompt
// ---------------------------------------------------------------------------------------------

/**
 * The first line of a log's part in a prompt; the transcript knows the part by it. Round 8: a
 * GitLab job's log is the job's ("job"), or what a running one printed so far ("job so far").
 */
const LOG_HEADING = /^CI log \((?:failed steps|job|job so far)\): (.+)\n/;

/** What the log holds, for its heading. */
function logContents(log: Pick<PullRequestLog, "kind" | "partial">): string {
  if (log.partial === true) return "job so far";
  return log.kind === "mr" ? "job" : "failed steps";
}

/** "#12", or "!12" for a GitLab merge request, GitLab's own way of writing it. */
export function pullRequestRef(pullRequest: { number: number; kind?: "mr" }): string {
  return pullRequest.kind === "mr" ? `!${pullRequest.number}` : `#${pullRequest.number}`;
}

/** "pull request", or "merge request". */
export function pullRequestNoun(pullRequest: { kind?: "mr" } | null | undefined): string {
  return pullRequest?.kind === "mr" ? "merge request" : "pull request";
}

/** A name for the log: "test (CI) on pull request #12", "test (build) on merge request !12". */
export function checkLogTitle(
  log: Pick<PullRequestLog, "checkName" | "workflow" | "number" | "kind">,
): string {
  const check = log.workflow === null ? log.checkName : `${log.checkName} (${log.workflow})`;
  return `${check} on ${pullRequestNoun(log)} ${pullRequestRef(log)}`;
}

/** A fence that the log's text cannot close early. */
function fenceFor(text: string): string {
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return fence;
}

/**
 * The text part a log is sent as, before the person's words: a heading the transcript knows, what
 * was left out, and the log in a fence.
 */
export function checkLogPart(log: CheckLogAttachment): string {
  const fence = fenceFor(log.text);
  const notes = [
    log.url === null ? null : `Check: ${log.url}`,
    log.omittedLines > 0
      ? `The first ${log.omittedLines} lines were left out; these are the last ${log.lines}.`
      : null,
    log.partial === true ? "The job is still running: this is its log so far." : null,
    "Keys and tokens of the kinds dawg recognises were taken out.",
  ].filter((line): line is string => line !== null);
  return [
    `CI log (${logContents(log)}): ${checkLogTitle(log)}`,
    ...notes,
    `${fence}text`,
    log.text,
    fence,
  ].join("\n");
}

/** A sent log as the transcript shows it: its title and length, or null for any other text. */
export function readCheckLogPart(text: string): { title: string; lines: number } | null {
  const heading = LOG_HEADING.exec(text);
  if (heading === null || !/\n`{3,}\s*$/.test(text)) return null;
  const open = /\n(`{3,})text\n/.exec(text);
  if (open === null) return null;
  const body = text.slice(open.index + open[0].length).replace(/\n`{3,}\s*$/, "");
  return { title: heading[1] ?? "", lines: body === "" ? 0 : body.split("\n").length };
}

// ---------------------------------------------------------------------------------------------
// What the header shows
// ---------------------------------------------------------------------------------------------

/** The header's element for a session's pull request (pull-request/PullRequestStatus.tsx). */
export type PullRequestView =
  /** Nothing to show: not looked up yet, not a repository, or no branch checked out. */
  | { kind: "hidden"; checking: boolean }
  /**
   * One quiet line: gh (or glab, `mr`) missing or signed out, no GitHub remote, or a lookup that
   * failed.
   */
  | {
      kind: "problem";
      problem: PullRequestProblem;
      mr: boolean;
      checking: boolean;
      checkedAt: number | null;
    }
  /** The branch has no pull request (or merge request, `mr`): one quiet line. */
  | { kind: "none"; branch: string; mr: boolean; checking: boolean; checkedAt: number | null }
  | {
      kind: "pull-request";
      pullRequest: PullRequest;
      branch: string | null;
      checks: CheckCounts;
      checking: boolean;
      checkedAt: number | null;
    };

export interface CheckCounts {
  failing: number;
  pending: number;
  passing: number;
  /** Skipped and cancelled ones. */
  other: number;
}

export function checkCounts(checks: readonly PullRequestCheck[]): CheckCounts {
  const counts: CheckCounts = { failing: 0, pending: 0, passing: 0, other: 0 };
  for (const check of checks) {
    if (check.status === "failing") counts.failing += 1;
    else if (check.status === "pending") counts.pending += 1;
    else if (check.status === "passing") counts.passing += 1;
    else counts.other += 1;
  }
  return counts;
}

export function pullRequestView(status: PullRequestStatus | null): PullRequestView {
  if (status === null) return { kind: "hidden", checking: false };
  // Round 9: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC turned the lookups off: no badge at all,
  // as Claude Code shows none.
  if (status.disabled === true) return { kind: "hidden", checking: false };
  const { checking, checkedAt } = status;
  const mr = status.kind === "mr";
  if (status.pullRequest !== null) {
    return {
      kind: "pull-request",
      pullRequest: status.pullRequest,
      branch: status.branch,
      checks: checkCounts(status.pullRequest.checks),
      checking,
      checkedAt,
    };
  }
  const problem = status.problem;
  // Outside a repository, or on a detached HEAD, a pull request means nothing: say nothing.
  if (problem !== null && problem.kind !== "not-a-repository" && problem.kind !== "no-branch") {
    return { kind: "problem", problem, mr, checking, checkedAt };
  }
  if (problem === null && checkedAt !== null && status.branch !== null) {
    return { kind: "none", branch: status.branch, mr, checking, checkedAt };
  }
  return { kind: "hidden", checking };
}

const STATE_WORDS: Record<PullRequest["state"], string> = {
  open: "open",
  draft: "draft",
  merged: "merged",
  closed: "closed",
};

const REVIEW_WORDS: Record<NonNullable<PullRequest["reviewDecision"]>, string> = {
  approved: "approved",
  "changes-requested": "changes requested",
  "review-required": "review required",
};

/** The checks in words: "1 failing, 2 pending", "all 4 passing", "no checks". */
export function checksInWords(counts: CheckCounts): string {
  const total = counts.failing + counts.pending + counts.passing + counts.other;
  if (total === 0) return "no checks";
  if (counts.failing === 0 && counts.pending === 0) {
    return counts.passing === total ? `all ${total} passing` : `${counts.passing} passing`;
  }
  return [
    counts.failing > 0 ? `${counts.failing} failing` : null,
    counts.pending > 0 ? `${counts.pending} pending` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");
}

/** The pull request in one sentence, for its button's accessible name. */
export function describePullRequest(pullRequest: PullRequest, counts: CheckCounts): string {
  const review = reviewOf(pullRequest);
  const noun = pullRequestNoun(pullRequest);
  return [
    `${noun[0]?.toUpperCase()}${noun.slice(1)} ${pullRequestRef(pullRequest)}, ${STATE_WORDS[pullRequest.state]}`,
    `checks ${checksInWords(counts)}`,
    review,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");
}

export function reviewInWords(decision: PullRequest["reviewDecision"]): string | null {
  return decision === null ? null : REVIEW_WORDS[decision];
}

/**
 * The review in words: GitHub's review decision, or (round 8) "mergeable" for an open GitLab
 * merge request GitLab reports mergeable. Round 9: a merge request that is not mergeable yet
 * says where its approvals stand ("review required", "changes requested", "approved").
 */
export function reviewOf(pullRequest: PullRequest): string | null {
  if (pullRequest.kind === "mr" && pullRequest.mergeable === true && pullRequest.state === "open") {
    return "mergeable";
  }
  return reviewInWords(pullRequest.reviewDecision);
}

/** The header's view of a session's pull request, from the store. */
export function selectPullRequest(
  state: { sessions: Record<SessionId, { pullRequest: PullRequestStatus | null } | undefined> },
  sessionId: SessionId,
): PullRequestView {
  return pullRequestView(state.sessions[sessionId]?.pullRequest ?? null);
}
