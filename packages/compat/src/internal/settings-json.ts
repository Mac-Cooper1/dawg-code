/**
 * Every settings file that applies, read as plain JSON objects in precedence order (highest
 * first), for the keys that have readers of their own (`outputStyle`, `statusLine`): the settings
 * reader (../settings) takes only the keys sessions merge. Never throws: a missing file is skipped,
 * a broken one carries its problem.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { settingsFilePaths } from "../settings/load.ts";

export interface SettingsObject {
  source: CompatSource;
  /** The file's top-level object; null when it is missing or cannot be used. */
  data: Record<string, unknown> | null;
  /** Why a file that exists cannot be used, as a sentence; null otherwise. */
  error: string | null;
}

export interface SettingsFolders {
  /** The project (absolute), or null for only the person's own files. */
  projectDir: string | null;
  /** Where the personal files are read from (a worktree's main project); default the project. */
  localDir?: string | null;
  homeDir: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The settings files that exist, highest precedence first, each with its object. */
export async function readSettingsObjects(folders: SettingsFolders): Promise<SettingsObject[]> {
  const projectDir = folders.projectDir === null ? null : resolve(folders.projectDir);
  const localDir =
    folders.localDir === undefined || folders.localDir === null
      ? projectDir
      : resolve(folders.localDir);
  const specs = settingsFilePaths(projectDir, resolve(folders.homeDir), localDir);
  const read = await Promise.all(
    specs.map(async (spec): Promise<SettingsObject | null> => {
      const source: CompatSource = { path: spec.path, origin: spec.origin, scope: spec.source };
      let text: string;
      try {
        text = await readFile(spec.path, "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return null;
        return { source, data: null, error: "The file could not be read." };
      }
      const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
      if (stripped.trim() === "") return { source, data: {}, error: null };
      try {
        const data: unknown = JSON.parse(stripped);
        return isPlainObject(data)
          ? { source, data, error: null }
          : { source, data: null, error: "The file is not a JSON object." };
      } catch {
        return { source, data: null, error: "The file is not valid JSON." };
      }
    }),
  );
  return read.filter((entry): entry is SettingsObject => entry !== null);
}
