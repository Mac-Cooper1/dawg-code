/** Wording shared by the file tools for the mistakes they all see. */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ContentPart } from "@dawg/protocol";
import type { ToolOutput } from "../../contracts/index.ts";
import { describeFsError, errorCode } from "./io.ts";
import { type Folders, madeUpFolderHint } from "./shortened-folder.ts";
import { helpForMissingPath } from "./suggest.ts";

export function errorResult(text: string): ToolOutput {
  return { content: [{ type: "text", text }], isError: true };
}

export function textParts(text: string): ContentPart[] {
  return [{ type: "text", text }];
}

/** "File does not exist: <path>." plus what the caller may have meant. */
export async function missingFileMessage(
  filePath: string,
  rawInput: string,
  workingDirectories: readonly string[],
): Promise<string> {
  const help = await helpForMissingPath(filePath, { rawInput, workingDirectories });
  const lines = [`File does not exist: ${filePath}`];
  if (help.missingDirectory !== null) {
    lines.push(`The directory ${help.missingDirectory} does not exist either.`);
  }
  if (help.suggestions.length === 1) {
    lines.push(`Did you mean ${help.suggestions[0]}?`);
  } else if (help.suggestions.length > 1) {
    lines.push("Did you mean one of these?", ...help.suggestions.map((s) => `  ${s}`));
  } else {
    lines.push("No similarly named file was found nearby. Use Glob to search for it.");
  }
  return lines.join("\n");
}

/**
 * The answer when the folders of a new file could not be made, or null for a failure that is not
 * about making them (the caller rethrows it). Says which folder is missing and, for a path
 * outside the working directories, where the file was most likely meant to go.
 *
 * Before, a folder that could not be made at the root came back as the system's own words:
 * "ENOENT: no such file or directory, mkdir '/workspace'".
 */
export async function cannotMakeFoldersMessage(
  error: unknown,
  filePath: string,
  rawInput: string,
  folders: Folders,
  tool: string,
): Promise<string | null> {
  const code = errorCode(error);
  if (code === "EEXIST" || code === "ENOTDIR") {
    return `Cannot create ${filePath}: part of its directory path is a file, not a directory.`;
  }
  let said: string | null;
  if (code === "ENOENT") {
    said = `Cannot create ${filePath}: the directory ${await firstMissingFolder(filePath)} does not exist and could not be made.`;
  } else if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    said = describeFsError(error, "write", filePath);
  } else {
    return null;
  }
  return said === null ? null : `${said}${await madeUpFolderHint(tool, rawInput, folders)}`;
}

/** The first folder on the way to `filePath` that is not there. */
async function firstMissingFolder(filePath: string): Promise<string> {
  let missing = path.dirname(filePath);
  for (;;) {
    const parent = path.dirname(missing);
    if (parent === missing) return missing;
    const there = await stat(parent).then(
      (info) => info.isDirectory(),
      () => false,
    );
    if (there) return missing;
    missing = parent;
  }
}

/** "<path> is a directory" with a short listing, which often saves the model a call. */
export async function directoryMessage(dirPath: string, tool: string): Promise<string> {
  const head = `${dirPath} is a directory, not a file. ${tool} works on files only.`;
  let names: string[];
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    names = entries
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return `${head} To see what it contains, use Glob or run ls.`;
  }
  if (names.length === 0) return `${head} It is empty.`;
  const max = 30;
  const shown = names.slice(0, max).join(", ");
  const more = names.length > max ? ` and ${names.length - max} more` : "";
  return `${head} It contains: ${shown}${more}.`;
}
