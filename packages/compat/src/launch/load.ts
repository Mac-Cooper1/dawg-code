/**
 * A project's preview servers: `.claude/launch.json` read-only, then `.dawg/launch.json`, whose
 * entries replace Claude Code's of the same name (spec, principle 1). Files are read without
 * trusting what is at the path: only a regular file, at most `MAX_LAUNCH_FILE_BYTES`.
 */
import { join, resolve } from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { readBoundedFile } from "../internal/bounded-read.ts";
import { type LaunchConfiguration, type LaunchFile, parseLaunchText } from "./parse.ts";

/** Far more than any real launch file; a bigger one is refused unread. */
export const MAX_LAUNCH_FILE_BYTES = 1024 * 1024;

export interface LaunchSetup {
  /** The folder the files were read from (absolute). */
  projectDir: string;
  /** The files that exist, Claude Code's first. */
  files: LaunchFile[];
  /** Every valid or invalid entry in force: `.dawg`'s replace `.claude`'s of the same name. */
  configurations: LaunchConfiguration[];
  /** Entries a `.dawg` entry of the same name replaces. */
  replaced: LaunchConfiguration[];
  /** `.dawg`'s when it sets one, else `.claude`'s, else null. */
  autoVerify: boolean | null;
}

/** Where a project's launch files are, Claude Code's first. */
export function launchFilePaths(projectDir: string): CompatSource[] {
  const root = resolve(projectDir);
  return [
    { path: join(root, ".claude", "launch.json"), origin: "claude", scope: "project" },
    { path: join(root, ".dawg", "launch.json"), origin: "dawg", scope: "project" },
  ];
}

/** One launch file, read and parsed; null when it is not there. */
export async function readLaunchFile(
  source: CompatSource,
  projectDir: string,
): Promise<LaunchFile | null> {
  const read = await readBoundedFile(source.path, MAX_LAUNCH_FILE_BYTES);
  const failed = (error: string): LaunchFile => ({
    source,
    autoVerify: null,
    configurations: [],
    error,
    notes: [],
  });
  switch (read.kind) {
    case "missing":
      return null;
    case "not-a-file":
      return failed("It is not a regular file.");
    case "too-large":
      return failed(`It is larger than ${MAX_LAUNCH_FILE_BYTES / 1024} KB.`);
    case "unreadable":
      return failed("The file could not be read.");
    case "ok":
      return parseLaunchText(read.buffer.toString("utf8"), source, projectDir);
  }
}

/** Both launch files of a project, merged. Never throws. */
export async function readLaunchSetup(projectDir: string): Promise<LaunchSetup> {
  const root = resolve(projectDir);
  const files = (
    await Promise.all(launchFilePaths(root).map((source) => readLaunchFile(source, root)))
  ).filter((file): file is LaunchFile => file !== null);
  const claude = files.filter((file) => file.source.origin === "claude");
  const dawg = files.filter((file) => file.source.origin === "dawg");
  const ownNames = new Set(
    dawg.flatMap((file) => file.configurations.map((config) => config.name)),
  );
  const replaced: LaunchConfiguration[] = [];
  const configurations: LaunchConfiguration[] = [];
  for (const config of claude.flatMap((file) => file.configurations)) {
    if (ownNames.has(config.name)) replaced.push(config);
    else configurations.push(config);
  }
  configurations.push(...dawg.flatMap((file) => file.configurations));
  const autoVerify =
    dawg.find((file) => file.autoVerify !== null)?.autoVerify ??
    claude.find((file) => file.autoVerify !== null)?.autoVerify ??
    null;
  return { projectDir: root, files, configurations, replaced, autoVerify };
}

/**
 * A word as people should read it before they approve it: as is when it is plain, else quoted
 * with every character outside printable ASCII escaped, so nothing in it is hidden or reordered
 * on screen (control characters, bidirectional marks).
 */
export function launchWord(word: string): string {
  if (/^[\w@%+=:,./-]+$/.test(word)) return word;
  return JSON.stringify(word).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** The command as one line for people: `npm run dev`. Arguments with spaces are quoted. */
export function describeLaunchCommand(config: Pick<LaunchConfiguration, "command">): string {
  if (config.command === null) return "";
  return [config.command.executable, ...config.command.args].map(launchWord).join(" ");
}

/**
 * The entry's variables for people, in the file's order: `NODE_ENV=development`. Each is shown
 * whole (the parser caps how many and how long), since each reaches what runs.
 */
export function describeLaunchEnv(config: Pick<LaunchConfiguration, "env">): string[] {
  return Object.entries(config.env).map(([name, value]) =>
    value === "" ? `${name}=""` : `${name}=${launchWord(value)}`,
  );
}
