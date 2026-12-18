/**
 * Where durable tasks are kept (round 8): dawg's own data folder, never the repository.
 *
 *   <storeRoot>/scheduled-tasks/<sha-256 of the folder, 32 hex digits>.json
 *   {
 *     "version": 1,
 *     "folder": "/abs/folder",
 *     "tasks": [{ "id", "cron", "prompt", "recurring", "createdAt", "sessionId", "slot",
 *                 "nextFireAt", "lastFiredAt", "fireCount", "expiresAt", "humanSchedule",
 *                 "mode"?, "folderId"? }]
 *   }
 *
 * Review (round 8): the folder is its real path (links followed, its name's case as on disk), so
 * a link or another spelling of it finds the same file. `folderId` is the folder's device and
 * inode when the task was made: a folder replaced by another at the same path does not run what
 * the old one scheduled (./durable.ts). `mode` is the permission mode of the session that made it.
 *
 * Claude Code keeps durable tasks in the project's `.claude/scheduled_tasks.json`. dawg never
 * writes there, and never runs such a file (or a `.dawg/` one) on its own: a cloned repository
 * could otherwise plant a prompt that runs by itself. Its tasks are keyed by the folder a session
 * works in, as the docs key Claude Code's ("create it again in that folder").
 *
 * Phase 6, milestone 15: the same code keeps a dawg's jobs, in `<data root>/dawgs/<id>/jobs.json`
 * (`DurablePlace`, ../dawgs/jobs.ts): the file is keyed by the dawg's id, never a path, so moving
 * the data root moves them too; every task in it has its `job` (a name, and whether it is paused),
 * and a recurring one has no 30-day limit (`expiresAt` null). A folder's file holding a job, or a
 * dawg's holding a task with none, is broken.
 *
 * Milestone 18: a dawg's file may hold `triggers` beside its `tasks`: jobs that start on an event
 * (./durable-trigger.ts). One without any is written byte for byte as before; the two lists share the
 * cap and no id, and a folder's file that holds the list is broken.
 *
 * Read defensively: a file that is not a regular file (a link included), is larger than
 * `MAX_STORE_FILE_BYTES`, is not JSON, has a field it should not have or lacks one, names another
 * folder, holds more than `MAX_DURABLE_PER_FOLDER` tasks, or holds a task whose cron does not
 * parse is reported as broken and none of it is trusted. Written atomically (a temporary file in
 * the same folder, then one rename), one writer at a time across processes (a lock file beside
 * it, as sessions have), mode 0600.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type PermissionMode, PermissionModeSchema } from "@dawg/protocol";
import { z } from "zod";
import { SessionStoreError } from "../session/errors.ts";
import { acquireLock, type LockHandle } from "../session/lock.ts";
import { parseCron } from "./cron.ts";
import { type TriggerRecord, TriggerRecordSchema } from "./durable-trigger.ts";
import { MAX_PROMPT_CHARS, MAX_SCHEDULED_TASKS } from "./scheduler.ts";

/** The folder under the data root that holds the files. */
export const DURABLE_DIR = "scheduled-tasks";
/** A folder holds at most as many durable tasks as a session holds tasks (50). */
export const MAX_DURABLE_PER_FOLDER = MAX_SCHEDULED_TASKS;
/** And all folders together at most this many. */
export const MAX_DURABLE_TASKS = 200;
/** A file larger than this is not read (50 tasks of 20,000 characters fit, escaped). */
export const MAX_STORE_FILE_BYTES = 8 * 1024 * 1024;
/** The most files counted for the cap across folders; more is a broken folder, not a reason to read on. */
const MAX_STORE_FILES = 1000;
/** How long a write waits for another process's lock before giving up. */
const LOCK_WAIT_MS = 3000;

/** One durable task as stored. */
export interface DurableRecord {
  id: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  /** The session that made it; null when it is not known. */
  sessionId: string | null;
  /** The run it is planned for, before jitter (null for an every-five-minutes task). */
  slot: number | null;
  nextFireAt: number;
  lastFiredAt: number | null;
  fireCount: number;
  /** A recurring task's 30-day limit; null for a one-shot task. */
  expiresAt: number | null;
  humanSchedule: string;
  /**
   * Review (round 8): the permission mode of the session that made it. It runs only in a session
   * in that mode or a stricter one (./durable.ts, `modeAllows`). Absent: "default".
   */
  mode?: PermissionMode;
  /** Review (round 8): the folder's device and inode when it was made ("dev:ino"). */
  folderId?: string;
  /** Phase 6, milestone 15: set for a dawg's job, and only there (../dawgs/jobs.ts). */
  job?: JobFields;
}

