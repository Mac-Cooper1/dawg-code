/**
 * Rules dawg adds at the end of a sandboxed command's Seatbelt profile (macOS), for ways around the
 * protected names (session.ts) that the runtime's entries cannot close. The runtime turns an entry
 * into a deny of a path and all below it, a literal or a glob; it has no deny of a folder's own
 * name alone, none for one kind of writing, and its globs' sets are of bytes, not characters. A rule
 * later in a profile wins over an earlier one for the same operations.
 *
 * Checked on a Mac running macOS 15.7 (2026-12-16 and 17): Seatbelt compares names the way the
 * default disk (APFS) does, case and accents aside and with the letters it takes for others (`ſ` for
 * `s`, `ﬁ` for `fi`), so every such spelling of a name below is refused too. A rename is judged by
 * the two names alone, never by what is in the folder that moves: making the new name
 * (`file-write-create`) and unmaking the old one (`file-write-unlink`), and an exchange of two by
 * both of both. So a name is kept from being put in place by refusing to make it, wherever the
 * folder was prepared, and it can still be deleted.
 *
 * - **`.git`** is not made or written over anywhere a command may write, its temp folder too: a
 *   folder with hooks and settings of the command's own could be made elsewhere and moved in, or a
 *   worktree's or submodule's `.git` file pointed at one. `git status` at the top of a project looks
 *   into every folder its index calls a submodule, and runs what it is told there.
 * - **A working directory is not made into a git folder itself:** one that holds `HEAD`, `objects`
 *   and `refs` is, to git, when it finds no `.git`. No file called `HEAD` is made at its top.
 *   (`.git/HEAD` cannot be kept from being deleted: git puts a new one in its place by a rename, which
 *   is judged as a deletion too. `.git/refs` and `.git/objects` can.)
 * - **Submodules' folders** (`.git/modules/<name>`, with any slashes in the name): no new folder is
 *   made beside them, so none is swapped for another or made ready for a later `git submodule update
 *   --init`, nor one added while the command runs, and their settings and hooks are not made or
 *   written. A branch has the same names in `refs` and `logs`, so what is below one of those is left
 *   out; the settings of a submodule with such a name are ordinary entries (git-places.ts).
 * - **Worktrees' folders** (`.git/worktrees/<name>`) are not made. In the ones there, `commondir` and
 *   `config.worktree` say where git finds settings and hooks, and without a `commondir` the folder's
 *   own `config` and `hooks` would count: none of the four is made or written. All can be deleted, as
 *   `git gc` does once a worktree is gone.
 * - **Mac OS Extended (HFS+)** ignores some invisible characters in a name (`.da<U+200C>wg` is
 *   `.dawg` there), and Seatbelt does not. Names that hold one are refused where protected names
 *   are: names that start with a dot, names right inside those, and names in a submodule's or a
 *   worktree's folder. APFS does not ignore the characters, so there it only refuses names that
 *   hold invisible characters in those places.
 */
import path from "node:path";
import { isWithin } from "../permissions/paths.ts";
import type { GitPlaces } from "./git-places.ts";

/** What Mac OS Extended ignores in a name: U+200C to U+200F, U+202A to U+202E, U+206A to U+206F, U+FEFF. */
const IGNORED: readonly number[] = [
  ...range(0x200c, 0x200f),
  ...range(0x202a, 0x202e),
  ...range(0x206a, 0x206f),
  0xfeff,
];

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

/**
 * One of the ignored characters. Seatbelt reads a regular expression's sets byte by byte, so a set
 * of these three-byte characters would match parts of others; each is spelled out whole.
 */
const ONE_IGNORED = `(${IGNORED.map((c) => String.fromCodePoint(c)).join("|")})`;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Filters, written as the runtime writes its own.
const regex = (pattern: string) => `(regex ${JSON.stringify(pattern)})`;
const literal = (p: string) => `(literal ${JSON.stringify(p)})`;
const subpath = (p: string) => `(subpath ${JSON.stringify(p)})`;
const not = (filter: string) => `(require-not ${filter})`;
const all = (...filters: string[]) =>
  filters.length === 1 ? (filters[0] as string) : `(require-all ${filters.join(" ")})`;

/** What sends git somewhere, in a submodule's or a worktree's folder. */
const SETTINGS = "(config|config\\.worktree|commondir|hooks)";

/**
 * The folders git and its tools make in a git folder. A submodule added while a command runs has its
 * folder where the command's profile knows of none, and one with a slash in its name is not right in
 * `modules`: no folder, and no link, is made below a first one under any other name than these.
 */
const GIT_FOLDERS = [
  "objects",
  "refs",
  "logs",
  "info",
  "branches",
  "lfs",
  "annex",
  "reftable",
  "rr-cache",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  "lost-found",
  "NOTES_MERGE_WORKTREE",
  "filter-repo",
].join("|");

