/**
 * Where the sandbox runtime's proxy keeps its socket (Phase 6, milestone 20). The runtime puts it in
 * the process's temporary folder (`os.tmpdir()`), and a socket's path may hold 103 bytes on macOS,
 * 107 on Linux: with a long TMPDIR it cannot listen ("listen EINVAL"), and then no sandboxed
 * command runs, nor any file tool of a dawg. Where the path would be too long, the runtime is
 * started with a short folder of dawg-code's own as its temporary folder instead.
 *
 * - The folder is made by `mkdtemp` under `/tmp`, so its name is nobody else's and only its owner can
 *   enter it. On macOS sandboxed commands may neither read nor write it (./runtime.ts adds it to
 *   every command's closed paths); connecting to a socket was closed to them already.
 * - TMPDIR is the whole process's, so it is changed only while the runtime starts, and put back.
 *   Whatever else asks for a temporary folder in that moment gets this one, which is why it is
 *   removed when the runtime stops only if nothing else is in it, and otherwise when the process
 *   ends.
 */
import { mkdtempSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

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
  #exitHook: (() => void) | null = null;

  /** The short folder, its real path, while there is one; null when the usual one is used. */
  get path(): string | null {
    return this.#path;
  }

  /** Runs `start` with a temporary folder in which the runtime's socket can be made. */
  async during<T>(start: () => Promise<T>): Promise<T> {
    if (!tooLongForASocket(tmpdir())) return start();
    if (this.#path === null) {
      const made = realpathSync(mkdtempSync("/tmp/dawg-socket-"));
      this.#path = made;
      this.#exitHook = () => rmSync(made, { recursive: true, force: true });
      process.once("exit", this.#exitHook);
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

  /** The runtime has stopped, and its socket is gone. */
  release(): void {
    if (this.#path === null) return;
    try {
      rmdirSync(this.#path);
    } catch {
      // Something else is in it: it stays until the process ends.
      return;
    }
    if (this.#exitHook !== null) process.removeListener("exit", this.#exitHook);
    this.#exitHook = null;
    this.#path = null;
  }
}
