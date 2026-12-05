/**
 * Reads one keybindings file (code.claude.com/docs/en/keybindings, "Configuration file"):
 * `{ "$schema", "$docs", "bindings": [{ "context": "Chat", "bindings": { "ctrl+e": "chat:externalEditor", "ctrl+s": null } }] }`.
 *
 * As documented, a bad binding is skipped and the rest still apply; here each one skipped is a
 * problem the Shortcuts page shows (spec, principle 2: reported, not dropped).
 */
import type { CompatSource } from "@dawg/protocol";
import { readBoundedFile } from "../internal/bounded-read.ts";
import { isKnownAction, KEYBINDING_CONTEXTS } from "./catalog.ts";
import { type Keystroke, parseKeys, reservedReason } from "./keys.ts";

/** One binding from a file: keys to an action, or to null to unbind them. */
export interface KeyBinding {
  context: string;
  /** Canonical: "ctrl+k ctrl+s". */
  keys: string;
  chord: Keystroke[];
  action: string | null;
  source: CompatSource;
}

export interface KeybindingProblem {
  source: CompatSource;
  context: string | null;
  /** The keys as written; null for a problem with the file or a block. */
  keys: string | null;
  message: string;
}

export interface KeybindingsFile {
  path: string;
  source: CompatSource;
  /** missing: no file; invalid: it cannot be used at all (`problems` says why). */
  status: "missing" | "loaded" | "partly-supported" | "invalid";
  bindings: KeyBinding[];
  problems: KeybindingProblem[];
}

/** Largest keybindings file read. */
export const MAX_KEYBINDINGS_BYTES = 512 * 1024;

const TOP_LEVEL_KEYS = ["$schema", "$docs", "bindings"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a keybindings file's text. Never throws. */
export function parseKeybindingsText(raw: string, source: CompatSource): KeybindingsFile {
  const file: KeybindingsFile = {
    path: source.path,
    source,
    status: "loaded",
    bindings: [],
    problems: [],
  };
  const problem = (context: string | null, keys: string | null, message: string) =>
    file.problems.push({ source, context, keys, message });
  const fail = (message: string): KeybindingsFile => {
    problem(null, null, message);
    return { ...file, status: "invalid", bindings: [] };
  };
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (text.trim() === "") return file;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return fail(`The file is not valid JSON (${detail.replace(/\.$/, "")}).`);
  }
  if (!isPlainObject(data)) return fail("The file is not a JSON object.");
  for (const key of Object.keys(data)) {
    if (!TOP_LEVEL_KEYS.includes(key)) problem(null, null, `Ignored field: ${key}.`);
  }
  if (data.bindings === undefined) return file;
  if (!Array.isArray(data.bindings)) return fail("bindings is not a list of blocks.");

  // Keys seen in each context, to name duplicates.
  const seen = new Map<string, Map<string, number>>();
  data.bindings.forEach((block: unknown, index: number) => {
    const where = `Block ${index + 1}`;
    if (!isPlainObject(block)) {
      problem(null, null, `${where} is not an object, so it is skipped.`);
      return;
    }
    const context = block.context;
    if (typeof context !== "string" || !KEYBINDING_CONTEXTS.includes(context)) {
      problem(
        typeof context === "string" ? context : null,
        null,
        typeof context === "string"
          ? `“${context}” is not a context, so ${where.toLowerCase()} is skipped.`
          : `${where} has no context, so it is skipped.`,
      );
      return;
    }
    for (const key of Object.keys(block)) {
      if (key !== "context" && key !== "bindings") {
        problem(context, null, `${where}: ignored field ${key}.`);
      }
    }
    if (!isPlainObject(block.bindings)) {
      problem(context, null, `${where} has no bindings object, so it is skipped.`);
      return;
    }
    const inContext = seen.get(context) ?? new Map<string, number>();
    seen.set(context, inContext);
    for (const [written, action] of Object.entries(block.bindings)) {
      const parsed = parseKeys(written);
      if (!parsed.ok) {
        problem(context, written, `${parsed.message} The binding is skipped.`);
        continue;
      }
      if (action !== null && typeof action !== "string") {
        problem(context, written, "Its action is not a name or null, so it is skipped.");
        continue;
      }
      if (typeof action === "string" && !isKnownAction(action)) {
        problem(
          context,
          written,
          `“${action}” is not an action, so it is skipped and the key keeps what it did.`,
        );
        continue;
      }
      const reserved = reservedReason(parsed.chord);
      if (reserved !== null) {
        problem(context, written, `${reserved} and cannot be rebound, so it is skipped.`);
        continue;
      }
      const before = inContext.get(parsed.text);
      if (before !== undefined) {
        problem(
          context,
          written,
          `${parsed.text} is bound twice in ${context}; the later one is used.`,
        );
        file.bindings.splice(before, 1, {
          context,
          keys: parsed.text,
          chord: parsed.chord,
          action,
          source,
        });
        continue;
      }
      inContext.set(parsed.text, file.bindings.length);
      file.bindings.push({ context, keys: parsed.text, chord: parsed.chord, action, source });
    }
  });
  if (file.problems.length > 0) file.status = "partly-supported";
  return file;
}

/** Reads one keybindings file. Never throws: a missing file is `missing`. */
export async function readKeybindingsFile(source: CompatSource): Promise<KeybindingsFile> {
  // A regular file only, and no more than the cap read: a link to a FIFO or a device must not
  // block the app or the terminal, nor a huge file fill memory.
  const read = await readBoundedFile(source.path, MAX_KEYBINDINGS_BYTES);
  if (read.kind === "missing") {
    return { path: source.path, source, status: "missing", bindings: [], problems: [] };
  }
  if (read.kind !== "ok") {
    const message =
      read.kind === "too-large"
        ? "The file is too large."
        : read.kind === "not-a-file"
          ? "It is not a regular file."
          : "The file cannot be read.";
    return {
      path: source.path,
      source,
      status: "invalid",
      bindings: [],
      problems: [{ source, context: null, keys: null, message }],
    };
  }
  return parseKeybindingsText(read.buffer.toString("utf8"), source);
}