/** The longest pattern: the runtime keeps its own well under what sandbox-exec takes (1,025 bytes). */
const MAX_PATTERN_BYTES = 900;

/** The rules for what is below a git folder that the pattern `git` ends at. */
function belowGit(git: string, elsewhere: readonly string[]): string[] {
  const modules = `${git}/(worktrees/[^/]+/)?modules`;
  const notRefs = not(regex(`${modules}/.+/(refs|logs)/`));
  return [
    all(regex(`${git}/(modules|worktrees)(/[^/]+)?$`), ...elsewhere),
    all(regex(`${git}/worktrees/[^/]+/(${SETTINGS}|modules)$`), ...elsewhere),
    all(regex(`${modules}/(.+/)?${SETTINGS}(/.*)?$`), notRefs, ...elsewhere),
    all(regex(`${modules}/.+/modules$`), notRefs, ...elsewhere),
    all(
      regex(`${modules}/[^/]+/.+$`),
      not("(vnode-type REGULAR-FILE)"),
      not(regex(`${modules}/[^/]+/(.*/)?(${GIT_FOLDERS})(/.*)?$`)),
      ...elsewhere,
    ),
  ];
}

/** Anything right inside one of these folders, in as few patterns as they fit in. */
function rightInside(folders: readonly string[]): string[] {
  const out: string[] = [];
  let names: string[] = [];
  let size = 0;
  const flush = () => {
    if (names.length > 0) out.push(regex(`^(${names.join("|")})/[^/]+$`));
    names = [];
    size = 0;
  };
  for (const folder of folders) {
    const name = escapeRegex(folder);
    const bytes = Buffer.byteLength(JSON.stringify(name));
    if (size + bytes > MAX_PATTERN_BYTES) flush();
    names.push(name);
    size += bytes;
  }
  flush();
  return out;
}

/** Making a file or folder (by a rename or a link too), or writing into a file that is there. */
const PUT = "file-write-create file-write-data";

/** A folder commands may write, as a real path, with its repository's places. */
export interface ProtectedFolder {
  dir: string;
  /** Whether commands work in it, rather than only being let to write there. */
  works: boolean;
  git: GitPlaces;
}

export interface ProtectedPlaces {
  folders: readonly ProtectedFolder[];
  /** Folders whose repositories are the commands' own: a dawg's home and its temp folder. */
  own?: readonly string[];
}

/**
 * The rules for these folders, as an SBPL fragment. `message` is what the runtime files the
 * command's refusals under, so the result names what these refused too.
 */
export function protectedProfileRules(places: ProtectedPlaces, message: string): string {
  const own = places.own ?? [];
  const elsewhere = own.map((dir) => not(subpath(dir)));
  const put = [all(regex("/\\.git$"), ...elsewhere), ...belowGit("/\\.git", elsewhere)];
  const keep = new Set<string>();
  const invisible: string[] = [];
  for (const { dir, works, git } of places.folders) {
    // A bare repository that was opened as a project is a git folder already, and a dawg may make
    // one of its home.
    const taken = [...own, ...git.folders].some((folder) => isWithin(dir, folder));
    if (works && !taken) {
      put.push(all(literal(path.join(dir, "HEAD")), not("(vnode-type DIRECTORY)")));
    }
    for (const folder of git.folders) {
      keep.add(literal(path.join(folder, "refs")));
      keep.add(literal(path.join(folder, "objects")));
      // A git folder by another name: a submodule's, or `git init --separate-git-dir`'s.
      if (path.basename(folder) !== ".git") put.push(...belowGit(`^${escapeRegex(folder)}`, []));
    }
    put.push(...rightInside(git.holders), ...git.closed.map(subpath), ...git.names.map(literal));
    if (!works) continue;
    const root = `^${escapeRegex(dir.replace(/\/+$/, ""))}/(.*/)?`;
    invisible.push(regex(`${root}${ONE_IGNORED}+\\.`));
    invisible.push(regex(`${root}\\.[^/]*${ONE_IGNORED}`));
    invisible.push(regex(`${root}\\.[^/]*/[^/]*${ONE_IGNORED}`));
    invisible.push(regex(`${root}\\.git/(modules|worktrees)/(.*/)?[^/]*${ONE_IGNORED}`));
  }
  const rule = (operations: string, filters: readonly string[]) =>
    filters.length === 0
      ? ""
      : `\n(deny ${operations}\n  ${filters.join("\n  ")}\n  (with message ${JSON.stringify(message)}))`;
  return [
    rule(PUT, put),
    rule("file-write-unlink", [...keep]),
    // The profile allows making and removing in the folders by name, and a rule naming an operation
    // outweighs one for all of them, wherever it is: those two are named again here.
    rule("file-write* file-write-create file-write-unlink", invisible),
  ].join("");
}
