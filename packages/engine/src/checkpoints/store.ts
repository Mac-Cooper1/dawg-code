/**
 * Checkpoints (Phase 4 spec, "Checkpoints and rewind"): the files a session's file tools changed,
 * as they were before each prompt, so a rewind can put them back.
 *
 * A checkpoint opens when a prompt is written (one per turn, named by the turn's id). The first
 * time a file tool is about to change a file within it, the file's content is saved, or the fact
 * that it did not exist, so a rewind can delete a file made since. After every change the engine
 * notes the file's new content (a hash), so a rewind can tell when a file changed outside the
 * file tools since: by the person, another program or a shell command. Shell commands are not
 * tracked, as in Claude Code.
 *
 * On disk, beside the session's other side files:
 *
 *   <session dir>/file-history/checkpoints.jsonl   one record per line, appended in time order
 *   <session dir>/file-history/blobs/<sha-256>     saved contents, stored once however often used
 *
 * Records:
 *
 *   {"type":"checkpoint","key":"<session id>:<turn id>","turnId":"turn-7","time":…,"hidden":false}
 *   {"type":"backup","key":"…","path":"/abs/file","blob":"<sha-256>"|null,"mode":420|null,
 *    "editor":"<sha-256>"|"unknown"}   (`editor` only when an editor held other text, or unread)
 *   {"type":"state","path":"/abs/file","hash":"<sha-256>"|null}
 *
 * A fork copies its parent's file history. Checkpoints of turns the fork did not copy come along
 * `hidden`: never listed, but restoring files to an earlier checkpoint still undoes what they
 * changed, because restoring goes by when changes happened, not by which conversation made them.
 * Only the latest `retention` checkpoints are kept; older ones are dropped with every saved
 * content no other checkpoint uses. Restoring to a checkpoint never needs an older one.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  appendFile,
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { FileAccess } from "../contracts/client-access.ts";
import { utf8Text } from "../tools/files/access.ts";
import {
  type DiskResult,
  type DiskStep,
  PutBackFailed,
  type PutBackOptions,
  putBackAll,
} from "./put-back.ts";

/** Claude Code keeps the 100 most recent checkpoints of a session; so do we. */
export const DEFAULT_CHECKPOINT_RETENTION = 100;

const MANIFEST = "checkpoints.jsonl";
const BLOBS = "blobs";

/** A file's content as a hash, `null` when it does not exist, or "other" (a folder, a device). */
export type Present = string | null | "other";

interface Backup {
  /** The disk's exact bytes, as a hash; null when the file did not exist. */
  blob: string | null;
  /**
   * Review fix (round 8): the text the session's editor held instead, as a hash, when it differed
   * from the disk's text (unsaved changes); "unknown" when the editor's text could not be read.
   * Absent when the editor held the disk's text, or there was none.
   */
  editor?: string;
  /** Permission bits, to write it back with. */
  mode: number | null;
  /**
   * When it was saved, as a running count across the whole history. A subagent started by an
   * earlier turn can save into that turn's checkpoint after later ones did, so restoring goes by
   * this, not by checkpoint order.
   */
  order: number;
}

/** A subagent that changed a file within a checkpoint (`SubagentLabel` in the protocol). */
export interface AgentMark {
  agentId: string;
  sessionId: string;
  agentType: string;
  description: string;
}

interface Entry {
  /** `<session id>:<turn id>`, unique across forks. */
  key: string;
  turnId: string;
  time: number;
  /** A turn this conversation does not have (inherited by a fork). Never listed. */
  hidden: boolean;
  /** Each file's content before this checkpoint first changed it, in the order first changed. */
  backups: Map<string, Backup>;
  /** The subagents started by this checkpoint's turn that changed each file, in order. */
  agents: Map<string, AgentMark[]>;
}

type ManifestRecord =
  | { type: "checkpoint"; key: string; turnId: string; time: number; hidden: boolean }
  | {
      type: "backup";
      key: string;
      path: string;
      blob: string | null;
      mode: number | null;
      editor?: string;
    }
  | { type: "state"; path: string; hash: string | null }
  | { type: "agent"; key: string; path: string; agent: AgentMark };

/** One step of a restore: what it would do to a file. */
export interface PlannedRestore {
  path: string;
  action: "write" | "delete";
  changedOutside: boolean;
  /** The content to write (`write`): the disk's bytes. */
  blob: string | null;
  /** The backup's `editor`, or null. */
  editor: string | null;
  mode: number | null;
}

export interface CheckpointFiles {
  /** Whether this turn's checkpoint is kept. False after retention dropped it, or before checkpoints. */
  tracked: boolean;
  /** Files the turn changed, with whether each was created and which of its subagents did. */
  files: { path: string; change: "created" | "modified"; agents: AgentMark[] }[];
}

export interface RestoreOutcome {
  outcome: "done" | "conflicts";
  conflicts: string[];
  restored: string[];
  deleted: string[];
  skipped: { path: string; reason: string }[];
}

