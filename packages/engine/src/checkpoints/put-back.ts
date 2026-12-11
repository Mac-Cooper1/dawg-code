/**
 * Review fix (round 8): the last steps of a restore, made by a short-lived helper process.
 *
 * A check of a path and a change made by that path can never be one step in Node (it has no
 * `openat` or `renameat`): whatever swaps a folder for a symbolic link in between wins. So the
 * changes are made by a helper that first enters each file's folder (`chdir`), checks that the
 * folder it is in is the one the restore checked, and from then on uses bare names only: a later
 * swap of the path can no longer move the work, since the helper stays in the folder it entered.
 *
 * One helper per restore, not per file. It is this very executable run as plain Node
 * (`process.execPath`, with `ELECTRON_RUN_AS_NODE=1` under Electron, nothing else in its
 * environment), its source passed with `-e`, so nothing has to be found inside a packed app. It
 * reads the steps as JSON on stdin (paths to the store's own copies, each checked against the hash
 * it is named by) and answers on stdout in JSON lines. It has a time limit and is killed past it.
 * If it cannot start or fails, the restore fails with a sentence: the files are never written
 * another way. After a failure a second, short run removes the temporary files the first
 * announced, in their pinned folders, so none is left in the project.
 */
import { spawn } from "node:child_process";
import path from "node:path";

/** One change on the disk. */
export interface DiskStep {
  /** The nearest folder on the way to the file that exists: a real path, no link in it. */
  base: string;
  /** Folders to make under `base`, one name at a time, down to the file's folder. */
  make: string[];
  /** The file's own name in its folder. */
  name: string;
  action: "write" | "delete";
  /**
   * `write`: the store's saved copy to write (absolute), the sha-256 it is named by, and the
   * permission bits, if known. The copy is opened without following a link and its bytes are
   * written only when they have that hash.
   */
  source?: string;
  hash?: string;
  mode?: number | null;
}

/** What became of a step: made, or left as it was and why. */
export type DiskResult = { done: true } | { skipped: string };

/** The helper could not start, did not finish, or answered something else. */
export class PutBackFailed extends Error {
  override name = "PutBackFailed";
  /** What the helper reported before it failed, step by step; absent for the rest. */
  readonly partial: (DiskResult | undefined)[];
  /** Whether the step under way may have been made though `partial` does not say so. */
  readonly uncertain: boolean;
  /** A folder where one of the helper's temporary files may be left, if any. */
  readonly leftIn: string | null;

  constructor(
    message: string,
    partial: (DiskResult | undefined)[],
    extra: { uncertain?: boolean; leftIn?: string | null } = {},
  ) {
    super(message);
    this.partial = partial;
    this.uncertain = extra.uncertain ?? false;
    this.leftIn = extra.leftIn ?? null;
  }
}

/** How long one helper may take for all of a restore's files before it is killed. */
export const PUT_BACK_MS = 120_000;

/** How long the clean-up after a failed helper may take. */
export const CLEAN_UP_MS = 15_000;

/**
 * The helper's temporary files, as the Write tool's (`../tools/files/atomic-write.ts`): always 22
 * bytes, so a file whose name has the most a folder allows (255) can still be written.
 */
export const TEMP_NAME = /^\.dawg-[0-9a-f]{12}\.tmp$/;

/** The most the helper may print: two short lines per step, and a little more. */
const OUTPUT_PER_STEP = 2048;

/** Why a step is left as it was, as the restore's skipped list says it. */
const MOVED =
  "a symbolic link took the place of its folder, or of one on the way, while it was being put back, so it was left as it is";
const IN_WAY =
  "a symbolic link, or something else, got in its way while it was being put back, so it was left as it is";
const COPY_CHANGED =
  "its saved copy was changed or replaced since it was saved, so it was left as it is";
const COPY_GONE = "its saved copy is gone";

/** For tests: where the helper waits, reading a pipe, at one step (see `PutBackOptions.hold`). */
export type HoldPoint = "entered" | "written" | "placed";

/**
 * The helper, as plain CommonJS for `node -e`. Steps run in order. Before a step changes anything
 * it announces it (`{"begin":i}`, with the temporary file's name before that file exists), then
 * answers with its result, so that after a kill a clean-up run knows what may be left and whether
 * the step under way was made. `process.cwd()` is read once right after each `chdir` (Node caches
 * it until the next one).
 */