/** Phase 6, milestone 15: what a dawg's job keeps beside a durable task's fields. */
export interface JobFields {
  /** Its name, as the person approved it: notifications and the Jobs view use it. */
  name: string;
  /** Paused by the person: it does not fire. */
  paused: boolean;
  /** Its last run (from its schedule or "Run now"), by the id it has in the inbox and activity. */
  lastRunId: string | null;
  /** Its last run stood for this many times it was due and missed, when two or more. */
  caughtUp: { missed: number; at: number } | null;
}

/**
 * Phase 6, milestone 15: where a store keeps its files, when not in `scheduled-tasks/` by folder:
 * a dawg's jobs, in its own folder, keyed by its id.
 */
export interface DurablePlace {
  /** The file a key's tasks are kept in. Its folder must be there already: none is made. */
  file(key: string): string;
  /** What the file names as its own (`folder`): never a path that moves with the data root. */
  owner(key: string): string;
}

const time = z.number().int().nonnegative().max(8.64e15);

const RecordSchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{8}$/),
  cron: z.string().min(1).max(200),
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
  recurring: z.boolean(),
  createdAt: time,
  sessionId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
    .nullable(),
  slot: time.nullable(),
  nextFireAt: time,
  lastFiredAt: time.nullable(),
  fireCount: z.number().int().nonnegative().max(1e9),
  expiresAt: time.nullable(),
  humanSchedule: z.string().max(200),
  mode: PermissionModeSchema.optional(),
  folderId: z
    .string()
    .regex(/^\d{1,40}:\d{1,40}$/)
    .optional(),
  // Phase 6, milestone 15: a dawg's job.
  job: z
    .strictObject({
      name: z.string().min(1).max(1024),
      paused: z.boolean(),
      lastRunId: z
        .string()
        .regex(/^r-[0-9a-z]{12}$/)
        .nullable(),
      caughtUp: z.strictObject({ missed: z.number().int().min(2).max(1e6), at: time }).nullable(),
    })
    .optional(),
});

const FileSchema = z.strictObject({
  version: z.literal(1),
  folder: z.string().min(1).max(4096),
  tasks: z.array(RecordSchema).max(MAX_DURABLE_PER_FOLDER),
  // Phase 6, milestone 18: a dawg's jobs that start on an event.
  triggers: z.array(TriggerRecordSchema).max(MAX_DURABLE_PER_FOLDER).optional(),
});

export type DurableRead =
  | { kind: "missing" }
  /** Milestone 18: a dawg's `triggers`, when its file has any. */
  | { kind: "ok"; tasks: DurableRecord[]; triggers?: TriggerRecord[] }
  /** Never trusted: `reason` says why, for the person. */
  | { kind: "broken"; reason: string };

/** What a change of a file gives back: the tasks to keep (null: as they are), and the triggers. */
interface Changed<T> {
  tasks: DurableRecord[] | null;
  triggers?: TriggerRecord[];
  result: T;
}

export class DurableStoreError extends Error {
  override name = "DurableStoreError";
}

/**
 * The folder a durable task belongs to, as the store keys it: its real path (review, round 8),
 * so a link to it, or its name in another case on a case-insensitive disk, is the same folder.
 * A folder that cannot be resolved (gone) keeps its absolute path.
 */
