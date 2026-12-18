/**
 * Sandbox review, second round (2026-12-17): where the git repository of a working directory keeps
 * what git runs or is told, found afresh for each command's profile, so the sandbox can name those
 * places and nothing else. A pattern such as "`config` anywhere in `.git`" also names branches
 * (`.git/refs/heads/config`) and their logs.
 *
 * - Its git folders: `.git` itself, or the folder a `.git` file leads to and the one it shares (a
 *   linked worktree, a submodule's checkout). In each, `config`, `config.worktree`, `commondir` and
 *   `hooks`.
 * - Where its submodules' folders are, at `modules/<name>` with any number of slashes in the name:
 *   the folders that hold them, in which nothing new is made (./profile-rules.ts names what is kept
 *   in the submodules' own). A list of every submodule would make a profile that takes seconds to
 *   read where there are many.
 * - What its settings send git to inside the project: the folder of hooks (`core.hooksPath`), and
 *   settings files included from others (`include.path`). Git is asked for them in dawg-code's own
 *   sandbox (./own-git.ts), so nothing of the repository's runs.
 * - A hook that is a link to a script in the project: the script.
 */
import { execFile } from "node:child_process";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { diskFolded } from "../permissions/fold.ts";
import { isWithin } from "../permissions/paths.ts";
import { READ_GIT_ENV, withReadGit } from "./own-git.ts";

/** Folders looked into for submodules, and linked worktrees whose own are looked for. */
const MAX_FOLDERS = 4_000;
const MAX_WORKTREES = 200;
/** Links among one folder's hooks that are followed. */
const MAX_HOOKS = 100;
const GIT_FILE_BYTES = 4_096;
const GIT_TIMEOUT_MS = 5_000;

/** In a git folder: what makes git run something, or look for it elsewhere. */
export const GIT_SETTINGS = ["config", "config.worktree", "commondir", "hooks"] as const;

export interface GitPlaces {
  /** Files and folders to keep from writing, with all below them: absolute, where they really are. */
  readOnly: string[];
  /** The git folders (`.git`, and what a `.git` file leads to), absolute, where they really are. */
  folders: string[];
  /** Folders that hold submodules' git folders and are not one: nothing new is made in them. */
  holders: string[];
  /** Folders of submodules that could not be walked whole: nothing in them is written. */
  closed: string[];
  /** Names on the way to one of `readOnly` through a link in the project: not made anew. */
  names: string[];
}

/** The places of a folder that is in no repository, or whose repositories nothing is kept of. */
export const NO_GIT: GitPlaces = {
  readOnly: [],
  folders: [],
  holders: [],
  closed: [],
  names: [],
};

type Kind = "folder" | "file" | "link" | null;

async function kindOf(p: string): Promise<Kind> {
  try {
    const info = await lstat(p);
    if (info.isDirectory()) return "folder";
    if (info.isSymbolicLink()) return "link";
    return info.isFile() ? "file" : null;
  } catch {
    return null;
  }
}

async function realOf(p: string): Promise<string | null> {
  return realpath(p).catch(() => null);
}

