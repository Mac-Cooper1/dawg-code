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
import type { WorkflowSizeGuideline } from "@dawg/protocol";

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

/** Round 8: the settings that shape workflows rather than turn them off. */
export interface WorkflowPreferences {
  /** `workflowSizeGuideline`; `chosen` is false when no settings file sets it (the default). */
  sizeGuideline: { value: WorkflowSizeGuideline; chosen: boolean; file: string | null };
  /** `ultracode`: sessions start with it on. */
  ultracode: boolean;
  /** `workflowKeywordTriggerEnabled`: the `ultracode` keyword in a typed prompt asks for a workflow. */
  keywordTrigger: boolean;
  /** Values that could not be used, one sentence each. */
  problems: string[];
}

const GUIDELINES: readonly WorkflowSizeGuideline[] = ["unrestricted", "small", "medium", "large"];

/**
 * Round 8: `workflowSizeGuideline`, `ultracode` and `workflowKeywordTriggerEnabled`, each from the
 * first settings file (highest precedence first) that sets it to a value of the right type. The
 * documented default guideline is medium; Claude Code's Pro-plan default (small) belongs to a
 * plan dawg does not have. Read synchronously, as the switches above are: once per turn.
 */
export function workflowPreferences(
  files: readonly { path: string; exists: boolean }[],
): WorkflowPreferences {
  const out: WorkflowPreferences = {
    sizeGuideline: { value: "medium", chosen: false, file: null },
    ultracode: false,
    keywordTrigger: true,
    problems: [],
  };
  let guideline = false;
  let ultracode = false;
  let keyword = false;
  for (const file of files) {
    if (!file.exists) continue;
    let data: Record<string, unknown> | null;
    try {
      data = JSON.parse(readFileSync(file.path, "utf8")) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    if (data === null || typeof data !== "object") continue;
    const size = data.workflowSizeGuideline;
    if (!guideline && size !== undefined) {
      if (typeof size === "string" && (GUIDELINES as readonly string[]).includes(size)) {
        out.sizeGuideline = { value: size as WorkflowSizeGuideline, chosen: true, file: file.path };
        guideline = true;
      } else {
        out.problems.push(
          `${file.path} sets workflowSizeGuideline to ${JSON.stringify(size).slice(0, 40)}, which is not one of ${GUIDELINES.join(", ")}, so it was ignored.`,
        );
      }
    }
    if (!ultracode && typeof data.ultracode === "boolean") {
      out.ultracode = data.ultracode;
      ultracode = true;
    }
    if (!keyword && typeof data.workflowKeywordTriggerEnabled === "boolean") {
      out.keywordTrigger = data.workflowKeywordTriggerEnabled;
      keyword = true;
    }
  }
  return out;
}
