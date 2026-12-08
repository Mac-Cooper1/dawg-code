/**
 * Runs `gh` and `git` for the pull request lookup: an argv list (never a shell, so nothing from a
 * branch name or a repository is read as shell code), a working folder, a time limit, and a cap on
 * what is kept of the output, so a slow or chatty program costs no more than a bounded amount.
 * Programs are found on the person's own PATH outside the project (./locate.ts).
 *
 * The time limit is a hard bound. The program starts in a process group of its own, and stopping
 * it signals the whole group (SIGTERM, then SIGKILL after `KILL_GRACE_MS`), so a child it left
 * behind goes too. Should anything still hold the output pipes after that (a process that left
 * the group), they are closed from this side and the run settles with what was read. A group
 * still running when dawg exits is killed then, with the engine's others (../tools/exec).
 */
import { spawn } from "node:child_process";
import { groupAlive, trackGroup, untrackGroup } from "../tools/exec/process.ts";

export interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** The most bytes of standard output kept. */
  maxBytes: number;
  /**
   * head (the default): output past `maxBytes` stops the program (`overflow`). tail: the last
   * `maxBytes` are kept while the program runs on, until `limitBytes` in all stops it.
   */
  keep?: "head" | "tail";
  /** With `keep: "tail"`: the most bytes read in all before the program is stopped. */
  limitBytes?: number;
  signal?: AbortSignal;
}

export interface ProcessRun {
  /** Null when it did not exit by itself (stopped, or it never started). */
  exitCode: number | null;
  stdout: string;
  /** The start of what it printed on standard error. */
  stderr: string;
  /** Bytes of standard output read in all. */
  stdoutBytes: number;
  timedOut: boolean;
  /** Stopped for printing more than it may. */
  overflow: boolean;
  /** Stopped because the caller's signal fired. */
  aborted: boolean;
  /** Why it did not start (ENOENT, EACCES), or null. */
  startError: string | null;
}

export type ProcessRunner = (
  file: string,
  args: readonly string[],
  options: RunOptions,
) => Promise<ProcessRun>;

/** What is kept of standard error: enough for the first lines of a message. */
const MAX_STDERR_BYTES = 16 * 1024;
/** How long a stopped program has after SIGTERM before SIGKILL. */
export const KILL_GRACE_MS = 1000;
/** After SIGKILL, or after the program exited, how long its pipes may stay open. */
const SETTLE_MS = 200;
/** A process group per run (not on Windows, where `detached` opens a console). */
const OWN_GROUP = process.platform !== "win32";

export const runProcess: ProcessRunner = (file, args, options) =>
  new Promise((resolve) => {
    const keep = options.keep ?? "head";
    const limit = keep === "tail" ? (options.limitBytes ?? options.maxBytes * 8) : options.maxBytes;
    let out: Buffer[] = [];
    let outKept = 0;
    let outBytes = 0;
    const err: Buffer[] = [];
    let errBytes = 0;
    let timedOut = false;
    let overflow = false;
    let aborted = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: OWN_GROUP,
      });
    } catch (error) {
      resolve(notStarted(error));
      return;
    }
    // Its own session: a closing terminal's hangup never reaches it, so dawg's exit hook must.
    const group = OWN_GROUP ? child.pid : undefined;
    if (group !== undefined) trackGroup(group);
    let exited = false;
    let exitCode: number | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const later = (ms: number, then: () => void) => {
      const handle = setTimeout(then, ms);
      handle.unref?.();
      timers.push(handle);
    };
    /** The program and everything it started in its group. */
    const signal = (name: NodeJS.Signals) => {
      if (OWN_GROUP && child.pid !== undefined) {
        try {
          process.kill(-child.pid, name);
          return;
        } catch {
          // The group is gone already.
        }
      }
      if (!exited) child.kill(name);
    };
    /** Stops reading whatever still holds the pipes, and settles with what was read. */
    const abandon = () => {
      signal("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      later(SETTLE_MS, () => finish(result(exitCode)));
    };
    let stopping = false;
    const stop = () => {
      if (settled || stopping) return;
      stopping = true;
      signal("SIGTERM");
      later(KILL_GRACE_MS, abandon);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (keep === "head") {
        const room = options.maxBytes - outKept;
        if (room > 0) {
          const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
          out.push(piece);
          outKept += piece.length;
        }
        if (outBytes > options.maxBytes && !overflow) {
          overflow = true;
          stop();
        }
        return;
      }
      out.push(chunk);
      outKept += chunk.length;
      // Drop whole chunks from the front while what is left still holds `maxBytes`.
      while (out.length > 1 && outKept - (out[0]?.length ?? 0) >= options.maxBytes) {
        outKept -= out[0]?.length ?? 0;
        out = out.slice(1);
      }
      if (outBytes > limit && !overflow) {
        overflow = true;
        stop();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const room = MAX_STDERR_BYTES - errBytes;
      if (room <= 0) return;
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      err.push(piece);
      errBytes += piece.length;
    });

    const result = (code: number | null): ProcessRun => {
      let stdout = Buffer.concat(out);
      // The tail may start inside a character or a line: begin at the next whole line.
      if (keep === "tail" && outBytes > stdout.length) {
        if (stdout.length > options.maxBytes)
          stdout = stdout.subarray(stdout.length - options.maxBytes);
        const newline = stdout.indexOf(0x0a);
        stdout = newline === -1 ? stdout : stdout.subarray(newline + 1);
      }
      return {
        exitCode: timedOut || overflow || aborted ? null : code,
        stdout: stdout.toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        stdoutBytes: outBytes,
        timedOut,
        overflow,
        aborted,
        startError: null,
      };
    };
    const finish = (run: ProcessRun) => {
      if (settled) return;
      settled = true;
      // Forgotten once empty, so a reused id is never signalled.
      if (group !== undefined && !groupAlive(group)) untrackGroup(group);
      clearTimeout(timer);
      for (const handle of timers) clearTimeout(handle);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(run);
    };
    child.on("error", (error) => finish(notStarted(error)));
    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
      // Its output closes with it, unless something it started holds the pipes: that is ended.
      later(KILL_GRACE_MS, abandon);
    });
    child.on("close", (code) => finish(result(code)));
  });

function notStarted(error: unknown): ProcessRun {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return {
    exitCode: null,
    stdout: "",
    stderr: "",
    stdoutBytes: 0,
    timedOut: false,
    overflow: false,
    aborted: false,
    startError: code ?? (error instanceof Error ? error.message : String(error)),
  };
}