/** The one line of a small file git keeps a path in (`.git`, `commondir`), or null. */
async function pathIn(file: string, prefix = ""): Promise<string | null> {
  const handle = await open(file, "r").catch(() => null);
  if (handle === null) return null;
  try {
    const buffer = Buffer.alloc(GIT_FILE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    if (!text.startsWith(prefix)) return null;
    const said = text.slice(prefix.length).replace(/[\r\n]+$/, "");
    return said.trim() === "" ? null : said.replace(/^ +/, "");
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function isGitFolder(dir: string): Promise<boolean> {
  const [head, objects, refs] = await Promise.all(
    ["HEAD", "objects", "refs"].map((name) => kindOf(path.join(dir, name))),
  );
  return head !== null && objects !== null && refs !== null;
}

/**
 * The git folder of `dir`, looked for as git does: there, then in each folder above. A `.git` that
 * is missing a piece counts all the same: a command can take `.git/HEAD` away and put it back, and
 * what it may write must not depend on that.
 */
export async function gitFolderOf(
  dir: string,
): Promise<{ top: string | null; folder: string } | null> {
  for (let at = dir; ; at = path.dirname(at)) {
    const own = path.join(at, ".git");
    const kind = await kindOf(own);
    if (kind === "file") {
      const target = await pathIn(own, "gitdir:");
      const folder = target === null ? null : await realOf(path.resolve(at, target));
      // One that leads nowhere stops git too.
      return folder === null ? null : { top: at, folder };
    }
    const folder = kind === null ? null : await realOf(own);
    if (folder !== null) return { top: at, folder };
    if (await isGitFolder(at)) return { top: null, folder: at };
    if (path.dirname(at) === at) return null;
  }
}

/** A submodule with one of these in its name needs its settings named one by one. */
const LIKE_REFS = /\/(?:refs|logs)\//;

/**
 * Walks a git folder's `modules` for the submodules in it, theirs included, adding to `places`.
 * Never into a submodule's objects or branches.
 */
async function submodules(modules: string, places: GitPlaces, left: { folders: number }) {
  // Not there: it cannot be made either.
  if ((await kindOf(modules)) !== "folder") return;
  let level = [modules];
  const holders: string[] = [];
  while (level.length > 0) {
    const next: string[] = [];
    for (const at of level) {
      if (left.folders-- <= 0) {
        places.closed.push(modules);
        return;
      }
      const entries = await readdir(at, { withFileTypes: true }).catch(() => []);
      const has = (name: string, folder: boolean) =>
        entries.some((entry) => entry.name === name && entry.isDirectory() === folder);
      // `modules` itself holds them, whatever is in it.
      if (at !== modules && has("HEAD", false)) {
        if (LIKE_REFS.test(diskFolded(`${at.slice(modules.length)}/`))) {
          places.readOnly.push(...GIT_SETTINGS.map((name) => path.join(at, name)));
        }
        if (has("modules", true)) next.push(path.join(at, "modules"));
        continue;
      }
      holders.push(at);
      for (const entry of entries) if (entry.isDirectory()) next.push(path.join(at, entry.name));
    }
    level = next;
  }
  places.holders.push(...holders);
}

/** Where links in a folder of hooks lead. */
async function linkedHooks(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const links = entries.filter((entry) => entry.isSymbolicLink()).slice(0, MAX_HOOKS);
  const real = await Promise.all(links.map((entry) => realOf(path.join(dir, entry.name))));
  return real.filter((p): p is string => p !== null);
}

interface Setting {
  /** The file it is in. */
  from: string;
  key: string;
  value: string;
}

/** What `git config --list` says in `dir`, or nothing when git cannot say. Its paths are from `top`. */
async function listed(dir: string, top: string, ...from: string[]): Promise<Setting[]> {
  const options = {
    cwd: dir,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, ...READ_GIT_ENV },
  };
  const said = await withReadGit(
    ["config", ...from, "--list", "--show-origin", "-z"],
    dir,
    ({ file, args }) =>
      new Promise<string>((resolve) => {
        execFile(file, args, options, (error, stdout) => resolve(error === null ? stdout : ""));
      }),
  );
  const out: Setting[] = [];
  // "<origin>\0<key>\n<value>\0", for each.
  const fields = said.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const origin = fields[i] as string;
    const [key = "", ...value] = (fields[i + 1] as string).split("\n");
    if (!origin.startsWith("file:")) continue;
    out.push({ from: path.resolve(top, origin.slice(5)), key, value: value.join("\n") });
  }
  return out;
}

/**
 * Every setting git has in `dir`. The repository's own file is read by its name too when git does
 * not take the folder for a repository just now (see `gitFolderOf`).
 */
async function settingsOf(dir: string, top: string, common: string): Promise<Setting[]> {
  const all = await listed(dir, top);
  const own = path.join(common, "config");
  const read = await Promise.all(all.map(({ from }) => from).map((from) => realOf(from)));
  if (read.includes(await realOf(own)) || (await kindOf(own)) === null) return all;
  return [...all, ...(await listed(common, common, "--file", own, "--includes"))];
}

function expanded(p: string, base: string): string {
  const home = p === "~" || p.startsWith("~/") ? path.join(homedir(), p.slice(1)) : p;
  return path.resolve(base, home);
}

/** The names git runs from a folder of hooks. */
export const HOOK_NAMES = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "post-index-change",
];

