/**
 * Rules dawg adds at the end of a sandboxed command's Seatbelt profile (macOS), for ways around the
 * protected names (session.ts) that the runtime's entries cannot close. The runtime turns an entry
 * into a deny of a path and all below it, a literal or a glob; it has no deny of a folder's own
 * name alone, and its globs' sets are of bytes, not characters. A rule later in a profile wins over
 * an earlier one for the same operations.
 *
 * Checked on a Mac running macOS 15.7 (2026-12-16): Seatbelt compares names the way the default
 * disk (APFS) does, case and accents aside and with the letters it takes for others (`ſ` for `s`,
 * `ﬁ` for `fi`), so every such spelling of a protected name is refused already, on any volume.
 * What got through:
 *
 * - **A folder moved into place.** The runtime keeps a protected name's folder from being made or
 *   moved only in the working directory itself (`.git`, `.dawg`), not below it. A command could make
 *   `sub/g/hooks/pre-commit` and `sub/g/config` and rename `sub/g` to `sub/.git`, bring a
 *   `settings.json` into `sub/.dawg` the same way, or write a `sub/.git` file that points git at a
 *   folder of its own; or swap a submodule's or a worktree's folder in `.git` for one of its own.
 *   Those folders are kept from being made, moved or removed, at any depth.
 * - **Mac OS Extended (HFS+)** ignores some invisible characters in a name (`.da<U+200C>wg` is
 *   `.dawg` there), and Seatbelt does not. A project on such a volume could be written past every
 *   protected name. Names that hold one of them are kept from being written where protected names
 *   are: names that start with a dot, names right inside those, and names in a submodule's or a
 *   worktree's folder in `.git`. APFS does not ignore the characters, so there it only refuses
 *   names that hold invisible characters in those places.
 */

/** Folders whose own name holds protected names: made, moved or removed, they swap them all. */
export const HOLDING_FOLDERS = [".git", ".dawg", ".claude"] as const;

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

/** A submodule's or a worktree's own folder in `.git`, and the folder that holds them. */
const GIT_FOLDERS = "\\.git/(.*/)?(modules|worktrees)";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A regular expression filter, written as the runtime writes its own. */
function regex(pattern: string): string {
  return `(regex ${JSON.stringify(pattern)})`;
}

export interface ProtectedFolder {
  /** A folder commands write in, as a real path. */
  dir: string;
  /** The holding folders left out there (a dawg's home keeps its repositories' `.git`). */
  except?: ReadonlySet<string>;
}

/** The rules for these folders: an SBPL fragment, empty when there are none. */
export function protectedProfileRules(folders: readonly ProtectedFolder[]): string {
  const pins: string[] = [];
  const invisible: string[] = [];
  for (const { dir, except } of folders) {
    const root = `^${escapeRegex(dir.replace(/\/+$/, ""))}/(.*/)?`;
    const names = HOLDING_FOLDERS.filter((name) => !except?.has(name)).map(escapeRegex);
    if (names.length > 0) pins.push(regex(`${root}(${names.join("|")})$`));
    if (!except?.has(".git")) pins.push(regex(`${root}${GIT_FOLDERS}(/[^/]+)?$`));
    // A name that starts with a dot once the ignored characters are gone and holds one of them; one
    // that holds one right inside a name that starts with a dot; one in a submodule's folder.
    invisible.push(regex(`${root}${ONE_IGNORED}+\\.`));
    invisible.push(regex(`${root}\\.[^/]*${ONE_IGNORED}`));
    invisible.push(regex(`${root}\\.[^/]*/[^/]*${ONE_IGNORED}`));
    invisible.push(regex(`${root}${GIT_FOLDERS}/(.*/)?[^/]*${ONE_IGNORED}`));
  }
  const rules: string[] = [];
  if (pins.length > 0) rules.push(`(deny file-write-create file-write-unlink ${pins.join(" ")})`);
  // The profile allows making and removing in the folders by name, and a rule naming an operation
  // outweighs one for all of them, wherever it is: those two are named again here.
  if (invisible.length > 0) {
    rules.push(`(deny file-write* file-write-create file-write-unlink ${invisible.join(" ")})`);
  }
  return rules.length === 0 ? "" : `\n${rules.join("\n")}`;
}
