/**
 * Saved workflows (code.claude.com/docs/en/workflows, "Save the workflow for reuse"): `.js`
 * scripts in a `workflows/` folder, run by the name their `meta` gives.
 *
 * - The person's: `~/.claude/workflows/` and `~/.dawg/workflows/`.
 * - The project's: `.claude/workflows/` and `.dawg/workflows/` in every folder from the
 *   repository's root down to the working directory; as documented, the one closest to the
 *   working directory wins when two share a name, and a project's wins over the person's. As
 *   everywhere in dawg, `.dawg` wins over `.claude` in the same folder.
 * - A worktree without workflows of its own reads its project's, as agent files do.
 *
 * A project's saved workflow is project-supplied code: it runs only once the person has approved
 * it in the project's code approvals (./trust.ts), like the project's hooks. The person's own
 * saved workflows need no approval.
 *
 * Round 7 follow-up: a plugin's workflows (`workflows/*.js` in the plugin, or what its manifest's
 * `workflows` names) join the set as `<plugin>:<meta.name>`, as documented. Only plugins that are
 * on and approved give theirs (compat's resolvePlugins); each keeps the text read with its
 * plugin, which that approval covers (./manager.ts runs nothing else).
 *
 * Reading never throws: a file that cannot be used is listed with why, and never runs.
 */
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { PluginWorkflow } from "@dawg/compat";
import type { CompatSource } from "@dawg/protocol";
import { isCommandName, MAX_SCRIPT_CHARS, type ParsedScript, parseScript } from "./script.ts";

export interface SavedWorkflow {
  /** Its `meta.name`; the file's name when the script cannot be read. */
  name: string;
  path: string;
  source: CompatSource;
  /** The script, when it could be read. */
  script: string | null;
  parsed: ParsedScript | null;
  /** Why it cannot run, or null. */
  problem: string | null;
  /** The file of the same name that wins over this one, or null. */
  shadowedBy: string | null;
  /**
   * Added (round 7 follow-up): the plugin it comes from, by id and name, or null for one saved
   * in a `workflows` folder. Its `script` is then the text the plugin's approval covers.
   */
  plugin: { id: string; name: string } | null;
}

export interface SavedWorkflowSet {
  /** Every file found, in rising precedence. */
  all: SavedWorkflow[];
  /** The one each name runs, by name. */
  byName: ReadonlyMap<string, SavedWorkflow>;
}

/** The most saved workflow files read from one folder. */
const MAX_FILES_PER_FOLDER = 200;