const HELPER = `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
const MOVED = ${JSON.stringify(MOVED)};
const IN_WAY = ${JSON.stringify(IN_WAY)};
const COPY_CHANGED = ${JSON.stringify(COPY_CHANGED)};
const COPY_GONE = ${JSON.stringify(COPY_GONE)};
const LIMIT = 64 * 1024 * 1024;
const chunks = [];
let size = 0;
process.stdin.on("data", (chunk) => {
  size += chunk.length;
  if (size > LIMIT) process.exit(3);
  chunks.push(chunk);
});
process.stdin.on("end", () => {
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (Array.isArray(input.cleanup)) {
    for (const entry of input.cleanup) say(cleanUp(entry));
    return;
  }
  const hold = (point, i) => {
    if (input.hold && input.hold.point === point && input.hold.step === i) fs.readFileSync(input.hold.path);
  };
  input.steps.forEach((step, i) => say(run(step, i, hold)));
});
function say(value) {
  fs.writeSync(1, JSON.stringify(value) + "\\n");
}
function lstat(name) {
  try { return fs.lstatSync(name); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
// Enters a folder and says whether it is the one expected: a link put in its place, or in the
// place of a folder on the way, leads elsewhere, and the folder entered is then another.
function enter(dir, expected) {
  process.chdir(dir);
  return process.cwd() === expected;
}
// A file's bytes, read through a descriptor opened without following a link, when they have
// the hash expected; else why not.
function readExact(file, hash) {
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
  } catch (error) {
    if (error.code === "ENOENT") return { skipped: COPY_GONE };
    if (error.code === "ELOOP") return { skipped: COPY_CHANGED };
    throw error;
  }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) return { skipped: COPY_CHANGED };
    const bytes = Buffer.alloc(info.size);
    let at = 0;
    while (at < bytes.length) {
      const got = fs.readSync(fd, bytes, at, bytes.length - at, at);
      if (got === 0) break;
      at += got;
    }
    if (at !== bytes.length) return { skipped: COPY_CHANGED };
    if (createHash("sha256").update(bytes).digest("hex") !== hash) return { skipped: COPY_CHANGED };
    return { bytes };
  } finally {
    fs.closeSync(fd);
  }
}
function run(step, i, hold) {
  try {
    let bytes = null;
    if (step.action === "write") {
      const saved = readExact(step.source, step.hash);
      if (saved.bytes === undefined) return saved;
      bytes = saved.bytes;
    }
    if (!enter(step.base, step.base)) return { skipped: MOVED };
    let here = step.base;
    for (const name of step.make) {
      if (step.action === "delete") return { done: true };
      try { fs.mkdirSync(name); } catch (error) { if (error.code !== "EEXIST") throw error; }
      here = path.join(here, name);
      if (!enter(name, here)) return { skipped: MOVED };
    }
    hold("entered", i);
    // From here on, bare names in the folder entered.
    if (step.action === "delete") {
      const info = lstat(step.name);
      if (info === null) return { done: true };
      if (!info.isFile()) return { skipped: info.isSymbolicLink() ? IN_WAY : "it is not a regular file now" };
      say({ begin: i });
      fs.unlinkSync(step.name);
      hold("placed", i);
      return { done: true };
    }
    // The same 22 bytes as the Write tool's temporary files, whatever the file's name.
    const temp = ".dawg-" + randomBytes(6).toString("hex") + ".tmp";
    say({ begin: i, temp });
    let fd;
    try {
      fd = fs.openSync(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, step.mode == null ? 0o666 : step.mode);
    } catch (error) {
      if (error.code === "EEXIST" || error.code === "ELOOP") return { skipped: IN_WAY };
      throw error;
    }
    let placed = false;
    try {
      let at = 0;
      while (at < bytes.length) at += fs.writeSync(fd, bytes, at, bytes.length - at);
      fs.fsyncSync(fd);
      if (step.mode != null) fs.fchmodSync(fd, step.mode);
      const written = fs.fstatSync(fd);
      hold("written", i);
      fs.closeSync(fd);
      fd = undefined;
      const now = lstat(temp);
      if (now === null || now.ino !== written.ino || now.dev !== written.dev) return { skipped: IN_WAY };
      const there = lstat(step.name);
      if (there !== null && !there.isFile()) {
        return { skipped: there.isSymbolicLink() ? IN_WAY : "it is not a regular file now" };
      }
      fs.renameSync(temp, step.name);
      placed = true;
      hold("placed", i);
      return { done: true };
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      if (!placed) try { fs.unlinkSync(temp); } catch {}
    }
  } catch (error) {
    if (error && (error.code === "EACCES" || error.code === "EPERM")) return { skipped: "permission was refused" };
    return { failed: String((error && error.message) || error).slice(0, 300) };
  }
}
// After a helper was killed or failed: in the step's folder, entered and checked as before,
// removes the temporary file announced if it is a plain file by that very name, and for the step
// that was under way says whether it was made. Never makes a folder.
function cleanUp(entry) {
  try {
    if (!enter(entry.base, entry.base)) return { reached: false };
    let here = entry.base;
    for (const name of entry.make) {
      const info = lstat(name);
      if (info === null || !info.isDirectory()) return { reached: true, clean: true, placed: false };
      here = path.join(here, name);
      if (!enter(name, here)) return { reached: false };
    }
    let clean = true;
    let had = false;
    if (typeof entry.temp === "string") {
      const info = lstat(entry.temp);
      if (info !== null) {
        had = true;
        if (info.isFile()) fs.unlinkSync(entry.temp);
        else clean = false;
      }
    }
    let placed = false;
    if (entry.check) {
      if (entry.action === "delete") placed = lstat(entry.name) === null;
      else if (!had) placed = readExact(entry.name, entry.hash).bytes !== undefined;
    }
    return { reached: true, clean, placed };
  } catch (error) {
    return { reached: false };
  }
}
`;

