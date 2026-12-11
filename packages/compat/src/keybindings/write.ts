/**
 * Changing the person's keybindings (round 8, Settings → Shortcuts): edits dawg's own
 * `~/.dawg/keybindings.json` one binding at a time. Claude Code's `~/.claude/keybindings.json`
 * is never written; it keeps its place under dawg's file, key by key.
 *
 * Written with the settings writers' care (settings/write.ts): one queue per file, a lock, and
 * an atomic replace; the file's permission bits kept; a file that does not parse refused, so
 * the person fixes it by hand; and everything the editor does not touch kept as it is, unknown
 * fields, blocks of other contexts and entries it cannot read included. The file is written
 * back as 2-space JSON.
 *
 * The target must be the file itself in `~/.dawg` (or in the folder `~/.dawg` leads to): never
 * through a link that leaves that folder or lands on another of dawg's files, and never under a
 * `.claude` folder or on Claude Code's own file, hard links included.
 */
import { lstat, readFile, readlink, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isWithin, realpathLoose } from "../internal/paths.ts";
import { rewriteDawgJsonFile, SettingsWriteError } from "../settings/write.ts";
import { isKnownAction, KEYBINDING_CONTEXTS } from "./catalog.ts";
import { MAX_KEYBINDINGS_BYTES } from "./file.ts";
import { parseKeys, reservedReason } from "./keys.ts";
import { keybindingsSources } from "./load.ts";

/** One change to dawg's file: bind keys to an action or to null (unbind), or drop the entry. */
export type KeybindingEdit =
  | {
      context: string;
      keys: string;
      /** An action the file may name, or null to unbind the keys. */
      action: string | null;
    }
  | {
      context: string;
      keys: string;
      /** Drops every entry for these keys in this context, so they do what they did before. */
      remove: true;
    };

export interface EditKeybindingsOptions {
  /** The person's home directory, absolute. */
  homeDir: string;
  edits: readonly KeybindingEdit[];
}

export interface EditKeybindingsResult {
  path: string;
  /** False when the file already said exactly this, so nothing was written. */
  changed: boolean;
}

/** Where a new file's `$docs` points, as `/keybindings`' template does. */
const DOCS_URL = "https://code.claude.com/docs/en/keybindings";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function touchesClaudeDir(path: string): boolean {
  return path.split(sep).includes(".claude");
}

/** Checks one edit and answers it with its keys in canonical form. */
function checkedEdit(edit: KeybindingEdit): KeybindingEdit {
  if (!isPlainObject(edit) || typeof edit.context !== "string" || typeof edit.keys !== "string") {
    throw new SettingsWriteError("A keybinding change needs a context and keys.");
  }
  if (!KEYBINDING_CONTEXTS.includes(edit.context)) {
    throw new SettingsWriteError(`“${edit.context}” is not a keybindings context.`);
  }
  const parsed = parseKeys(edit.keys);
  if (!parsed.ok) throw new SettingsWriteError(parsed.message);
  if ("remove" in edit) {
    if (edit.remove !== true) throw new SettingsWriteError("A removal must say remove: true.");
    return { context: edit.context, keys: parsed.text, remove: true };
  }
  const action = edit.action;
  if (action !== null && (typeof action !== "string" || !isKnownAction(action))) {
    throw new SettingsWriteError(`“${String(action)}” is not an action a keybinding can name.`);
  }
  // The reader skips a reserved key whatever it is bound to, so writing one would do nothing.
  const reserved = reservedReason(parsed.chord);
  if (reserved !== null) throw new SettingsWriteError(`${reserved} and cannot be rebound.`);
  return { context: edit.context, keys: parsed.text, action };
}

/**
 * Where a write to dawg's keybindings file lands, following links, or a SettingsWriteError
 * sentence saying why it must not be written there.
 */
