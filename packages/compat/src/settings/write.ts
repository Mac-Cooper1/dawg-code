import { randomBytes } from "node:crypto";
import {
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { chmod, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { type PermissionMode, PermissionModeSchema } from "@dawg/protocol";
import { readBoundedFile } from "../internal/bounded-read.ts";
import { isWithin, realpathLoose } from "../internal/paths.ts";
import { MAX_SETTINGS_FILE_BYTES, PERMISSION_LISTS, type PermissionListName } from "./parse.ts";

export interface AddPermissionRulesOptions {
  /** The project's root directory (absolute). */
  projectDir: string;
  list: PermissionListName;
  rules: readonly string[];
}

export interface AddPermissionRulesResult {
  /** The file written (or that would have been, when nothing was new). */
  path: string;
  /** Rules that were not already in the list, in the order given. */
  added: string[];
}

/** Thrown when a write would land in a place we must not touch or a file we cannot safely edit. */
export class SettingsWriteError extends Error {
  override name = "SettingsWriteError";
}

/** The personal project settings file that "allow always" writes to. */
export function localSettingsPath(projectDir: string): string {
  return join(resolve(projectDir), ".dawg", "settings.local.json");
}

/** Which of dawg's own settings files: the user's, the project's shared one, its personal one. */
export type DawgSettingsScope = "user" | "project" | "local";

/**
 * dawg's own settings file for a scope: `~/.dawg/settings.json`, `<project>/.dawg/settings.json`
 * or `<project>/.dawg/settings.local.json`. The project scopes need a project.
 */
export function dawgSettingsPath(
  scope: DawgSettingsScope,
  dirs: { projectDir: string | null; homeDir: string },
): string {
  if (scope === "user") return join(resolve(dirs.homeDir), ".dawg", "settings.json");
  if (dirs.projectDir === null) {
    throw new SettingsWriteError("Choose a project to change its settings.");
  }
  if (scope === "local") return localSettingsPath(dirs.projectDir);
  return join(resolve(dirs.projectDir), ".dawg", "settings.json");
}

function touchesClaudeDir(p: string): boolean {
  return p.split(sep).includes(".claude");
}

// Read-modify-write is not atomic across callers, so writes to one file are queued in-process.
const queues = new Map<string, Promise<unknown>>();

function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.catch(() => undefined);
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return run;
}

/**
 * Appends permission rules to `<project>/.dawg/settings.local.json`, creating it when needed.
 * Every other key in the file is kept, rules already present are skipped, and the file is
 * replaced atomically. Refuses to write anywhere under a `.claude` directory, including through
 * a symbolic link, to follow a link out of the project's `.dawg` folder (see `writeTarget`), and
 * to overwrite a file it cannot parse.
 */
export async function addPermissionRules(
  options: AddPermissionRulesOptions,
): Promise<AddPermissionRulesResult> {
  const path = localSettingsPath(options.projectDir);
  for (const rule of options.rules) {
    if (typeof rule !== "string" || rule.trim() === "") {
      throw new SettingsWriteError("Permission rules must be non-empty strings.");
    }
  }
  const real = await writeTarget(path, undefined);
  return enqueue(real, () =>
    rewrite(path, real, (text) => appendRules(text, path, options.list, options.rules)),
  );
}

function appendRules(
  text: string | null,
  path: string,
  list: PermissionListName,
  rules: readonly string[],
): Rewritten<AddPermissionRulesResult> {
  let data: Record<string, unknown> = {};
  const body = text === null ? "" : text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (body.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new SettingsWriteError(`${path} is not valid JSON; fix it before adding rules.`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new SettingsWriteError(`${path} does not hold a JSON object.`);
    }
    data = parsed as Record<string, unknown>;
  }

  const permissions = data.permissions ?? {};
  if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
    throw new SettingsWriteError(`${path}: "permissions" is not an object.`);
  }
  const perms = permissions as Record<string, unknown>;
  const current = perms[list] ?? [];
  if (!Array.isArray(current)) {
    throw new SettingsWriteError(`${path}: "permissions.${list}" is not a list.`);
  }

  const present = new Set(current.filter((r): r is string => typeof r === "string"));
  const added: string[] = [];
  for (const rule of rules) {
    if (!present.has(rule)) {
      present.add(rule);
      added.push(rule);
    }
  }
  if (added.length === 0) return { result: { path, added } };

  perms[list] = [...current, ...added];
  data.permissions = perms;
  // The personal file is the owner's alone, whatever its bits were.
  return { result: { path, added }, data, mode: 0o600 };
}

