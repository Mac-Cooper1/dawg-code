/**
 * Added (Phase 4, round 5): the files FileChanged hooks watch (code.claude.com/docs/en/hooks,
 * "FileChanged" and the `watchPaths` output).
 *
 * Two lists are watched: the file names FileChanged matchers give (`.envrc|.env`, literal names
 * in the session's working folder, always watched), and the absolute paths the last SessionStart,
 * CwdChanged or FileChanged hook returned as `watchPaths` (each return replaces that list; an
 * empty one clears it). Nothing is watched until one of them names a file.
 *
 * Each file is followed through its folder (`fs.watch` on the folder alone, never recursive), so
 * a file that is created, replaced by an editor's save, or deleted is seen too; events for other
 * names in the folder are dropped at once. Changes to one file within the debounce time make one
 * event: `add` when it appeared, `unlink` when it went, `change` otherwise. No new dependency:
 * Node's own watcher, with the watch function injectable for tests.
 *
 * Round 5 (review): a file whose folder does not exist yet is watched from the nearest folder
 * above it that does (still never recursive, at most MISSING_FOLDER_DEPTH folders up). Each folder
 * that appears on the way moves the watch down one step, until the file's own folder is watched;
 * a file already in it by then counts as added.
 */
import { type FSWatcher, watch as fsWatch, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

/**
 * Starts watching one folder; the listener gets the changed entry's name (null when unknown).
 * Phase 6, milestone 18: `onFailed` is called when it cannot be watched, or no longer is.
 */
export type WatchFolder = (
  folder: string,
  listener: (name: string | null) => void,
  onFailed?: () => void,
) => { close(): void };

export type FileChangeEvent = "change" | "add" | "unlink";

/** Quiet time before a burst of changes to one file counts as one. */
export const FILE_CHANGE_DEBOUNCE_MS = 200;

/** How many missing folders a watched file's folder may sit below the nearest one that exists. */
export const MISSING_FOLDER_DEPTH = 8;

function isDirectory(folder: string): boolean {
  try {
    return statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

/**
 * Where a file's folder is watched from: the folder itself when it exists, else the nearest one
 * above it that does, within MISSING_FOLDER_DEPTH. Null when none is near enough.
 */
function watchPoint(folder: string): string | null {
  let at = folder;
  for (let depth = 0; depth <= MISSING_FOLDER_DEPTH; depth += 1) {
    if (isDirectory(at)) return at;
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
  return null;
}

/** Node's watcher on one folder. A folder that cannot be watched (gone) is not watched. */
export const watchFolder: WatchFolder = (folder, listener) => watched(folder, listener, false);

/**
 * Phase 6, milestone 18: the same on a folder and everything under it, for a dawg's trigger
 * (../dawgs/trigger-folder.ts). Names are paths from `folder`. On a Mac it is one stream of the
 * system's (FSEvents) however many files there are.
 */
export const watchTree: WatchFolder = (folder, listener, onFailed) =>
  watched(folder, listener, true, onFailed);

function watched(
  folder: string,
  listener: (name: string | null) => void,
  recursive: boolean,
  onFailed?: () => void,
): { close(): void } {
  let watcher: FSWatcher;
  try {
    watcher = fsWatch(folder, { persistent: false, recursive }, (_type, name) => {
      listener(name === null ? null : String(name));
    });
  } catch {
    onFailed?.();
    return { close: () => {} };
  }
  // A folder that goes away ends its watcher with an error; nothing more will come from it.
  watcher.on("error", () => onFailed?.());
  return { close: () => watcher.close() };
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

export interface FileWatcherOptions {
  /** A watched file changed (after the debounce). */
  onChange: (filePath: string, event: FileChangeEvent) => void;
  watch?: WatchFolder;
  debounceMs?: number;
}

export class FileWatcher {
  readonly #o: FileWatcherOptions;
  #fixed: string[] = [];
  #dynamic: string[] = [];
  /** The folders watched, by path. */
  readonly #folders = new Map<string, { close(): void }>();
  /** Round 5 (review): each watched folder, with the files' folders seen through it. */
  #points = new Map<string, Set<string>>();
  /** Whether each watched file existed when last looked at. */
  readonly #existed = new Map<string, boolean>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(options: FileWatcherOptions) {
    this.#o = options;
  }

  /** The files the matchers name (absolute), always watched. */
  setFixed(paths: readonly string[]): void {
    this.#fixed = [...paths];
    this.#sync();
  }

  /** The files the latest `watchPaths` named (absolute); replaces the earlier list. */
  setDynamic(paths: readonly string[]): void {
    this.#dynamic = [...paths];
    this.#sync();
  }

  /** Every file watched now, in order, each once. */
  get files(): string[] {
    return [...new Set([...this.#fixed, ...this.#dynamic].map((p) => path.resolve(p)))];
  }

  /** Stops watching. Later changes to the lists do nothing. */
  close(): void {
    this.#closed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const folder of this.#folders.values()) folder.close();
    this.#folders.clear();
  }

  #sync(): void {
    if (this.#closed) return;
    const files = this.files;
    const before = this.#points;
    const points = new Map<string, Set<string>>();
    for (const folder of new Set(files.map((file) => path.dirname(file)))) {
      const point = watchPoint(folder);
      if (point === null) continue;
      const through = points.get(point) ?? new Set<string>();
      through.add(folder);
      points.set(point, through);
    }
    this.#points = points;
    for (const [folder, watcher] of this.#folders) {
      if (points.has(folder)) continue;
      watcher.close();
      this.#folders.delete(folder);
    }
    for (const file of [...this.#existed.keys()]) {
      if (!files.includes(file)) this.#existed.delete(file);
    }
    for (const file of files) {
      if (this.#existed.has(file)) continue;
      // Until the first look, a change counts as a change; an `add` needs it seen missing.
      this.#existed.set(file, true);
      void exists(file).then((found) => {
        if (!this.#timers.has(file) && this.#existed.has(file)) this.#existed.set(file, found);
      });
    }
    const watch = this.#o.watch ?? watchFolder;
    for (const folder of points.keys()) {
      if (this.#folders.has(folder)) continue;
      this.#folders.set(
        folder,
        watch(folder, (name) => this.#touched(folder, name)),
      );
    }
    // A folder that was missing and is watched itself now: a file made with it was not seen.
    for (const folder of points.keys()) {
      const reachedNow = points.get(folder)?.has(folder) === true;
      const reachedBefore = before.get(folder)?.has(folder) === true;
      const wasPending = [...before.values()].some((through) => through.has(folder));
      if (!reachedNow || reachedBefore || !wasPending) continue;
      for (const file of files) if (path.dirname(file) === folder) this.#schedule(file);
    }
  }

  #touched(folder: string, name: string | null): void {
    if (this.#closed) return;
    const through = this.#points.get(folder);
    if (through === undefined) return;
    // A folder on the way to a missing one appeared (or something did): look again.
    const below = [...through].filter((wanted) => wanted !== folder);
    const onTheWay = below.some(
      (wanted) => name === null || path.relative(folder, wanted).split(path.sep)[0] === name,
    );
    if (onTheWay) this.#sync();
    if (!through.has(folder)) return;
    const files =
      name === null
        ? [...this.#existed.keys()].filter((file) => path.dirname(file) === folder)
        : [path.join(folder, name)].filter((file) => this.#existed.has(file));
    for (const file of files) this.#schedule(file);
  }

  #schedule(file: string): void {
    const earlier = this.#timers.get(file);
    if (earlier !== undefined) clearTimeout(earlier);
    const timer = setTimeout(() => {
      this.#timers.delete(file);
      void this.#settle(file);
    }, this.#o.debounceMs ?? FILE_CHANGE_DEBOUNCE_MS);
    this.#timers.set(file, timer);
  }

  async #settle(file: string): Promise<void> {
    const before = this.#existed.get(file);
    if (before === undefined || this.#closed) return;
    const now = await exists(file);
    if (this.#closed || !this.#existed.has(file)) return;
    this.#existed.set(file, now);
    if (!before && !now) return;
    const event: FileChangeEvent = !before ? "add" : !now ? "unlink" : "change";
    // Round 5 (review): a folder that went with its file is watched from above again.
    if (!now && !isDirectory(path.dirname(file))) this.#sync();
    try {
      this.#o.onChange(file, event);
    } catch {
      // A listener's failure is its own; the watcher carries on.
    }
  }
}

/**
 * The files a FileChanged matcher names: split on `|`, each a literal file name in `cwd`
 * ("`.envrc|.env` watches exactly those two files"; `*` is a file named `*`, as documented). An
 * omitted or empty matcher names none.
 */
export function matcherFiles(matcher: string | null, cwd: string): string[] {
  if (matcher === null) return [];
  const trimmed = matcher.trim();
  if (trimmed === "") return [];
  return trimmed
    .split("|")
    .map((name) => name.trim())
    .filter((name) => name !== "" && !name.includes("/") && name !== "." && name !== "..")
    .map((name) => path.join(cwd, name));
}
