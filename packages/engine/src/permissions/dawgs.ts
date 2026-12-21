/**
 * The dawgs' records as protected paths (Phase 6, milestone 1), for every session, wherever the
 * data root is: what a dawg is told to do and may do must change only by the person's act.
 *
 * Protected, under `<data root>/dawgs/`:
 * - each file a person's word is kept in, at its own place: `ABOUT.md`, `settings.json` and
 *   `host.lock`, `<id>/dawg.json`, `<id>/INSTRUCTIONS.md`, `<id>/picture.png` and `<id>/jobs.json`
 *   (milestone 15: with its lock, `jobs.json.lock`),
 *   `groups/<id>/group.json`;
 * - the folders that hold them, as entries: making, renaming or removing one makes, swaps or
 *   removes a dawg. What else is in them is not: a file of the same name inside a dawg's home, its
 *   memory or a chat is an ordinary file, and so is one anywhere outside `dawgs/`;
 * - milestone 5: `<id>/memory-changes/` and what is in it, the changes to the dawg's memory kept to
 *   show and undo, which the dawg must not forge, hide or undo itself.
 * - milestone 12: `<id>/inbox/` and what is in it, the messages that become runs with nobody
 *   watching, which only `dawg.send` and `dawg dawgs send` leave; and `<id>/activity.jsonl`, the
 *   reports of its runs, which nothing may rewrite to steer the person;
 * - milestone 13: `<id>/activity-read.json`, which of them the person read: a dawg must not mark
 *   its own report read before the person sees it;
 * - milestone 17: `<id>/clones.json`, where its copies of the person's repositories came from, which
 *   names the repository a branch is brought into.
 * - milestone 14 (second look): `chains/` and what is in it, the records of chains of handoffs with
 *   work in an inbox, which hold how many handoffs a chain has left and which dawgs it has handed
 *   work: a dawg must not give its chain more.
 *
 * Names are compared as a disk that ignores case compares them, so `DAWG.JSON` is `dawg.json`.
 *
 * Review: so does `dawg dawgs` with anything but `list`, `show` and the help, however it is run
 * (./shell/dawg-use.ts). Both are the person's alone: no rule, mode, hook or check answers in
 * their place, and no "always" is offered (`onlyThePerson`).
 */
import path from "node:path";
import picomatch from "picomatch";
import type { PermissionReason } from "../contracts/permissions.ts";
import { comparable, type PathResolver } from "./paths.ts";

/** How far a path may reach to count: a record, the data root too, or anything above them. */
export type DawgReach = "record" | "root" | "above";

/** Stands for any name in a pattern's target: a dawg's folder, whatever it is called. */
const ANY = "\u0000any";

/**
 * Whether a reason is one only the person answers: a dawg's record, or `dawg dawgs` changing one.
 * Neither a PermissionRequest hook's allow nor an "always" answer counts for it.
 */
export function onlyThePerson(reason: PermissionReason): boolean {
  let inner = reason;
  while (inner.type === "command_part") inner = inner.reason;
  return inner.type === "dawgs_command" || (inner.type === "protected" && inner.why === "dawgs");
}

const FILES: ReadonlySet<string> = new Set(
  [
    "dawg.json",
    "INSTRUCTIONS.md",
    "picture.png",
    "ABOUT.md",
    "settings.json",
    "group.json",
    "jobs.json",
    // Milestone 15: and its lock, so no session can hold a dawg's jobs from being written.
    "jobs.json.lock",
    "host.lock",
    // Milestone 12: the reports of a dawg's runs.
    "activity.jsonl",
    // Milestone 13: which of them the person has read.
    "activity-read.json",
    // Milestone 17: where its copies came from, and so where a branch is brought.
    "clones.json",
  ].map(folded),
);
const GROUPS = "groups";
const CHANGES = folded("memory-changes");
/** Milestone 12: the messages waiting to become a dawg's runs. */
const INBOX = folded("inbox");
/** Milestone 14 (second look): the records of chains of handoffs. */
const CHAINS = folded("chains");

/**
 * A name as such a disk folds it. Upper case first: some letters have one upper case between them
 * (the long s and the s), and lower case alone keeps them apart. Accents one way of two.
 */
function folded(name: string): string {
  return comparable(name.normalize("NFD").toUpperCase());
}

