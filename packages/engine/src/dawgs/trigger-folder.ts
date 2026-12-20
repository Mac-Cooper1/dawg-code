/**
 * Watching a folder for a trigger (Phase 6, milestone 18): files under it, at any depth, that are
 * added, changed or removed. The watcher is the one FileChanged hooks use (../hooks/file-watch.ts),
 * on a whole tree; the list of files is the walk that measures a dawg's home (./budgets.ts): names,
 * sizes and times, no link followed, no file opened, bounded.
 *
 * - **What changed** is found by comparing with what was there: the folder is walked when the
 *   watching starts, and each name the watcher gives is looked at against that. So a change that
 *   changes nothing (a file only opened, an event the system repeats) tells nothing.
 * - **Gathered**: names that come close together make one run. A file that came and went again
 *   in between is left out.
 * - **The dawg's own runs** may change files here when the folder is its home or granted for
 *   writing, and nothing tells their changes from the person's. So while one works, and for a
 *   moment after, what changes starts nothing; then the folder is walked afresh. Otherwise a run
 *   would start the next, for ever. In a folder the dawg only reads, every change counts.
 * - **Left out:** what is in a `.git` folder, `.DS_Store`, the file dawg-code writes beside one it
 *   replaces, and any file the dawg's Read tool would be refused. A new folder counts once it holds
 *   a file.
 * - **Each file is asked about** (may the dawg read it?) before it counts for anything, even as one
 *   more: one it may not read starts no run and is in no number. Only so many are asked about in one
 *   look, since each asks every rule; the rest wait for the next.
 * - A folder of more than `MAX_FILES` files is watched without the comparison: each name that comes
 *   counts. What the system did not name there (too much changed at once) cannot be known, and is
 *   not told.
 */
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { type WatchFolder, watchTree } from "../hooks/file-watch.ts";
import type { Happened } from "../schedule/durable-trigger.ts";
import { measureHome } from "./budgets.ts";
import type { Gate } from "./trigger-gate.ts";
import { Gathering } from "./trigger-happened.ts";
import { TRIGGERS } from "./words.ts";

/** The files a watched folder is compared by, and how long one walk of it may take. */
export const MAX_FILES = 50_000;
const WALK_MS = 10_000;
/** Names taken between two looks; more are found by walking the folder again. */
const MAX_TOUCHED = 200;
/** And in a folder of too many files to walk, where a name left out is lost. */
const MAX_NAMED = 5_000;
/** Changed files told apart until a run is given them; the rest are only counted. */
const MAX_CHANGES = 200;
/** Files asked about (may the dawg read it?) in one look, and at once; the rest wait their turn. */
export const ASKED_PER_LOOK = 200;
const ASKED_AT_ONCE = 20;
/** Files that wait to be asked about: all of a folder's that went, and all that came. */
const MAX_UNASKED = 2 * MAX_FILES;
/** Quiet this long, what changed makes a run; or this long after the first change, quiet or not. */
export const FOLDER_QUIET_MS = 5_000;
export const FOLDER_MOST_MS = 60_000;
/** And once more changed than are named, so that one very large change is one run: for the rest. */
export const FOLDER_LONGEST_MS = 15 * 60_000;
/** How long after the dawg's own run changes there still count as its own. */
export const OWN_WORK_MS = 3_000;

type Change = "added" | "changed" | "removed";

/** Two changes of one file as one; null when it came and went again. */
function joined(before: Change | undefined, change: Change): Change | null {
  if (before === "added") return change === "removed" ? null : "added";
  return before === "removed" && change === "added" ? "changed" : change;
}

/** Names that are never told: a repository's inside, the Finder's, and dawg-code's own copies. */
function isNoise(name: string): boolean {
  const parts = name.split(path.sep);
  const last = parts.at(-1) ?? "";
  return (
    parts.includes(".git") ||
    last === ".DS_Store" ||
    /^\.dawg-[0-9a-f]{12}\.tmp$/.test(last) ||
    /^\.dawg-write-/.test(last)
  );
}

export interface FolderWatchOptions {
  folder: string;
  /** Files the dawg may not read: never told. */
  hides(file: string): boolean;
  /** Whether the dawg's own runs may change files here. */
  ownWrites: boolean;
  watch?: WatchFolder;
  /** Shared by every folder watched: how many are walked at once. */
  gate?: Gate;
  /** For tests: fewer files than `MAX_FILES` are too many to compare. */
  maxFiles?: number;
}

