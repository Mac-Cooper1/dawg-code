/**
 * Saved workflows in the compatibility report (`project.inspect`), as a run reads them. The
 * compat package lists each `workflows/*.js` file by its file name, since it cannot parse a
 * script; here each item takes the name the model runs it by (its `meta.name`), a file a run
 * would refuse is listed as invalid with why, and one that another file of the same name hides
 * says so. The name matches the project's consent item for it (./trust.ts), so the report's
 * consent step (../trust/report.ts) can mark the ones that wait for approval.
 *
 * Round 7 follow-up: each also says which slash command runs it, or why none does (a name that
 * cannot be typed, or one a command or skill already has). A plugin's workflows, which compat
 * lists by file (`Workflow: workflows/x.js`), take their `<plugin>:<meta.name>` the same way.
 */
import path from "node:path";
import { commandNameOf, type PluginWorkflow, resolvePlugins, WORKFLOW_NOTES } from "@dawg/compat";
import type { CompatItem } from "@dawg/protocol";
import { workflowCommandNotes } from "./commands.ts";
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

/** The compat note a saved workflow's item carries about commands, replaced with the real one. */
const COMPAT_COMMAND_NOTE: string = WORKFLOW_NOTES.command;

const PLUGIN_RUNS_NOTE =
  "The model can also run it by that name with the Workflow tool. Each run asks first as your permission mode says, and its agents work under the session's permissions.";

function isPluginWorkflowItem(item: CompatItem): boolean {
  return (
    item.kind === "other" && item.source.plugin !== undefined && item.name.startsWith("Workflow: ")
  );
}

/** Command names a skill or custom command in the report has, which a workflow cannot take. */
function takenNames(items: readonly CompatItem[], builtins: readonly string[]): Set<string> {
  const taken = new Set(builtins);
  for (const item of items) {
    if (item.kind !== "skill" && item.kind !== "command") continue;
    if (!item.name.startsWith("/") || item.status === "invalid" || item.status === "not-supported")
      continue;
    const name = commandNameOf(item.name.slice(1));
    if (name !== null) taken.add(name);
  }
  return taken;
}

/** The report's items with saved workflows described as the engine reads them. Never throws. */
export async function withSavedWorkflows(
  items: readonly CompatItem[],
  options: {
    homeDir: string;
    projectDir: string | null;
    /** Round 7 follow-up: where dawg keeps plugins, to name a plugin's workflows. */
    storeRoot?: string;
    /** Round 7 follow-up: dawg's own command names and aliases, which keep their names. */
    builtinNames?: readonly string[];
  },
): Promise<CompatItem[]> {
  const hasSaved = items.some((item) => item.kind === "other" && isWorkflowFile(item.source.path));
  const hasPlugin = options.storeRoot !== undefined && items.some(isPluginWorkflowItem);
  if (!hasSaved && !hasPlugin) return [...items];
  // A plugin's workflows by its part's name, from the plugins that are on (the report lists
  // parts only for those).
  const pluginParts = new Map<string, PluginWorkflow>();
  if (hasPlugin && options.storeRoot !== undefined) {
    const found = await resolvePlugins({
      homeDir: options.homeDir,
      storeRoot: options.storeRoot,
      projectDir: options.projectDir,
    }).catch(() => null);
    for (const plugin of found?.plugins ?? []) {
      if (!plugin.enabled) continue;
      for (const workflow of plugin.read.workflows) {
        pluginParts.set(`${plugin.id}\nWorkflow: ${workflow.rel}`, workflow);
      }
    }
  }
  const set = await loadSavedWorkflows({
    homeDir: options.homeDir,
    cwd: options.projectDir,
    projectDir: options.projectDir,
    plugins: [...pluginParts.values()],
  }).catch(() => null);
  if (set === null) return [...items];
  const commandNotes = workflowCommandNotes(set.all, takenNames(items, options.builtinNames ?? []));
  const byPath = new Map<string, SavedWorkflow>(
    set.all
      .filter((saved) => saved.plugin === null)
      .map((saved) => [path.resolve(saved.path), saved]),
  );
  const byPluginPath = new Map<string, SavedWorkflow>(
    set.all.filter((saved) => saved.plugin !== null).map((saved) => [saved.path, saved]),
  );
  return items.map((item) => {
    if (isPluginWorkflowItem(item)) {
      const part = pluginParts.get(`${item.source.plugin}\n${item.name}`);
      const saved = part === undefined ? undefined : byPluginPath.get(part.path);
      if (saved === undefined) return item;
      return describe(item, saved, commandNotes, options, [PLUGIN_RUNS_NOTE]);
    }
    if (item.kind !== "other" || !isWorkflowFile(item.source.path)) return item;
    const saved = byPath.get(path.resolve(item.source.path));
    if (saved === undefined) return item;
    return describe(item, saved, commandNotes, options, item.notes);
  });
}

function describe(
  item: CompatItem,
  saved: SavedWorkflow,
  commandNotes: ReadonlyMap<SavedWorkflow, string>,
  options: { homeDir: string; projectDir: string | null },
  baseNotes: readonly string[],
): CompatItem {
  if (saved.problem !== null) {
    return {
      ...item,
      name: savedWorkflowItemName(saved.name),
      status: "invalid",
      notes: [saved.problem],
    };
  }
  const command = commandNotes.get(saved);
  const notes = baseNotes.filter((note) => note !== COMPAT_COMMAND_NOTE);
  if (command !== undefined) notes.unshift(command);
  if (saved.shadowedBy !== null) {
    notes.push(
      `Not used: ${shown(saved.shadowedBy, options.projectDir, options.homeDir)} has the name “${saved.name}” too and takes its place.`,
    );
  }
  return { ...item, name: savedWorkflowItemName(saved.name), notes };
}
