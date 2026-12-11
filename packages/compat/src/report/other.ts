/**
 * Everything else a Claude Code setup can hold, from code.claude.com/docs/en/claude-directory
 * and the settings reference: output styles, the status line, keybindings, terminal themes,
 * workflows, Claude Code's auto memory for the project and `.worktreeinclude`. Plugins and
 * marketplaces have their own items (round 5: ../plugins/report.ts). Some arrive later in Phase 5 (spec, Scope → Out); each is listed so the
 * report accounts for everything it found.
 */
import { join, resolve } from "node:path";
import type { CompatItem, CompatSource } from "@dawg/protocol";
import { keybindingsReportItems } from "../keybindings/report.ts";
import { launchReportItems } from "../launch/report.ts";
import { languageServerReportItems } from "../lsp/report.ts";
import { outputStyleReportItems } from "../output-styles/report.ts";
import { scheduleReportItems } from "../schedule/report.ts";
import { statusLineReportItems } from "../status-line/report.ts";
import { autoModeReportProvider } from "./auto-mode.ts";
import { configRoots, displayPath, isDirectory, listFiles, readText, stem } from "./files.ts";
import type { ReportContext, ReportProvider } from "./types.ts";

/**
 * Round 7: what a saved workflow file does in dawg. Notes for the parts of a script dawg accepts
 * but does not act on are added when the file's text mentions them.
 */
export const WORKFLOW_NOTES = {
  runs: "The model runs it by name with the Workflow tool; each run asks first as your permission mode says, and its agents work under the session's permissions.",
  // Round 7 follow-up: the engine names the command (`/<meta.name>`), or says why it has none.
  command:
    "Also runs as a slash command named after its meta.name, with the text after the command as its args.",
  // Round 8: honoured (engine/src/workflows/stall.ts).
  stallMs:
    "Uses stallMs: an agent that writes nothing for that long is stopped and started again; time spent waiting for its model's first token, a tool or a permission prompt does not count.",
} as const;

function other(
  name: string,
  source: CompatSource,
  status: CompatItem["status"],
  notes: string[],
): CompatItem {
  return { kind: "other", name, source, status, notes };
}

/**
 * `workflows/*.js` in Claude Code's folders and dawg's (round 7: supported). Named by the file
 * here; the engine renames each by its `meta.name`, marks one it cannot run as invalid, and adds
 * consent for a project's (engine/src/workflows/report.ts).
 */
async function workflows(context: ReportContext): Promise<CompatItem[]> {
  const items: CompatItem[] = [];
  for (const root of configRoots(context)) {
    const dir = join(root.dir, "workflows");
    if (!(await isDirectory(dir))) continue;
    for (const path of await listFiles(dir, ".js", { recursive: false })) {
      const source = { path, origin: root.origin, scope: root.scope };
      const read = await readText(path);
      if (read.kind === "invalid") {
        items.push(other(`Workflow: ${stem(path)}`, source, "invalid", [read.message]));
        continue;
      }
      const text = read.kind === "ok" ? read.text : "";
      const notes: string[] = [WORKFLOW_NOTES.runs, WORKFLOW_NOTES.command];
      const stall = /\bstallMs\b/.test(text);
      if (stall) notes.push(WORKFLOW_NOTES.stallMs);
      items.push(other(`Workflow: ${stem(path)}`, source, "loaded", notes));
    }
  }
  return items;
}

/** Files only the person's `~/.claude` holds. */
async function homeFiles(context: ReportContext): Promise<CompatItem[]> {
  const claude = join(resolve(context.homeDir), ".claude");
  const user = (path: string): CompatSource => ({ path, origin: "claude", scope: "user" });
  const items: CompatItem[] = [];

  const themes = join(claude, "themes");
  if (await isDirectory(themes)) {
    for (const path of await listFiles(themes, ".json", { recursive: false })) {
      items.push(
        other(`Terminal theme: ${stem(path)}`, user(path), "not-supported", [
          "A theme for Claude Code's terminal; dawg has its own appearance settings.",
        ]),
      );
    }
  }

  if (context.projectDir !== null) {
    // Claude Code keys a project's folder by its path with everything but letters and digits
    // turned into "-" (claude-directory docs, "Session scratchpad directory").
    const key = resolve(context.projectDir).replace(/[^A-Za-z0-9]/g, "-");
    const memory = join(claude, "projects", key, "memory", "MEMORY.md");
    if ((await readText(memory)).kind === "ok") {
      items.push(
        other("Claude Code's auto memory for this project", user(memory), "not-supported", [
          // The engine replaces this line with what its import sees (round 4: engine/src/memory).
          "Available to import into dawg's memory for this project: /memory import, or Import in Settings → Project setup. dawg never reads Claude Code's folder for a session.",
        ]),
      );
    }
  }
  return items;
}

/** `.worktreeinclude` at the project root: the app copies the files it lists into worktrees. */
async function worktreeInclude(context: ReportContext): Promise<CompatItem[]> {
  if (context.projectDir === null) return [];
  const path = join(resolve(context.projectDir), ".worktreeinclude");
  const read = await readText(path);
  if (read.kind === "missing") return [];
  const source: CompatSource = { path, origin: "claude", scope: "project" };
  return read.kind === "invalid"
    ? [other(displayPath(path, context), source, "invalid", [read.message])]
    : [
        other(displayPath(path, context), source, "loaded", [
          "dawg-code copies the ignored files it lists into each new worktree.",
        ]),
      ];
}

export const otherProvider: ReportProvider = async (context) => {
  const parts = await Promise.all([
    outputStyleReportItems(context),
    statusLineReportItems(context),
    keybindingsReportItems(context),
    workflows(context),
    homeFiles(context),
    worktreeInclude(context),
    // Round 6: the language servers the project's languages call for (../lsp).
    languageServerReportItems(context),
    // Round 6: the preview servers in .claude/launch.json and .dawg/launch.json (../launch).
    launchReportItems(context),
    // Round 6: what changes scheduled prompts and /loop: settings env, loop.md (../schedule).
    scheduleReportItems(context),
    // Round 7: auto mode's settings, from the person's own files only (./auto-mode.ts).
    autoModeReportProvider(context),
  ]);
  return parts.flat();
};
