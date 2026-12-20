/**
 * Sandbox review, second round (2026-12-17): how dawg-code runs git for itself, in the engine and
 * in the app's main process: the facts a session starts with, the Changes pane, file lists,
 * worktrees. Nobody is asked before these, and git runs programs a repository's settings name:
 * `core.fsmonitor` and clean filters on a plain `git status`, hooks on a checkout. A sandboxed
 * command that got such settings in front of git would have them run as the person.
 *
 * - **Reading** (`withReadGit`) runs in a sandbox of its own on macOS, whether or not the command
 *   sandbox is on: everything is refused but reading files, starting programs, git-lfs's own
 *   storage and a temp folder made for that one read. No other writing, no network, no system
 *   service to ask for either. So a clean filter the person set up (git-lfs, a script) still works,
 *   and one that was planted can do nothing. It is a profile of dawg's own, not the command sandbox:
 *   that one lets its programs write the project, needs its proxy running, and the app's main
 *   process has none.
 * - **Changing** (`changeGit`): a worktree made or removed. With `within`, the same sandbox with
 *   those folders open to writing and the repository's settings and hooks closed: for what starts by
 *   itself while the command sandbox is on (an agent's worktree). Without it, git runs as the
 *   person's own would, hooks and filters included: for what the person asked for by a click.
 *
 * Both say `core.fsmonitor=false` and `safe.bareRepository=explicit` on git's line, which beat what a
 * repository says: the second keeps git from taking a plain folder that holds `HEAD`, `objects` and
 * `refs` for a repository. Where this sandbox cannot run (not a Mac, or already inside another
 * sandbox) those, and no hooks, are what is left.
 *
 * Only Node is imported here, and by what is imported: the app's main process loads this file without
 * the engine (`@dawg/engine/own-git`).
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeFolder } from "./remove-folder.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** What to run, for `execFile` or `spawn`: never a shell line. */
export interface GitCommand {
  file: string;
  args: string[];
}

/** Said over whatever the repository's own settings say; handed down to git's own children. */
const ALWAYS = ["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit"];
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const READING = [...ALWAYS, ...NO_HOOKS, "-c", "log.showSignature=false"];

/**
 * The variables for git asked to read: no lock taken, nobody asked, and no object fetched that a
 * partial clone lacks (the repository's settings say how, and it needs the network).
 */
export const READ_GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
} as const;

/** Nothing is allowed but what is listed: no writes, no network, no other process or service. */
const READ_PROFILE = [
  "(version 1)",
  "(deny default)",
  "(allow process-exec process-fork)",
  "(allow process-info* (target same-sandbox))",
  "(allow signal (target same-sandbox))",
  "(allow file-read* sysctl-read)",
  '(allow file-write-data file-ioctl (literal "/dev/null") (literal "/dev/dtracehelper"))',
  // git-lfs's clean filter keeps the file it read in its own store, which holds nothing that runs.
  String.raw`(allow file-write* (regex "/\\.git/(modules/.+/)?lfs(/.*)?$"))`,
].join("\n");

function quoted(text: string): string {
  return JSON.stringify(text);
}

/** The same, with folders open to writing, and what git would run from a repository closed. */
function changeProfile(within: ChangeWithin): string {
  const { writes, commonDir } = within;
  const open = writes.map((dir) => `(subpath ${quoted(real(dir))})`).join(" ");
  const common = real(commonDir);
  const closed = ["config", "config.worktree", "commondir", "hooks", "modules"]
    .map((name) => `(subpath ${quoted(path.join(common, name))})`)
    .join(" ");
  return [
    READ_PROFILE,
    `(allow file-write* (subpath ${quoted(common)}) ${open})`,
    `(deny file-write* file-write-create file-write-unlink ${closed})`,
  ].join("\n");
}

function real(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    const parent = path.dirname(dir);
    return parent === dir ? dir : path.join(real(parent), path.basename(dir));
  }
}

/** The answer of a small program, or null when it failed or took long. */
function answer(file: string, args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { cwd: "/", timeout: 10_000, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => resolve(error === null ? stdout : null),
    );
  });
}

/** The search going on, or the one that found git. One that did not is not kept: see `find`. */
let found: Promise<string | null> | null = null;

/**
 * The git to run inside the sandbox, or null when it did not run there: for good where there is no
 * sandbox, for now when this process is in one already or the machine was too busy to answer.
 */
async function find(): Promise<string | null> {
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) return null;
  const folder = (await answer("git", ["--exec-path"]))?.trim() ?? "";
  const own = path.join(folder, "git");
  const git = folder.startsWith("/") && existsSync(own) ? own : "git";
  const works = await answer(SANDBOX_EXEC, ["-p", READ_PROFILE, git, "--version"]);
  return works?.startsWith("git version") === true ? git : null;
}

/**
 * `find`, asked once while it finds git. On a Mac `/usr/bin/git` only looks up the developer tools'
 * git, and complains in a sandbox that it cannot note where it was; the one in git's own program
 * folder is asked for and run directly.
 */
async function sandboxedGit(): Promise<string | null> {
  found ??= find();
  const asked = found;
  const git = await asked;
  // An upgrade (Homebrew's) puts git in another folder while the app is open.
  const gone = git?.startsWith("/") === true && !existsSync(git);
  if ((git === null || gone) && found === asked) found = null;
  return gone ? sandboxedGit() : git;
}

/** Whether dawg-code's own git runs in its sandbox here (for tests, and the docs' claim). */
export async function ownGitIsSandboxed(): Promise<boolean> {
  return (await sandboxedGit()) !== null;
}

