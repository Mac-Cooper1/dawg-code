/**
 * Saved workflows in the compatibility report (`project.inspect`), as a run reads them. The
 * compat package lists each `workflows/*.js` file by its file name, since it cannot parse a
 * script; here each item takes the name the model runs it by (its `meta.name`), a file a run
 * would refuse is listed as invalid with why, and one that another file of the same name hides
 * says so. The name matches the project's consent item for it (./trust.ts), so the report's
 * consent step (../trust/report.ts) can mark the ones that wait for approval.
 */
import path from "node:path";
import type { CompatItem } from "@dawg/protocol";
import { isWorkflowFile, loadSavedWorkflows, type SavedWorkflow } from "./saved.ts";

/** The report item's name for a saved workflow, here and in its consent item. */
export function savedWorkflowItemName(name: string): string {
  return `Workflow: ${name}`;
}

function shown(file: string, projectDir: string | null, homeDir: string): string {
  if (projectDir !== null) {
    const rel = path.relative(projectDir, file);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
  }
  const home = path.relative(homeDir, file);
  return home !== "" && !home.startsWith("..") && !path.isAbsolute(home) ? `~/${home}` : file;
}

/** The report's items with saved workflows described as the engine reads them. Never throws. */
export async function withSavedWorkflows(
  items: readonly CompatItem[],
  options: { homeDir: string; projectDir: string | null },
): Promise<CompatItem[]> {
  if (!items.some((item) => item.kind === "other" && isWorkflowFile(item.source.path)))
    return [...items];
  const set = await loadSavedWorkflows({
    homeDir: options.homeDir,
    cwd: options.projectDir,
    projectDir: options.projectDir,
  }).catch(() => null);
  if (set === null) return [...items];
  const byPath = new Map<string, SavedWorkflow>(
    set.all.map((saved) => [path.resolve(saved.path), saved]),
  );
  return items.map((item) => {
    if (item.kind !== "other" || !isWorkflowFile(item.source.path)) return item;
    const saved = byPath.get(path.resolve(item.source.path));
    if (saved === undefined) return item;
    if (saved.problem !== null) {
      return {
        ...item,
        name: savedWorkflowItemName(saved.name),
        status: "invalid",
        notes: [saved.problem],
      };
    }
    const notes = [...item.notes];
    if (saved.shadowedBy !== null) {
      notes.push(
        `Not used: ${shown(saved.shadowedBy, options.projectDir, options.homeDir)} has the name “${saved.name}” too and takes its place.`,
      );
    }
    return { ...item, name: savedWorkflowItemName(saved.name), notes };
  });
}