export interface PutBackOptions {
  /** For tests: the executable to run (default `process.execPath`). */
  execPath?: string;
  /** For tests: `PUT_BACK_MS`. */
  timeoutMs?: number;
  /** For tests: `CLEAN_UP_MS`. */
  cleanUpMs?: number;
  /**
   * For tests: the helper reads the pipe at `path` (waiting until it is written to, or until it
   * is killed) at step `step`: once in its folder (`entered`), with the temporary file written
   * (`written`), or once the change is made but not yet answered (`placed`).
   */
  hold?: { point: HoldPoint; step: number; path: string };
}

/** The helper's answer to one clean-up entry. */
interface CleanAnswer {
  reached: boolean;
  clean: boolean;
  placed: boolean;
}

/**
 * Makes `steps` with one helper process; their results, in order. Rejects with `PutBackFailed`
 * when the helper cannot start, is killed, ends early or answers something malformed. Then a
 * second, short helper run removes the temporary files it announced, the same pinned way, and
 * says whether the step under way was made; `partial` holds what is known to be done.
 */
export async function putBackAll(
  steps: readonly DiskStep[],
  options: PutBackOptions = {},
): Promise<DiskResult[]> {
  if (steps.length === 0) return [];
  const results: (DiskResult | undefined)[] = steps.map(() => undefined);
  /** Steps begun, with the temporary file each announced (null for a delete). */
  const begun = new Map<number, string | null>();
  let received = 0;
  const timeoutMs = options.timeoutMs ?? PUT_BACK_MS;
  const why = await runHelper(
    { steps, ...(options.hold === undefined ? {} : { hold: options.hold }) },
    steps.length * 2,
    timeoutMs,
    options.execPath,
    (value) => {
      if (value.begin !== undefined) {
        const temp = value.temp;
        if (value.begin !== received || begun.has(received)) return false;
        if (temp !== undefined && (typeof temp !== "string" || !TEMP_NAME.test(temp))) return false;
        begun.set(received, typeof temp === "string" ? temp : null);
        return true;
      }
      const result = parseResult(value);
      if (result === null || received >= steps.length) return false;
      results[received++] = result;
      return true;
    },
  );
  if (why === null && received === steps.length) return results as DiskResult[];

  // Clean up: every temporary file announced by a step not known to be done, and the step under
  // way (begun, unanswered) checked.
  const pending = received < steps.length && begun.has(received) ? received : null;
  const entries: { index: number; entry: Record<string, unknown> }[] = [];
  for (const [index, temp] of begun) {
    const result = results[index];
    if (index !== pending && (temp === null || (result !== undefined && "done" in result))) {
      continue;
    }
    const step = steps[index] as DiskStep;
    entries.push({
      index,
      entry: {
        base: step.base,
        make: step.make,
        name: step.name,
        action: step.action,
        hash: step.hash,
        temp,
        check: index === pending,
      },
    });
  }
  let uncertain = false;
  let leftIn: string | null = null;
  if (entries.length > 0) {
    const answers: CleanAnswer[] = [];
    await runHelper(
      { cleanup: entries.map((e) => e.entry) },
      entries.length,
      options.cleanUpMs ?? CLEAN_UP_MS,
      options.execPath,
      (value) => {
        if (typeof value.reached !== "boolean" || answers.length >= entries.length) return false;
        answers.push({
          reached: value.reached,
          clean: value.reached && value.clean === true,
          placed: value.reached && value.placed === true,
        });
        return true;
      },
    );
    for (const [k, { index, entry }] of entries.entries()) {
      const answer = answers[k];
      const step = steps[index] as DiskStep;
      if (answer === undefined || !answer.clean) {
        if (entry.temp !== null) leftIn ??= path.join(step.base, ...step.make);
      }
      if (index !== pending) continue;
      if (answer === undefined || !answer.reached) uncertain = true;
      else if (answer.placed) results[index] = { done: true };
    }
  }
  throw new PutBackFailed(
    `The process that puts files back failed: ${why ?? "it stopped early"}.`,
    results,
    { uncertain, leftIn },
  );
}

