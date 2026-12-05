/**
 * A subagent's own memory (Phase 4 spec, "Memory"; Claude Code's subagents docs, "Enable
 * persistent memory"): front matter `memory: user | project | local` gives the agent a folder
 * that lasts between sessions, from `agentMemoryDirectory` (../memory):
 *
 *   user     <data root>/agent-memory/<agent>/                 the person's, for every project
 *   project  <project root>/.dawg/agent-memory/<agent>/        the project's, meant to be committed
 *   local    <project root>/.dawg/agent-memory-local/<agent>/  the person's, for this project
 *
 * As documented, the agent's system prompt then holds instructions for keeping the folder and
 * the first 200 lines (at most 25 KB) of its MEMORY.md, with a request to tidy it when it is
 * longer; Read, Write and Edit are given to it even when its `tools` list leaves them out; and
 * the file tools work in the folder without asking (the folder is its session's memory folder,
 * so the permission state's `memoryDirectories` holds it). Nothing happens when auto memory is
 * off. Claude Code's own folders (`.claude/agent-memory`) are not read: dawg keeps its own state.
 */
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  type AgentMemoryScope,
  agentMemoryDirectory,
  loadMemoryIndex,
  MEMORY_INDEX,
  MEMORY_MAX_LINES,
  type MemoryIndex,
  memoryProjectRoot,
} from "../memory/index.ts";

/** The tools a memory-enabled agent always gets, so it can keep its folder. */
export const MEMORY_TOOLS: readonly string[] = ["Read", "Write", "Edit"];

/** What an agent's memory folder holds, in a few words. */
const SCOPE_WORDS: Readonly<Record<AgentMemoryScope, string>> = {
  user: "It is yours across every project of this user, so keep what holds anywhere, not facts about one project.",
  project:
    "It belongs to this project and is meant to be shared with the team through version control, so keep what helps anyone who uses you here, and nothing personal or secret.",
  local:
    "It belongs to this project and stays on this user's machine, out of version control, so keep what helps you here for this user.",
};

/** An agent's memory as its session opens: the folder, and the prompt segment for it. */
export interface AgentMemory {
  scope: AgentMemoryScope;
  index: MemoryIndex;
  /** The memory segment of its prefix. */
  prompt: string;
}

/** An agent's memory, or why it is off. */
export type AgentMemoryLoad =
  | { memory: AgentMemory; problem: null }
  | { memory: null; problem: string };

/**
 * Where `p` really leads: its real path, or for a path that does not exist yet, its nearest
 * existing folder's real path with the rest added. Null when nothing of it can be resolved.
 */
export function realPathOf(p: string): string | null {
  let at = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    if (existsSync(at)) {
      try {
        return path.join(realpathSync(at), ...rest.reverse());
      } catch {
        return null;
      }
    }
    const parent = path.dirname(at);
    if (parent === at) return null;
    rest.push(path.basename(at));
    at = parent;
  }
}

/**
 * Added (round 5, review): the agent's memory folder, where it really is. The file tools keep it
 * without asking, so it must be the folder it claims to be: a project could commit
 * `.dawg/agent-memory/<agent>` (or a folder on the way) as a link to anywhere, the home folder
 * included. The folder counts only when its real path is the real project folder (or the data
 * root, for `user`) followed by the expected names; a link anywhere below that turns the memory
 * off. Links above it (the person's own, or `/var` on macOS) are fine.
 */
export function checkedAgentMemoryDirectory(input: {
  scope: AgentMemoryScope;
  agentName: string;
  storeRoot: string;
  projectDir: string;
}): { directory: string; problem: null } | { directory: null; problem: string } {
  const written = agentMemoryDirectory(input);
  const base = input.scope === "user" ? input.storeRoot : memoryProjectRoot(input.projectDir);
  const realBase = realPathOf(base);
  const real = realPathOf(written);
  const expected =
    realBase === null ? null : path.join(realBase, path.relative(path.resolve(base), written));
  if (expected === null || real === null || real !== expected) {
    return {
      directory: null,
      problem: `The ${input.agentName} agent's memory is off: its folder ${written} leads to ${real ?? "a place that cannot be found"}, not where an agent's memory belongs.`,
    };
  }
  // The folder keeps the name it was written with (the prompt shows it); where it really is was
  // checked here, and stillAgentMemory checks it again at each use.
  checkedRealPaths.set(written, expected);
  return { directory: written, problem: null };
}

/** Where each memory folder checked above really is, by the name it was written with. */
const checkedRealPaths = new Map<string, string>();

/**
 * Added (round 5, review): whether a memory folder checked as above still leads where it did, so
 * a folder swapped for a link while the session runs stops counting at once.
 */
export function stillAgentMemory(directory: string): boolean {
  const expected = checkedRealPaths.get(directory);
  return expected !== undefined && realPathOf(directory) === expected;
}

/** Reads an agent's MEMORY.md and renders its segment, when its folder is sound. Never throws. */
export async function loadAgentMemory(input: {
  scope: AgentMemoryScope;
  agentName: string;
  storeRoot: string;
  projectDir: string;
}): Promise<AgentMemoryLoad> {
  const checked = checkedAgentMemoryDirectory(input);
  if (checked.directory === null) return { memory: null, problem: checked.problem };
  const index = await loadMemoryIndex(checked.directory);
  return {
    memory: {
      scope: input.scope,
      index,
      prompt: renderAgentMemoryPrompt(index, input.scope, input.agentName),
    },
    problem: null,
  };
}

/**
 * The memory segment of an agent's prefix: how to keep its folder, then what MEMORY.md held when
 * its session opened. Depends only on its arguments, so it is byte-stable.
 */
export function renderAgentMemoryPrompt(
  index: MemoryIndex,
  scope: AgentMemoryScope,
  agentName: string,
): string {
  const lines = [
    "# Your memory",
    "",
    `As the ${agentName} agent you have a memory folder of your own that lasts from one task and session to the next: ${index.directory}`,
    "",
    SCOPE_WORDS[scope],
    "",
    `${MEMORY_INDEX} in that folder is its index. Its first ${MEMORY_MAX_LINES} lines are loaded into this prompt when you start; below is what it held then. Look at it before you start work, and read a topic file in the folder with Read when its subject comes up. Keep the index short: one line per memory, pointing to a topic file that holds the detail. Use Write and Edit to keep the folder; working in it needs no permission.`,
    "",
    "When you finish a task, save what you learned that will help with later tasks and cannot be found again from the project itself: patterns and conventions you confirmed, decisions and the reasons for them, pitfalls and how you got past them. Update a memory on the same subject instead of adding another, and correct or remove ones that turn out to be wrong. Do not save the task's own state, what the code already says, or secrets: passwords, keys, tokens.",
    "",
    `## ${MEMORY_INDEX}`,
    "",
  ];
  if (!index.exists || index.text.trim() === "") {
    lines.push("(Empty: nothing has been saved yet.)");
  } else {
    lines.push(index.text);
    if (index.truncated) {
      lines.push(
        "",
        `(Only the first ${index.loadedLines} of its ${index.totalLines} lines were loaded. Tidy ${MEMORY_INDEX}: move detail into topic files and keep one line per memory.)`,
      );
    }
  }
  return lines.join("\n");
}
