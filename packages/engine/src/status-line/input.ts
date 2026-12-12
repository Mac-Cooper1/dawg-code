/**
 * The JSON a status line command reads on standard input (code.claude.com/docs/en/statusline,
 * "Available data"), filled from the session's state. Fields dawg has no value for follow the
 * docs: the ones documented as sometimes absent are left out, the ones documented as nullable
 * are null, and plain numbers dawg does not count are 0 (the spec note lists each). `rate_limits`
 * stays out: local models have no subscription or spend limits to report.
 */
import path from "node:path";
import type { PullRequestStatus, SessionSnapshot } from "@dawg/protocol";

export interface StatusLineState {
  snapshot: SessionSnapshot;
  /** The session's transcript file. */
  transcriptPath: string;
  /** dawg's version. */
  version: string;
  /** The output style the session uses now. */
  outputStyle: string;
  /** When the session was opened in this process, for `cost.total_duration_ms`. */
  openedAt: number;
  now: number;
  /**
   * Added (round 8): the linked git worktree's name (`workspace.git_worktree`), read with the
   * pull request's git state (../pull-request/git.ts); null or absent in the main checkout.
   */
  gitWorktree?: string | null;
  /**
   * Added (round 9): `cost.total_api_duration_ms`, the time the session's requests took, its
   * agents' included, measured from sending to the reply's end (../runtime/work.ts). 0 when absent.
   */
  apiDurationMs?: number;
  /**
   * Added (round 9): `cost.total_lines_added` and `total_lines_removed`, the lines the session's
   * edits (its agents' included) added and removed since it was opened in this process
   * (../runtime/work.ts). 0 when absent.
   */
  linesAdded?: number;
  linesRemoved?: number;
}

/** A count for the JSON: a whole number, never below 0. */
function count(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** The documented threshold of `exceeds_200k_tokens`, whatever the window. */
const LARGE_CONTEXT = 200_000;

/**
 * Added (round 6): `workspace.repo`, the host, owner and name the `origin` remote names, from the
 * session's pull request lookup (../pull-request). Absent outside a repository or without
 * `origin`, as documented.
 */
export function repoField(
  status: PullRequestStatus | null | undefined,
): { host: string; owner: string; name: string } | undefined {
  const repo = status?.repo ?? null;
  return repo === null ? undefined : { host: repo.host, owner: repo.owner, name: repo.name };
}

/**
 * Added (round 6): `pr`, the open pull request of the branch checked out, from the same lookup.
 * Absent until one is found and once it is merged or closed. `review_state` is left out when
 * GitHub has no review decision for it.
 *
 * Round 8: a GitLab merge request fills it too, with `kind: "mr"`, and `review_state` as the docs
 * set it: `draft` for a draft, `approved` when GitLab reports it mergeable, `pending` otherwise.
 */
export function prField(
  status: PullRequestStatus | null | undefined,
): { number: number; url: string; review_state?: string; kind?: "mr" } | undefined {
  const pr = status?.pullRequest ?? null;
  if (pr === null || (pr.state !== "open" && pr.state !== "draft")) return undefined;
  if (pr.kind === "mr") {
    return {
      number: pr.number,
      url: pr.url,
      review_state: pr.state === "draft" ? "draft" : pr.mergeable === true ? "approved" : "pending",
      kind: "mr",
    };
  }
  const review =
    pr.state === "draft"
      ? "draft"
      : pr.reviewDecision === "approved"
        ? "approved"
        : pr.reviewDecision === "changes-requested"
          ? "changes_requested"
          : pr.reviewDecision === "review-required"
            ? "pending"
            : undefined;
  return {
    number: pr.number,
    url: pr.url,
    ...(review === undefined ? {} : { review_state: review }),
  };
}

export function statusLineInput(state: StatusLineState): Record<string, unknown> {
  const { snapshot } = state;
  const summary = snapshot.session;
  const usage = snapshot.usage;
  const model = snapshot.modelInfo;
  const windowSize = usage?.contextWindow ?? model?.contextWindow ?? 0;
  const last = usage?.last ?? null;
  const prompt = last?.promptTokens ?? null;
  const output = last?.completionTokens ?? null;
  const cached = last?.cachedTokens ?? 0;
  const answered = usage !== null && usage.totals.requests > 0 && prompt !== null;
  // As documented: a share of the size at which the session compacts, or of the window when it
  // never compacts on its own.
  const base = usage?.compactAt ?? windowSize;
  const used =
    answered && base > 0 ? Math.min(100, Math.round(((prompt ?? 0) / base) * 100)) : null;
  const repo = repoField(snapshot.pullRequest);
  const pr = prField(snapshot.pullRequest);
  const input: Record<string, unknown> = {
    cwd: summary.cwd,
    session_id: summary.id,
    ...(summary.title === null ? {} : { session_name: summary.title }),
    transcript_path: state.transcriptPath,
    model: {
      id: model?.id ?? summary.model ?? "",
      display_name: model?.id ?? summary.model ?? "",
    },
    workspace: {
      current_dir: summary.cwd,
      project_dir: summary.projectDir,
      added_dirs: [...snapshot.additionalDirectories],
      // Round 8: only inside a linked worktree, as documented.
      ...(state.gitWorktree == null ? {} : { git_worktree: state.gitWorktree }),
      ...(repo === undefined ? {} : { repo }),
    },
    version: state.version,
    output_style: { name: state.outputStyle },
    cost: {
      // Local models cost nothing per token.
      total_cost_usd: 0,
      total_duration_ms: Math.max(0, state.now - state.openedAt),
      // Round 9: the session's request time, and the lines its edits changed.
      total_api_duration_ms: count(state.apiDurationMs),
      total_lines_added: count(state.linesAdded),
      total_lines_removed: count(state.linesRemoved),
    },
    context_window: {
      total_input_tokens: answered ? (prompt ?? 0) : 0,
      total_output_tokens: answered ? (output ?? 0) : 0,
      context_window_size: windowSize,
      used_percentage: used,
      remaining_percentage: used === null ? null : 100 - used,
      current_usage: answered
        ? {
            input_tokens: Math.max(0, (prompt ?? 0) - cached),
            output_tokens: output ?? 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: cached,
          }
        : null,
    },
    exceeds_200k_tokens: answered && (prompt ?? 0) + (output ?? 0) > LARGE_CONTEXT,
    fast_mode: false,
    ...(model !== null && model.effortLevels.length > 0 && summary.effort !== null
      ? { effort: { level: summary.effort } }
      : {}),
    thinking: { enabled: model?.reasoning ?? false },
    ...(typeof summary.agent === "string" ? { agent: { name: summary.agent } } : {}),
    ...(pr === undefined ? {} : { pr }),
  };
  // A worktree session runs in the worktree; its project is where it came from.
  if (summary.cwd !== summary.projectDir) {
    input.worktree = {
      name: path.basename(summary.cwd),
      path: summary.cwd,
      original_cwd: summary.projectDir,
    };
  }
  return input;
}