export interface CheckpointStoreOptions {
  /** `<session dir>/file-history`. Created on first write. */
  dir: string;
  sessionId: string;
  /** How many of the latest checkpoints keep their files. */
  retention?: number;
  clock?: () => number;
  /** Told about a failure to save; the store goes on (a file change is never held up by it). */
  onError?: (message: string, error: unknown) => void;
  /** For tests: `ACCESS_READ_MS`. */
  accessReadMs?: number;
  /** For tests: how the helper that makes a restore's changes is run (./put-back.ts). */
  putBack?: PutBackOptions;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Round 8: how long a checkpoint waits on the session's file access (an editor) for one file
 * before it goes on without the editor's text. Review fix: the tools' own limit, since that text
 * may be unsaved work; the turn's signal still stops it at once when the turn is interrupted.
 */
export const ACCESS_READ_MS = 120_000;

/** A backup's `editor` when the editor's text could not be read (it failed, or took too long). */
const UNKNOWN = "unknown";
/** Why a file is skipped when its saved copy no longer has its hash. */
const COPY_CHANGED =
  "its saved copy was changed or replaced since it was saved, so it was left as it is";

/** At most this many symbolic links are followed on the way to one file. */
const MAX_LINK_HOPS = 40;

/**
 * What the session's file access (an editor) holds for a file beyond the disk's bytes: its text
 * when that differs from the disk's text even with line ends and a byte order mark set aside
 * (unsaved changes); null when there is nothing more (no access, a file it leaves to the disk,
 * the same text, or bytes that are not UTF-8 text); "unknown" when it could not be read.
 */
type EditorText = { text: string } | null | typeof UNKNOWN;

/** What is at a path now. */
interface Now {
  /**
   * What the file tools see, as a hash: the editor's text when it holds unsaved changes, else the
   * disk's bytes. Null when nothing is there; "other" for a folder, a device and the like.
   */
  state: Present;
  /** The disk's bytes, following symbolic links as the file tools do; null when not a file. */
  bytes: Buffer | null;
  editor: EditorText;
}

/**
 * Text as an editor may hold the same file (review fix, round 8): without a leading byte order
 * mark, and with LF line ends. An editor that shows a file this way holds no unsaved changes.
 */
function normalized(text: string): string {
  return (text.startsWith("\uFEFF") ? text.slice(1) : text).replace(/\r\n/g, "\n");
}

/**
 * `text` in the form the editor's own `sample` has it: without a byte order mark, or with LF line
 * ends, when the editor's text has none (it would otherwise show them as changes).
 */
function likeEditor(text: string, sample: string): string {
  let out = text;
  if (out.startsWith("\uFEFF") && !sample.startsWith("\uFEFF")) out = out.slice(1);
  if (sample.includes("\n") && !sample.includes("\r\n")) out = out.replace(/\r\n/g, "\n");
  return out;
}

/** Whether `file` is `root` or inside it. */
function within(file: string, root: string): boolean {
  const rel = path.relative(root, file);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Where `file` really is: every symbolic link on the way followed, the file's own included. For a
 * path that does not exist, the nearest folder on the way that does, resolved, then the rest
 * (review fix, round 8: a deleted folder of a project reached through a link, such as /tmp, is
 * still inside it).
 */
async function realLocation(file: string, hops = 0): Promise<string> {
  try {
    return await realpath(file);
  } catch {
    // Missing, or a link to something missing.
  }
  const parent = path.dirname(file);
  if (parent === file) return file;
  const folder = await realLocation(parent, hops);
  if ((await lstat(file).catch(() => null))?.isSymbolicLink() === true) {
    if (hops >= MAX_LINK_HOPS) throw new Error("too many symbolic links lead on from it");
    return realLocation(path.resolve(folder, await readlink(file)), hops + 1);
  }
  return path.join(folder, path.basename(file));
}

/**
 * Where the helper makes a change to `real` (a path with no link in it): the nearest folder on
 * the way that exists, the folders to make under it, and the file's name.
 */
async function placeOf(real: string): Promise<{ base: string; make: string[]; name: string }> {
  let base = path.dirname(real);
  const make: string[] = [];
  for (;;) {
    if ((await lstat(base).catch(() => null))?.isDirectory() === true) break;
    const parent = path.dirname(base);
    if (parent === base) break;
    make.unshift(path.basename(base));
    base = parent;
  }
  return { base, make, name: path.basename(real) };
}

/** A step of a restore, read and decided, waiting for its change on the disk. */
interface Prepared {
  step: PlannedRestore;
  /** The change on the disk, if any. */
  disk:
    | { action: "delete" }
    | { action: "write"; source: string; hash: string; mode: number | null }
    | null;
  /** Text to put into the editor's buffer once the disk is done, if any. */
  toEditor: string | null;
  /** What the file tools will see once it is done. */
  state: string | null;
  /** What they see now, when the editor holds other text. */
  nowState: string | null;
  /** Whether the backup held the editor's unsaved text (`toEditor` is then that text). */
  saved: boolean;
  /** Why the editor's buffer is left as it is, if it is. */
  note?: string;
}

export class CheckpointStore {
  readonly dir: string;
  readonly sessionId: string;
  readonly retention: number;
  readonly #clock: () => number;
  readonly #onError: (message: string, error: unknown) => void;
  /** In time order. */
  #entries: Entry[] = [];
  /** What each file held when the engine last changed or restored it. */
  #states = new Map<string, string | null>();
  /** Writes happen one at a time, in call order. */
  #queue: Promise<unknown> = Promise.resolve();
  /** The next backup's `order`. */
  #order = 0;
  /** Round 8: where the file tools read and write text files, when not on the disk. */
  #access: FileAccess | null = null;
  /** Review fix (round 8): the session's folders, which a restore must not be led out of. */
  #roots: (() => readonly string[]) | null = null;
  readonly #readMs: number;
  readonly #putBack: PutBackOptions;
  /**
   * Review fix (round 8): until when the editor is not asked again, after a read that took the
   * whole `ACCESS_READ_MS`, so files are not each waited on in turn when it stopped answering.
   */
  #quietUntil = 0;

  private constructor(options: CheckpointStoreOptions) {
    this.dir = options.dir;
    this.sessionId = options.sessionId;
    this.retention = Math.max(1, Math.floor(options.retention ?? DEFAULT_CHECKPOINT_RETENTION));
    this.#clock = options.clock ?? Date.now;
    this.#onError = options.onError ?? (() => {});
    this.#readMs = options.accessReadMs ?? ACCESS_READ_MS;
    this.#putBack = options.putBack ?? {};
  }

  /** Opens a session's file history, reading what is on disk (nothing, for a new session). */
  static async open(options: CheckpointStoreOptions): Promise<CheckpointStore> {
    const store = new CheckpointStore(options);
    const records = await readManifest(options.dir);
    store.#load(records);
    return store;
  }

  #load(records: readonly ManifestRecord[]): void {
    const byKey = new Map<string, Entry>();
    for (const record of records) {
      if (record.type === "checkpoint") {
        if (byKey.has(record.key)) continue;
        const entry: Entry = {
          key: record.key,
          turnId: record.turnId,
          time: record.time,
          hidden: record.hidden,
          backups: new Map(),
          agents: new Map(),
        };
        byKey.set(record.key, entry);
        this.#entries.push(entry);
      } else if (record.type === "backup") {
        const entry = byKey.get(record.key);
        if (entry !== undefined && !entry.backups.has(record.path)) {
          const order = this.#order++;
          entry.backups.set(record.path, {
            blob: record.blob,
            mode: record.mode,
            order,
            ...(record.editor === undefined ? {} : { editor: record.editor }),
          });
        }
      } else if (record.type === "agent") {
        const entry = byKey.get(record.key);
        if (entry !== undefined) addAgent(entry, record.path, record.agent);
      } else {
        this.#states.set(record.path, record.hash);
      }
    }
  }

  /**
   * Round 8: the session's file access (an ACP editor's buffers). Files are saved as the access
   * holds them before a change, and put back through it, so a rewind restores what the file
   * tools saw. Null: the disk.
   */
  setFileAccess(access: FileAccess | null): void {
    this.#access = access;
  }

  /**
   * Review fix (round 8): the session's folders (its working directory and added ones). A restore
   * refuses to write through a symbolic link, the file's own or a folder's, that now leads out of
   * them, and says why; without folders, nothing is refused.
   */
  setRoots(roots: (() => readonly string[]) | null): void {
    this.#roots = roots;
  }

  /**
   * The editor's text of `file` beside the disk's `disk` bytes (see `EditorText`), waiting at
   * most `ACCESS_READ_MS`, and not at all once `signal` (the turn's) aborts.
   */
  async #editorText(
    file: string,
    disk: Buffer,
    signal: AbortSignal | undefined,
  ): Promise<EditorText> {
    const access = this.#access;
    if (access === null) return null;
    const diskText = utf8Text(disk);
    if (diskText === null) return null;
    if (signal?.aborted === true || Date.now() < this.#quietUntil) return UNKNOWN;
    const limit = AbortSignal.timeout(this.#readMs);
    const stop = signal === undefined ? limit : AbortSignal.any([signal, limit]);
    const given = new Promise<null>((resolve) => {
      if (stop.aborted) resolve(null);
      stop.addEventListener("abort", () => resolve(null), { once: true });
    });
    const answer = await Promise.race([
      access.readText(file, stop).then(
        (text) => ({ text }),
        () => null,
      ),
      given,
    ]);
    if (answer === null) {
      if (limit.aborted) this.#quietUntil = Date.now() + this.#readMs;
      return UNKNOWN;
    }
    this.#quietUntil = 0;
    if (answer.text === null || normalized(answer.text) === normalized(diskText)) return null;
    return { text: answer.text };
  }

  /**
   * What is at a path now, following symbolic links as the file tools do; with `editor`, the
   * session's file access is asked for its text too (not for a subagent's change: those go to the
   * disk).
   */
  async #present(file: string, editor: boolean, signal?: AbortSignal): Promise<Now> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(file);
    } catch (error) {
      const code = errorCode(error);
      const missing = code === "ENOENT" || code === "ENOTDIR";
      return { state: missing ? null : "other", bytes: null, editor: null };
    }
    if (!info.isFile()) return { state: "other", bytes: null, editor: null };
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch {
      return { state: "other", bytes: null, editor: null };
    }
    const held = editor ? await this.#editorText(file, bytes, signal) : null;
    const seen = held === null || held === UNKNOWN ? bytes : Buffer.from(held.text, "utf8");
    return { state: sha256(seen), bytes, editor: held };
  }

