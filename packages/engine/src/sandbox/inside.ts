/**
 * Phase 6, milestone 3 (review): a short program run for the engine inside a dawg's sandbox, the
 * way its file tools read, search and write its folders. The engine reads nothing there itself:
 * a folder the dawg's own commands swapped for a link a moment ago leads where the sandbox lets it,
 * which is never out of the dawg's folders.
 */
import { spawn } from "node:child_process";
import { lstat, readlink } from "node:fs/promises";
import path from "node:path";
import { FileAccessError } from "../contracts/client-access.ts";
import { isWithin } from "../permissions/paths.ts";
import type { ConfinedRun, SessionSandbox } from "./session.ts";

/** Longest such a program may take. */
const INSIDE_TIMEOUT_MS = 60_000;
/** Characters of what it said on its error stream that are kept. */
const MAX_SAID = 2_000;

export interface Inside {
  /** Null when it was stopped (a signal, the time limit, too much output). */
  code: number | null;
  /** What it wrote, at most `maxBytes`. */
  out: Buffer;
  /** True when it wrote more than `maxBytes`, and was stopped. */
  cut: boolean;
  /** The start of what it said on its error stream. */
  said: string;
}

export function quoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A shell line that runs `argv` as it is, with no word of it read by the shell. */
export function commandLine(argv: readonly string[]): string {
  return argv.map(quoted).join(" ");
}

/**
 * Runs `script` with bash in the session's sandbox, under the dawg's confinement and `run`, and
 * collects its output. Rejects when the sandbox cannot run: nothing of a dawg's is read or
 * written outside it.
 */
export async function runInside(
  sandbox: SessionSandbox,
  script: string,
  options: {
    /** For the sandbox's log and messages. */
    what: string;
    run?: ConfinedRun;
    maxBytes?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** Called with each piece of output as it comes, in place of collecting it. */
    onOutput?: (chunk: Buffer) => boolean | undefined;
  },
): Promise<Inside> {
  if (!sandbox.host.availability().available) {
    throw new Error(
      `${sandbox.host.availability().reason ?? "The sandbox cannot run here."} A dawg's files are read and written only in its sandbox.`,
    );
  }
  await sandbox.host.start();
  const cwd = sandbox.tempFolder() ?? "/";
  const wrapped = await sandbox.wrap({
    script,
    commandText: options.what,
    shell: "/bin/bash",
    cwd,
    workingDirectories: [],
    ...(options.run === undefined ? {} : { run: options.run }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const max = options.maxBytes ?? 64 * 1024 * 1024;
  const limit = AbortSignal.timeout(options.timeoutMs ?? INSIDE_TIMEOUT_MS);
  const signal = options.signal === undefined ? limit : AbortSignal.any([options.signal, limit]);
  try {
    return await new Promise<Inside>((resolve, reject) => {
      const child = spawn("/bin/bash", ["-c", wrapped.command], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      const parts: Buffer[] = [];
      let size = 0;
      let cut = false;
      let said = "";
      const stop = () => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      const onAbort = () => stop();
      if (signal.aborted) stop();
      else signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        if (cut) return;
        if (options.onOutput !== undefined) {
          if (options.onOutput(chunk) === false) {
            cut = true;
            stop();
          }
          return;
        }
        if (size + chunk.length > max) {
          parts.push(chunk.subarray(0, max - size));
          size = max;
          cut = true;
          stop();
          return;
        }
        parts.push(chunk);
        size += chunk.length;
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (said.length < MAX_SAID) said += chunk.toString("utf8");
      });
      child.once("error", (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.once("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        if (options.signal?.aborted === true && !cut) {
          reject(options.signal.reason ?? new Error("aborted"));
          return;
        }
        resolve({
          code: cut || limit.aborted ? null : code,
          out: Buffer.concat(parts),
          cut,
          said: said.slice(0, MAX_SAID).trim(),
        });
      });
    });
  } finally {
    wrapped.release();
  }
}

/**
 * The most a dawg's file tools read of one file. A larger one is read in parts by a command
 * (`sed -n`), which the sandbox holds the same way.
 */
export const CONFINED_READ_MAX_BYTES = 32 * 1024 * 1024;

function readError(target: string, said: string): Error {
  const code = /no such file/i.test(said)
    ? "ENOENT"
    : /is a directory/i.test(said)
      ? "EISDIR"
      : /not permitted|permission denied/i.test(said)
        ? "EACCES"
        : null;
  if (code === null)
    return new FileAccessError(`${target} could not be read: ${said || "no reason given"}`);
  return Object.assign(new Error(`${code}: ${said}, open '${target}'`), {
    code,
    path: target,
    syscall: "open",
  });
}

/** Reads a whole file in the dawg's sandbox, as its commands would. */
export async function readInside(
  sandbox: SessionSandbox,
  target: string,
  signal?: AbortSignal,
  reads: readonly string[] = [],
): Promise<Buffer> {
  const file = path.resolve(target);
  const approved = await sandbox.approvedReads(file);
  const ran = await runInside(sandbox, `exec ${commandLine(["/bin/cat", "--", file])}`, {
    what: `(reading ${file})`,
    run: { writes: [], reads: [...reads, ...approved] },
    maxBytes: CONFINED_READ_MAX_BYTES,
    ...(signal === undefined ? {} : { signal }),
  });
  if (ran.cut) {
    throw new FileAccessError(
      `${file} is larger than a dawg's file tools read (${CONFINED_READ_MAX_BYTES / 1024 / 1024} MB). Read the part you need with a command, such as sed -n '1,200p'.`,
    );
  }
  if (ran.code !== 0) throw readError(file, ran.said);
  return ran.out;
}

/**
 * Where `target` really is, following its links one at a time, or null when one of them is in a
 * folder the dawg's commands write (it could have made it). What does not exist yet is taken as
 * written.
 */
export async function steadyPath(target: string, roots: readonly string[]): Promise<string | null> {
  let rest = path.resolve(target).split("/").filter(Boolean);
  let at = "/";
  let links = 0;
  while (rest.length > 0) {
    const [name, ...after] = rest as [string, ...string[]];
    const next = path.join(at, name);
    const info = await lstat(next).catch(() => null);
    if (info === null) return path.join(next, ...after);
    if (!info.isSymbolicLink()) {
      at = next;
      rest = after;
      continue;
    }
    if (roots.some((root) => isWithin(next, root)) || ++links > 40) return null;
    const to = await readlink(next);
    if (path.isAbsolute(to)) at = "/";
    rest = [...to.split("/").filter(Boolean), ...after];
  }
  return at;
}