/**
 * Runs the helper once with `input` on its standard input, handing each line of its answer to
 * `onLine` (false: not understood). Null when it ran to the end and said `lines` lines at most;
 * else why not.
 */
async function runHelper(
  input: unknown,
  lines: number,
  timeoutMs: number,
  execPath: string | undefined,
  onLine: (value: Record<string, unknown>) => boolean,
): Promise<string | null> {
  const env: NodeJS.ProcessEnv =
    process.versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" };
  const limit = 64 * 1024 + OUTPUT_PER_STEP * lines;
  let out = "";
  let err = "";
  let killed = false;
  let malformed = false;
  let said = 0;

  const ended = await new Promise<{ code: number | null; signal: string | null; error?: Error }>(
    (resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(execPath ?? process.execPath, ["-e", HELPER], {
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        resolve({ code: null, signal: null, error: error as Error });
        return;
      }
      const timer = setTimeout(() => {
        killed = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      const reject = () => {
        malformed = true;
        child.kill("SIGKILL");
      };
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (malformed) return;
        out += chunk;
        if (out.length > limit) return reject();
        let newline = out.indexOf("\n");
        while (newline >= 0) {
          const line = out.slice(0, newline);
          out = out.slice(newline + 1);
          let value: unknown;
          try {
            value = JSON.parse(line);
          } catch {
            return reject();
          }
          if (typeof value !== "object" || value === null || said >= lines) return reject();
          said++;
          if (!onLine(value as Record<string, unknown>)) return reject();
          newline = out.indexOf("\n");
        }
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        if (err.length < 2000) err += chunk;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ code: null, signal: null, error });
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify(input));
    },
  );

  if (ended.error !== undefined) return `it could not be started (${ended.error.message})`;
  if (killed) {
    const time = timeoutMs < 1000 ? `${timeoutMs} ms` : `${Math.round(timeoutMs / 1000)} s`;
    return `it took longer than ${time} and was stopped`;
  }
  if (malformed) return "its answer was not understood";
  if (ended.code !== 0) {
    const first = err.trim().split("\n")[0]?.slice(0, 200) ?? "";
    return `it stopped early (${ended.signal ?? `exit code ${ended.code}`}${first === "" ? "" : `: ${first}`})`;
  }
  return null;
}

/** One result line of the helper's answer, or null when it is not one. */
function parseResult(r: Record<string, unknown>): DiskResult | null {
  if (r.done === true) return { done: true };
  if (typeof r.skipped === "string") return { skipped: r.skipped.slice(0, 500) };
  if (typeof r.failed === "string") return { skipped: r.failed.slice(0, 500) };
  return null;
}