export function durableFolder(cwd: string): string {
  const absolute = path.resolve(cwd);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

/** The folder's device and inode ("dev:ino"), or null when it cannot be read. */
export async function folderIdentity(folder: string): Promise<string | null> {
  try {
    const info = await stat(folder, { bigint: true });
    return info.isDirectory() ? `${info.dev}:${info.ino}` : null;
  } catch {
    return null;
  }
}

export class DurableTaskStore {
  /** `<storeRoot>/scheduled-tasks`. */
  readonly dir: string;
  /** Phase 6, milestone 15: a dawg's jobs, kept elsewhere; null for folders' durable tasks. */
  readonly #place: DurablePlace | null;

  constructor(storeRoot: string, place?: DurablePlace) {
    this.dir = path.join(storeRoot, DURABLE_DIR);
    this.#place = place ?? null;
  }

  /** The file a folder's tasks are kept in (milestone 15: or a dawg's jobs, by its id). */
  fileFor(folder: string): string {
    if (this.#place !== null) return this.#place.file(folder);
    const key = createHash("sha256").update(durableFolder(folder), "utf8").digest("hex");
    return path.join(this.dir, `${key.slice(0, 32)}.json`);
  }

  /** What the file of a folder (or a dawg) names as its own. */
  #owner(folder: string): string {
    return this.#place?.owner(folder) ?? durableFolder(folder);
  }

  /** What changes when the file does, without reading it: null when there is none. */
  async stamp(folder: string): Promise<string | null> {
    try {
      const info = await lstat(this.fileFor(folder));
      return `${info.ino}:${info.size}:${info.mtimeMs}:${info.isFile() ? "f" : "x"}`;
    } catch {
      return null;
    }
  }

  /** Reads a folder's tasks. Never throws. */
  async read(folder: string): Promise<DurableRead> {
    return readFile(this.fileFor(folder), this.#owner(folder), this.#place !== null);
  }

  /**
   * Changes a folder's tasks under the lock: `change` gets what the file holds now (null when it
   * is broken, with the reason) and returns the tasks to keep, or null to leave the file as it is.
   * A broken file is moved aside (`<name>.broken.json`) before new tasks replace it, never read.
   * Milestone 15 (review): never over one moved aside before (`<name>.broken-2.json`, and so on);
   * and `change` may be async, its work held under the same lock (a job's run left in its inbox
   * before the job is claimed).
   * Milestone 18: `change` gets a dawg's triggers too, and may give those to keep; not given, they
   * stay as they are.
   */
  async update<T>(
    folder: string,
    change: (
      tasks: DurableRecord[] | null,
      broken: string | null,
      triggers: TriggerRecord[],
    ) => Changed<T> | Promise<Changed<T>>,
  ): Promise<T> {
    const file = this.fileFor(folder);
    const jobs = this.#place !== null;
    // Milestone 15: a dawg's folder is never made here: one deleted stays deleted.
    if (!jobs) await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const lock = await lockWithin(`${file}.lock`);
    try {
      const read = await readFile(file, this.#owner(folder), jobs);
      const current = read.kind === "ok" ? read.tasks : read.kind === "missing" ? [] : null;
      const triggers = read.kind === "ok" ? (read.triggers ?? []) : [];
      const changed = await change(current, read.kind === "broken" ? read.reason : null, triggers);
      const { tasks, result } = changed;
      if (tasks !== null || changed.triggers !== undefined) {
        if (read.kind === "broken") await setAside(file);
        await writeTasks(
          file,
          this.#owner(folder),
          tasks ?? current ?? [],
          changed.triggers ?? triggers,
        );
      }
      return result;
    } finally {
      await lock.release();
    }
  }

  /**
   * How many durable tasks every folder but `except` holds, for the cap across folders. Broken
   * files count as none (nothing in them runs). Bounded: at most `MAX_STORE_FILES` files.
   */
  async countOthers(except: string): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return 0;
    }
    const own = path.basename(this.fileFor(except));
    const files = names.filter((n) => /^[0-9a-f]{32}\.json$/.test(n) && n !== own);
    if (files.length > MAX_STORE_FILES) return Number.POSITIVE_INFINITY;
    let count = 0;
    for (const name of files) {
      const read = await readFile(path.join(this.dir, name), null, false);
      if (read.kind === "ok") count += read.tasks.length;
    }
    return count;
  }
}

/** The most files a store moves aside, one beside the other, before it refuses to write. */
const MAX_SET_ASIDE = 20;

/**
 * Milestone 15 (review): moves a broken file aside under a name no earlier one has, so none is
 * written over. When every name is taken, or the move fails, nothing is written.
 */
async function setAside(file: string): Promise<void> {
  for (let n = 1; n <= MAX_SET_ASIDE; n += 1) {
    const aside = file.replace(/\.json$/, n === 1 ? ".broken.json" : `.broken-${n}.json`);
    const taken = await lstat(aside).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    );
    if (taken) continue;
    try {
      await rename(file, aside);
      return;
    } catch {
      break;
    }
  }
  throw new DurableStoreError(
    `The broken file ${path.basename(file)} could not be moved aside, so nothing was written over it.`,
  );
}

async function lockWithin(file: string): Promise<LockHandle> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      return await acquireLock(file, "dawg's store of durable tasks");
    } catch (error) {
      if (!(error instanceof SessionStoreError) || error.code !== "locked") throw error;
      if (Date.now() > deadline) {
        throw new DurableStoreError(
          "dawg's store of durable tasks is busy in another process; try again.",
        );
      }
      await delay(10 + Math.random() * 30);
    }
  }
}

