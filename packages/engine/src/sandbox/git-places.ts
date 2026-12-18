/**
 * Sandbox review, second round (2026-12-17): where the git repository of a working directory keeps
 * what git runs or is told, found afresh for each command's profile, so the sandbox can name those
 * places and nothing else. A pattern such as "`config` anywhere in `.git`" also names branches
 * (`.git/refs/heads/config`) and their logs.
 *
 * - Each of its git folders: `.git` itself, or the folder a `.git` file leads to and the one it
 *   shares (a linked worktree, a submodule's checkout), and every submodule's, which is at
 *   `modules/<name>` with any number of slashes in the name. In each, `config`, `config.worktree`,
 *   `commondir` and `hooks`.
 * - What its settings send git to inside the project: the folder of hooks (`core.hooksPath`), and
 *   settings files included from others (`include.path`). Git is asked for them in dawg-code's own
 *   sandbox (./own-git.ts), so nothing of the repository's runs.
 * - A hook that is a link to a script in the project: the script.
 *
 * The walk is bounded. What it did not reach is not left open: a folder of submodules is closed but
 * for the ones found in it (./profile-rules.ts).
 */
import { execFile } from "node:child_process";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { diskFolded } from "../permissions/fold.ts";
import { isWithin } from "../permissions/paths.ts";
import { READ_GIT_ENV, readGit } from "./own-git.ts";

/** Submodules found in one repository, and folders looked into for them. */
const MAX_SUBMODULES = 200;
const MAX_FOLDERS = 4_000;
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
  /** Each folder of submodules, and the git folders found in it. */
  modules: { dir: string; found: string[] }[];
}

/** The places of a folder that is in no repository, or whose repositories nothing is kept of. */
export const NO_GIT: GitPlaces = { readOnly: [], folders: [], modules: [] };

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

/** The git folders of submodules below `dir` (a git folder's `modules`), at any depth of name. */
async function submodulesIn(dir: string, left: { folders: number; found: number }) {
  const found: string[] = [];
  let level = [dir];
  while (level.length > 0 && left.folders > 0 && left.found > 0) {
    const next: string[] = [];
    for (const at of level) {
      if (left.folders-- <= 0) break;
      const entries = await readdir(at, { withFileTypes: true }).catch(() => []);
      // Never `dir` itself: that is where they are kept.
      if (at !== dir && entries.some((entry) => entry.name === "HEAD" && !entry.isDirectory())) {
        if (left.found-- <= 0) break;
        found.push(at);
        continue;
      }
      for (const entry of entries) if (entry.isDirectory()) next.push(path.join(at, entry.name));
    }
    level = next;
  }
  return found;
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

/** What `git config --list` says in `dir`, or nothing when git cannot say. */
async function listed(dir: string, ...from: string[]): Promise<Setting[]> {
  const { file, args } = await readGit(["config", ...from, "--list", "--show-origin", "-z"]);
  const said = await new Promise<string>((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: dir,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, ...READ_GIT_ENV },
      },
      (error, stdout) => resolve(error === null ? stdout : ""),
    );
  });
  const out: Setting[] = [];
  // "<origin>\0<key>\n<value>\0", for each.
  const fields = said.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const origin = fields[i] as string;
    const [key = "", ...value] = (fields[i + 1] as string).split("\n");
    if (!origin.startsWith("file:")) continue;
    out.push({ from: path.resolve(dir, origin.slice(5)), key, value: value.join("\n") });
  }
  return out;
}

/**
 * Every setting git has in `dir`. The repository's own file is read by its name too when git does
 * not take the folder for a repository just now (see `gitFolderOf`).
 */
async function settingsOf(dir: string, common: string): Promise<Setting[]> {
  const all = await listed(dir);
  const own = path.join(common, "config");
  const read = await Promise.all(all.map(({ from }) => from).map((from) => realOf(from)));
  if (read.includes(await realOf(own)) || (await kindOf(own)) === null) return all;
  return [...all, ...(await listed(common, "--file", own, "--includes"))];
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
export async function gitPlaces(dir: string, inside: (p: string) => boolean): Promise<GitPlaces> {
  const git = await gitFolderOf(dir);
  if (git === null) return NO_GIT;
  const places: GitPlaces = { readOnly: [], folders: [], modules: [] };
  const readOnly = new Set<string>();

  const shared = await pathIn(path.join(git.folder, "commondir"));
  const common = shared === null ? git.folder : await realOf(path.resolve(git.folder, shared));
  const folders = [...new Set([git.folder, ...(common === null ? [] : [common])])];
  places.folders = folders;

  // Its submodules, their own submodules, and those of its other worktrees.
  const left = { folders: MAX_FOLDERS, found: MAX_SUBMODULES };
  const all = [...folders];
  for (const folder of folders) {
    const worktrees = path.join(folder, "worktrees");
    const names = await readdir(worktrees).catch(() => []);
    all.push(...names.slice(0, MAX_SUBMODULES).map((name) => path.join(worktrees, name)));
  }
  const holds = [...new Set(all)];
  for (let i = 0; i < holds.length; i++) {
    const modules = path.join(holds[i] as string, "modules");
    const found = (await kindOf(modules)) === "folder" ? await submodulesIn(modules, left) : [];
    places.modules.push({ dir: modules, found });
    holds.push(...found);
  }

  for (const folder of [...folders, ...places.modules.flatMap((m) => m.found)]) {
    for (const name of GIT_SETTINGS) readOnly.add(path.join(folder, name));
  }
  const hookFolders = folders.map((folder) => path.join(folder, "hooks"));

  let hooksPath: string | null = null;
  for (const { from, key, value } of await settingsOf(dir, common ?? git.folder)) {
    const file = (await realOf(from)) ?? from;
    if (inside(file)) readOnly.add(file);
    if (/^include(?:if\..*)?\.path$/s.test(key) && value !== "") {
      // Listed whether it is there yet or not: a command could make it.
      const included = expanded(value, path.dirname(from));
      if (inside(included)) readOnly.add(included);
    }
    if (key === "core.hookspath") hooksPath = value;
  }
  if (hooksPath !== null && hooksPath !== "") {
    const base = git.top ?? git.folder;
    const named = expanded(hooksPath, base);
    const hooks = (await realOf(named)) ?? named;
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
  return places;
}
