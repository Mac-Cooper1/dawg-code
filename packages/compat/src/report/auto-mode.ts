/**
 * The report's auto mode items (Phase 5, round 7): one for each settings file that has an
 * `autoMode` key or turns auto mode off, saying what dawg does with it. Auto mode's settings are
 * read only from the person's own files, as documented (code.claude.com/docs/en/permission-modes,
 * "auto"), so a project's `autoMode` is listed as not used. The docs also name managed settings;
 * dawg has none (review, round 7), and the items say so. Round 9: and one for each file whose `env`
 * sets `CLAUDE_CODE_AUTO_MODE_MODEL`, the model of the check, mapped as other model names are.
 */
import { resolve } from "node:path";
import type { CompatItem } from "@dawg/protocol";
import { settingsFilePaths } from "../settings/load.ts";
import {
  AUTO_MODE_MODEL_ENV,
  type AutoModeFileSettings,
  readSettingsFile,
} from "../settings/parse.ts";
import { sentence } from "./files.ts";
import type { ReportProvider } from "./types.ts";

const NO_MANAGED =
  "dawg has no managed settings, the other place Claude Code reads auto mode's settings from, so they come from your own files only.";

const LISTS = [
  ["environment", "environment"],
  ["allow", "allow"],
  ["softDeny", "soft_deny"],
  ["hardDeny", "hard_deny"],
] as const;

/** What one file's `autoMode` adds, list by list. */
function listNotes(own: AutoModeFileSettings): string[] {
  const notes: string[] = [];
  for (const [field, key] of LISTS) {
    const entries = own[field];
    if (entries === null) continue;
    const keeps = entries.includes("$defaults");
    const count = entries.filter((e) => e !== "$defaults").length;
    const what = `${count} ${count === 1 ? "entry" : "entries"}`;
    notes.push(
      keeps
        ? `autoMode.${key}: ${what}, added to dawg's own list ("$defaults").`
        : `autoMode.${key}: ${what}, in place of dawg's own list (no "$defaults").`,
    );
  }
  if (own.classifyAllShell === true) {
    notes.push(
      "autoMode.classifyAllShell: every shell command goes to auto mode's check; shell allow rules do not apply in auto mode.",
    );
  }
  return notes;
}

export const autoModeReportProvider: ReportProvider = async (context) => {
  const homeDir = resolve(context.homeDir);
  const projectDir = context.projectDir === null ? null : resolve(context.projectDir);
  const items: CompatItem[] = [];
  for (const spec of settingsFilePaths(projectDir, homeDir)) {
    const read = await readSettingsFile(spec.path, spec.origin);
    if (!read.exists) continue;
    const source = { path: spec.path, origin: spec.origin, scope: spec.source };
    // What is wrong inside the key itself (an entry that is not text, an unknown key).
    const wrong = read.problems
      .filter((p) => p.key?.startsWith("autoMode."))
      .map((p) => sentence(`${p.key}: ${p.message}`));
    const unknown = read.ignoredKeys
      .filter((key) => key.startsWith("autoMode."))
      .map((key) => `${key}: not a documented autoMode key; ignored.`);
    if (read.autoMode !== null) {
      items.push(
        spec.source === "user"
          ? {
              kind: "other",
              name: "Auto mode settings (autoMode)",
              source,
              status: wrong.length + unknown.length > 0 ? "partly-supported" : "loaded",
              notes: [
                "Read by auto mode's safety check, with dawg's own rubric; the prose is dawg's, so entries written for Claude Code's classifier may be read a little differently.",
                ...listNotes(read.autoMode),
                ...wrong,
                ...unknown,
                NO_MANAGED,
              ],
            }
          : {
              kind: "other",
              name: "Auto mode settings (autoMode)",
              source,
              status: "not-supported",
              notes: [
                "Auto mode's settings are read only from your own settings (~/.dawg/settings.json, ~/.claude/settings.json), as documented, so a project cannot change what auto mode allows.",
                NO_MANAGED,
              ],
            },
      );
    }
    const model = read.env[AUTO_MODE_MODEL_ENV]?.trim() ?? "";
    if (model !== "") {
      items.push({
        kind: "other",
        name: `Auto mode's model (${AUTO_MODE_MODEL_ENV})`,
        source,
        status: spec.source === "user" ? "partly-supported" : "not-supported",
        notes:
          spec.source === "user"
            ? [
                `Asks for “${model.slice(0, 200)}”. Model names are mapped, not obeyed: auto mode's safety check runs on the helper model when there is one, else on the session's own model.`,
              ]
            : [
                `Read only from your own settings (~/.dawg/settings.json, ~/.claude/settings.json), as auto mode's settings are, so a project cannot choose the model that checks its calls.`,
              ],
      });
    }
    if (read.autoModeDisabled) {
      items.push({
        kind: "other",
        name: "Auto mode turned off (permissions.disableAutoMode)",
        source,
        status: "loaded",
        notes: ["Sessions cannot enter auto mode while this file says so."],
      });
    }
  }
  return items;
};