/**
 * Reads one store file defensively (see the file's comment). `folder` is the folder it must
 * belong to; null accepts any (counting across folders). `jobs`: a dawg's jobs (milestone 15).
 */
async function readFile(file: string, folder: string | null, jobs: boolean): Promise<DurableRead> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  // Milestone 15: in the Dawgs tab the app is "dawg-code", so "dawg" is never unclear.
  const app = jobs ? "dawg-code" : "dawg";
  try {
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (info === null) return { kind: "missing" };
    if (!info.isFile()) return broken(file, jobs, "it is not a regular file");
    if (info.size > MAX_STORE_FILE_BYTES)
      return broken(file, jobs, `it is larger than ${app} ever writes`);
    // No links followed, and a file that would block (a FIFO swapped in) is not waited on.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > MAX_STORE_FILE_BYTES) {
      return broken(file, jobs, `it is not a regular file of the size ${app} writes`);
    }
    const buffer = Buffer.alloc(Math.min(opened.size, MAX_STORE_FILE_BYTES) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_STORE_FILE_BYTES)
      return broken(file, jobs, `it is larger than ${app} ever writes`);
    let data: unknown;
    try {
      data = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    } catch {
      return broken(file, jobs, "it is not valid JSON");
    }
    const parsed = FileSchema.safeParse(data);
    if (!parsed.success) return broken(file, jobs, `it does not hold what ${app} writes there`);
    if (folder !== null && parsed.data.folder !== folder) {
      return broken(file, jobs, jobs ? "it names another dawg" : "it names another folder");
    }
    const ids = new Set<string>();
    for (const task of parsed.data.tasks) {
      if (ids.has(task.id)) return broken(file, jobs, "two of its tasks share an id");
      ids.add(task.id);
      try {
        parseCron(task.cron);
      } catch {
        return broken(file, jobs, `the task ${task.id} has a schedule ${app} cannot read`);
      }
      // Milestone 15: a dawg's jobs have no 30-day limit, and each is a job.
      if (jobs ? task.expiresAt !== null : task.recurring !== (task.expiresAt !== null)) {
        return broken(file, jobs, `the task ${task.id} has a limit that does not match its kind`);
      }
      if ((task.job !== undefined) !== jobs) {
        return broken(file, jobs, `the task ${task.id} is not of the kind this file keeps`);
      }
    }
    // Milestone 18: a dawg's triggers, under the same cap, and no id twice.
    const triggers = parsed.data.triggers ?? [];
    if (triggers.length > 0 && !jobs) {
      return broken(file, jobs, "it holds what this file does not keep");
    }
    if (parsed.data.tasks.length + triggers.length > MAX_DURABLE_PER_FOLDER) {
      return broken(file, jobs, "it holds more than one dawg may have");
    }
    for (const { id } of triggers) {
      if (ids.has(id)) return broken(file, jobs, "two of its jobs share an id");
      ids.add(id);
    }
    return {
      kind: "ok",
      tasks: parsed.data.tasks.map((t) => ({ ...t })),
      ...(triggers.length === 0 ? {} : { triggers }),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") return broken(file, jobs, "it is a link");
    return broken(file, jobs, `it could not be read (${code ?? "unknown error"})`);
  } finally {
    await handle?.close().catch(() => {});
  }
}

function broken(file: string, jobs: boolean, why: string): DurableRead {
  return {
    kind: "broken",
    reason: jobs
      ? `dawg-code's file of this dawg's jobs (${file}) is not used: ${why}.`
      : `dawg's store of durable tasks for this folder (${file}) is not used: ${why}.`,
  };
}

/** Writes the tasks atomically, or removes the file when there are none. */
async function writeTasks(
  file: string,
  folder: string,
  tasks: DurableRecord[],
  triggers: TriggerRecord[],
): Promise<void> {
  if (tasks.length === 0 && triggers.length === 0) {
    await unlink(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    return;
  }
  const kept = { version: 1, folder, tasks, ...(triggers.length === 0 ? {} : { triggers }) };
  const body = `${JSON.stringify(kept, null, 2)}\n`;
  const bytes = Buffer.from(body, "utf8");
  if (bytes.length > MAX_STORE_FILE_BYTES) {
    throw new DurableStoreError("The durable tasks for this folder would not fit in dawg's store.");
  }
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomBytes(6).toString("hex")}.dawg-tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temp, "wx", 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    // The rename replaces whatever is at the name (a link included) without following it.
    await rename(temp, file);
  } catch (error) {
    await handle?.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
