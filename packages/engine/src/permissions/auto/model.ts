/**
 * Added (Phase 5, round 9): the model auto mode's check is asked to run on.
 *
 * Claude Code documents `CLAUDE_CODE_AUTO_MODE_MODEL` for the classifier's requests
 * (code.claude.com/docs/en/permission-modes, code.claude.com/docs/en/settings), set in the
 * environment or a settings file's `env`. dawg reads it from the command line's `env` and the
 * person's own files (compat `settings/load.ts`), else from the engine's own environment; a
 * project's files are not read for it, as auto mode's other settings are not.
 *
 * Model names are mapped, not obeyed (spec, principle 4), as a subagent's `model` and a prompt
 * hook's are: whatever it names, the check runs on the helper model when there is one, else on
 * the session's own model. What was asked is said where the check's model is shown (Settings →
 * Permissions, `dawg auto-mode config`).
 */
import { AUTO_MODE_MODEL_ENV, type Settings } from "@dawg/compat";

/** The variable, as documented. */
export const AUTO_MODE_MODEL_VARIABLE = AUTO_MODE_MODEL_ENV;

/** Characters of the name kept: a settings file can hold anything. */
const MAX_NAME_CHARS = 200;

export interface AutoModeModelAsked {
  /** The name as written, trimmed and cut at 200 characters. */
  name: string;
  /** The person's file (or `"<command line>"`) that sets it; null for the engine's environment. */
  from: string | null;
}

/** What `CLAUDE_CODE_AUTO_MODE_MODEL` asks for; null when nothing sets it. */
export function autoModeModelAsked(
  settings: Pick<Settings, "autoMode">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AutoModeModelAsked | null {
  const own = settings.autoMode?.model ?? null;
  if (own !== null) return { name: own.name.slice(0, MAX_NAME_CHARS), from: own.from };
  const raw = env[AUTO_MODE_MODEL_VARIABLE]?.trim() ?? "";
  return raw === "" ? null : { name: raw.slice(0, MAX_NAME_CHARS), from: null };
}

/** One sentence on what the name comes to, for the person; null when nothing sets it. */
export function autoModeModelNote(asked: AutoModeModelAsked | null): string | null {
  if (asked === null) return null;
  return `${AUTO_MODE_MODEL_VARIABLE} “${asked.name}” is mapped to the helper model, or to the session's own model when there is no helper: model names are mapped, not obeyed.`;
}
