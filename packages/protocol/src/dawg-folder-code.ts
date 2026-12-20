/**
 * Code in a dawg's own folder that waits for the person's yes (Phase 6, milestone 20), as every
 * client says it: the app's dialog, `dawg dawgs chat` and what else lists it in a terminal. A
 * dawg's home is a project to the trust store, but to a person it is Rex's folder, and what runs
 * from it runs in the dawg's sandbox, never with the person's permissions.
 *
 * What a dawg uses of it, once approved: hooks, skills, commands and subagents. Never, whatever is
 * approved: MCP servers (it has those the person grants it), and everything of kind "other" that a
 * project can have approved: language servers, previews, the status line, saved workflows and network
 * hosts, which are all off for a dawg (docs/specs/phase-6-dawgs.md, milestone 3).
 *
 * Words only: whoever shows them must know that the folder is a dawg's from dawg-code itself, not
 * from its path, since a project could have a path like one.
 */
import type { CompatItem } from "./common.ts";

type Item = Pick<CompatItem, "kind" | "notes" | "source">;

const KINDS: readonly { kind: CompatItem["kind"]; words: string }[] = [
  { kind: "hook", words: "hooks" },
  { kind: "skill", words: "skills" },
  { kind: "command", words: "commands" },
  { kind: "agent", words: "subagents" },
];

/** Whether a dawg never uses this from its own folder, approved or not. */
export function neverForADawg(item: Pick<CompatItem, "kind">): boolean {
  return item.kind === "mcp-server" || item.kind === "other";
}

/** "hooks and skills": what a dawg uses of these, once approved; null when it is none of them. */
function usedWords(items: readonly Item[]): string | null {
  const parts = KINDS.filter(({ kind }) => items.some((item) => item.kind === kind)).map(
    ({ words }) => words,
  );
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0] as string;
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

export const DAWG_FOLDER_CODE = {
  /** "Rex’s folder". */
  folder: (name: string) => `${name}’s folder`,
  reading: (folder: string) => `Reading what is set up in ${folder}…`,
  none: (folder: string) => `Nothing in ${folder} needs your consent.`,
  waits: (code: string, folder: string) =>
    `The ${code} in ${folder} run in the same sandbox as its commands. dawg-code keeps them off until you approve them. Approving covers exactly what is listed; if any of it changes, dawg-code asks again.`,
  mayRun: (code: string) => `These ${code} may run. dawg-code asks again if any of them changes.`,
  /** Under one it never uses, in place of what it would do. */
  never: "A dawg never uses this from its own folder, so approving it changes nothing.",
  allNever: (folder: string) =>
    `Nothing listed here runs for a dawg. It is only said to be in ${folder}.`,
  /** In place of "the project's files" in what is said of an item. */
  files: (folder: string) => `the files in ${folder}`,
  /** `whose`: "Claude Code’s file". */
  file: (whose: string, folder: string) => `${whose}, in ${folder}`,
  // In a terminal. -------------------------------------------------------------------------------
  stayOff: "They stay off for this run; dawg-code asks again next time.",
  approved: "Approved. dawg-code asks again if they change.",
  approvedByFlag: (count: number, folder: string, names: string) =>
    `Approved ${count} ${count === 1 ? "item" : "items"} of code in ${folder} (--approve-project-code): ${names}`,
  /** Where a yes is given, after what did not run. */
  where: (name: string, handle: string) =>
    `dawg-code asks when you open a chat with ${name}, in the app or with dawg dawgs chat ${handle} at a terminal.`,
} as const;

/** The words over a list of such code. `waiting`: it has no yes yet. */
export function dawgFolderText(folder: string, items: readonly Item[], waiting: boolean): string {
  if (items.length === 0) return DAWG_FOLDER_CODE.none(folder);
  const used = usedWords(items);
  if (used === null) return DAWG_FOLDER_CODE.allNever(folder);
  return waiting ? DAWG_FOLDER_CODE.waits(used, folder) : DAWG_FOLDER_CODE.mayRun(used);
}

/** What is said of one item, as its folder is a dawg's: no project, and said when never used. */
export function dawgFolderNotes(folder: string, item: Item): string[] {
  if (neverForADawg(item)) return [DAWG_FOLDER_CODE.never];
  return item.notes.map((note) =>
    note
      .replace("the project's files", DAWG_FOLDER_CODE.files(folder))
      .replace("the project's code", `the code in ${folder}`)
      .replace(/^Project code: (.)/, (_, first: string) => first.toUpperCase()),
  );
}
