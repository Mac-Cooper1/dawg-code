/**
 * One writer per session, across processes.
 *
 * The lock is a small file beside the transcript holding the owner's pid, host and a random
 * token. It is created atomically (see `createExclusive`), so it is never seen half written.
 *
 * A lock is stale when its owner is on this host and its pid is no longer running, or when its
 * contents cannot be read. A lock owned by another host is never treated as stale, because we
 * cannot see its processes.
 *
 * Phase 6, milestone 16 (review): it is stale too when it was taken before the computer last
 * started (./boot.ts), whatever runs under its pid now, and when its pid is this process's own but
 * it was taken before this process began: the one that took it had the same pid and is gone. On
 * macOS a lock taken since the Mac started is this host's whatever host it names.
 *
 * Known limit: if the owner died and its pid has since been reused by an unrelated process, with
 * no restart between, the lock looks live. The error names the lock file so a person can remove it.
 *
 * Review (round 8): a lock path that holds anything but a regular file (a FIFO, a link, a
 * folder) is refused with an error naming it, never read through or waited on: reading a FIFO
 * would wait for a writer for good. A regular file is read without following links or blocking,
 * at most `MAX_LOCK_BYTES` of it; beyond that it is unreadable, so stale, as before.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, stat, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { BOOT_ID, bootId, fromAnotherBoot } from "./boot.ts";
import { type LockHolder, SessionStoreError } from "./errors.ts";
import { createExclusive, isErrno } from "./paths.ts";

interface LockFileContents extends LockHolder {
  token: string;
  /**
   * Phase 6, milestone 16: what kind of process holds it, when the taker said (`acquireLock`'s
   * `by`): the dawgs' host lock tells the app from a terminal's `dawg dawgs host`. At most 32
   * characters of letters and hyphens; anything else is left out.
   */
  by?: string;
  /** Review (milestone 16): which start of the computer it was taken in (./boot.ts). */
  boot?: string;
}

/**
 * The tokens of the locks this process holds, or is taking. On `globalThis`, so two copies of this
 * module in one process (a program that bundles the engine twice) know each other's.
 */
const OWN = Symbol.for("dawg.locks.held");
const shared = globalThis as { [OWN]?: Set<string> };
shared[OWN] ??= new Set();
const own: Set<string> = shared[OWN];

const TAKEOVER_STALE_MS = 5000;

export interface LockHandle {
  readonly file: string;
  /** Removes the lock if it is still ours. Safe to call more than once. */
  release(): Promise<void>;
  /**
   * Phase 6, milestone 16: whether the file is still the one this handle took, by its token alone:
   * the Mac's name may have changed since (it follows the network). Review: only a file that is
   * gone, or holds another's token, says it is not; one that cannot be read just now says nothing.
   */
  stillOurs(): Promise<boolean>;
}

type LockRead =
  | { kind: "missing" }
  | { kind: "unreadable" }
  /** Review (round 8): something other than a regular file is at the lock's path. */
  | { kind: "not-a-file" }
  | { kind: "held"; info: LockFileContents };

/** A lock file holds one short line; anything longer is not one of ours. */
const MAX_LOCK_BYTES = 4096;

/** The lock file's text; null when something other than a regular file is there. */
async function readLockText(file: string): Promise<string | null> {
  const info = await lstat(file);
  if (!info.isFile()) return null;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    // No link followed, and nothing swapped in since the lstat waited on.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) return null;
    const buffer = Buffer.alloc(MAX_LOCK_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    // Too long to be a lock: unreadable, so stale, as a lock that does not parse.
    return bytesRead > MAX_LOCK_BYTES ? "" : buffer.subarray(0, bytesRead).toString("utf8");
  } catch (error) {
    if (isErrno(error, "ELOOP")) return null;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function readLockFile(file: string): Promise<LockRead> {
  let text: string | null;
  try {
    text = await readLockText(file);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "missing" };
    throw error;
  }
  if (text === null) return { kind: "not-a-file" };
  try {
    const parsed = JSON.parse(text) as Partial<LockFileContents>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.hostname === "string" &&
      typeof parsed.since === "string" &&
      typeof parsed.token === "string"
    ) {
      return {
        kind: "held",
        info: {
          pid: parsed.pid,
          hostname: parsed.hostname,
          since: parsed.since,
          token: parsed.token,
          ...(typeof parsed.by === "string" && /^[a-z-]{1,32}$/.test(parsed.by)
            ? { by: parsed.by }
            : {}),
          ...(typeof parsed.boot === "string" && BOOT_ID.test(parsed.boot)
            ? { boot: parsed.boot }
            : {}),
        },
      };
    }
  } catch {
    // Falls through to "unreadable".
  }
  return { kind: "unreadable" };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return isErrno(error, "EPERM");
  }
}

export function isHolderLive(holder: LockHolder & { token?: string; boot?: string }): boolean {
  if (holder.hostname !== hostname() && !takenInThisBoot(holder)) return true;
  if (fromAnotherBoot(holder)) return false;
  if (holder.pid === process.pid && holder.token !== undefined && !own.has(holder.token)) {
    return !takenBeforeThisProcess(holder.since);
  }
  return processAlive(holder.pid);
}

