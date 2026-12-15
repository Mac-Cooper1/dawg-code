/**
 * How a dawg's file tools read and write (Phase 6, milestone 3): inside its sandbox, never by the
 * engine itself. The permission check sees where a path leads when the call is judged; the dawg's
 * own commands, one left running in the background, could swap a folder of its home for a link to
 * somewhere else before the file is read or written. Read or written by a process the sandbox
 * holds, the file can only be one its commands may read or write, whatever was swapped and when.
 *
 * It is the session's file access (../contracts/client-access.ts), the seam an editor's buffers
 * use. Where the sandbox cannot run, a dawg's files are neither read nor written.
 *
 * Writes come in two kinds:
 * - In its home or a folder granted for writing, a name that is not protected: written with the
 *   rules its commands have, where the protected names (`.git/hooks`, `.mcp.json`) stay closed.
 * - A protected name the person said yes to, or a file elsewhere they said yes to (review): written
 *   with that one real path open and nothing else. The path is found by following its links one by
 *   one; a link in a place the dawg's commands write could be the dawg's, so none is followed
 *   there. The sandbox then refuses the write if anything on the way changed since.
 *
 * The bytes go to a file in the dawg's own temp folder, which no other dawg's commands read, and a
 * sandboxed shell copies them beside the file and moves the copy into place: a reader sees the old
 * file or the new, never half.
 */
import { randomBytes } from "node:crypto";
import { lstat, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type FileAccess, FileAccessError } from "../contracts/client-access.ts";
import { isWithin, protectedKind } from "../permissions/paths.ts";
import { quoted, readInside, runInside, steadyPath } from "../sandbox/inside.ts";
import type { ConfinedRun, SessionSandbox } from "../sandbox/session.ts";

export interface ConfinedFilesInput {
  /** The session's sandbox, when it has one. */
  sandbox(): SessionSandbox | null;
  /** Where the dawg's commands write now: its home, folders granted for writing, its temp. */
  writable(): readonly string[];
}

/** The real path of each folder its commands write: where a link may be the dawg's. */
async function realRoots(input: ConfinedFilesInput): Promise<string[]> {
  const roots = await Promise.all(
    input.writable().map((dir) => realpath(dir).catch(() => path.resolve(dir))),
  );
  const temp = input.sandbox()?.tempFolder() ?? null;
  if (temp !== null) roots.push(await realpath(temp).catch(() => temp));
  return roots;
}