export class FolderWatch {
  readonly #o: FolderWatchOptions;
  readonly #watcher: { close(): void };
  /** Each file as it last was; null until the first walk is done, or when there are too many. */
  #files: Map<string, string> | null = null;
  #tooMany = false;
  readonly #touched = new Set<string>();
  /** Names were missed, or too many came: the whole folder is walked. */
  #walkAgain = false;
  /** What changed and is not asked about yet: it counts for nothing until then. */
  readonly #unasked = new Map<string, Change>();
  readonly #changes = new Map<string, Change>();
  #more = 0;
  #firstAt = 0;
  #lastAt = 0;
  /** Until when changes are the dawg's own runs'; a walk afresh follows. */
  #ownUntil = 0;
  #ownSince = false;
  #working: Promise<void>;
  #idle = false;
  #failed = false;
  #closed = false;

  constructor(options: FolderWatchOptions) {
    this.#o = options;
    this.#watcher = (options.watch ?? watchTree)(
      options.folder,
      (name) => this.#heard(name),
      () => {
        this.#failed = true;
      },
    );
    this.#working = this.#baseline().finally(() => {
      this.#idle = true;
    });
  }

  close(): void {
    this.#closed = true;
    this.#watcher.close();
  }

  /** The dawg's own runs may change files here. */
  get mayBeOwn(): boolean {
    return this.#o.ownWrites;
  }

  /** The system does not watch it, or stopped: nothing more will be heard. */
  get failed(): boolean {
    return this.#failed;
  }

  /** Its first walk is done. For tests, and for whoever waits to say that it watches. */
  ready(): Promise<void> {
    return this.#working;
  }

  /** The dawg's own run works now (or did until now): what changes meanwhile is its own. */
  ownWork(now: number): void {
    if (!this.#o.ownWrites) return;
    this.#ownUntil = now + OWN_WORK_MS;
    this.#ownSince = true;
    this.#touched.clear();
    this.#walkAgain = false;
  }

  #heard(name: string | null): void {
    if (this.#closed) return;
    if (this.#ownSince) return;
    const most = this.#tooMany ? MAX_NAMED : MAX_TOUCHED;
    if (name === null || this.#touched.size >= most) this.#walkAgain = true;
    else if (!isNoise(name)) this.#touched.add(name);
  }

  /** One look: what the watcher named since the last one is looked at, in the background. */
  look(now: number): void {
    if (this.#closed || !this.#idle) return;
    if (this.#ownSince) {
      if (now < this.#ownUntil) return;
      // The runs are over: what they left is how the folder is now.
      this.#ownSince = false;
      this.#touched.clear();
      this.#walkAgain = false;
      this.#run(() => this.#baseline());
      return;
    }
    if (this.#touched.size === 0 && !this.#walkAgain && this.#unasked.size === 0) return;
    const names = [...this.#touched];
    const walk = this.#walkAgain && !this.#tooMany;
    this.#touched.clear();
    this.#walkAgain = false;
    this.#run(async () => {
      await (walk ? this.#compareAll(names) : this.#compare(names));
      await this.#ask(now);
    });
  }

  #run(work: () => Promise<void>): void {
    this.#idle = false;
    this.#working = work()
      .catch(() => {})
      .finally(() => {
        this.#idle = true;
      });
  }

  async #walk(): Promise<Map<string, string> | null> {
    const walk = () =>
      measureHome(this.#o.folder, { entries: this.#o.maxFiles ?? MAX_FILES, ms: WALK_MS });
    const found = await (this.#o.gate === undefined ? walk() : this.#o.gate.run(walk));
    if (!found.complete) return null;
    for (const name of found.files.keys()) if (isNoise(name)) found.files.delete(name);
    return found.files;
  }

  async #baseline(): Promise<void> {
    const files = await this.#walk();
    this.#files = files;
    this.#tooMany = files === null;
    // With nothing to compare by, what the system repeats from before the start is not told.
    if (this.#tooMany) this.#touched.clear();
  }

  /** The whole folder against how it was; the names the watcher gave, where it cannot be walked. */
  async #compareAll(names: readonly string[]): Promise<void> {
    const before = this.#files;
    const files = await this.#walk();
    if (files === null || before === null) {
      this.#files = null;
      this.#tooMany = files === null;
      await this.#compare(names);
      this.#files = files;
      return;
    }
    // Its own run began while the folder was walked: a walk afresh follows it.
    if (this.#ownSince) return;
    this.#files = files;
    for (const [name, stamp] of files) {
      const was = before.get(name);
      if (was === undefined) this.#tell(name, "added");
      else if (was !== stamp) this.#tell(name, "changed");
    }
    for (const name of before.keys()) if (!files.has(name)) this.#tell(name, "removed");
  }

  /** The names the watcher gave, each against how it was. */
  async #compare(names: readonly string[]): Promise<void> {
    const files = this.#files;
    for (const name of names) {
      const file = path.join(this.#o.folder, name);
      // A link on the way leads out of the folder: nothing there is looked at.
      const within = await realpath(path.dirname(file)).catch(() => null);
      const info = within === path.dirname(file) ? await lstat(file).catch(() => null) : null;
      if (this.#ownSince) return;
      if (files === null) {
        // Too many files to compare: what came is told as it looks now.
        if (info === null) this.#tell(name, "removed");
        else if (!info.isDirectory()) this.#tell(name, "changed");
        continue;
      }
      if (info?.isDirectory() === true) {
        // A folder moved in names only itself, and so does one moved out.
        const inside = await measureHome(file, { entries: MAX_FILES, ms: WALK_MS });
        if (this.#ownSince) return;
        for (const [below, stamp] of inside.files) {
          this.#see(files, path.join(name, below), stamp);
        }
        continue;
      }
      if (info !== null) {
        this.#see(files, name, `${info.ino}:${info.size}:${info.mtimeMs}`);
        continue;
      }
      if (files.delete(name)) this.#tell(name, "removed");
      else {
        for (const known of [...files.keys()]) {
          if (!known.startsWith(`${name}${path.sep}`)) continue;
          files.delete(known);
          this.#tell(known, "removed");
        }
      }
    }
  }

  #see(files: Map<string, string>, name: string, stamp: string): void {
    if (isNoise(name)) return;
    const was = files.get(name);
    if (was === stamp) return;
    if (was === undefined && files.size >= MAX_FILES) this.#walkAgain = true;
    files.set(name, stamp);
    this.#tell(name, was === undefined ? "added" : "changed");
  }

  #tell(name: string, change: Change): void {
    const before = this.#unasked.get(name);
    if (before === undefined && this.#unasked.size >= MAX_UNASKED) return;
    // The newest last: told again, a name moves to the end.
    this.#unasked.delete(name);
    const now = joined(before, change);
    if (now !== null) this.#unasked.set(name, now);
  }

  /** What waits is asked about, so many of it: what the dawg may read counts, and nothing else. */
  async #ask(now: number): Promise<void> {
    let asked = 0;
    for (const [name, change] of this.#unasked) {
      const before = this.#changes.get(name);
      if (before === undefined) {
        if (asked >= ASKED_PER_LOOK) return;
        asked += 1;
        // A breath for the rest of the engine: the rules are many, and this may go on for a while.
        if (asked % ASKED_AT_ONCE === 0) await setImmediate();
        if (this.#closed) return;
      }
      this.#unasked.delete(name);
      if (before === undefined && this.#o.hides(path.join(this.#o.folder, name))) continue;
      this.#came(now);
      if (before === undefined && this.#changes.size >= MAX_CHANGES) {
        this.#more += 1;
        continue;
      }
      this.#changes.delete(name);
      const told = joined(before, change);
      if (told !== null) this.#changes.set(name, told);
    }
  }

  #came(now: number): void {
    if (this.empty) this.#firstAt = now;
    this.#lastAt = now;
  }

  get empty(): boolean {
    return this.#changes.size === 0 && this.#more === 0;
  }

  /** Whether what changed has settled, so it may make a run. */
  settled(now: number): boolean {
    if (this.empty) return false;
    const since = now - this.#firstAt;
    // With all that are named known, only the count is wanting: the run waits for it, or the same
    // change would start another for what was not asked about yet.
    if (this.#unasked.size > 0 && this.#changes.size >= MAX_CHANGES) {
      return since >= FOLDER_LONGEST_MS;
    }
    if (since >= FOLDER_MOST_MS) return true;
    if (!this.#idle || this.#touched.size > 0 || this.#unasked.size > 0) return false;
    return now - this.#lastAt >= FOLDER_QUIET_MS;
  }

  /** What changed since the last time, the newest last; null when nothing did. */
  take(): Happened | null {
    if (this.empty) return null;
    const gathered = new Gathering();
    gathered.count(this.#more, this.#lastAt);
    for (const [name, change] of this.#changes) {
      gathered.add(TRIGGERS.fileLine(change, name), this.#lastAt);
    }
    this.#changes.clear();
    this.#more = 0;
    return gathered.take();
  }
}
