/**
 * Code in a dawg's own folder that waits for the person's yes (Phase 6, milestone 20), as every
 * client says it: the app's dialog, `dawg dawgs chat` and what else lists it in a terminal. A
 * dawg's home is a project to the trust store, but to a person it is Rex's folder, and what runs
 * from it runs in the dawg's sandbox, never with the person's permissions.
 *
 * What a dawg uses of it, once approved: hooks, skills, commands and subagents. Never, whatever is
 * approved: hooks that post to an address or call an MCP server's tool, which would act outside its
 * sandbox (the engine marks them, `neverForDawg`); MCP servers (it has those the person grants it),
 * those of an agent file among them; and everything of kind "other" that a
 * project can have approved: language servers, previews, the status line, saved workflows and network
 * hosts, which are all off for a dawg (docs/specs/phase-6-dawgs.md, milestone 3).
 *
 * The person's own files in their home folder can wait in the same question, since their approval
 * covers every project: they are said to be the person's, and nothing is said of them here.
 *
 * Words only: whoever shows them must know that the folder is a dawg's from the engine (the
 * report's `dawg`, or the session's), not from its path, since a project could have a path like one.
 */
import type { CompatItem, CompatSource } from "./common.ts";

type Item = Pick<CompatItem, "kind" | "notes" | "source" | "neverForDawg">;

/** Whether what a file defines is the folder's own: not the person's, a plugin's or a program's. */
export function inDawgFolder(source: Pick<CompatSource, "scope" | "plugin">): boolean {
  return (
    source.plugin === undefined &&
    (source.scope === "project" || source.scope === "local" || source.scope === "nested")
  );
}

const KINDS: readonly { kind: CompatItem["kind"]; words: string }[] = [
  { kind: "hook", words: "hooks" },
  { kind: "skill", words: "skills" },
  { kind: "command", words: "commands" },
  { kind: "agent", words: "subagents" },
];

/** Whether a dawg never uses this from its own folder, approved or not. */
export function neverForADawg(item: Pick<CompatItem, "kind" | "source" | "neverForDawg">): boolean {
  if (!inDawgFolder(item.source)) return false;
  return item.neverForDawg === true || item.kind === "mcp-server" || item.kind === "other";
}

/** "hooks and skills": what a dawg uses of these, once approved; null when it is none of them. */
function usedWords(items: readonly Item[]): string | null {
  const used = items.filter((item) => inDawgFolder(item.source) && !neverForADawg(item));
  const parts = KINDS.filter(({ kind }) => used.some((item) => item.kind === kind)).map(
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
  notRead: (folder: string, why: string) => `Could not read what is set up in ${folder}: ${why}.`,
  changed: (folder: string) =>
    `The code in ${folder} changed since this list was shown. This is what it holds now.`,
  nowApproved: (folder: string) => `Approved. The code in ${folder} may run from now on.`,
  none: (folder: string) => `Nothing in ${folder} needs your consent.`,
  waits: (code: string, folder: string) =>
    `The ${code} in ${folder} run in the same sandbox as its commands. Dawg Code keeps them off until you approve them. Approving covers exactly what is listed; if any of it changes, Dawg Code asks again.`,
  mayRun: (code: string) => `These ${code} may run. Dawg Code asks again if any of them changes.`,
  /** Under one it never uses, in place of what it would do. */
  never: "A dawg never uses this from its own folder, so approving it changes nothing.",
  allNever: (folder: string) =>
    `Nothing listed here runs for a dawg. It is only said to be in ${folder}.`,
  /** Of an agent file, beside what is used of it. */
  neverItsServer: (name: string) =>
    `A dawg never starts its MCP server ${name}, so approving that changes nothing.`,
  neverItsHook: (hook: string) =>
    `A dawg never runs its hook ${hook}, so approving that changes nothing.`,
  /** The person's own, in the same list. */
  yours:
    "Some of these are from your own files in your home folder. Approving covers them everywhere.",
  allYours: "These are from your own files in your home folder. Approving covers them everywhere.",
  folderNever: (folder: string) => `Nothing listed here from ${folder} runs for a dawg.`,
  /** In place of "the project's files" in what is said of an item. */
  files: (folder: string) => `the files in ${folder}`,
  /** `whose`: "Claude Code’s file". */
  file: (whose: string, folder: string) => `${whose}, in ${folder}`,
  /** In a chat or a run: hooks there had no yes yet. */
  hooksWait: (folder: string) =>
    `Hooks from ${folder} are waiting for your approval, so they did not run.`,
  // In a terminal. -------------------------------------------------------------------------------
  stayOff: "They stay off for this run; Dawg Code asks again next time.",
  approved: "Approved. Dawg Code asks again if they change.",
  approvedByFlag: (count: number, folder: string, names: string) =>
    `Approved ${count} ${count === 1 ? "item" : "items"} of code in ${folder} (--approve-project-code): ${names}`,
  /** Where a yes is given, after what did not run. */
  where: (name: string, handle: string) =>
    `Dawg Code asks when you open a chat with ${name}, in the app or with dawg dawgs chat ${handle} at a terminal.`,
} as const;

/** The words over a list of such code. `waiting`: it has no yes yet. */
export function dawgFolderText(folder: string, items: readonly Item[], waiting: boolean): string {
  if (items.length === 0) return DAWG_FOLDER_CODE.none(folder);
  const here = items.filter((item) => inDawgFolder(item.source));
  if (here.length === 0) return DAWG_FOLDER_CODE.allYours;
  const used = usedWords(here);
  const said =
    used === null
      ? here.length === items.length
        ? DAWG_FOLDER_CODE.allNever(folder)
        : DAWG_FOLDER_CODE.folderNever(folder)
      : waiting
        ? DAWG_FOLDER_CODE.waits(used, folder)
        : DAWG_FOLDER_CODE.mayRun(used);
  return here.length === items.length ? said : `${said} ${DAWG_FOLDER_CODE.yours}`;
}

/** What is said of one item, as its folder is a dawg's: no project, and said when never used. */
export function dawgFolderNotes(folder: string, item: Item): string[] {
  if (!inDawgFolder(item.source)) return item.notes;
  if (neverForADawg(item)) return [DAWG_FOLDER_CODE.never];
  return item.notes.map((note) =>
    note
      .replace("the project's files", DAWG_FOLDER_CODE.files(folder))
      .replace("the project's code", `the code in ${folder}`)
      .replace(/^Project code: (.)/, (_, first: string) => first.toUpperCase()),
  );
}
