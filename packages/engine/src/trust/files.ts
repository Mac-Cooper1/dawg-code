/**
 * Reading a setup's files for consent exactly as the loaders read them (Phase 4 spec,
 * principle 3).
 *
 * Consent is only sound when the side that asks reads the same definitions as the side that runs
 * them. A byte-order mark, Windows line endings or anything else one reader forgives and the other
 * does not would let code run that nobody was shown: the loader finds a server or a status line,
 * the consent side finds nothing that needs approval and says yes. So consent reads every file
 * through compat's own readers (the ones the MCP, settings and skills loaders use), and a file
 * that exists but cannot be read or parsed is reported as unreadable, so `allows` refuses it
 * (fails closed) instead of finding nothing to approve.
 */
import { readFile, stat } from "node:fs/promises";
import { readJsonObject } from "@dawg/compat";

export type ConsentRead<T> =
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "ok"; value: T };

/**
 * A JSON settings file or `.mcp.json`, as compat reads it: a byte-order mark dropped, an empty
 * file an empty object, anything but an object unreadable.
 */
export async function readConsentJson(file: string): Promise<ConsentRead<Record<string, unknown>>> {
  const read = await readJsonObject(file);
  if (read.kind === "missing") return { kind: "missing" };
  if (read.kind === "invalid") return { kind: "unreadable" };
  return { kind: "ok", value: read.data };
}

/**
 * A settings file's text, as compat's settings parser takes it (`parseSettingsText` drops a
 * byte-order mark itself). Missing when it does not exist.
 */
export async function readConsentText(file: string): Promise<ConsentRead<string>> {
  try {
    const text = await readFile(file, "utf8");
    return { kind: "ok", value: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
  } catch (error) {
    return missingOr(error);
  }
}

/** Whether a file the loaders could not use is there at all: gone is not the same as unreadable. */
export async function fileExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    return missingOr(error).kind !== "missing";
  }
}

function missingOr(error: unknown): { kind: "missing" } | { kind: "unreadable" } {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "unreadable" };
}
