/**
 * One host (Phase 6, milestone 16; the spec's "Working with no window"): only the process holding
 * `dawgs/host.lock` runs the dawgs' work with nobody there. It walks the inboxes and starts runs
 * (./runner.ts); any process may still open a chat, since each chat has a lock of its own, and any
 * process may leave a message in an inbox.
 *
 * - **A lock like a session's** (../session/lock.ts): the holder's process id, the Mac's name, when
 *   it took it, and what kind of process it is (`by`: the app, or `dawg dawgs host` in a terminal).
 *   It is taken over when its holder has died, never while it lives.
 * - **Taking over** (`follow`). A process that does not hold it notices when it is free: at once
 *   when its holder lets go (the lock file is watched, and the system tells its removal), and when
 *   the holder died without letting go, at the next look at it, every `checkMs` (5 seconds).
 *   The lock is also looked at once more right after each watch starts, since the system tells
 *   nothing of a change made before the watch is live. Nothing loops busily meanwhile.
 * - **Still ours** (`stillHeld`). The runner asks before each look: a lock someone removed, or took
 *   over, is no longer this process's. A removed one it takes again; with another's in its place,
 *   it stops what it runs, and starts nothing more until it holds the lock again.
 * - `host.lock` is a protected path in every session (../permissions/dawgs.ts) and closed to
 *   sandboxed commands (../sandbox/dawgs.ts): no model makes its process the host, or drops it.
 */
import { type FSWatcher, watch } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import type { DawgHost, DawgHostHolder, DawgHostKind } from "@dawg/protocol";
import { SessionStoreError } from "../session/errors.ts";
import { acquireLock, isHolderLive, type LockHandle, readLockFile } from "../session/lock.ts";
import { isItself } from "./folders.ts";
import { HOSTING } from "./words.ts";

export const DAWG_HOST_LOCK = "host.lock";
/** How often a process that does not hold the lock looks whether its holder still lives. */
export const HOST_CHECK_MS = 5000;

export interface DawgHostLockOptions {
  dataRoot: string;
  /** `<data root>/dawgs`. */
  dir: string;
  /** What this process says it is, in the lock. */
  by: DawgHostKind;
  checkMs?: number;
}

/** What `take` found: this process holds it now, or another does, or it cannot be used. */
export type HostTake =
  | { taken: true }
  | { taken: false; holder: DawgHostHolder | null; problem: string | null };

export class DawgHostLock {
  readonly file: string;
  readonly #dataRoot: string;
  readonly #dir: string;
  readonly #by: DawgHostKind;
  readonly #checkMs: number;
  #handle: LockHandle | null = null;
  #taking: Promise<HostTake> | null = null;
  /** Why the last take could not use what is in the lock's place. */
  #problem: string | null = null;
  #watcher: FSWatcher | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  /** The one look that follows the start of a watch, waiting for the watch to be live. */
  #settle: NodeJS.Immediate | null = null;
  #onTaken: (() => void) | null = null;
  #closed = false;

  constructor(options: DawgHostLockOptions) {
    this.#dataRoot = options.dataRoot;
    this.#dir = options.dir;
    this.file = path.join(options.dir, DAWG_HOST_LOCK);
    this.#by = options.by;
    this.#checkMs = options.checkMs ?? HOST_CHECK_MS;
  }

  /** Whether this process took it, as far as it knows (`stillHeld` looks again). */
  get held(): boolean {
    return this.#handle !== null;
  }

