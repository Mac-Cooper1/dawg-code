/**
 * "Bring the branch into my repository" (Phase 6, milestone 17): the one way a dawg's work reaches
 * the person's repository, and only on their click.
 *
 * 1. Git in the dawg's sandbox prints a bundle of the branch (./clone-git.ts): the copy's config,
 *    hooks and filters run there if anywhere, as the dawg could run them anyway. The engine keeps
 *    what it printed in a folder of its own, which no dawg's command reads or writes.
 * 2. Git, as the person, in their repository, reads that file as data: the bundle must hold
 *    exactly the branch at the commit the person was shown, its objects are checked as they come
 *    (`fsckObjects`), and nothing of the copy's is read, let alone run. No hook of the person's
 *    repository runs either, no maintenance, no submodule is fetched, and no tag.
 * 3. The commit becomes a new branch, `dawg/<handle>/<branch>`, created only if no branch of that
 *    name is there: never a branch written over. The person's current branch, index and working
 *    tree are not touched: it is a fetch into a branch, not a checkout or a merge.
 *
 * What the person's repository holds afterwards: the commits' objects, the new branch and its
 * reflog. Nothing else.
 */
import { execFile } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { visibleText } from "@dawg/protocol";
import { folded } from "../permissions/confined.ts";
import type { SessionSandbox } from "../sandbox/session.ts";
import { CopyError, tipOf, writeBundle } from "./clone-git.ts";
import { WORKSPACE } from "./words.ts";

/** The most one bringing carries. A first one with nothing in common is the whole history. */
export const BUNDLE_MAX_BYTES = 4 * 1024 * 1024 * 1024;
/** Fetching the bundle. */
const FETCH_TIMEOUT_MS = 20 * 60_000;
/** Each small question asked of the person's repository. */
const ASK_TIMEOUT_MS = 30_000;

/**
 * Settings given on git's line in the person's repository, over their own: none of its hooks run
 * (reference-transaction above all), no maintenance or garbage collection, no submodule fetched,
 * and every object checked as it arrives.
 */
const PERSON_OVER = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "fetch.writeCommitGraph=false",
  "-c",
  "fetch.recurseSubmodules=false",
  "-c",
  "fetch.prune=false",
  "-c",
  "fetch.pruneTags=false",
  "-c",
  "fetch.fsckObjects=true",
  "-c",
  "transfer.fsckObjects=true",
  // Review: nothing an alternates file names is run to list its refs.
  "-c",
  "core.alternateRefsCommand=",
];

/** The person's environment, without a variable that would send git to another repository. */
function personsEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || name.startsWith("GIT_") || name === "SSH_ASKPASS") continue;
    env[name] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  return env;
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Git as the person, in their repository: an argv, never a line a shell reads. `over`: with the
 * settings above over theirs; without, to read their own config as it is.
 */