  /** Resolves once every write asked for so far has been made. */
  idle(): Promise<void> {
    return this.#queue.then(
      () => {},
      () => {},
    );
  }

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work, work);
    this.#queue = run.catch(() => {});
    return run;
  }

  /** The checkpoint this conversation has for a turn, if it is kept. */
  #visible(turnId: string): Entry | undefined {
    for (let i = this.#entries.length - 1; i >= 0; i--) {
      const entry = this.#entries[i] as Entry;
      if (!entry.hidden && entry.turnId === turnId) return entry;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------------------------
  // Writing
  // -------------------------------------------------------------------------------------------

  /** Opens the checkpoint for a turn, just after its prompt was written. Never throws. */
  open(turnId: string): Promise<void> {
    return this.#enqueue(async () => {
      if (this.#visible(turnId) !== undefined) return;
      const entry: Entry = {
        key: `${this.sessionId}:${turnId}`,
        turnId,
        time: this.#clock(),
        hidden: false,
        backups: new Map(),
        agents: new Map(),
      };
      this.#entries.push(entry);
      try {
        await this.#append([
          { type: "checkpoint", key: entry.key, turnId, time: entry.time, hidden: false },
        ]);
        if (this.#entries.length > this.retention) await this.#prune();
      } catch (error) {
        this.#onError("The checkpoint for this prompt could not be saved.", error);
      }
    });
  }

  /**
   * Saves the files a call is about to change, each the first time this turn changes it. A
   * turn with no open checkpoint (one that began before checkpoints were kept) gets one now.
   * `agent`: the change is a subagent's, started by that turn; null `turnId` (an agent started
   * outside a turn) goes to the latest checkpoint. Never throws: a failure is reported and the
   * change goes ahead.
   */
  beforeChange(
    turnId: string | null,
    paths: readonly string[],
    agent: AgentMark | null = null,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.#enqueue(async () => {
      if (turnId === null) {
        const latest = this.#entries.findLast((e) => !e.hidden);
        if (latest === undefined) return;
        turnId = latest.turnId;
      }
      let entry = this.#visible(turnId);
      const records: ManifestRecord[] = [];
      if (entry === undefined) {
        entry = {
          key: `${this.sessionId}:${turnId}`,
          turnId,
          time: this.#clock(),
          hidden: false,
          backups: new Map(),
          agents: new Map(),
        };
        this.#entries.push(entry);
        records.push({
          type: "checkpoint",
          key: entry.key,
          turnId,
          time: entry.time,
          hidden: false,
        });
      }
      for (const file of new Set(paths.map((p) => path.resolve(p)))) {
        if (agent !== null && addAgent(entry, file, agent)) {
          records.push({ type: "agent", key: entry.key, path: file, agent });
        }
        if (entry.backups.has(file)) continue;
        try {
          // A subagent changes the disk, never the editor's buffers.
          const now = await this.#present(file, agent === null, signal);
          if (now.state === "other") continue;
          // Review fix (round 8): the disk's exact bytes always; the editor's text as well when
          // it holds other text, or the fact that it could not be read.
          let blob: string | null = null;
          let mode: number | null = null;
          let editor: string | undefined;
          if (now.bytes !== null) {
            blob = sha256(now.bytes);
            await this.#saveBlob(blob, now.bytes);
            mode = (await stat(file)).mode & 0o7777;
            if (now.editor === UNKNOWN) editor = UNKNOWN;
            else if (now.editor !== null) {
              const text = Buffer.from(now.editor.text, "utf8");
              editor = sha256(text);
              await this.#saveBlob(editor, text);
            }
          }
          const held = editor === undefined ? {} : { editor };
          entry.backups.set(file, { blob, mode, order: this.#order++, ...held });
          records.push({ type: "backup", key: entry.key, path: file, blob, mode, ...held });
          // A file never changed by the engine before is taken as it is now.
          if (!this.#states.has(file)) {
            this.#states.set(file, now.state);
            records.push({ type: "state", path: file, hash: now.state });
          }
        } catch (error) {
          this.#onError(`A checkpoint copy of ${file} could not be saved.`, error);
        }
      }
      try {
        await this.#append(records);
      } catch (error) {
        this.#onError("The checkpoint could not be saved.", error);
      }
    });
  }

  /**
   * Notes what the files hold now that a file tool has run on them. Never throws. `options`
   * (round 8): the turn's signal, which stops waiting on the editor; `local` for a subagent's
   * change, which is on the disk.
   */
  afterChange(
    paths: readonly string[],
    options: { signal?: AbortSignal; local?: boolean } = {},
  ): Promise<void> {
    return this.#enqueue(async () => {
      const records: ManifestRecord[] = [];
      for (const file of new Set(paths.map((p) => path.resolve(p)))) {
        const { state } = await this.#present(file, options.local !== true, options.signal);
        if (state === "other") continue;
        if (this.#states.get(file) === state && this.#states.has(file)) continue;
        this.#states.set(file, state);
        records.push({ type: "state", path: file, hash: state });
      }
      try {
        await this.#append(records);
      } catch (error) {
        this.#onError("The checkpoint could not be saved.", error);
      }
    });
  }

  async #append(records: readonly ManifestRecord[]): Promise<void> {
    if (records.length === 0) return;
    await mkdir(this.dir, { recursive: true });
    await appendFile(
      path.join(this.dir, MANIFEST),
      records.map((r) => `${JSON.stringify(r)}\n`).join(""),
      "utf8",
    );
  }

  async #saveBlob(hash: string, bytes: Uint8Array): Promise<void> {
    const dir = path.join(this.dir, BLOBS);
    const file = path.join(dir, hash);
    try {
      await stat(file);
      return;
    } catch {
      // Not saved yet.
    }
    await mkdir(dir, { recursive: true });
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, bytes, { flag: "wx" });
    await rename(temp, file);
  }

  /** Drops the oldest checkpoints past the retention limit, and contents nothing else uses. */
  async #prune(): Promise<void> {
    const drop = this.#entries.length - this.retention;
    if (drop <= 0) return;
    this.#entries = this.#entries.slice(drop);
    await this.#rewrite();
    await this.#collectBlobs();
  }

  /** Writes the manifest afresh from memory, replacing the old one in one rename. */
  async #rewrite(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const lines = manifestOf(this.#entries, this.#states);
    const file = path.join(this.dir, MANIFEST);
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, lines, "utf8");
    await rename(temp, file);
  }

  async #collectBlobs(): Promise<void> {
    const used = new Set<string>();
    for (const entry of this.#entries) {
      for (const backup of entry.backups.values()) {
        if (backup.blob !== null) used.add(backup.blob);
        if (backup.editor !== undefined && backup.editor !== UNKNOWN) used.add(backup.editor);
      }
    }
    const dir = path.join(this.dir, BLOBS);
    const names = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(
      names
        .filter((name) => !used.has(name))
        .map((name) => rm(path.join(dir, name), { force: true }).catch(() => {})),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------------------------

  /** What a turn's checkpoint holds: the files it changed. */
  filesOf(turnId: string): CheckpointFiles {
    const entry = this.#visible(turnId);
    if (entry === undefined) return { tracked: false, files: [] };
    return {
      tracked: true,
      files: [...entry.backups].map(([file, backup]) => ({
        path: file,
        change: backup.blob === null ? "created" : "modified",
        agents: [...(entry.agents.get(file) ?? [])],
      })),
    };
  }

  /**
   * What restoring files to a turn's checkpoint would do: for every file changed from that
   * checkpoint on, in this conversation or a hidden one, the content it had then. Files already
   * as they were are left out. Empty when the checkpoint is not kept.
   */
  async plan(turnId: string, seen: Map<string, Present> = new Map()): Promise<PlannedRestore[]> {
    const entry = this.#visible(turnId);
    if (entry === undefined) return [];
    const from = this.#entries.indexOf(entry);
    // The content before the first change made from this checkpoint on, by time.
    const earliest = new Map<string, Backup>();
    for (const later of this.#entries.slice(from)) {
      for (const [file, backup] of later.backups) {
        const seen = earliest.get(file);
        if (seen === undefined || backup.order < seen.order) earliest.set(file, backup);
      }
    }
    const ordered = [...earliest].sort((a, b) => a[1].order - b[1].order);
    const steps: PlannedRestore[] = [];
    for (const [file, backup] of ordered) {
      let state = seen.get(file);
      if (state === undefined) {
        state = (await this.#present(file, true)).state;
        seen.set(file, state);
      }
      // What the file tools saw then: with an editor, the text it held; else the disk's bytes.
      const editor = backup.editor ?? null;
      const then =
        this.#access !== null && editor !== null && editor !== UNKNOWN ? editor : backup.blob;
      if (state === then) continue;
      const known = this.#states.has(file) ? this.#states.get(file) : state;
      steps.push({
        path: file,
        action: backup.blob === null ? "delete" : "write",
        changedOutside: state === "other" || state !== known,
        blob: backup.blob,
        editor,
        mode: backup.mode,
      });
    }
    return steps;
  }

  /**
   * Puts files back as they were at a turn's checkpoint. With files changed outside the file
   * tools since, and no `overwrite`, changes nothing and reports them.
   *
   * Review fix (round 8): every step is read and decided first, the editor waited on; then each
   * place is checked, for a clear reason when a link leads out; then every change on the disk is
   * made by one helper process that pins each folder before touching it (./put-back.ts); then the
   * editor's buffers. When the helper cannot start or fails, nothing more is written and this
   * rejects with `PutBackFailed`, whose message says so.
   */
  restore(turnId: string, options: { overwrite: boolean }): Promise<RestoreOutcome> {
    return this.#enqueue(async () => {
      const steps = await this.plan(turnId);
      const conflicts = steps.filter((s) => s.changedOutside).map((s) => s.path);
      const outcome: RestoreOutcome = {
        outcome: "done",
        conflicts: [],
        restored: [],
        deleted: [],
        skipped: [],
      };
      if (conflicts.length > 0 && !options.overwrite) {
        return { ...outcome, outcome: "conflicts", conflicts };
      }
      const prepared: (Prepared | string)[] = [];
      for (const step of steps) {
        prepared.push(await this.#prepare(step).catch((error: unknown) => describeError(error)));
      }
      const disk: DiskStep[] = [];
      const made = new Map<number, number>();
      for (const [i, p] of prepared.entries()) {
        if (typeof p === "string" || (p.disk === null && p.toEditor === null)) continue;
        const where = await this.#target(p.step.path).catch((error: unknown) =>
          describeError(error),
        );
        if (typeof where === "string") {
          prepared[i] = where;
          continue;
        }
        if (p.disk === null) continue;
        made.set(i, disk.length);
        disk.push({ ...(await placeOf(where.real)), ...p.disk });
      }
      let results: (DiskResult | undefined)[];
      let failure: PutBackFailed | null = null;
      try {
        results = await putBackAll(disk, this.#putBack);
      } catch (error) {
        if (!(error instanceof PutBackFailed)) throw error;
        failure = error;
        results = error.partial;
      }

      const records: ManifestRecord[] = [];
      let changed = 0;
      for (const [i, p] of prepared.entries()) {
        const step = steps[i] as PlannedRestore;
        if (typeof p === "string") {
          outcome.skipped.push({ path: step.path, reason: p });
          continue;
        }
        const at = made.get(i);
        const result = at === undefined ? undefined : results[at];
        if (at !== undefined && result === undefined) continue;
        if (result !== undefined && "skipped" in result) {
          outcome.skipped.push({ path: step.path, reason: result.skipped });
          continue;
        }
        if (at !== undefined) changed++;
        // After a failure nothing more is written: no buffer either.
        if (failure !== null && at === undefined) continue;
        // Its disk was put back but its buffer was not: the tools see what the editor holds now.
        const done =
          failure === null
            ? await this.#finish(p, at !== undefined)
            : { state: p.toEditor === null ? p.state : p.nowState, note: p.note };
        if (done.note !== undefined) outcome.skipped.push({ path: step.path, reason: done.note });
        else (step.action === "delete" ? outcome.deleted : outcome.restored).push(step.path);
        this.#states.set(step.path, done.state);
        records.push({ type: "state", path: step.path, hash: done.state });
      }
      try {
        await this.#append(records);
      } catch (error) {
        this.#onError("The checkpoint could not be updated after the restore.", error);
      }
      if (failure !== null) {
        const were = (n: number) => `${n} of the files ${n === 1 ? "was" : "were"} put back`;
        const count = failure.uncertain
          ? changed === 0
            ? "It may have put back one file before it did."
            : `At least ${were(changed)} before it did.`
          : changed === 0
            ? "No file was changed."
            : `${were(changed)} before it did.`;
        const left =
          failure.leftIn === null
            ? ""
            : ` A temporary file of dawg's may be left in ${failure.leftIn}.`;
        throw new PutBackFailed(`${failure.message} ${count}${left}`, failure.partial, failure);
      }
      return outcome;
    });
  }

  /**
   * Where a change to `file` lands, every link followed, or why it may not be made: a symbolic
   * link, the file's own or a folder's, now leads it out of the session's folders. A file outside
   * them that no link leads to was changed with the person's leave, and is put back as before.
   */
  async #target(file: string): Promise<{ real: string } | string> {
    const real = await realLocation(file);
    const roots = this.#roots?.() ?? [];
    if (roots.length === 0) return { real };
    const resolved = path.resolve(file);
    const realRoots = await Promise.all(roots.map((root) => realLocation(path.resolve(root))));
    // Inside the folders by name, any link on the way counts; outside them, only the file's own
    // (the system's own links, such as /tmp, are not the session's doing).
    const named =
      roots.some((root) => within(resolved, path.resolve(root))) ||
      realRoots.some((root) => within(resolved, root));
    const linked = (await lstat(file).catch(() => null))?.isSymbolicLink() === true;
    if (!named && !linked) return { real };
    if (realRoots.some((root) => within(real, root))) return { real };
    return `it now leads out of the session's folders through a symbolic link (to ${real}), so it was left as it is`;
  }

  /**
   * Reads and decides one step: what goes to the disk and into the editor. A string says why it
   * is skipped. The disk gets the bytes it had; the editor gets text only where it held unsaved
   * changes, then or now, and never when its text from then could not be read (unsaved work is
   * never silently replaced).
   */
  async #prepare(step: PlannedRestore): Promise<Prepared | string> {
    const info = await lstat(step.path).catch(() => null);
    if (info?.isDirectory()) return "it is a folder now";
    const base = { step, toEditor: null, nowState: null, saved: false };
    if (step.action === "delete") {
      if (info === null) return { ...base, disk: null, state: null };
      if (!info.isFile()) return "it is not a regular file now";
      return { ...base, disk: { action: "delete" }, state: null };
    }
    if (info !== null && !info.isFile() && !info.isSymbolicLink()) {
      return "it is not a regular file now";
    }
    const blob = step.blob as string;
    const source = path.join(this.dir, BLOBS, blob);
    const access = this.#access;
    let bytes: Buffer;
    let saved: string | null = null;
    try {
      bytes = await readFile(source);
      // Review fix (round 8): a copy is used only when it has the hash it is named by (it could
      // have been replaced, or a link put in its place, since it was saved).
      if (sha256(bytes) !== blob) return COPY_CHANGED;
      if (access !== null && step.editor !== null && step.editor !== UNKNOWN) {
        const text = await readFile(path.join(this.dir, BLOBS, step.editor));
        if (sha256(text) !== step.editor) return COPY_CHANGED;
        saved = utf8Text(text);
      }
    } catch {
      return "its saved copy is gone";
    }
    const disk = await readFile(step.path).catch(() => null);
    const now = disk === null ? null : await this.#editorText(step.path, disk, undefined);
    const nowState = now !== null && now !== UNKNOWN ? sha256(Buffer.from(now.text, "utf8")) : blob;

    // What goes into the editor's buffer, if anything.
    let toEditor: string | null = null;
    let note: string | undefined;
    let state: string | null = blob;
    if (access !== null) {
      const text = utf8Text(bytes);
      if (now === UNKNOWN) {
        if (saved !== null) {
          note =
            "the editor did not give its text of it, so the unsaved changes it held then were not put back into its buffer";
        }
      } else if (step.editor === UNKNOWN) {
        if (now !== null) {
          note =
            "the editor holds unsaved changes to it, and its text from then could not be read, so its buffer was left as it is";
          state = nowState;
        }
      } else if (saved !== null) {
        state = step.editor;
        if (now === null || normalized(now.text) !== normalized(saved)) toEditor = saved;
      } else if (now !== null) {
        if (text === null) {
          note =
            "the editor holds unsaved changes to it, and its saved copy is not text the editor can take, so its buffer was left as it is";
          state = nowState;
        } else if (normalized(now.text) !== normalized(text)) {
          toEditor = likeEditor(text, now.text);
        }
      }
    }
    const toDisk = disk === null || !disk.equals(bytes);
    return {
      step,
      disk: toDisk ? { action: "write", source, hash: blob, mode: step.mode } : null,
      toEditor,
      state,
      nowState,
      saved: saved !== null,
      ...(note === undefined ? {} : { note }),
    };
  }

  /** Puts a step's text into the editor, once the disk is done (`wrote`: it was changed). */
  async #finish(p: Prepared, wrote: boolean): Promise<{ state: string | null; note?: string }> {
    let { state, note } = p;
    const access = this.#access;
    if (p.toEditor !== null && access !== null) {
      try {
        if (!(await access.writeText(p.step.path, p.toEditor))) {
          // It leaves the file to the disk now: the disk is what the tools see.
          state = p.step.blob;
          if (p.saved) note = "the editor did not take back the unsaved changes it held then";
        }
      } catch (error) {
        note = `the editor did not take its text back (${describeError(error)})`;
        state = p.nowState;
      }
    }
    if (note === undefined) return { state };
    return { state, note: wrote ? `${note}; its saved copy was put back on the disk` : note };
  }

  /** Every checkpoint kept, in time order, for tests and forks. */
  entries(): readonly { key: string; turnId: string; hidden: boolean; files: string[] }[] {
    return this.#entries.map((e) => ({
      key: e.key,
      turnId: e.turnId,
      hidden: e.hidden,
      files: [...e.backups.keys()],
    }));
  }

  /**
   * Copies a session's file history to a fork of it. `copied(turnId)` says whether the fork has
   * that turn; the others come along hidden. Saved contents are hard-linked where possible.
   */
  static async copy(
    fromDir: string,
    toDir: string,
    copied: (turnId: string) => boolean,
  ): Promise<void> {
    const records = await readManifest(fromDir);
    if (records.length === 0) return;
    const out = records.map((record) =>
      record.type === "checkpoint"
        ? { ...record, hidden: record.hidden || !copied(record.turnId) }
        : record,
    );
    await mkdir(path.join(toDir, BLOBS), { recursive: true });
    const blobs = await readdir(path.join(fromDir, BLOBS)).catch(() => [] as string[]);
    for (const name of blobs) {
      if (name.endsWith(".tmp")) continue;
      const source = path.join(fromDir, BLOBS, name);
      const target = path.join(toDir, BLOBS, name);
      try {
        await link(source, target);
      } catch (error) {
        if (errorCode(error) === "EEXIST") continue;
        await copyFile(source, target).catch(() => {});
      }
    }
    await writeFile(
      path.join(toDir, MANIFEST),
      out.map((r) => `${JSON.stringify(r)}\n`).join(""),
      "utf8",
    );
  }
}