  /** Takes it when it is free, or its holder has died. One take at a time. Never throws. */
  take(): Promise<HostTake> {
    if (this.#handle !== null) return Promise.resolve({ taken: true });
    if (this.#closed) return Promise.resolve({ taken: false, holder: null, problem: null });
    this.#taking ??= this.#take()
      .then((took) => {
        this.#problem = took.taken ? null : took.problem;
        return took;
      })
      .finally(() => {
        this.#taking = null;
      });
    return this.#taking;
  }

  /**
   * Keeps trying to take it while another process holds it, until it is taken (then `onTaken`) or
   * this lock is released. Does nothing while this process holds it.
   */
  follow(onTaken: () => void): void {
    if (this.#closed || this.#handle !== null) return;
    this.#onTaken = onTaken;
    if (this.#timer !== null) return;
    // A change seen while a take is under way is looked at again after it: that take may have
    // read the lock before its holder let go.
    let again = false;
    const attempt = (settling = false) => {
      if (this.#taking !== null) {
        again = true;
        return;
      }
      void this.take().then((took) => {
        if (this.#onTaken === null) return;
        if (took.taken) {
          const taken = this.#onTaken;
          this.#stopFollowing();
          taken();
        } else if (again) {
          again = false;
          attempt();
        } else if (!settling) {
          this.#watchLock(attempt, false);
        }
        // Else this was the look that follows the start of a watch, and that watch is left as it
        // is: it was telling of changes before this look read the lock, so nothing between the
        // two is missed. It starts no further look, so no lock is looked at again and again.
      });
    };
    this.#timer = setInterval(() => attempt(), this.#checkMs);
    this.#timer.unref?.();
    this.#watchLock(attempt, true);
  }

  /**
   * Watches the lock file itself, whose removal the system tells at once. Its folder is not
   * watched: the lock is made as a link to a file of another name, and macOS's folder events did
   * not say when it went (measured). Watched afresh after each take that found it held, since
   * that may be a new file. When it is gone already, it may be free: tried at once the first
   * time.
   *
   * `fs.watch` is not live when it returns: the system is told of the watch on the event loop's
   * next round, and a change before that is never told of (measured on macOS: a file removed in
   * the same turn, or one `setImmediate` later, gave no event; two later, it did). The take
   * before this watch may also have read the lock just before its holder let go. So the lock is
   * looked at once more when the watch is live, two turns on, whether there was a file to watch
   * or not. That look starts no watch and no further look, so nothing loops on a lock that cannot
   * be used.
   */
  #watchLock(attempt: (settling?: boolean) => void, tryIfGone: boolean): void {
    this.#watcher?.close();
    this.#watcher = null;
    if (this.#settle !== null) clearImmediate(this.#settle);
    this.#settle = null;
    try {
      const watcher = watch(this.file, { persistent: false }, () => attempt());
      watcher.on("error", () => {
        watcher.close();
        if (this.#watcher === watcher) this.#watcher = null;
      });
      this.#watcher = watcher;
    } catch {
      if (tryIfGone) {
        setImmediate(() => attempt());
        return;
      }
    }
    this.#settle = setImmediate(() => {
      this.#settle = setImmediate(() => {
        this.#settle = null;
        attempt(true);
      });
    });
  }

  /**
   * Whether the lock is still this process's: a lock someone removed, or another process took
   * over meanwhile, is not. One that is not is let go, so it can be taken again. Told by the lock's
   * token, never by the Mac's name, which changes with the network. Review: a file that cannot be
   * read just now is no sign of either, and it stays this process's.
   */
  async stillHeld(): Promise<boolean> {
    const handle = this.#handle;
    if (handle === null) return false;
    const ours = await handle.stillOurs();
    if (!ours && this.#handle === handle) this.#handle = null;
    return ours;
  }

  /** The live process that holds it, when it is not this one. Never throws. */
  async holder(): Promise<DawgHostHolder | null> {
    const read = await readLockFile(this.file).catch(() => null);
    if (read?.kind !== "held" || !isHolderLive(read.info)) return null;
    if ((await this.#handle?.stillOurs()) === true) return null;
    const { pid, hostname: host, since, by } = read.info;
    return {
      // Someone else may have written the file: a client reads no number that is no process's.
      pid: Number.isSafeInteger(pid) && pid >= 0 ? pid : 0,
      host: host.slice(0, 256),
      since: since.slice(0, 64),
      by: by === "app" || by === "terminal" ? by : "other",
      lock: this.file,
    };
  }

  /** What `dawg.settings` says of it (`onBattery` is the runner's). */
  async describe(onBattery: boolean): Promise<DawgHost> {
    const here = await this.stillHeld();
    const problem = here ? null : this.#problem;
    return { here, holder: here ? null : await this.holder(), problem, onBattery };
  }

  /** Lets go of it, and stops following. Safe to call more than once. */
  async release(): Promise<void> {
    this.#closed = true;
    this.#stopFollowing();
    await this.#taking?.catch(() => {});
    const handle = this.#handle;
    this.#handle = null;
    await handle?.release().catch(() => {});
  }

  #stopFollowing(): void {
    this.#onTaken = null;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#settle !== null) clearImmediate(this.#settle);
    this.#settle = null;
    this.#watcher?.close();
    this.#watcher = null;
  }

  async #take(): Promise<HostTake> {
    try {
      // The folder the dawgs live in, made as the store makes it; a link in its place is no host's.
      const there = await lstat(this.#dir).catch(() => null);
      if (there === null) await mkdir(this.#dir, { recursive: true, mode: 0o700 });
      if (!isItself(this.#dataRoot, this.#dir)) {
        return { taken: false, holder: null, problem: HOSTING.folderNotOwn(this.#dir) };
      }
      const handle = await acquireLock(this.file, HOSTING.what, this.#by);
      if (this.#closed) {
        await handle.release();
        return { taken: false, holder: null, problem: null };
      }
      this.#handle = handle;
      return { taken: true };
    } catch (error) {
      if (error instanceof SessionStoreError) {
        if (error.code === "locked") {
          return { taken: false, holder: await this.holder(), problem: null };
        }
        return { taken: false, holder: null, problem: HOSTING.notAFile(this.file) };
      }
      const reason = error instanceof Error ? error.message : String(error);
      return { taken: false, holder: null, problem: HOSTING.cannotTake(this.file, reason) };
    }
  }
}
