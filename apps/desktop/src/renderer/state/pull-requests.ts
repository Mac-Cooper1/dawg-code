/**
 * A session's pull request and CI checks in the header (Phase 5 spec, "PR and CI", round 6). The
 * engine looks them up with gh while a window watches (engine/src/pull-request); the store keeps
 * the latest status from the snapshot and `pullRequest.updated`.
 *
 * A failing check's log goes into the composer as an attachment: fetched (`pullRequest.failedLog`,
 * already short and redacted by the engine), shown as a chip above the message, and sent only
 * when the person sends the message. Nothing reaches the agent by itself.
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
          drafts: draft.trim() === "" ? { ...ui.drafts, [sessionId]: CHECK_LOG_DRAFT } : ui.drafts,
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

/** The first line of a log's part in a prompt; the transcript knows the part by it. */
const LOG_HEADING = /^CI log \(failed steps\): (.+)\n/;

/** A name for the log: "test (CI) on pull request #12". */
export function checkLogTitle(
  log: Pick<PullRequestLog, "checkName" | "workflow" | "number">,
): string {
  const check = log.workflow === null ? log.checkName : `${log.checkName} (${log.workflow})`;
  return `${check} on pull request #${log.number}`;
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
    "Keys and tokens of the kinds dawg recognises were taken out.",
  ].filter((line): line is string => line !== null);
  return [
    `CI log (failed steps): ${checkLogTitle(log)}`,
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
  /** One quiet line: gh missing or signed out, no GitHub remote, or a lookup that failed. */
  | { kind: "problem"; problem: PullRequestProblem; checking: boolean; checkedAt: number | null }
  /** The branch has no pull request: one quiet line. */
  | { kind: "none"; branch: string; checking: boolean; checkedAt: number | null }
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
  const { checking, checkedAt } = status;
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
    return { kind: "problem", problem, checking, checkedAt };
  }
  if (problem === null && checkedAt !== null && status.branch !== null) {
    return { kind: "none", branch: status.branch, checking, checkedAt };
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
  const review =
    pullRequest.reviewDecision === null ? null : REVIEW_WORDS[pullRequest.reviewDecision];
  return [
    `Pull request #${pullRequest.number}, ${STATE_WORDS[pullRequest.state]}`,
    `checks ${checksInWords(counts)}`,
    review,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");
}

export function reviewInWords(decision: PullRequest["reviewDecision"]): string | null {
  return decision === null ? null : REVIEW_WORDS[decision];
}

/** The header's view of a session's pull request, from the store. */
export function selectPullRequest(
  state: { sessions: Record<SessionId, { pullRequest: PullRequestStatus | null } | undefined> },
  sessionId: SessionId,
): PullRequestView {
  return pullRequestView(state.sessions[sessionId]?.pullRequest ?? null);
}
