/**
 * Reads one output style file as the docs describe it (code.claude.com/docs/en/output-styles,
 * "Frontmatter reference"): optional YAML front matter with `name`, `description`,
 * `keep-coding-instructions` and `force-for-plugin`, then the instructions.
 *
 * As documented, a file whose YAML does not parse still loads, under its file name with no
 * fields set. A misspelled field is ignored there without a word; here it is named in the notes
 * (spec, principle 2: unsupported fields are reported, not dropped).
 */
import { basename } from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { parse as parseYaml } from "yaml";
import { splitFrontMatter } from "../instructions/markdown.ts";
import { readBoundedFile } from "../internal/bounded-read.ts";
import type { OutputStyleDefinition } from "./types.ts";

/** The front matter fields the docs list. */
export const OUTPUT_STYLE_KEYS: readonly string[] = [
  "name",
  "description",
  "keep-coding-instructions",
  "force-for-plugin",
];

/** Largest style file read: a style is a page of instructions, not a book. */
export const MAX_OUTPUT_STYLE_BYTES = 256 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A YAML true/false, or the words "true"/"false"; null for anything else. */
function flag(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const word = value.trim().toLowerCase();
    if (word === "true") return true;
    if (word === "false") return false;
  }
  return null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** The style's name from its file: "diagrams-first.md" → "diagrams-first". */
export function styleFileName(path: string): string {
  const name = basename(path);
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

/** Parses a style file's text. Never throws; every fault becomes a note. */
export function parseOutputStyleText(
  raw: string,
  path: string,
  source: CompatSource,
  options: { label?: string | null; plugin?: boolean } = {},
): OutputStyleDefinition {
  const notes: string[] = [];
  let partly = false;
  const normal = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).replace(/\r\n?/g, "\n");
  const { yaml, body } = splitFrontMatter(normal);
  let fields: Record<string, unknown> = {};
  if (yaml !== null) {
    try {
      const data: unknown = parseYaml(yaml);
      if (isPlainObject(data)) fields = data;
      else if (data !== null && data !== undefined) {
        notes.push("The front matter is not a list of fields, so none of it is used.");
        partly = true;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
      notes.push(
        `The front matter is not valid YAML (${detail?.replace(/\.$/, "")}), so the style loads under its file name with no fields set.`,
      );
      partly = true;
    }
  }

  const name = text(fields.name) ?? styleFileName(path);
  if (fields.name !== undefined && text(fields.name) === null) {
    notes.push("Its name is not text, so the file name is used.");
    partly = true;
  }
  const description = text(fields.description);
  let keepCodingInstructions = false;
  if (fields["keep-coding-instructions"] !== undefined) {
    const value = flag(fields["keep-coding-instructions"]);
    if (value === null) {
      notes.push("keep-coding-instructions is not true or false, so it is taken as false.");
      partly = true;
    } else keepCodingInstructions = value;
  }
  let forceForPlugin = false;
  if (fields["force-for-plugin"] !== undefined) {
    const value = flag(fields["force-for-plugin"]);
    if (options.plugin !== true) {
      notes.push("force-for-plugin applies only to a plugin's styles, so it is ignored here.");
      partly = true;
    } else if (value === null) {
      notes.push("force-for-plugin is not true or false, so it is taken as false.");
      partly = true;
    } else forceForPlugin = value;
  }
  const unknown = Object.keys(fields).filter((key) => !OUTPUT_STYLE_KEYS.includes(key));
  if (unknown.length > 0) {
    notes.push(`Ignored front matter: ${unknown.join(", ")}.`);
    partly = true;
  }
  const prompt = body.trim();
  if (prompt === "") notes.push("It has no instructions, so choosing it adds nothing.");
  return {
    name,
    description,
    keepCodingInstructions,
    forceForPlugin,
    prompt,
    path,
    source,
    label: options.label ?? null,
    status: partly ? "partly-supported" : "loaded",
    notes,
    overriddenBy: null,
  };
}

/** Reads one style file. Never throws: a file that cannot be read is `invalid`. */
export async function readOutputStyleFile(
  path: string,
  source: CompatSource,
  options: { label?: string | null; plugin?: boolean } = {},
): Promise<OutputStyleDefinition> {
  // A regular file only, and no more than the cap read: a style linked to a FIFO or a device
  // must not hold up a session's start, nor a huge one fill memory.
  const read = await readBoundedFile(path, MAX_OUTPUT_STYLE_BYTES);
  const label = options.label ?? null;
  if (read.kind === "too-large")
    return invalid(path, source, label, "The file is too large for a style.");
  if (read.kind === "not-a-file") return invalid(path, source, label, "It is not a regular file.");
  if (read.kind !== "ok") {
    return invalid(
      path,
      source,
      label,
      read.kind === "unreadable" && read.code === "EACCES"
        ? "The file cannot be read: permission denied."
        : "The file cannot be read.",
    );
  }
  return parseOutputStyleText(read.buffer.toString("utf8"), path, source, options);
}

function invalid(
  path: string,
  source: CompatSource,
  label: string | null,
  message: string,
): OutputStyleDefinition {
  return {
    name: styleFileName(path),
    description: null,
    keepCodingInstructions: false,
    forceForPlugin: false,
    prompt: "",
    path,
    source,
    label,
    status: "invalid",
    notes: [message],
    overriddenBy: null,
  };
}
