/**
 * What the GitHub lookup (./lookup.ts) and the GitLab one (./gitlab.ts) share: a host CLI's text
 * made into plain text a person can read, https addresses only, and the order and ids of checks.
 * Moved here from ./lookup.ts in round 8.
 */
import { createHash } from "node:crypto";
import type { PullRequestCheck } from "@dawg/protocol";

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences is the point.
const ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
/**
 * Round 8 review: characters that change the direction of text or take no room (the same set the
 * auto mode's classifier strips, ../permissions/auto/verdict.ts), so a title or a check's name
 * cannot reorder or hide what is shown around it.
 */
const INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/**
 * A CLI's words, cut to one plain line a person can read: no control, direction or zero-width
 * characters, no flood.
 */
export function firstLine(text: string, max = 200): string {
  const line =
    text
      .replace(ESCAPE, "")
      .split(/\r?\n/)
      .map((part) => part.replace(CONTROL, " ").replace(INVISIBLE, "").trim())
      .find((part) => part !== "" && !/^warning:/i.test(part)) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const MAX_TEXT = 300;

/**
 * Text from a CLI's answer, shown as plain text: no escape sequences, control characters, or
 * characters that change direction or take no room.
 */
export function clip(text: string, max = MAX_TEXT): string {
  const plain = text.replace(ESCAPE, "").replace(CONTROL, " ").replace(INVISIBLE, "").trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

/** An https address, or null: a CLI's answer is shown and opened, so nothing else is kept. */
export function httpsUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === ""
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** Failing, pending, cancelled, passing, then skipped: the worst news first. */
export const CHECK_ORDER: Record<PullRequestCheck["status"], number> = {
  failing: 0,
  pending: 1,
  cancelled: 2,
  passing: 3,
  skipped: 4,
};

/**
 * A check's id: a digest of what names it (its kind, its group and its name), so the same check
 * keeps its id from one lookup to the next and no two share one.
 */
export function checkId(key: string): string {
  return `check:${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}