/** A dawg's file access: everything read and written through its sandbox. */
export function confinedFiles(input: ConfinedFilesInput): FileAccess {
  const sandboxNow = (): SessionSandbox => {
    const sandbox = input.sandbox();
    if (sandbox === null) {
      throw new FileAccessError("A dawg's files are read and written only in its sandbox.");
    }
    return sandbox;
  };

  /**
   * What one write may touch: null for the rules its commands have (its folders, protected names
   * closed), or the one real path (and the copy beside it) for anything else.
   */
  const placeFor = async (
    target: string,
  ): Promise<{ file: string; run: ConfinedRun | undefined }> => {
    const lexical = path.resolve(target);
    const ownFolder = input.writable().some((dir) => isWithin(lexical, path.resolve(dir)));
    if (ownFolder && protectedKind(lexical) === null) {
      // Written through a link as the disk would be; the sandbox decides where that may be.
      return { file: await realpath(lexical).catch(() => lexical), run: undefined };
    }
    const file = await steadyPath(lexical, await realRoots(input));
    if (file === null) {
      throw new FileAccessError(
        `${lexical} leads through a link in the dawg's own folders, so it is not written. Write it by its own path.`,
      );
    }
    return { file, run: { writes: [file] } };
  };

  const writeBytes = async (
    target: string,
    bytes: Uint8Array,
    mode: number | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const sandbox = sandboxNow();
    await sandbox.host.start();
    const temp = sandbox.tempFolder();
    if (temp === null) throw new FileAccessError("The dawg's sandbox has no temp folder.");
    const { file, run } = await placeFor(target);
    const staged = path.join(temp, `.dawg-write-${randomBytes(8).toString("hex")}`);
    await writeFile(staged, bytes, { mode: 0o600, flag: "wx" });
    const beside = path.join(path.dirname(file), `.dawg-${randomBytes(6).toString("hex")}.tmp`);
    const script = [
      "set -e",
      "set -o noclobber",
      `beside=${quoted(beside)}`,
      `file=${quoted(file)}`,
      // Whatever fails, the copy beside the file does not stay; once moved, it is the file.
      `trap 'rm -f -- "$beside"' EXIT`,
      `if [ -d "$file" ]; then echo 'It is a folder.' >&2; exit 3; fi`,
      // Not there, or not to be looked at: only "not there" goes on (a refused look would make
      // the test above pass in silence).
      `if [ ! -e "$file" ] && [ ! -L "$file" ]; then`,
      `  said=$(ls -d -- "$file" 2>&1 >/dev/null) || true`,
      `  case "$said" in ""|*"No such file"*) ;; *) echo "It cannot be looked at: $said" >&2; exit 4;; esac`,
      "fi",
      `cat -- ${quoted(staged)} > "$beside"`,
      ...(mode === undefined ? [] : [`chmod ${(mode & 0o7777).toString(8)} "$beside"`]),
      `mv -f -- "$beside" "$file"`,
    ].join("\n");
    try {
      const ran = await runInside(sandbox, script, {
        what: `(writing ${file})`,
        // The one path, and the copy beside it, are written and looked at, and nothing else:
        // `cat` looks at what it writes to, `rm` and `mv` at what they remove and replace (macOS
        // 26 checks this where the folder is closed for reading).
        ...(run === undefined ? {} : { run: { writes: [file, beside], reads: [file, beside] } }),
        ...(signal === undefined ? {} : { signal }),
      });
      if (ran.code !== 0) throw new FileAccessError(ran.said || `exit code ${ran.code}`);
    } finally {
      await rm(staged, { force: true }).catch(() => {});
    }
    return true;
  };

  return {
    async readBytes(target, signal) {
      return readInside(sandboxNow(), target, signal);
    },
    async readText(target, signal) {
      return (await readInside(sandboxNow(), target, signal)).toString("utf8");
    },
    writeText: (target, text, signal) =>
      writeBytes(target, Buffer.from(text, "utf8"), undefined, signal),
    writeBytes,
    async makeDirectory(dir, signal) {
      const sandbox = sandboxNow();
      const lexical = path.resolve(dir);
      const ownFolder = input.writable().some((root) => isWithin(lexical, path.resolve(root)));
      let script = `mkdir -p -- ${quoted(lexical)}`;
      let run: ConfinedRun | undefined;
      if (!ownFolder || protectedKind(lexical) !== null) {
        // Each folder that is not there yet, and nothing else.
        const real = await steadyPath(lexical, await realRoots(input));
        if (real === null) {
          throw new FileAccessError(
            `${lexical} leads through a link in the dawg's own folders, so it is not made.`,
          );
        }
        const missing: string[] = [];
        for (let at = real; at !== "/"; at = path.dirname(at)) {
          if ((await lstat(at).catch(() => null)) !== null) break;
          missing.unshift(at);
        }
        if (missing.length === 0) return true;
        script = missing.map((folder) => `mkdir -- ${quoted(folder)}`).join(" && ");
        // Each one made, and looked at, and nothing else.
        run = { writes: missing, reads: missing };
      }
      const ran = await runInside(sandbox, script, {
        what: "(making a folder)",
        ...(run === undefined ? {} : { run }),
        ...(signal === undefined ? {} : { signal }),
      });
      if (ran.code !== 0) throw new FileAccessError(ran.said || `exit code ${ran.code}`);
      return true;
    },
  };
}
