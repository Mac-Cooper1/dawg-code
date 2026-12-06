/**
 * The JSON a status line command reads on standard input (code.claude.com/docs/en/statusline,
 * "Available data"), filled from the session's state. Fields dawg has no value for follow the
 * docs: the ones documented as sometimes absent are left out, the ones documented as nullable
 * are null, and plain numbers dawg does not count are 0 (the spec note lists each).
 */
import path from "node:path";
import type { SessionSnapshot } from "@dawg/protocol";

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
}

/** The documented threshold of `exceeds_200k_tokens`, whatever the window. */
const LARGE_CONTEXT = 200_000;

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
    },
    version: state.version,
    output_style: { name: state.outputStyle },
    cost: {
      // Local models cost nothing per token.
      total_cost_usd: 0,
      total_duration_ms: Math.max(0, state.now - state.openedAt),
      total_api_duration_ms: 0,
      total_lines_added: 0,
      total_lines_removed: 0,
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
