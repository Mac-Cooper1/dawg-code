/**
 * Prompt sets: what a coding session's model starts with, sized to the model.
 *
 * Every request carries the instructions and the definitions of every tool the session offers.
 * For a model with a large window that is a small share; for a 4B model with a 32K window it is a
 * third of the window, read before the first word of the person's prompt. A set says which of
 * those parts a session has. It is data: a further set is one more entry in `SETS`.
 *
 * A session's set is chosen once, when it opens (`choosePromptSet`), and never changes while it is
 * open: the tool list is part of the cached start of every request. Sets are for main coding
 * sessions; a dawg's sessions and subagents have their own rules for what they are offered.
 * See docs/specs/phase-2-engine-core.md, "Prompt sets".
 */

interface PromptSetParts {
  /**
   * The built-in tools it offers, by name, or "all". It only takes away: a tool the session would
   * not be offered anyway stays out, and the order is the engine's. MCP tools and StructuredOutput
   * are not built-in: the person, or the caller, asked for them.
   */
  tools: readonly string[] | "all";
  /** The memory segment, and with it the project's memory folder (../memory). */
  memory: boolean;
  /** The Skill tool and the listing of skills; the person's own `/name` works either way. */
  skills: boolean;
  /** The preview: its tools and the automatic check of the page (../preview). */
  preview: boolean;
  /**
   * What sets it apart, for the person, completing "Prompt set: <id>, "; null for the usual start,
   * which needs no word.
   */
  about: string | null;
}

const SETS = {
  /** Everything there is. */
  full: { tools: "all", memory: true, skills: true, preview: true, about: null },
  /**
   * For small models: reading, changing and running code, a task list, questions and plans. The
   * core instructions, instruction files, MCP servers and output style stay as they are.
   */
  lean: {
    tools: [
      "Read",
      "Write",
      "Edit",
      "Glob",
      "Grep",
      "Bash",
      "TaskStop",
      "TodoWrite",
      "AskUserQuestion",
      // Without EnterPlanMode: the person still turns plan mode on, and the model presents its plan.
      "ExitPlanMode",
    ],
    memory: false,
    skills: false,
    preview: false,
    about: "fewer instructions and tools, for a small model",
  },
} as const satisfies Record<string, PromptSetParts>;

export type PromptSetId = keyof typeof SETS;

export interface PromptSet extends PromptSetParts {
  id: PromptSetId;
}

/** Every set's id, in a fixed order. */
export const PROMPT_SET_IDS = Object.keys(SETS) as readonly PromptSetId[];

export function isPromptSetId(value: unknown): value is PromptSetId {
  return typeof value === "string" && Object.hasOwn(SETS, value);
}

export function getPromptSet(id: PromptSetId): PromptSet {
  return { id, ...SETS[id] };
}

/** Those of `tools` the set offers, in the order given. */
export function toolsInSet<T extends { name: string }>(
  set: PromptSet,
  tools: readonly T[],
): readonly T[] {
  return set.tools === "all" ? tools : tools.filter((tool) => !leavesOut(set, tool.name));
}

/** Whether the set leaves a built-in tool out. Null (a session without a set) leaves nothing out. */
export function leavesOut(set: PromptSet | null, toolName: string): boolean {
  return set !== null && set.tools !== "all" && !set.tools.includes(toolName);
}

/** One line for the person on a set that is not the usual start; null for one that is. */
export function promptSetLine(set: PromptSet | null): string | null {
  return set === null || set.about === null ? null : `Prompt set: ${set.id} (${set.about})`;
}

/** Names the set, or `auto` for the model's own. In the environment or the settings' `env`. */
export const PROMPT_SET_VARIABLE = "DAWG_PROMPT_SET";

/**
 * The set a session opens with: the engine's option, else the first environment that sets
 * `DAWG_PROMPT_SET` to a value there is (`auto` means the model's), else the model's own.
 * `problem` is a sentence for the person about values that were ignored, or null.
 */
export function choosePromptSet(input: {
  option: PromptSetId | undefined;
  environments: readonly Readonly<Record<string, string | undefined>>[];
  profile: PromptSetId;
}): { id: PromptSetId; problem: string | null } {
  if (input.option !== undefined) return { id: input.option, problem: null };
  const ignored: string[] = [];
  let chosen: PromptSetId | null = null;
  for (const environment of input.environments) {
    const given = environment[PROMPT_SET_VARIABLE]?.trim() ?? "";
    if (given === "") continue;
    const value = given.toLowerCase();
    if (value === "auto") break;
    if (isPromptSetId(value)) {
      chosen = value;
      break;
    }
    ignored.push(JSON.stringify(given.slice(0, 40)));
  }
  const problem =
    ignored.length === 0
      ? null
      : `${PROMPT_SET_VARIABLE} was ignored: it is set to ${[...new Set(ignored)].join(" and ")}, not to one of ${[...PROMPT_SET_IDS, "auto"].join(", ")}.`;
  return { id: chosen ?? input.profile, problem };
}
