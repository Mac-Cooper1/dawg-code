/**
 * How a dawg's file tools write in its own folders (Phase 6, milestone 3): inside its sandbox. The
 * permission check sees where a path leads when the call is judged; the dawg's own commands, one
 * left running in the background, could swap a folder of its home for a link to somewhere else
 * before the file is written. Written by a process the sandbox holds, the write can land only where
 * its commands may write, whatever was swapped and whenever.
 *
 * It is the session's file access (../contracts/client-access.ts), the seam an editor's buffers
 * use. Only what is written in its home or a folder granted for writing goes this way; a write
 * elsewhere, which the person approved, goes to the disk as before: nothing of the dawg's is on its
 * way. Where the sandbox cannot run, the file tools write as they did, and the check alone stands.
 *
 * The bytes go to a file in the dawg's own temp folder, which no other dawg's commands read, and
 * a sandboxed shell copies them beside the file and moves the copy into place: a reader sees the
 * old file or the new, never half.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type FileAccess, FileAccessError } from "../contracts/client-access.ts";
import { isWithin, protectedKind } from "../permissions/paths.ts";
import type { SessionSandbox } from "../sandbox/session.ts";

/** Longest a write waits for the sandboxed shell; a write of a few MB takes milliseconds. */
const WRITE_TIMEOUT_MS = 60_000;
/** Bytes of what the shell said that are kept, for the message. */
const MAX_SAID = 2_000;

function quoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface ConfinedFilesInput {
  /** The session's sandbox, when it has one. */
  sandbox(): SessionSandbox | null;
  /** Where the dawg's commands write now: its home and folders granted for writing. */
  writable(): readonly string[];
}

/** Runs a script in the session's sandbox and waits for it. Rejects with what it said. */
async function runConfined(
  sandbox: SessionSandbox,
  script: string,
  what: string,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const wrapped = await sandbox.wrap({
    script,
    commandText: what,
    shell: "/bin/bash",
    cwd,
    workingDirectories: [],
    ...(signal === undefined ? {} : { signal }),
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/bin/bash", ["-c", wrapped.command], {
        cwd,
        stdio: ["ignore", "ignore", "pipe"],
        signal: signal ?? AbortSignal.timeout(WRITE_TIMEOUT_MS),
      });
      let said = "";
      child.stderr.on("data", (chunk: Buffer) => {
        if (said.length < MAX_SAID) said += chunk.toString("utf8");
      });
      child.once("error", (error) => reject(error));
      child.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new FileAccessError(said.trim().slice(0, MAX_SAID) || `exit code ${code}`));
      });
    });
  } finally {
    wrapped.release();
  }
}

/** A dawg's file access: writes in its own folders through its sandbox, the rest as usual. */
export function confinedFiles(input: ConfinedFilesInput): FileAccess {
  /** The sandbox, when this write is the dawg's own and the sandbox can hold it. */
  const holder = (target: string): SessionSandbox | null => {
    const sandbox = input.sandbox();
    if (sandbox === null || !sandbox.host.availability().available) return null;
    // As written: a path that only leads into its folders through a link it made is not let out.
    const lexical = path.resolve(target);
    // A protected name (`.git/hooks`, `.mcp.json`) the person said yes to stays closed to the
    // sandbox: it is written as before.
    if (protectedKind(lexical) !== null) return null;
    return input.writable().some((dir) => isWithin(lexical, path.resolve(dir))) ? sandbox : null;
  };

  const writeBytes = async (
    target: string,
    bytes: Uint8Array,
    mode: number | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const sandbox = holder(target);
    if (sandbox === null) return false;
    await sandbox.host.start();
    const temp = sandbox.tempFolder();
    if (temp === null) return false;
    // Written through a link as the disk would be; the sandbox decides where that may be.
    const lexical = path.resolve(target);
    const destination = await realpath(lexical).catch(() => lexical);
    const staged = path.join(temp, `.dawg-write-${randomBytes(8).toString("hex")}`);
    await writeFile(staged, bytes, { mode: 0o600, flag: "wx" });
    const beside = path.join(
      path.dirname(destination),
      `.dawg-${randomBytes(6).toString("hex")}.tmp`,
    );
    const script = [
      "set -e",
      `beside=${quoted(beside)}`,
      // Whatever fails, the copy beside the file does not stay; once moved, it is the file.
      `trap 'rm -f -- "$beside"' EXIT`,
      `if [ -d ${quoted(destination)} ]; then echo 'It is a folder.' >&2; exit 3; fi`,
      `cat -- ${quoted(staged)} > "$beside"`,
      ...(mode === undefined ? [] : [`chmod ${(mode & 0o7777).toString(8)} "$beside"`]),
      `mv -f -- "$beside" ${quoted(destination)}`,
    ].join("\n");
    try {
      await runConfined(sandbox, script, `(writing ${destination})`, temp, signal);
    } finally {
      await rm(staged, { force: true }).catch(() => {});
    }
    return true;
  };

  return {
    readText: async () => null,
    writeText: (target, text, signal) =>
      writeBytes(target, Buffer.from(text, "utf8"), undefined, signal),
    writeBytes,
    async makeDirectory(dir, signal) {
      const sandbox = holder(dir);
      if (sandbox === null) return false;
      await sandbox.host.start();
      const temp = sandbox.tempFolder();
      if (temp === null) return false;
      await runConfined(
        sandbox,
        `mkdir -p -- ${quoted(path.resolve(dir))}`,
        "(making a folder)",
        temp,
        signal,
      );
      return true;
    },
  };
}
