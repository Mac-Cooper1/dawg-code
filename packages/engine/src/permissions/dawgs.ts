/**
 * The dawgs' records as protected paths (Phase 6, milestone 1), for every session, wherever the
 * data root is: what a dawg is told to do and may do must change only by the person's act.
 *
 * Protected, under `<data root>/dawgs/`:
 * - each file a person's word is kept in, at its own place: `ABOUT.md`, `settings.json` and
 *   `host.lock`, `<id>/dawg.json`, `<id>/INSTRUCTIONS.md`, `<id>/picture.png` and `<id>/jobs.json`,
 *   `groups/<id>/group.json`;
 * - the folders that hold them, as entries: making, renaming or removing one makes, swaps or
 *   removes a dawg. What else is in them is not: a file of the same name inside a dawg's home, its
 *   memory or a chat is an ordinary file, and so is one anywhere outside `dawgs/`.
 *
 * Names are compared as a disk that ignores case compares them, so `DAWG.JSON` is `dawg.json`.
 */
import path from "node:path";
import { comparable, type PathResolver } from "./paths.ts";

const FILES: ReadonlySet<string> = new Set(
  [
    "dawg.json",
    "INSTRUCTIONS.md",
    "picture.png",
    "ABOUT.md",
    "settings.json",
    "group.json",
    "jobs.json",
    "host.lock",
  ].map(folded),
);
const GROUPS = "groups";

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
      if (first !== GROUPS) return third === undefined && FILES.has(second);
      return third === undefined || (deeper.length === 0 && FILES.has(third));
    });
  }

  /** Whether removing or moving what is at this path would take the dawgs with it. */
  isAbove(p: string): boolean {
    const names = segments(p);
    return this.#folders.some((folder) => after(folder, names) !== null);
  }
}