/** What a rewrite makes of a file's text: `data` to write (none: leave the file), and the answer. */
interface Rewritten<T> {
  result: T;
  data?: unknown;
  /** The new file's permission bits; default the file's own, or 0o600 for a new file. */
  mode?: number;
}

/** How many times a write starts over because another program changed the file meanwhile. */
const WRITE_TRIES = 3;
/** How long a write waits for another writer's lock before it gives up. */
const LOCK_WAIT_MS = 2_000;
/** A lock older than this was left by a writer that stopped in the middle: it is taken over. */
const LOCK_STALE_MS = 10_000;

/**
 * Rewrites the file at `real` with what `change` makes of its current text (null: no file).
 * Another program (the app, another dawg) may write the same file: just before the new file
 * replaces it, the file is read again, and when it changed since, `change` runs again on what
 * it says now, so neither write is lost. After WRITE_TRIES such changes it gives up and leaves
 * the file as it is. `change` may run more than once.
 */
async function rewrite<T>(
  path: string,
  real: string,
  change: (text: string | null) => Rewritten<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const text = await readIfPresent(real, path);
    const next = change(text);
    if (next.data === undefined) return next.result;
    // An existing file keeps its permission bits; a new one is readable by its owner only.
    const mode =
      next.mode ??
      (await stat(real).then(
        (info) => info.mode & 0o777,
        () => 0o600,
      ));
    const written = await writeAtomic(real, next.data, mode, () => readNowIfPresent(real) === text);
    if (written === "busy") {
      throw new SettingsWriteError(
        `${path} is being changed by another program, so dawg left it as it is. Try again.`,
      );
    }
    if (written) return next.result;
    if (attempt >= WRITE_TRIES) {
      throw new SettingsWriteError(
        `${path} kept changing while dawg was writing it, so dawg left it as it is. Try again.`,
      );
    }
  }
}

