/**
 * Round 6 (review): the environment switches for scheduled prompts, and how they are read.
 *
 * - CLAUDE_CODE_DISABLE_CRON is a kill switch: on at any level (the flags, any settings file, the
 *   process's environment), it stays on. A level that sets it to a false value does not turn
 *   another level's back off, so a project cannot undo what the person turned off.
 * - CLAUDE_CODE_LOOP_KEEPALIVE keeps loops going, so it is taken only from the person: the flags
 *   or their own settings files (else the process's environment). A project's files, its
 *   settings.local.json included, cannot set it.
 */
export const DISABLE_CRON_ENV = "CLAUDE_CODE_DISABLE_CRON";
export const LOOP_KEEPALIVE_ENV = "CLAUDE_CODE_LOOP_KEEPALIVE";

/** How the engine reads these switches: set, and not empty, 0, false, no or off. */
export function envSwitchOn(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false" && v !== "no" && v !== "off";
}
