/**
 * The settings that turn workflows off (code.claude.com/docs/en/workflows, "Turn workflows off"):
 * `"disableWorkflows": true` in a settings file, or `CLAUDE_CODE_DISABLE_WORKFLOWS`. `"enableWorkflows":
 * false` is read the same way. Either is a switch that only takes something away, so it counts
 * from any settings file, a project's included.
 *
 * Read synchronously (review, round 7): a call is refused before anyone is asked about it, and a
 * session that opens with workflows off is not offered the tool at all.
 */
import { readFileSync } from "node:fs";

export const WORKFLOW_SETTING_KEYS = ["disableWorkflows", "enableWorkflows"] as const;
export const DISABLE_VARIABLE = "CLAUDE_CODE_DISABLE_WORKFLOWS";

/** Whether a switch variable is on: anything but empty, 0, false, no or off. */
function switchOn(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false" && v !== "no" && v !== "off";
}

/** Why a settings file turns workflows off, or null. Files that cannot be read say nothing. */
export function workflowsOff(files: readonly { path: string; exists: boolean }[]): string | null {
  for (const file of files) {
    if (!file.exists) continue;
    try {
      const data = JSON.parse(readFileSync(file.path, "utf8")) as Record<string, unknown> | null;
      if (data?.disableWorkflows === true) {
        return `Workflows are turned off: ${file.path} sets disableWorkflows.`;
      }
      if (data?.enableWorkflows === false) {
        return `Workflows are turned off: ${file.path} sets enableWorkflows to false.`;
      }
    } catch {
      // A file that cannot be read says nothing about workflows.
    }
  }
  return null;
}

/** Why the environment turns workflows off (`CLAUDE_CODE_DISABLE_WORKFLOWS`), or null. */
export function workflowsOffByEnvironment(
  ...environments: Readonly<Record<string, string | undefined>>[]
): string | null {
  return environments.some((env) => switchOn(env[DISABLE_VARIABLE]))
    ? `Workflows are turned off: ${DISABLE_VARIABLE} is set.`
    : null;
}