async function writeTarget(homeDir: string): Promise<{ path: string; real: string }> {
  const home = resolve(homeDir);
  const [dawg, claude] = keybindingsSources(home);
  const path = (dawg as { path: string }).path;
  const claudeFile = (claude as { path: string }).path;
  // Round 8 (review): a link whose target is missing would be replaced by a plain file (the
  // rename takes the link's place), so it is refused, with where it leads.
  const link = await lstat(path).catch(() => null);
  if (link?.isSymbolicLink()) {
    const target = resolve(dirname(path), await readlink(path));
    const there = await stat(path).catch(() => null);
    if (there === null) {
      throw new SettingsWriteError(
        `Refusing to write ${path}: it is a link to ${target}, which does not exist.`,
      );
    }
  }
  const real = await realpathLoose(path);
  if (touchesClaudeDir(path) || touchesClaudeDir(real)) {
    throw new SettingsWriteError(`Refusing to write under a .claude folder: ${real}`);
  }
  const [realDawg, realClaude] = await Promise.all([
    realpathLoose(join(home, ".dawg")),
    realpathLoose(join(home, ".claude")),
  ]);
  if (isWithin(real, realClaude) || isWithin(realDawg, realClaude)) {
    throw new SettingsWriteError(
      `Refusing to write ${path}: it leads into Claude Code's folder ${realClaude}, which dawg never changes.`,
    );
  }
  // A link may not take the write out of ~/.dawg, nor onto another of dawg's files there.
  if (!isWithin(real, realDawg) || real === realDawg || basename(real) !== "keybindings.json") {
    throw new SettingsWriteError(
      `Refusing to write ${path}: it is a link to ${real}, which is not dawg's keybindings file.`,
    );
  }
  if (real === (await realpathLoose(claudeFile))) {
    throw new SettingsWriteError(
      `Refusing to write ${path}: it is Claude Code's ${claudeFile}, which dawg never changes.`,
    );
  }
  const [own, theirs] = await Promise.all([
    stat(real).catch(() => null),
    stat(claudeFile).catch(() => null),
  ]);
  if (own !== null && theirs !== null && own.dev === theirs.dev && own.ino === theirs.ino) {
    throw new SettingsWriteError(
      `Refusing to write ${path}: it is the same file as Claude Code's ${claudeFile} (a hard link), which dawg never changes.`,
    );
  }
  if (own !== null) {
    // It is read in full to be changed: a FIFO or a device must not block, nor a huge file fill
    // memory (the reader refuses both too).
    if (!own.isFile()) throw new SettingsWriteError(`${path} is not a regular file.`);
    if (own.size > MAX_KEYBINDINGS_BYTES) throw new SettingsWriteError(`${path} is too large.`);
  }
  return { path, real };
}

/** The file's text as an object to edit, or a SettingsWriteError saying why it cannot be. */
function parseForEdit(text: string, path: string): Record<string, unknown> {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (body.trim() === "") return {};
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    throw new SettingsWriteError(`${path} is not valid JSON; fix it by hand first.`);
  }
  if (!isPlainObject(data)) {
    throw new SettingsWriteError(`${path} does not hold a JSON object; fix it by hand first.`);
  }
  if (data.bindings !== undefined && !Array.isArray(data.bindings)) {
    throw new SettingsWriteError(
      `${path} has a "bindings" that is not a list; fix it by hand first.`,
    );
  }
  return data;
}

/** The entry's keys in canonical form, or null when they do not parse (such entries are kept). */
function canonical(written: string): string | null {
  const parsed = parseKeys(written);
  return parsed.ok ? parsed.text : null;
}

/** A block the editor may change: an object of this context whose bindings is an object. */
function usableBlock(
  block: unknown,
  context: string,
): block is Record<string, unknown> & { bindings: Record<string, unknown> } {
  return isPlainObject(block) && block.context === context && isPlainObject(block.bindings);
}

/**
 * Applies one edit in place. Entries are matched by their keys in canonical form, so "Ctrl+K"
 * in the file is "ctrl+k" here; a matched entry keeps its keys as written and its place. Objects
 * are rebuilt from their entries so every key keeps its place and a key such as `__proto__`
 * stays an ordinary key.
 */
