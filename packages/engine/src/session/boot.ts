/**
 * Which start of the computer this is (Phase 6, milestone 16, review). A lock names its holder by
 * process id, and ids begin again when the computer does: after a crash or a power cut, the id of
 * a process that is gone is soon some other program's, and its lock would look held for good. So a
 * lock keeps which boot it was taken in (./lock.ts), and one of another boot is nobody's.
 *
 * The boot is named by the system's own id for it, new at each start: `kern.bootsessionuuid` on
 * macOS, `boot_id` on Linux. Its time is not used for that: it moves when the clock is set, and a
 * lock whose holder lives must never look like another boot's. Null where there is no such id.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";

/** A boot's id, as a lock may hold one. */
export const BOOT_ID = /^[0-9a-f-]{16,64}$/i;

let known: string | null | undefined;

/** This boot's id. Asked of the system once in a process. */
export function bootId(): string | null {
  if (known === undefined) {
    let said = "";
    try {
      if (process.platform === "darwin") {
        said = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
          encoding: "utf8",
          timeout: 5000,
          maxBuffer: 4096,
          env: {},
          stdio: ["ignore", "pipe", "ignore"],
        });
      } else if (process.platform === "linux") {
        said = readFileSync("/proc/sys/kernel/random/boot_id", "utf8");
      }
    } catch {
      // Without it, a lock is judged by its process id, and by when it was taken.
    }
    known = BOOT_ID.test(said.trim()) ? said.trim().toLowerCase() : null;
  }
  return known;
}

/**
 * How far before this boot a lock with no boot id must have been taken to be another boot's: more
 * than the clock is ever put right by in passing.
 */
const MARGIN_MS = 60_000;

/**
 * Whether a lock was taken in another boot than this one. By its boot id where both are known; one
 * an older dawg-code wrote has none, and is another boot's when it was taken before this one began.
 */
export function fromAnotherBoot(lock: { boot?: string; since: string }): boolean {
  const here = bootId();
  if (lock.boot !== undefined && here !== null) return lock.boot.toLowerCase() !== here;
  const since = Date.parse(lock.since);
  return !Number.isNaN(since) && since < Date.now() - uptime() * 1000 - MARGIN_MS;
}
