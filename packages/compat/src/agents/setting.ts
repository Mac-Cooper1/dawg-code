/**
 * Added (round 5): the `agent` setting (code.claude.com/docs/en/settings, "Start sessions as a
 * named subagent with its prompt, tools, and model"): the agent new sessions run as, by name,
 * from any settings file. The highest-precedence file that sets it wins, as for every setting
 * (dawg's `.dawg` file over Claude Code's at each level). `--agent` on the command line, and
 * `session.create`'s `agent`, win over it.
 *
 * The settings reader (../settings) takes only the keys sessions merge, so this reads the files
 * through the shared plain-JSON reader. Never throws.
 */
import type { CompatSource } from "@dawg/protocol";
import { readSettingsObjects, type SettingsFolders } from "../internal/settings-json.ts";

export interface AgentSetting {
  /** The agent's name, as written (trimmed). */
  name: string;
  /** The file that sets it. */
  source: CompatSource;
}

export interface AgentSettingRead {
  /** The setting in force; null when no file sets a usable one. */
  setting: AgentSetting | null;
  /** Every usable one, highest precedence first (the first is `setting`), for the report. */
  all: AgentSetting[];
  /** One per file whose `agent` cannot be used, with the reason as a sentence. */
  problems: { source: CompatSource; message: string }[];
}

/**
 * The `agent` setting for a project's sessions (or the person's own, for a null project).
 * `localDir` is where the personal files are read from: a worktree session's main project.
 */
export async function readAgentSetting(folders: SettingsFolders): Promise<AgentSettingRead> {
  const files = await readSettingsObjects(folders);
  const problems: AgentSettingRead["problems"] = [];
  const all: AgentSetting[] = [];
  for (const file of files) {
    // A broken file is reported by the settings report; there is nothing to read here.
    if (file.data === null || !("agent" in file.data)) continue;
    const value = file.data.agent;
    if (typeof value !== "string" || value.trim() === "") {
      problems.push({
        source: file.source,
        message: "agent should be the name of an agent, so it is ignored.",
      });
      continue;
    }
    all.push({ name: value.trim(), source: file.source });
  }
  // The first usable one is the highest precedence; the rest are shadowed.
  return { setting: all[0] ?? null, all, problems };
}