function segments(p: string): string[] {
  return p.split("/").flatMap((name) => (name === "" ? [] : [folded(name)]));
}

/** Whether one name of a pattern (folded, with `*`, `?` or `[...]`) may be this one. */
function nameMayBe(pattern: string, name: string): boolean {
  if (name === ANY) return true;
  if (!/[*?[]/.test(pattern)) return pattern === name;
  try {
    return picomatch.isMatch(name, pattern, { dot: true, nocase: true });
  } catch {
    return true;
  }
}

/** Whether a pattern's names may be these, a `**` standing for any number of them. */
function namesMayBe(pattern: readonly string[], names: readonly string[], i = 0, j = 0): boolean {
  if (i === pattern.length) return j === names.length;
  if (pattern[i] === "**") {
    for (let k = j; k <= names.length; k += 1)
      if (namesMayBe(pattern, names, i + 1, k)) return true;
    return false;
  }
  if (j === names.length) return false;
  return (
    nameMayBe(pattern[i] as string, names[j] as string) && namesMayBe(pattern, names, i + 1, j + 1)
  );
}

/** The names of `p` after those of `parent`, or null when it is not inside it. */
function after(p: readonly string[], parent: readonly string[]): readonly string[] | null {
  if (p.length < parent.length || parent.some((name, i) => p[i] !== name)) return null;
  return p.slice(parent.length);
}

export class DawgPaths {
  /** `<data root>/dawgs` as it is written and where it really leads. */
  readonly #folders: readonly (readonly string[])[];

  constructor(dataRoot: string, resolver: PathResolver) {
    const written = path.resolve(dataRoot, "dawgs");
    const real = resolver.real(written) ?? written;
    this.#folders = [...new Set([written, real])].map(segments);
  }

  /** Whether the entry at this absolute path is one of them. */
  holds(p: string): boolean {
    const names = segments(p);
    return this.#folders.some((folder) => {
      const rest = after(names, folder);
      if (rest === null) return false;
      const [first, second, third, ...deeper] = rest;
      // The folder itself, and whatever is right inside it: a dawg's folder, the group chats'.
      if (first === undefined || second === undefined) return true;
      if (first === CHAINS) return third === undefined;
      if (second === CHANGES || second === INBOX) return deeper.length === 0;
      if (first !== GROUPS) return third === undefined && FILES.has(second);
      return third === undefined || (deeper.length === 0 && FILES.has(third));
    });
  }

  /** Whether removing or moving what is at this path would take the dawgs with it. */
  isAbove(p: string): boolean {
    const names = segments(p);
    return this.#folders.some((folder) => after(folder, names) !== null);
  }

  /** Whether this path is the data root itself. */
  isRoot(p: string): boolean {
    const names = segments(p);
    return this.#folders.some(
      (folder) => names.length === folder.length - 1 && after(folder, names) !== null,
    );
  }

  /** Whether a path reaches one of them, as far as `reach` says. */
  reaches(p: string, reach: DawgReach): boolean {
    if (this.holds(p)) return true;
    return reach === "above" ? this.isAbove(p) : reach === "root" && this.isRoot(p);
  }

  /**
   * Whether a shell glob (an absolute folder, then the names after it as written) may name one of
   * them. Every place a record can be is tried against it.
   */
  globReaches(folder: string, rest: readonly string[], reach: DawgReach): boolean {
    const later = rest.map(folded);
    // `..` after a wildcard leads anywhere.
    if (later.some((name) => name === "..")) return true;
    const pattern = [...segments(path.resolve(folder)), ...later];
    const files = [...FILES];
    return this.#folders.some((f) => {
      const places: string[][] = [
        [...f],
        [...f, ANY],
        ...files.map((file) => [...f, ANY, file]),
        [...f, GROUPS, ANY],
        ...files.map((file) => [...f, GROUPS, ANY, file]),
        [...f, ANY, CHANGES],
        [...f, ANY, CHANGES, ANY],
        [...f, ANY, INBOX],
        [...f, ANY, INBOX, ANY],
        // Milestone 14 (third look): the chains' records, through a glob too.
        [...f, CHAINS, ANY],
      ];
      if (reach === "root") places.push(f.slice(0, -1));
      if (reach === "above") for (let k = 0; k < f.length; k += 1) places.push(f.slice(0, k));
      return places.some((place) => namesMayBe(pattern, place));
    });
  }
}