/** The file's text now, or null when it is not there; read under the lock, so kept short. */
function readNowIfPresent(real: string): string | null {
  try {
    return readFileSync(real, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Takes the lock file beside `real` (`<file>.lock`, created exclusively), which every dawg
 * writer takes for the moment between checking the file and replacing it, so that two programs
 * never both find it unchanged and then both replace it. Waits up to LOCK_WAIT_MS for another
 * writer; a lock left by one that stopped is taken over after LOCK_STALE_MS. Returns the
 * release, or null when the wait ran out.
 */
async function takeLock(real: string): Promise<(() => void) | null> {
  const lock = `${real}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return () => rmSync(lock, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
        rmSync(lock, { force: true });
        continue;
      }
    } catch {
      continue; // Released meanwhile.
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 2 + Math.random() * 8));
  }
}

/**
 * Replaces `real` with `data` as 2-space JSON: written to a temporary file beside it, given
 * `mode` (not narrowed by the umask), then renamed over it, so a reader never sees half a file.
 * Creates the folder when needed. Just before the rename, under the lock (`takeLock`),
 * `unchanged` is asked whether the file is still as it was read; when it is not, nothing is
 * replaced and the answer is false. "busy" when another writer held the lock too long.
 */
async function writeAtomic(
  real: string,
  data: unknown,
  mode: number,
  unchanged: () => boolean,
): Promise<boolean | "busy"> {
  await mkdir(dirname(real), { recursive: true });
  const tmp = `${real}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
    await chmod(tmp, mode);
    const release = await takeLock(real);
    if (release === null) {
      await rm(tmp, { force: true });
      return "busy";
    }
    try {
      if (!unchanged()) {
        await rm(tmp, { force: true });
        return false;
      }
      renameSync(tmp, real);
      return true;
    } finally {
      release();
    }
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/**
 * Added (round 8, keybindings): rewrites another of dawg's own JSON files at `real`, which the
 * caller has already checked, through the same per-file queue, lock and atomic replace as the
 * settings files. `change` answers what to make of the file's text (null: no file), as
 * `rewrite` describes, and may run more than once.
 */
export function rewriteDawgJsonFile<T>(
  path: string,
  real: string,
  change: (text: string | null) => { result: T; data?: unknown; mode?: number },
): Promise<T> {
  return enqueue(real, () => rewrite(path, real, change));
}

// ---------------------------------------------------------------------------------------------
// Editing a whole file's permissions (Settings → Permissions)
// ---------------------------------------------------------------------------------------------

/**
 * Added (round 7 follow-up): where the person's home is, so that their own
 * `~/.dawg/settings.json` can be told from a project's files (see `writeTarget`).
 */
export interface SettingsWriteOptions {
  /** The person's home directory, absolute; default the system's (`os.homedir()`). */
  homeDir?: string;
}

export interface UpdatePermissionSettingsOptions extends SettingsWriteOptions {
  /**
   * One of dawg's settings files, absolute: `<dir>/.dawg/settings.json` or
   * `<dir>/.dawg/settings.local.json` (see `dawgSettingsPath`).
   */
  file: string;
  /** Sets `permissions.defaultMode`; null removes it; left out keeps it. */
  defaultMode?: PermissionMode | null;
  /** Each list given replaces the file's list (an empty one removes it); a list left out is kept. */
  allow?: readonly string[];
  ask?: readonly string[];
  deny?: readonly string[];
}

export interface UpdatePermissionSettingsResult {
  /** The file as given. */
  path: string;
  /** False when the file already said exactly this, so nothing was written. */
  changed: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What stops a settings file's parsed content from being edited safely, as words that follow its
 * path ("does not hold a JSON object"), or null.
 */
function editProblemOf(data: unknown): string | null {
  if (!isPlainObject(data)) return "does not hold a JSON object";
  const permissions = data.permissions;
  if (permissions === undefined) return null;
  if (!isPlainObject(permissions)) return 'has a "permissions" value that is not an object';
  for (const list of PERMISSION_LISTS) {
    const value = permissions[list];
    if (value !== undefined && !Array.isArray(value)) {
      return `has a "permissions.${list}" value that is not a list`;
    }
  }
  return null;
}

/** A settings file's text as an object to edit, or a SettingsWriteError saying why it cannot be. */
function parseForEdit(text: string, path: string): Record<string, unknown> {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (body.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new SettingsWriteError(`${path} is not valid JSON; fix it by hand first.`);
  }
  const problem = editProblemOf(parsed);
  if (problem !== null) throw new SettingsWriteError(`${path} ${problem}; fix it by hand first.`);
  return parsed as Record<string, unknown>;
}

/** Refuses a path that is not one of dawg's settings files. */
function assertDawgSettingsFile(file: string): string {
  if (typeof file !== "string" || !isAbsolute(file)) {
    throw new SettingsWriteError("A settings file must be given by its absolute path.");
  }
  const path = resolve(file);
  const name = basename(path);
  if (
    basename(dirname(path)) !== ".dawg" ||
    (name !== "settings.json" && name !== "settings.local.json")
  ) {
    throw new SettingsWriteError(`${path} is not one of dawg's settings files.`);
  }
  return path;
}

/**
 * The real path a write to `path` (`<dir>/.dawg/<name>`) lands on, following links. Refuses,
 * with a SettingsWriteError sentence:
 * - anything under a `.claude` directory, by name or through a link;
 * - anything in Claude Code's folder beside it (`<dir>/.claude`, wherever its links lead), a
 *   `.dawg` folder that is that folder, and a file that is one of Claude Code's own (its
 *   settings files there, and `~/.claude.json`) through links;
 * - for a project's files, a target outside the project's own `.dawg` folder: a cloned
 *   repository could ship `.dawg/settings.local.json` as a link to any file of the person's.
 *
 * The person's own `~/.dawg/settings.json` may be a link to a file elsewhere (dotfiles), which
 * is written through, the link kept.
 */
async function writeTarget(path: string, homeDir: string | undefined): Promise<string> {
  const real = await realpathLoose(path);
  if (touchesClaudeDir(path) || touchesClaudeDir(real)) {
    throw new SettingsWriteError(`Refusing to write under a .claude directory: ${real}`);
  }
  const dir = dirname(dirname(path));
  const [realDir, realDawg, realClaude] = await Promise.all([
    realpathLoose(dir),
    realpathLoose(join(dir, ".dawg")),
    realpathLoose(join(dir, ".claude")),
  ]);
  if (isWithin(real, realClaude) || isWithin(realDawg, realClaude)) {
    throw new SettingsWriteError(
      `Refusing to write ${path}: it leads into Claude Code's folder ${realClaude}, which dawg never changes.`,
    );
  }
  const home = resolve(homeDir ?? homedir());
  const own =
    basename(path) === "settings.json" &&
    (resolve(dir) === home || realDir === home || realDir === (await realpathLoose(home)));
  const claudeFiles = [
    join(dir, ".claude", "settings.json"),
    join(dir, ".claude", "settings.local.json"),
    ...(own ? [join(dir, ".claude.json")] : []),
  ];
  for (const file of claudeFiles) {
    if (real === (await realpathLoose(file))) {
      throw new SettingsWriteError(
        `Refusing to write ${path}: it is the same file as Claude Code's ${file}, which dawg never changes.`,
      );
    }
  }
  if (!own && !isWithin(real, join(realDir, ".dawg"))) {
    throw new SettingsWriteError(
      `Refusing to write ${path}: it is a link to ${real}, outside the project's .dawg folder.`,
    );
  }
  return real;
}

/**
 * Round 8 (review): read through `readBoundedFile`, so a named pipe, a folder or a device at the
 * path is refused at once instead of holding one of Node's file threads while it waits, and so is
 * a file too large to be settings.
 */
async function readIfPresent(real: string, path: string): Promise<string | null> {
  const read = await readBoundedFile(real, MAX_SETTINGS_FILE_BYTES);
  switch (read.kind) {
    case "missing":
      return null;
    case "ok":
      return read.buffer.toString("utf8");
    case "not-a-file":
      throw new SettingsWriteError(`${path} is not a regular file, so dawg does not change it.`);
    case "too-large":
      throw new SettingsWriteError(
        `${path} is too large for a settings file, so dawg does not change it.`,
      );
    case "unreadable":
      throw new SettingsWriteError(
        `Could not read ${path}${read.code === null ? "" : ` (${read.code})`}.`,
      );
  }
}

/**
 * Why `updatePermissionSettings` would refuse to write `file`, as a sentence, or null when it
 * would write it. A missing file can be written: it is created.
 */
export async function settingsWriteProblem(
  file: string,
  options: SettingsWriteOptions = {},
): Promise<string | null> {
  try {
    const path = assertDawgSettingsFile(file);
    const real = await writeTarget(path, options.homeDir);
    const text = await readIfPresent(real, path);
    if (text !== null) parseForEdit(text, path);
    return null;
  } catch (error) {
    if (error instanceof SettingsWriteError) return error.message;
    throw error;
  }
}

/**
 * Changes the permissions of one of dawg's settings files: sets or removes
 * `permissions.defaultMode` and replaces the lists given, in one atomic write through the same
 * per-file queue as `addPermissionRules`. Every other key is kept, in its place; the file and
 * its `.dawg` folder are created when needed (but not just to remove something). Refuses, with
 * a SettingsWriteError sentence, anything under a `.claude` directory or into Claude Code's
 * files (symbolic links included), a project's file that links out of its `.dawg` folder (see
 * `writeTarget`), a file it cannot parse, and empty rules. Rules are kept as given, duplicates
 * dropped; checking their syntax is the caller's job.
 */
export async function updatePermissionSettings(
  options: UpdatePermissionSettingsOptions,
): Promise<UpdatePermissionSettingsResult> {
  const path = assertDawgSettingsFile(options.file);
  const mode = options.defaultMode;
  if (mode !== undefined && mode !== null && !PermissionModeSchema.safeParse(mode).success) {
    throw new SettingsWriteError(`"${String(mode)}" is not a permission mode.`);
  }
  const lists: [PermissionListName, string[]][] = [];
  for (const list of PERMISSION_LISTS) {
    const given = options[list];
    if (given === undefined) continue;
    if (!Array.isArray(given)) throw new SettingsWriteError(`"${list}" must be a list of rules.`);
    const unique: string[] = [];
    for (const rule of given) {
      if (typeof rule !== "string" || rule.trim() === "") {
        throw new SettingsWriteError("Permission rules must be non-empty strings.");
      }
      if (!unique.includes(rule)) unique.push(rule);
    }
    lists.push([list, unique]);
  }
  const real = await writeTarget(path, options.homeDir);
  return enqueue(real, () => rewrite(path, real, (text) => applyUpdate(text, path, mode, lists)));
}

function applyUpdate(
  text: string | null,
  path: string,
  mode: PermissionMode | null | undefined,
  lists: readonly [PermissionListName, string[]][],
): Rewritten<UpdatePermissionSettingsResult> {
  const data = text === null ? {} : parseForEdit(text, path);
  const before = JSON.stringify(data);

  // Built as entries so that every key keeps its place and a key such as `__proto__` stays an
  // ordinary key. `undefined` removes a key.
  const updates = new Map<string, unknown>();
  if (mode !== undefined) updates.set("defaultMode", mode ?? undefined);
  for (const [list, rules] of lists) updates.set(list, rules.length === 0 ? undefined : rules);
  const current = (data.permissions ?? {}) as Record<string, unknown>;
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(current)) {
    entries.push([key, updates.has(key) ? updates.get(key) : value]);
    updates.delete(key);
  }
  for (const [key, value] of updates) entries.push([key, value]);
  const permissions = Object.fromEntries(entries.filter(([, value]) => value !== undefined));
  if (data.permissions !== undefined || Object.keys(permissions).length > 0) {
    data.permissions = permissions;
  }

  // Nothing to do, including removing something from a file that does not exist.
  if (JSON.stringify(data) === before) return { result: { path, changed: false } };
  return { result: { path, changed: true }, data };
}

/**
 * Added (Phase 4, sandbox): changes one of dawg's settings files with `edit`, under the same
 * rules as `updatePermissionSettings` (dawg's files only, never under `.claude` or into Claude
 * Code's files, a project's never through a link out of its `.dawg` folder, never a file it
 * cannot parse) and through the same per-file queue, so the two never lose each other's writes.
 * `edit` changes the parsed object in place; it runs again on the file's new content when
 * another program changed the file meanwhile. Nothing is written when it changes nothing. The
 * file is written back as 2-space JSON: its own layout goes, and so does the precision of a
 * number JSON cannot hold exactly (such as a 20-digit integer).
 */
export async function editDawgSettingsFile(
  file: string,
  edit: (data: Record<string, unknown>) => void,
  options: SettingsWriteOptions = {},
): Promise<UpdatePermissionSettingsResult> {
  const path = assertDawgSettingsFile(file);
  const real = await writeTarget(path, options.homeDir);
  return enqueue(real, () =>
    rewrite<UpdatePermissionSettingsResult>(path, real, (text) => {
      const data = text === null ? {} : parseForEdit(text, path);
      const before = JSON.stringify(data);
      edit(data);
      if (JSON.stringify(data) === before) return { result: { path, changed: false } };
      return { result: { path, changed: true }, data };
    }),
  );
}