function personsGit(
  repository: string,
  args: readonly string[],
  timeoutMs = ASK_TIMEOUT_MS,
  over = true,
) {
  return new Promise<Ran>((resolve) => {
    execFile(
      "git",
      ["-C", repository, ...(over ? PERSON_OVER : []), ...args],
      { env: personsEnvironment(), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/**
 * The end of what git said, for a person, written out (review): git's errors can quote names the
 * dawg chose, a file's or a branch's.
 */
export function said(text: string): string {
  return visibleText(
    text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(-3)
      .join(" ")
      .slice(0, 600),
  );
}

/**
 * Every branch of the person's repository: those it has, packed or loose, the one it has out (an
 * unborn one too), and those its worktrees have out.
 */
async function branchesOf(repository: string): Promise<string[]> {
  const [refs, head, worktrees] = await Promise.all([
    personsGit(repository, ["for-each-ref", "--format=%(refname)", "refs/heads/"]),
    personsGit(repository, ["symbolic-ref", "-q", "HEAD"]),
    personsGit(repository, ["worktree", "list", "--porcelain"]),
  ]);
  if (refs.code !== 0) throw new CopyError(WORKSPACE.fetchFailed(said(refs.stderr)));
  const names = [
    ...refs.stdout.split("\n"),
    head.stdout.trim(),
    ...worktrees.stdout.split("\n").flatMap((line) => {
      const [key, ...rest] = line.split(" ");
      return key === "branch" ? [rest.join(" ")] : [];
    }),
  ];
  return names.filter((name) => name.startsWith("refs/heads/"));
}

/**
 * Whether two refs would be one on a Mac's disk, or one a folder the other's file must be in: the
 * same name in any case, or one a parent of the other.
 */
export function clashes(a: string, b: string): boolean {
  const x = folded(a);
  const y = folded(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/**
 * The person's `core.hooksPath`, when it names a folder inside their repository: relative to it.
 * Files a branch changes there would run as their git's hooks. Null otherwise, or when it cannot
 * be read. Git reads the person's config only: nothing is written, and nothing runs.
 */
export async function hooksPathOf(repository: string): Promise<string | null> {
  if (!(await isRepository(repository))) return null;
  const read = await personsGit(
    repository,
    ["config", "--get", "core.hooksPath"],
    ASK_TIMEOUT_MS,
    false,
  );
  const value = read.stdout.trim();
  if (read.code !== 0 || value === "") return null;
  const absolute = path.resolve(repository, value);
  const relative = path.relative(repository, absolute);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? null
    : relative;
}

/** Whether `folder` is still a repository of the person's: a folder with a `.git` folder in it. */
export async function isRepository(folder: string): Promise<boolean> {
  const top = await lstat(folder).catch(() => null);
  const git = await lstat(path.join(folder, ".git")).catch(() => null);
  return top?.isDirectory() === true && git?.isDirectory() === true;
}

/**
 * Brings `branch` of the copy in `folder` into `repository` as `as`, at `commit`. Throws a
 * `CopyError` with the reason for the person, having changed nothing, unless the objects were
 * fetched and the branch's name was taken meanwhile: then only those objects are there, and no
 * branch.
 */
export async function bringIn(
  sandbox: SessionSandbox,
  input: {
    folder: string;
    repository: string;
    branch: string;
    commit: string;
    as: string;
    /** The commit the copy started from, which the repository should still have. */
    base: string;
    /** For the reflog of the new branch. */
    handle: string;
  },
): Promise<{ commits: number }> {
  const { folder, repository, branch, commit, as, base, handle } = input;
  if (!(await isRepository(repository))) throw new CopyError(WORKSPACE.repositoryGone(repository));
  const ref = `refs/heads/${as}`;
  if ((await personsGit(repository, ["check-ref-format", ref])).code !== 0) {
    throw new CopyError(WORKSPACE.badName(as));
  }
  if ((await personsGit(repository, ["show-ref", "--verify", "--quiet", ref])).code === 0) {
    throw new CopyError(WORKSPACE.branchThere(as));
  }
  // Review: on a Mac's disk a loose ref is found whatever its case, and a ref is a file in a
  // folder of its name's parts. So no branch of the person's, packed or not, checked out here or
  // in a worktree, may have the new name in another case, or be a folder or a file on its way.
  const theirs = await branchesOf(repository);
  const clash = theirs.find((name) => clashes(name, ref));
  if (clash !== undefined) {
    throw new CopyError(WORKSPACE.branchClash(as, clash.slice("refs/heads/".length)));
  }
  // The person brings what they were shown: the branch must not have moved since.
  if ((await tipOf(sandbox, folder, branch)) !== commit)
    throw new CopyError(WORKSPACE.moved(branch));
  const hasBase = (await personsGit(repository, ["cat-file", "-e", `${base}^{commit}`])).code === 0;
  const temp = await mkdtemp(path.join(tmpdir(), "dawg-bring-"));
  try {
    const file = path.join(temp, "branch.bundle");
    await writeBundle(sandbox, {
      folder,
      branch,
      exclude: hasBase ? base : null,
      file,
      maxBytes: BUNDLE_MAX_BYTES,
    });
    // The bundle must hold the branch at the commit, and nothing else.
    const heads = await personsGit(repository, ["bundle", "list-heads", file]);
    const listed = heads.stdout.split("\n").filter((line) => line !== "");
    if (heads.code !== 0 || listed.length !== 1 || listed[0] !== `${commit} refs/heads/${branch}`) {
      throw new CopyError(WORKSPACE.notTheBranch(branch));
    }
    const fetched = await personsGit(
      repository,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--no-auto-gc",
        "--no-write-commit-graph",
        file,
        `refs/heads/${branch}`,
      ],
      FETCH_TIMEOUT_MS,
    );
    if (fetched.code !== 0) throw new CopyError(WORKSPACE.fetchFailed(said(fetched.stderr)));
    const type = await personsGit(repository, ["cat-file", "-t", commit]);
    if (type.code !== 0 || type.stdout.trim() !== "commit") {
      throw new CopyError(WORKSPACE.fetchFailed(said(type.stderr)));
    }
    const counted = await personsGit(repository, [
      "rev-list",
      "--count",
      commit,
      "--not",
      "--branches",
    ]);
    const commits = Number.parseInt(counted.stdout.trim(), 10);
    // Created only if absent: the empty old value is git's "must not exist".
    const made = await personsGit(repository, [
      "update-ref",
      "-m",
      `dawg-code: brought in from @${handle}'s copy (${branch})`,
      ref,
      commit,
      "",
    ]);
    if (made.code !== 0) throw new CopyError(WORKSPACE.notMade(as, said(made.stderr)));
    return { commits: Number.isNaN(commits) ? 0 : commits };
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