/** A git command, with what to call once it has ended: its temp folder goes then. */
export interface RunOnce extends GitCommand {
  done(): Promise<void>;
}

/**
 * Without a name to make one from, a Mac's `mktemp` takes the person's temp folder whatever TMPDIR
 * says, and that folder holds other programs' files. This one, first on a read's PATH, takes TMPDIR.
 */
const MKTEMP = `#!/bin/sh
flags= prefix=tmp
while getopts dqut:p: o; do
  case $o in
    t) prefix=$OPTARG ;;
    p) exec /usr/bin/mktemp "$@" ;;
    *) flags="$flags -$o" ;;
  esac
done
shift $((OPTIND - 1))
[ $# -gt 0 ] && exec /usr/bin/mktemp $flags "$@"
exec /usr/bin/mktemp $flags "$TMPDIR/$prefix.XXXXXXXXXX"
`;

const nothing = async () => {};

/**
 * The folder goes once its command has ended. A filter may have left something running, which can
 * still write in `temp`: with anything in there, the removal is held (./remove-folder.ts). Nearly
 * always it is empty, and the rest, which no filter can write, goes at once.
 */
async function tidy(dir: string, bin: string, temp: string): Promise<void> {
  try {
    await rmdir(temp);
    await rm(bin, { recursive: true, force: true });
    await rmdir(dir);
  } catch {
    await removeFolder(path.dirname(dir), path.basename(dir));
  }
}

/** `git` in the sandbox `profile` describes, with a temp folder of this one command's own. */
async function inSandbox(git: string, profile: string, args: readonly string[]): Promise<RunOnce> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-git-")));
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "mktemp"), MKTEMP, { mode: 0o755 });
  const temp = path.join(dir, "tmp");
  await mkdir(temp);
  const env = [`TMPDIR=${temp}`, `TMPPREFIX=${temp}/zsh`, `PATH=${bin}:${process.env.PATH ?? ""}`];
  const open = `${profile}\n(allow file-write* (subpath ${quoted(temp)}))`;
  return {
    file: SANDBOX_EXEC,
    args: ["-p", open, "/usr/bin/env", ...env, git, ...args],
    done: () => tidy(dir, bin, temp),
  };
}

/**
 * Where git starts the filters of the repository `cwd` is in, for one thing they may write there: a
 * Mac's bash (3.2) keeps a here-document in `/var/tmp`, whatever TMPDIR says, or, when it may not,
 * in the folder it runs in, for the moment it takes to open it. `/var/tmp` holds other programs'
 * here-documents, which a planted filter could write into; a project is the commands' to write
 * anyway. (The app's file watcher leaves these names out.)
 */
function hereDocumentsIn(cwd: string): string {
  let top = real(cwd);
  while (!existsSync(path.join(top, ".git"))) {
    if (path.dirname(top) === top) return "";
    top = path.dirname(top);
  }
  const at = top.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `\n(allow file-write* (regex ${quoted(`^${at}/sh-thd-[0-9]+$`)}))`;
}

/**
 * Git asked a question in `cwd`: `args` as they would follow `git`. Run with `READ_GIT_ENV`, then
 * `done()`: `withReadGit` does that.
 */
export async function readGit(args: readonly string[], cwd?: string): Promise<RunOnce> {
  const git = await sandboxedGit();
  if (git === null) return { file: "git", args: [...READING, ...args], done: nothing };
  const profile = READ_PROFILE + (cwd === undefined ? "" : hereDocumentsIn(cwd));
  return inSandbox(git, profile, [...READING, ...args]);
}

/** Asks git a question in `cwd` by way of `run`, and clears up after it. */
export async function withReadGit<T>(
  args: readonly string[],
  cwd: string,
  run: (command: GitCommand) => Promise<T>,
): Promise<T> {
  const command = await readGit(args, cwd);
  try {
    return await run(command);
  } finally {
    await command.done();
  }
}

export interface ChangeWithin {
  /** Folders git may write, beside the repository's own. */
  writes: readonly string[];
  /** The repository's own folder (`git rev-parse --git-common-dir`), absolute. */
  commonDir: string;
}

/** Git asked to change something: see above for what `within` is for. Call `done()` after. */
export async function changeGit(
  args: readonly string[],
  within: ChangeWithin | null,
): Promise<RunOnce> {
  if (within === null) return { file: "git", args: [...ALWAYS, ...args], done: nothing };
  const git = await sandboxedGit();
  // Nobody asked for this one, and it cannot be held: no hook runs.
  if (git === null) {
    return { file: "git", args: [...ALWAYS, ...NO_HOOKS, ...args], done: nothing };
  }
  return inSandbox(git, changeProfile(within), [...ALWAYS, ...args]);
}

/**
 * The same two settings for a git this process does not start itself (gh and glab run their own),
 * as variables, after any the environment already sets that way. Nothing to add when they are there.
 */
export function gitSettingsEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const before = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  const count = Number.isInteger(before) && before > 0 ? before : 0;
  if (count >= 2 && env[`GIT_CONFIG_KEY_${count - 1}`] === "safe.bareRepository") return {};
  return {
    GIT_CONFIG_COUNT: String(count + 2),
    [`GIT_CONFIG_KEY_${count}`]: "core.fsmonitor",
    [`GIT_CONFIG_VALUE_${count}`]: "false",
    [`GIT_CONFIG_KEY_${count + 1}`]: "safe.bareRepository",
    [`GIT_CONFIG_VALUE_${count + 1}`]: "explicit",
  };
}
