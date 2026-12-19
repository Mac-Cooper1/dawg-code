/**
 * File names as a Mac's disk compares them, for the checks that must find a protected name however
 * it is spelled (`.MCP.json`, `.mcp.jſon` and `.mcp.json` are one file on the default disk).
 *
 * APFS, as Macs come formatted, ignores case and the two ways of writing an accent, and it folds
 * case fully: one letter can stand for two (`ß` for `ss`, `ﬁ` for `fi`). Lower case alone misses
 * those, and the long s, so they are listed here (the Kelvin sign is a K once accents are split).
 * The list is what the disk itself did on a Mac running macOS 15.7 (2026-12-16): every code point
 * tried against files named by the letters and runs of letters that protected names use, and every
 * one up to U+1FFFF against every letter and pair of letters. It is kept by hand: Unicode's own
 * data files, which would give it, are not under a licence this project takes.
 *
 * Mac OS Extended (HFS+) also ignores some invisible characters inside a name; they are dropped.
 * APFS does not ignore them, so dropping them only ever finds more.
 */

/** Characters lower case leaves alone that the disk takes for these letters. */
const DISK_ALIASES: Readonly<Record<string, string>> = {
  "\u017f": "s", // long s
  "\u00df": "ss", // sharp s (and the capital, which lower case makes this)
  "\ufb00": "ff",
  "\ufb01": "fi",
  "\ufb02": "fl",
  "\ufb03": "ffi",
  "\ufb04": "ffl",
  "\ufb05": "st", // long s t
  "\ufb06": "st",
};

const ALIAS = new RegExp(`[${Object.keys(DISK_ALIASES).join("")}]`, "gu");

/** What Mac OS Extended ignores in a name, and a few more invisible characters with them. */
const IGNORED = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

/**
 * A name, or a path, as the disk compares it: two that the disk takes for one file fold to the
 * same text. It may fold more together than the disk does (the invisible characters on APFS),
 * never less, for the names a check looks for.
 */
export function diskFolded(name: string): string {
  return name
    .normalize("NFD")
    .replace(IGNORED, "")
    .toLowerCase()
    .replace(ALIAS, (c) => DISK_ALIASES[c] ?? c);
}
