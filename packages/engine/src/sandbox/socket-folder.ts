/**
 * Where the sandbox runtime's proxy keeps its socket (Phase 6, milestone 20). The runtime puts it in
 * the process's temporary folder (`os.tmpdir()`), and a socket's path may hold 103 bytes on macOS,
 * 107 on Linux: with a long TMPDIR it cannot listen ("listen EINVAL"), and then no sandboxed
 * command runs, nor any file tool of a dawg. Where the path would be too long, the runtime is
 * started with a short folder of dawg-code's own as its temporary folder instead.
 *
 * - The folder is made by `mkdtemp` under `/tmp`, so its name is nobody else's and only its owner can
 *   enter it. On macOS ./runtime.ts adds it to every command's closed paths, so a sandboxed command
 *   may neither read nor write it, nor connect to the socket. The person's settings can open it, as
 *   they open the usual folder: with `filesystem.disabled` a command reads and writes it like any
 *   other, and with `network.allowAllUnixSockets` it can connect to the socket. What the proxy then
 *   lets through is the same as for any command: the hosts of the command that asks.
 * - TMPDIR is the whole process's, so it is changed only while the runtime starts, and put back.
 *   Whatever else asks for a temporary folder in that moment gets this one, and a program started
 *   then keeps it as its TMPDIR. So the folder stays until the process ends, also when the runtime
 *   stops, and the next start in the process uses it again. One a killed process left is removed by
 *   the next dawg-code (./left-behind.ts).
 */
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Where the short folder is made. */
export const SHORT_PLACE = "/tmp";

/** The longest path a socket may have, in bytes: `sun_path` less its closing zero. */
export const LONGEST_SOCKET_PATH = process.platform === "darwin" ? 103 : 107;

/** The longest name the runtime gives a socket: `srt-mux-<pid>-<n>.sock`; longer ones on Linux. */
const LONGEST_SOCKET_NAME =
  process.platform === "darwin"
    ? "srt-mux-9999999-zzz.sock".length
    : "claude-socks-0123456789abcdef.sock".length;

/** Whether a socket of the runtime's in this folder would have too long a path. */
export function tooLongForASocket(folder: string): boolean {
  return Buffer.byteLength(folder, "utf8") + 1 + LONGEST_SOCKET_NAME > LONGEST_SOCKET_PATH;
}

export class SocketFolder {
  #path: string | null = null;

  /** The short folder, its real path, once there is one; null when the usual one is used. */
  get path(): string | null {
    return this.#path;
  }

  /** Runs `start` with a temporary folder in which the runtime's socket can be made. */
  async during<T>(start: () => Promise<T>): Promise<T> {
    if (!tooLongForASocket(tmpdir())) return start();
    // (Made again when something cleaned /tmp while no sandbox ran.)
    if (this.#path === null || !existsSync(this.#path)) {
      const made = realpathSync(mkdtempSync(path.join(SHORT_PLACE, "dawg-socket-")));
      this.#path = made;
      process.once("exit", () => rmSync(made, { recursive: true, force: true }));
    }
    const before = process.env.TMPDIR;
    process.env.TMPDIR = this.#path;
    try {
      return await start();
    } finally {
      // Not over a change made meanwhile by anything else.
      if (process.env.TMPDIR === this.#path) {
        if (before === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = before;
      }
    }
  }
}