export interface Root {
  dir: string;
  origin: "claude" | "dawg";
  scope: "user" | "project";
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function repositoryRoot(dir: string): Promise<string | null> {
  let current = path.resolve(dir);
  for (;;) {
    try {
      await stat(path.join(current, ".git"));
      return current;
    } catch {
      // Not here; keep looking up.
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function hasWorkflowsFolder(base: string): Promise<boolean> {
  return (
    (await isDirectory(path.join(base, ".claude", "workflows"))) ||
    (await isDirectory(path.join(base, ".dawg", "workflows")))
  );
}

/** Roots in rising precedence: the person's, then the project's from the top down to `cwd`. */
export async function roots(options: {
  homeDir: string;
  cwd: string | null;
  projectDir: string | null;
}): Promise<Root[]> {
  const home = path.resolve(options.homeDir);
  const out: Root[] = [
    { dir: path.join(home, ".claude"), origin: "claude", scope: "user" },
    { dir: path.join(home, ".dawg"), origin: "dawg", scope: "user" },
  ];
  if (options.cwd === null) return out;
  let start = path.resolve(options.cwd);
  const projectDir = path.resolve(options.projectDir ?? start);
  if (projectDir !== start && !(await hasWorkflowsFolder(start))) start = projectDir;
  const top = await repositoryRoot(start);
  const chain: string[] = [];
  let current = start;
  for (;;) {
    chain.unshift(current);
    if (top === null || current === top) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const base of chain) {
    // The home folder's own folders are the person's, never the project's.
    if (base === home) continue;
    out.push(
      { dir: path.join(base, ".claude"), origin: "claude", scope: "project" },
      { dir: path.join(base, ".dawg"), origin: "dawg", scope: "project" },
    );
  }
  return out;
}

/** Whether a path is a saved workflow file: a `.js` file in a `workflows` folder of `.claude` or `.dawg`. */
export function isWorkflowFile(file: string): boolean {
  if (path.extname(file) !== ".js") return false;
  const parent = path.dirname(file);
  const base = path.basename(path.dirname(parent));
  return path.basename(parent) === "workflows" && (base === ".claude" || base === ".dawg");
}

/**
 * One saved workflow file, read as a run would read it. A link is not followed: a project's
 * script is what is in the project.
 */
export async function readSavedWorkflow(
  file: string,
  source: CompatSource,
): Promise<SavedWorkflow> {
  const fallback = path.basename(file, ".js");
  const invalid = (problem: string, script: string | null = null): SavedWorkflow => ({
    name: fallback,
    path: file,
    source,
    script,
    parsed: null,
    problem,
    shadowedBy: null,
    plugin: null,
  });
  let script: string;
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink())
      return invalid("It is a symbolic link, which dawg does not follow for a saved workflow.");
    if (!info.isFile()) return invalid("It is not a file.");
    if (info.size > MAX_SCRIPT_CHARS * 4)
      return invalid("It is too large to be a workflow script.");
    script = await readFile(file, "utf8");
  } catch (error) {
    return invalid(
      `It could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (script.charCodeAt(0) === 0xfeff) script = script.slice(1);
  let parsed: ParsedScript;
  try {
    parsed = parseScript(script);
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error), script);
  }
  if (!isCommandName(parsed.meta.name)) {
    return {
      ...invalid(
        `Its meta.name “${parsed.meta.name}” cannot be run by name: use letters, digits, dots, dashes and underscores.`,
        script,
      ),
      parsed,
    };
  }
  return {
    name: parsed.meta.name,
    path: file,
    source,
    script,
    parsed,
    problem: null,
    shadowedBy: null,
    plugin: null,
  };
}

/**
 * Round 7 follow-up: one of a plugin's workflows, read from the text compat read with the plugin
 * (never the file again: what runs is what the plugin's approval covers). Named
 * `<plugin>:<meta.name>`. Never throws.
 */
export function pluginSavedWorkflow(workflow: PluginWorkflow): SavedWorkflow {
  const plugin = { id: workflow.source.plugin ?? workflow.plugin, name: workflow.plugin };
  const base: SavedWorkflow = {
    name: `${workflow.plugin}:${path.basename(workflow.path, ".js")}`,
    path: workflow.path,
    source: workflow.source,
    script: workflow.script,
    parsed: null,
    problem: workflow.problem,
    shadowedBy: null,
    plugin,
  };
  if (workflow.problem !== null || workflow.script === null) {
    return { ...base, problem: workflow.problem ?? "The file could not be read." };
  }
  let script = workflow.script;
  if (script.charCodeAt(0) === 0xfeff) script = script.slice(1);
  if (script.length > MAX_SCRIPT_CHARS) {
    return { ...base, problem: "It is too large to be a workflow script." };
  }
  let parsed: ParsedScript;
  try {
    parsed = parseScript(script);
  } catch (error) {
    return { ...base, problem: error instanceof Error ? error.message : String(error) };
  }
  if (!isCommandName(parsed.meta.name)) {
    return {
      ...base,
      parsed,
      problem: `Its meta.name “${parsed.meta.name}” cannot be run by name: use letters, digits, dots, dashes and underscores.`,
    };
  }
  return { ...base, name: `${workflow.plugin}:${parsed.meta.name}`, script, parsed };
}

async function listScripts(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.endsWith(".js"))
      .map((e) => path.join(dir, e.name))
      .sort()
      .slice(0, MAX_FILES_PER_FOLDER);
  } catch {
    return [];
  }
}

/**
 * Every saved workflow for a session in `cwd` (or only the person's, with `cwd` null), then the
 * workflows of the plugins in force (round 7 follow-up).
 */
export async function loadSavedWorkflows(options: {
  homeDir: string;
  cwd: string | null;
  projectDir: string | null;
  plugins?: readonly PluginWorkflow[];
}): Promise<SavedWorkflowSet> {
  const all: SavedWorkflow[] = [];
  const byName = new Map<string, SavedWorkflow>();
  for (const root of await roots(options)) {
    const dir = path.join(root.dir, "workflows");
    if (!(await isDirectory(dir))) continue;
    // A project's `.claude` or `workflows` folder that is a link is not read, as documented for saving.
    if (root.scope === "project") {
      try {
        if ((await lstat(root.dir)).isSymbolicLink() || (await lstat(dir)).isSymbolicLink())
          continue;
      } catch {
        continue;
      }
    }
    for (const file of await listScripts(dir)) {
      const saved = await readSavedWorkflow(file, {
        path: file,
        origin: root.origin,
        scope: root.scope,
      });
      all.push(saved);
      if (saved.problem !== null) continue;
      const earlier = byName.get(saved.name);
      // A later root ranks higher; within one folder, the first file of a name is used.
      if (earlier !== undefined && path.dirname(earlier.path) === path.dirname(saved.path)) {
        saved.shadowedBy = earlier.path;
        continue;
      }
      if (earlier !== undefined) earlier.shadowedBy = saved.path;
      byName.set(saved.name, saved);
    }
  }
  // A plugin's names carry its name, so they never meet a saved one's; within a plugin the first
  // file of a name is used, as within one folder.
  for (const workflow of options.plugins ?? []) {
    const saved = pluginSavedWorkflow(workflow);
    all.push(saved);
    if (saved.problem !== null) continue;
    const earlier = byName.get(saved.name);
    if (earlier !== undefined) {
      saved.shadowedBy = earlier.path;
      continue;
    }
    byName.set(saved.name, saved);
  }
  return { all, byName };
}