function applyEdit(data: Record<string, unknown>, edit: KeybindingEdit): void {
  const value = "remove" in edit ? undefined : edit.action;
  if (!Array.isArray(data.bindings)) {
    // Nothing to remove from a file with no bindings.
    if (value === undefined) return;
    data.bindings = [];
  }
  const blocks = data.bindings as unknown[];
  let matched = false;
  for (const block of blocks) {
    if (!usableBlock(block, edit.context)) continue;
    const entries: [string, unknown][] = [];
    for (const [written, current] of Object.entries(block.bindings)) {
      if (canonical(written) !== edit.keys) {
        entries.push([written, current]);
        continue;
      }
      matched = true;
      if (value !== undefined) entries.push([written, value]);
    }
    block.bindings = Object.fromEntries(entries);
  }
  if (matched || value === undefined) return;
  // A new entry goes at the end of the last block of its context, or of a new block.
  const last = blocks.findLast((block) => usableBlock(block, edit.context)) as
    | { bindings: Record<string, unknown> }
    | undefined;
  if (last) {
    last.bindings = Object.fromEntries([...Object.entries(last.bindings), [edit.keys, value]]);
  } else {
    blocks.push({ context: edit.context, bindings: Object.fromEntries([[edit.keys, value]]) });
  }
}

/**
 * Changes dawg's `~/.dawg/keybindings.json`, making it when it is missing. Refuses, with a
 * SettingsWriteError sentence, an edit it cannot check (a context or action the docs do not
 * list, keys that do not parse, a reserved key), a file that does not parse, and any target but
 * dawg's own file (see `writeTarget`). Nothing is written when the edits change nothing.
 */
export async function editKeybindingsFile(
  options: EditKeybindingsOptions,
): Promise<EditKeybindingsResult> {
  if (!Array.isArray(options.edits) || options.edits.length === 0) {
    throw new SettingsWriteError("There is no keybinding change to save.");
  }
  const edits = options.edits.map(checkedEdit);
  const { path, real } = await writeTarget(options.homeDir);
  return rewriteDawgJsonFile<EditKeybindingsResult>(path, real, (text) => {
    // A new (or empty) file starts as `/keybindings`' template does, with the docs' address.
    const fresh = text === null || text.trim() === "";
    const data: Record<string, unknown> = fresh ? { $docs: DOCS_URL } : parseForEdit(text, path);
    const before = JSON.stringify(data);
    for (const edit of edits) applyEdit(data, edit);
    if (JSON.stringify(data) === before) return { result: { path, changed: false } };
    // Round 8 (review): never write what the reader would refuse as too large (and with it every
    // binding of dawg's file). The writer writes the same text: 2-space JSON and a newline.
    const size = Buffer.byteLength(`${JSON.stringify(data, null, 2)}\n`, "utf8");
    if (size > MAX_KEYBINDINGS_BYTES) {
      throw new SettingsWriteError(
        `That change would make ${path} larger than ${MAX_KEYBINDINGS_BYTES / 1024} KB, more than dawg reads; remove some bindings by hand first.`,
      );
    }
    // A new file is made readable by all, as `/keybindings` makes it; one there keeps its bits.
    return { result: { path, changed: true }, data, ...(text === null ? { mode: 0o644 } : {}) };
  });
}

/**
 * Why `editKeybindingsFile` would refuse to write dawg's file, as a sentence, or null when it
 * would write it. A missing file can be written: it is made.
 */
export async function keybindingsWriteProblem(homeDir: string): Promise<string | null> {
  try {
    const { path, real } = await writeTarget(homeDir);
    const text = await readFile(real, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw new SettingsWriteError(`Could not read ${path}: ${error.message}`);
    });
    if (text !== null) parseForEdit(text, path);
    return null;
  } catch (error) {
    if (error instanceof SettingsWriteError) return error.message;
    throw error;
  }
}
