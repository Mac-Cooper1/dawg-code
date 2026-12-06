/**
 * The report's subagents: Markdown files with front matter under `agents/` in `~/.claude`,
 * `~/.dawg`, a project's `.claude` and `.dawg`, read recursively as Claude Code reads them
 * (code.claude.com/docs/en/sub-agents). Each is read by the subagent reader (../agents), so the
 * report says what dawg does with it: loaded, partly supported with each ignored field named,
 * or invalid and why.
 */
import { join } from "node:path";
import type { CompatItem } from "@dawg/protocol";
import { BUILT_IN_AGENT_NAMES, readAgentFile } from "../agents/read.ts";
import { readAgentSetting } from "../agents/setting.ts";
import { configRoots, displayPath, isDirectory, listFiles, overriddenNotes } from "./files.ts";
import type { ReportContext, ReportProvider } from "./types.ts";

/** The report's name for an `agent` setting's item. */
export function agentSettingItemName(name: string): string {
  return `Main session agent: ${name}`;
}

/**
 * Added (round 5): one item per settings file that sets `agent`, the agent new sessions run as:
 * loaded when an agent of that name is defined (a file, a built-in agent, or a plugin's, which is
 * not checked here), invalid when none is, and a note on each one a higher file shadows.
 */
async function agentSettingItems(
  context: ReportContext,
  defined: ReadonlySet<string>,
): Promise<CompatItem[]> {
  const read = await readAgentSetting({ projectDir: context.projectDir, homeDir: context.homeDir });
  const items: CompatItem[] = read.problems.map((problem) => ({
    kind: "other",
    name: "Main session agent",
    source: problem.source,
    status: "invalid",
    notes: [problem.message],
  }));
  read.all.forEach((setting, index) => {
    const notes: string[] = [];
    let status: CompatItem["status"] = "loaded";
    if (setting.name.includes(":")) {
      notes.push(
        "Names a plugin's agent: new sessions run as it while that plugin is installed and on.",
      );
    } else if (defined.has(setting.name)) {
      notes.push(`New sessions run as ${setting.name}, unless --agent or the app chooses another.`);
    } else {
      status = "invalid";
      notes.push(`No agent is named ${setting.name}, so sessions run without one.`);
    }
    const winner = read.all[0];
    if (index > 0 && winner !== undefined) {
      notes.push(`Not used: ${displayPath(winner.source.path, context)} sets agent too.`);
    }
    items.push({
      kind: "other",
      name: agentSettingItemName(setting.name),
      source: setting.source,
      status,
      notes,
    });
  });
  return items;
}

export const agentsProvider: ReportProvider = async (context) => {
  const items: CompatItem[] = [];
  for (const root of configRoots(context)) {
    const dir = join(root.dir, "agents");
    if (!(await isDirectory(dir))) continue;
    for (const path of await listFiles(dir, ".md")) {
      const def = await readAgentFile(path, { path, origin: root.origin, scope: root.scope });
      items.push({
        kind: "agent",
        name: def.name,
        source: def.source,
        status: def.status,
        notes: [...def.notes],
      });
    }
  }
  // Of several definitions with one name, the project's wins over the person's, and `.dawg`
  // over `.claude` within each.
  const valid = items.filter((item) => item.status !== "invalid");
  for (const [index, note] of overriddenNotes(valid, context)) valid[index]?.notes.push(note);
  const defined = new Set([...BUILT_IN_AGENT_NAMES, ...valid.map((item) => item.name)]);
  return [...items, ...(await agentSettingItems(context, defined))];
};