/**
 * The places of the repository `dir` is in; none when it is in no repository. `inside` says whether
 * a path is somewhere commands may write: the rest of what the settings name is not listed.
 */
export async function gitPlaces(
  dir: string,
  inside: (p: string) => boolean,
  maxFolders = MAX_FOLDERS,
): Promise<GitPlaces> {
  const git = await gitFolderOf(dir);
  if (git === null) return NO_GIT;
  const places: GitPlaces = { ...NO_GIT, readOnly: [], holders: [], closed: [] };

  const shared = await pathIn(path.join(git.folder, "commondir"));
  const common = shared === null ? git.folder : await realOf(path.resolve(git.folder, shared));
  const folders = [...new Set([git.folder, ...(common === null ? [] : [common])])];
  places.folders = folders;

  const left = { folders: maxFolders };
  for (const folder of folders) {
    await submodules(path.join(folder, "modules"), places, left);
    // A linked worktree has its submodules' folders in its own.
    const worktrees = path.join(folder, "worktrees");
    const names = await readdir(worktrees).catch(() => []);
    for (const name of names.slice(0, MAX_WORKTREES)) {
      await submodules(path.join(worktrees, name, "modules"), places, left);
    }
  }

  const readOnly = new Set<string>(places.readOnly);
  for (const folder of folders) {
    for (const name of GIT_SETTINGS) readOnly.add(path.join(folder, name));
  }
  const hookFolders = folders.map((folder) => path.join(folder, "hooks"));

  // A path the settings name, where it really is. Through a link, the link could be put elsewhere:
  // its name and those above it are kept too. (The runtime keeps those above an ordinary one.)
  const names = new Set<string>();
  const led = async (named: string): Promise<string> => {
    const real = (await realOf(named)) ?? named;
    if (real !== named) {
      for (let at = named; inside(at) && path.dirname(at) !== at; at = path.dirname(at)) {
        if (at !== dir) names.add(at);
      }
    }
    return real;
  };

  // Where git works from, and what a relative path in its settings is from.
  const base = git.top ?? git.folder;
  let hooksPath: string | null = null;
  for (const { from, key, value } of await settingsOf(dir, base, common ?? git.folder)) {
    const file = (await realOf(from)) ?? from;
    if (inside(file)) readOnly.add(file);
    if (/^include(?:if\..*)?\.path$/s.test(key) && value !== "") {
      // Listed whether it is there yet or not: a command could make it.
      const included = await led(expanded(value, path.dirname(from)));
      if (inside(included)) readOnly.add(included);
    }
    if (key === "core.hookspath") hooksPath = value;
  }
  if (hooksPath !== null && hooksPath !== "") {
    const hooks = await led(expanded(hooksPath, base));
    // The working directory itself, or a folder above it: only the names git would run.
    if (isWithin(diskFolded(dir), diskFolded(hooks)))
      for (const name of HOOK_NAMES) readOnly.add(path.join(hooks, name));
    else if (inside(hooks)) readOnly.add(hooks);
    hookFolders.push(hooks);
  }
  for (const hooks of new Set(hookFolders)) {
    for (const script of await linkedHooks(hooks)) if (inside(script)) readOnly.add(script);
  }
  places.readOnly = [...readOnly];
  places.names = [...names];
  return places;
}