/**
 * The manifest from memory: every checkpoint, then every backup in the order it was saved (which
 * reading back relies on), then the subagent marks and the files' last known contents.
 */
function manifestOf(entries: readonly Entry[], states: ReadonlyMap<string, string | null>): string {
  const lines: string[] = [];
  const backups: { order: number; line: string }[] = [];
  const agents: string[] = [];
  for (const entry of entries) {
    lines.push(
      JSON.stringify({
        type: "checkpoint",
        key: entry.key,
        turnId: entry.turnId,
        time: entry.time,
        hidden: entry.hidden,
      } satisfies ManifestRecord),
    );
    for (const [file, backup] of entry.backups) {
      const line = JSON.stringify({
        type: "backup",
        key: entry.key,
        path: file,
        blob: backup.blob,
        mode: backup.mode,
        ...(backup.editor === undefined ? {} : { editor: backup.editor }),
      } satisfies ManifestRecord);
      backups.push({ order: backup.order, line });
    }
    for (const [file, marks] of entry.agents) {
      for (const agent of marks) {
        agents.push(
          JSON.stringify({
            type: "agent",
            key: entry.key,
            path: file,
            agent,
          } satisfies ManifestRecord),
        );
      }
    }
  }
  backups.sort((a, b) => a.order - b.order);
  lines.push(...backups.map((b) => b.line), ...agents);
  for (const [file, hash] of states) {
    lines.push(JSON.stringify({ type: "state", path: file, hash } satisfies ManifestRecord));
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** Notes that an agent changed a file in a checkpoint; false when it was noted already. */
function addAgent(entry: Entry, file: string, agent: AgentMark): boolean {
  const marks = entry.agents.get(file) ?? [];
  if (marks.some((m) => m.agentId === agent.agentId)) return false;
  entry.agents.set(file, [...marks, agent]);
  return true;
}

/** The manifest's records; a torn or unknown line (a crash mid-append) is skipped. */
async function readManifest(dir: string): Promise<ManifestRecord[]> {
  let text: string;
  try {
    text = await readFile(path.join(dir, MANIFEST), "utf8");
  } catch {
    return [];
  }
  const out: ManifestRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const record = parseRecord(JSON.parse(line));
      if (record !== null) out.push(record);
    } catch {
      // A torn last line.
    }
  }
  return out;
}

