/**
 * `--agents` (code.claude.com/docs/en/sub-agents, "Choose the subagent scope"; the CLI
 * reference): agent definitions for one session, as JSON. The value is an object from each
 * agent's name to its definition: `prompt`, the system prompt that a file's body would hold (it
 * may be empty), and the front matter fields. `color` and `experimental` are accepted and
 * ignored, as documented. A name may not start with "-".
 *
 * Claude Code checks the value when it starts and refuses an invalid one, so every problem here
 * is reported rather than skipped; the caller refuses the whole value when there is any. The
 * definitions are the person's own input: they need no approval, hooks and servers included.
 */
import type { CompatSource } from "@dawg/protocol";
import { defineAgent, emptyAgent, refusedAgentName } from "./read.ts";
import type { AgentDefinition } from "./types.ts";

/** What a definition given on the command line names as its file. */
export const SESSION_AGENTS_SOURCE = "<session>";

export interface SessionAgentsRead {
  /** One definition per name, in the order given. */
  agents: AgentDefinition[];
  /** Sentences, one per problem; any problem makes the whole value unusable. */
  problems: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Keys the docs list for `--agents` that are accepted but not used there. */
const IGNORED_KEYS = ["color", "experimental"] as const;

/**
 * Reads an `--agents` value (already parsed from JSON). `sourcePath` names where it came from:
 * the JSON file given with `-p`, or `<session>` for JSON typed on the command line.
 */
export function readSessionAgents(
  value: unknown,
  sourcePath: string = SESSION_AGENTS_SOURCE,
): SessionAgentsRead {
  if (!isPlainObject(value)) {
    return {
      agents: [],
      problems: ["It should be a JSON object from each agent's name to its definition."],
    };
  }
  const source: CompatSource = { path: sourcePath, origin: "dawg", scope: "flags" };
  const agents: AgentDefinition[] = [];
  const problems: string[] = [];
  for (const [rawName, entry] of Object.entries(value)) {
    const name = rawName.trim();
    const refused = name === "" ? "An agent's name is empty" : refusedAgentName(name);
    if (refused !== null) {
      problems.push(`${refused}.`);
      continue;
    }
    if (!isPlainObject(entry)) {
      problems.push(`“${name}” should be an object with a description and a prompt.`);
      continue;
    }
    if (entry.prompt !== undefined && entry.prompt !== null && typeof entry.prompt !== "string") {
      problems.push(`“${name}”: prompt should be text.`);
      continue;
    }
    if (typeof entry.description !== "string" || entry.description.trim() === "") {
      problems.push(`“${name}” needs a description: it tells the model when to use the agent.`);
      continue;
    }
    const fields: Record<string, unknown> = { ...entry, name };
    delete fields.prompt;
    const ignored = IGNORED_KEYS.filter((key) => key in fields);
    for (const key of ignored) delete fields[key];
    const def = defineAgent(
      { ...emptyAgent(sourcePath, source), name },
      fields,
      typeof entry.prompt === "string" ? entry.prompt : "",
    );
    if (def.status === "invalid") {
      problems.push(`“${name}”: ${def.notes.join(" ")}`);
      continue;
    }
    const notes =
      ignored.length === 0
        ? def.notes
        : [
            ...def.notes,
            `${ignored.join(" and ")} ${ignored.length === 1 ? "is" : "are"} accepted and ignored in --agents, as documented.`,
          ];
    agents.push({ ...def, notes });
  }
  return { agents, problems };
}