/**
 * Review (milestone 16, second look): whether a lock was taken in this very boot of this Mac, so
 * that its process can be looked for here whatever name it gives: a Mac's name may follow the
 * network. macOS only: on Linux, containers on one computer share its boot id, each with process
 * ids of its own.
 */
function takenInThisBoot(holder: { boot?: string }): boolean {
  if (process.platform !== "darwin" || holder.boot === undefined) return false;
  return holder.boot.toLowerCase() === bootId();
}

/**
 * Whether a lock is older than this process. Review (milestone 16, second look): one under this
 * process's id that is not may be another thread's, whose tokens are not seen from here. When the
 * process began is the same in every thread; the earlier of its two accounts, since the uptime
 * leaves out the time asleep on some systems.
 */
function takenBeforeThisProcess(since: string): boolean {
  const began = Math.min(Date.now() - process.uptime() * 1000, performance.timeOrigin);
  return Date.parse(since) < began;
}

/** Whether a live process holds this lock file right now. */
export async function isLocked(file: string): Promise<boolean> {
  const current = await readLockFile(file);
  return current.kind === "held" && isHolderLive(current.info);
}

export async function acquireLock(
  file: string,
  what: string,
  /** Phase 6, milestone 16: what kind of process takes it, kept in the lock (`by`). */
  by?: string,
): Promise<LockHandle> {
  const boot = bootId();
  const mine: LockFileContents = {
    pid: process.pid,
    hostname: hostname(),
    since: new Date().toISOString(),
    token: randomBytes(12).toString("hex"),
    ...(by === undefined ? {} : { by }),
    ...(boot === null ? {} : { boot }),
  };
  const body = `${JSON.stringify(mine)}\n`;
  // Known from before the file is there: another take in this process must see it as held.
  own.add(mine.token);
  try {
    return await take(file, what, mine.token, body);
  } catch (error) {
    own.delete(mine.token);
    throw error;
  }
}

async function take(file: string, what: string, token: string, body: string): Promise<LockHandle> {
  // Each round takes the lock, finds a live holder, or clears (or waits out the clearing of) a
  // stale lock for the next round.
  for (let round = 0; round < 50; round++) {
    if (await createExclusive(file, body)) return handle(file, token);

    const current = await readLockFile(file);
    if (current.kind === "missing") continue;
    if (current.kind === "not-a-file") {
      throw new SessionStoreError(
        "corrupt",
        `${what} cannot be locked: ${file} is not a regular file, so dawg does not use it. If no dawg process made it, delete it.`,
        { lockFile: file },
      );
    }
    if (current.kind === "held" && isHolderLive(current.info)) {
      const { token: _token, by: _by, boot: _boot, ...holder } = current.info;
      throw new SessionStoreError(
        "locked",
        `${what} is already open in another process (pid ${holder.pid} on ${holder.hostname}, since ${holder.since}). ` +
          `Close it there first. If no such process is running, delete ${file}.`,
        { holder, lockFile: file },
      );
    }
    await clearStale(file, current.kind === "held" ? current.info.token : null);
  }
  throw new SessionStoreError("locked", `${what} is being opened by another process; try again.`, {
    lockFile: file,
  });
}

/**
 * Removes a stale lock, but only while holding a short-lived "takeover" lock beside it and only if
 * the lock file still holds the stale token. Without that, two processes clearing the same stale
 * lock could each remove the fresh lock the other had just taken.
 */
async function clearStale(file: string, staleToken: string | null): Promise<void> {
  const takeover = `${file}.takeover`;
  if (!(await createExclusive(takeover, `${process.pid}\n`))) {
    // Someone else is clearing it. A takeover lock is held for a few milliseconds, so an old one
    // was left by a process that died mid-takeover.
    const info = await stat(takeover).catch(() => null);
    if (info && Date.now() - info.mtimeMs > TAKEOVER_STALE_MS)
      await unlink(takeover).catch(() => {});
    await delay(5 + Math.random() * 20);
    return;
  }
  try {
    const current = await readLockFile(file);
    const currentToken = current.kind === "held" ? current.info.token : null;
    // Only a regular file is removed: whatever else is there is left for a person to see.
    if (
      current.kind !== "missing" &&
      current.kind !== "not-a-file" &&
      currentToken === staleToken
    ) {
      await unlink(file).catch(() => {});
    }
  } finally {
    await unlink(takeover).catch(() => {});
  }
}

function handle(file: string, token: string): LockHandle {
  let released = false;
  return {
    file,
    async stillOurs() {
      if (released) return false;
      const current = await readLockFile(file).catch(() => null);
      if (current?.kind === "missing") return false;
      return current?.kind !== "held" || current.info.token === token;
    },
    async release() {
      if (released) return;
      released = true;
      try {
        const current = await readLockFile(file);
        if (current.kind === "held" && current.info.token === token) {
          await unlink(file).catch(() => {});
        }
      } finally {
        // A file that could not be taken away is nobody's from now on, here as to any process.
        own.delete(token);
      }
    },
  };
}