function parseRecord(value: unknown): ManifestRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  const hashOrNull = (v: unknown) =>
    v === null || (typeof v === "string" && /^[0-9a-f]{64}$/.test(v));
  if (r.type === "checkpoint") {
    if (typeof r.key !== "string" || typeof r.turnId !== "string") return null;
    return {
      type: "checkpoint",
      key: r.key,
      turnId: r.turnId,
      time: typeof r.time === "number" ? r.time : 0,
      hidden: r.hidden === true,
    };
  }
  if (r.type === "backup") {
    if (typeof r.key !== "string" || typeof r.path !== "string" || !hashOrNull(r.blob)) return null;
    // Review fix (round 8): the editor's other text, or that it could not be read.
    const editor =
      r.blob !== null && (r.editor === UNKNOWN || (hashOrNull(r.editor) && r.editor !== null))
        ? (r.editor as string)
        : undefined;
    return {
      type: "backup",
      key: r.key,
      path: r.path,
      blob: r.blob as string | null,
      mode: typeof r.mode === "number" ? r.mode : null,
      ...(editor === undefined ? {} : { editor }),
    };
  }
  if (r.type === "agent") {
    const a = r.agent as Record<string, unknown> | null;
    if (
      typeof r.key !== "string" ||
      typeof r.path !== "string" ||
      typeof a !== "object" ||
      a === null
    ) {
      return null;
    }
    if (typeof a.agentId !== "string" || typeof a.agentType !== "string") return null;
    return {
      type: "agent",
      key: r.key,
      path: r.path,
      agent: {
        agentId: a.agentId,
        sessionId: typeof a.sessionId === "string" ? a.sessionId : "",
        agentType: a.agentType,
        description: typeof a.description === "string" ? a.description : "",
      },
    };
  }
  if (r.type === "state") {
    if (typeof r.path !== "string" || !hashOrNull(r.hash)) return null;
    return { type: "state", path: r.path, hash: r.hash as string | null };
  }
  return null;
}

function describeError(error: unknown): string {
  const code = errorCode(error);
  if (code === "EACCES" || code === "EPERM") return "permission was refused";
  return error instanceof Error ? error.message : String(error);
}
