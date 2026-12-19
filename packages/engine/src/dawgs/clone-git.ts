/**
 * Git in a dawg's sandbox, for its copies of the person's repositories (Phase 6, milestone 17).
 *
 * Nothing of the app's runs in a dawg's folder (milestone 4): a copy's `.git` is the dawg's to
 * write, and git runs what a repository's config names (`core.fsmonitor`, hooks, filters, diff
 * drivers) as whoever runs it. So every git here runs inside the dawg's sandbox, under its
 * confinement (../sandbox/inside.ts), as its own commands do: whatever the copy makes git run, it
 * runs as the dawg could anyway.
 *
 * What it says is the dawg's to shape, so it is read as data: bounded, parsed by fixed rules, and
 * every name and line written out where it hides or reorders characters. And it is asked so that the
 * copy's own settings cannot make it say something else: no global or system config, no
 * replacement objects or grafts, no external diff or text conversion, no pager, no colour.
 *
 * A copy is made with git's own transport (`--no-local`): objects are copied, never linked to the
 * repository's, and the repository is read through the sandbox as a folder granted for reading,
 * so nothing in it can be written. The files the sandbox keeps from a dawg's commands (settings,
 * MCP servers, skills, editor folders: `PROTECTED_FILES`, `PROTECTED_DIRS`) are left out of the
 * copy's files by a sparse checkout; they stay in its repository. A commit can still change them
 * (git's index takes a file without the file being there), so a branch's change to one is flagged.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import {
  DAWG_WORKSPACE_LIMITS,
  type DawgChange,
  type DawgCodeKind,
  type DawgCommit,
  type DawgDiffLine,
  type DawgLeftOut,
  visibleText,
} from "@dawg/protocol";
import { commandLine, runInside } from "../sandbox/inside.ts";
import { PROTECTED_DIRS, PROTECTED_FILES, type SessionSandbox } from "../sandbox/session.ts";
import { WORKSPACE } from "./words.ts";

/** Making a copy reads the whole repository: a large one takes minutes. */
export const COPY_TIMEOUT_MS = 20 * 60_000;
/** Reading a copy: its branches, one branch, one file's changes. */
const READ_TIMEOUT_MS = 60_000;
/**
 * Review: the view waits this long for a copy's branches, and this long for its count of what is
 * not committed, the one read that runs the copy's own clean filters, which may take their time.
 */
export const COPY_READ_LIMITS = { branchesMs: 20_000, statusMs: 8_000 };
/** A branch's bundle, to bring it in. */
export const BUNDLE_TIMEOUT_MS = 20 * 60_000;
/** What one read may print. */
const READ_MAX_BYTES = 16 * 1024 * 1024;
/** One file's changes, as printed. */
const DIFF_MAX_BYTES = 2 * 1024 * 1024;

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

let gitPath: string | undefined;

/**
 * The git program itself. On a Mac `/usr/bin/git` asks xcrun for the developer tools' git each time
 * and complains inside the sandbox that it cannot keep its cache there; the tools' own git does not.
 */
export function gitProgram(): string {
  if (gitPath !== undefined) return gitPath;
  gitPath = "git";
  if (process.platform === "darwin") {
    try {
      const found = execFileSync("/usr/bin/xcrun", ["--find", "git"], {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (found.startsWith("/") && !found.includes("\n")) gitPath = found;
    } catch {
      gitPath = "/usr/bin/git";
    }
  }
  return gitPath;
}

/**
 * Said before every git here: none of the dawg's own global config (its HOME is its home), none
 * of the system's, no replacement objects or grafts, no locks taken for reading, nobody asked.
 */
const PRELUDE = [
  "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1",
  "GIT_GRAFT_FILE=/dev/null GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat PAGER=cat",
  "GIT_ATTR_NOSYSTEM=1 GIT_NO_LAZY_FETCH=1 LC_ALL=C;",
].join(" ");

/** Settings given on git's line, over whatever the copy's own config says. */
const OVER = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "color.ui=false",
  "-c",
  "log.showSignature=false",
  "-c",
  "i18n.logOutputEncoding=UTF-8",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.relative=false",
  "-c",
  "core.quotePath=false",
  // Review: what the copy keeps beside its objects (a commit graph, a size past which a file is
  // "binary", an attributes file) must not change what a branch is shown to hold.
  "-c",
  "core.commitGraph=false",
  "-c",
  "core.bigFileThreshold=2g",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "diff.ignoreSubmodules=none",
];

/**
 * How a branch's changes are asked for. `--text`: a file the copy's attributes call binary is
 * shown all the same, so nothing it changes can be hidden that way (review).
 */
const DIFF = [
  "diff",
  "--no-renames",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--text",
  "--ignore-submodules=none",
];

/** A git line of argv, run in `folder`, with the settings above. */
function git(folder: string, ...args: string[]): string {
  return commandLine([gitProgram(), "-C", folder, ...OVER, ...args]);
}

/** Thrown with a sentence for the person. */
export class CopyError extends Error {}

/** The start of what git said, for a person: written out, and without xcrun's complaint. */
function said(text: string): string {
  const lines = text
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.includes("xcrun_db"))
    .slice(-4)
    .join(" ")
    .slice(0, 600);
  return visibleText(lines);
}

/**
 * Runs `sections` of shell (each built from argv, never from a dawg's text) in the dawg's
 * sandbox, and gives each one's output and exit status. Sections are told apart by a mark made
 * for this run, which nothing the dawg wrote can know.
 */
async function sectioned(
  sandbox: SessionSandbox,
  what: string,
  sections: readonly string[],
  options: { maxBytes?: number; timeoutMs?: number; reads?: string[] } = {},
): Promise<{ out: Buffer; code: number | null }[]> {
  const mark = randomBytes(16).toString("hex");
  const script = `${PRELUDE} ${sections
    .map((section) => `{ ${section}; }; printf '\\n%s %d\\n' '${mark}' "$?"`)
    .join("; ")}`;
  const ran = await runInside(sandbox, script, {
    what,
    maxBytes: options.maxBytes ?? READ_MAX_BYTES,
    timeoutMs: options.timeoutMs ?? READ_TIMEOUT_MS,
    ...(options.reads === undefined ? {} : { run: { reads: options.reads } }),
  });
  if (ran.cut) throw new CopyError(WORKSPACE.saidTooMuch);
  if (ran.code === null) throw new CopyError(WORKSPACE.tookTooLong);
  const out: { out: Buffer; code: number | null }[] = [];
  let rest = ran.out;
  const marker = Buffer.from(`\n${mark} `);
  while (out.length < sections.length) {
    const at = rest.indexOf(marker);
    if (at < 0) break;
    const end = rest.indexOf(0x0a, at + marker.length);
    const code = Number.parseInt(rest.subarray(at + marker.length, end).toString("ascii"), 10);
    out.push({ out: rest.subarray(0, at), code: Number.isNaN(code) ? null : code });
    rest = rest.subarray(end + 1);
  }
  if (out.length !== sections.length) {
    throw new CopyError(WORKSPACE.couldNotRead(said(ran.said)));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// What is left out of a copy
// ---------------------------------------------------------------------------------------------

/** A protected name, as one part of a path or more, and what it would have done. */
const LEFT_OUT: readonly { name: string; kind: DawgCodeKind; folder: boolean }[] = [
  ...PROTECTED_FILES.filter((name) => !name.startsWith(".git/")).map((name) => ({
    name,
    kind: fileKind(name),
    folder: false,
  })),
  ...PROTECTED_DIRS.filter((name) => !name.startsWith(".git/")).map((name) => ({
    name,
    kind: folderKind(name),
    folder: true,
  })),
];

function fileKind(name: string): DawgCodeKind {
  if (name.endsWith("mcp.json")) return "mcp";
  if (name.endsWith("settings.json") || name.endsWith("settings.local.json")) return "settings";
  if (name === ".gitmodules") return "submodules";
  return "shell";
}

function folderKind(name: string): DawgCodeKind {
  const last = name.split("/").at(-1) ?? "";
  if (last === "skills" || last === "commands" || last === "agents" || last === "hooks") {
    return last;
  }
  return "editor";
}

/** The sparse checkout's patterns: everything but the protected names, at any depth. */
export function sparsePatterns(): string[] {
  return ["/*", ...LEFT_OUT.map(({ name, folder }) => `!**/${name}${folder ? "/" : ""}`)];
}

/** The same names as pathspecs, to list what was left out. */
function leftOutPathspecs(): string[] {
  return LEFT_OUT.map(({ name, folder }) => `:(glob,icase)**/${name}${folder ? "/**" : ""}`);
}

/** What a path in the repository is, of the protected names, and where it is. */
function leftOutOf(file: string): { path: string; kind: DawgCodeKind } | null {
  const lower = file.toLowerCase();
  for (const { name, kind, folder } of LEFT_OUT) {
    const n = name.toLowerCase();
    if (folder) {
      const at = lower === n || lower.startsWith(`${n}/`) ? 0 : lower.indexOf(`/${n}/`);
      if (at < 0) continue;
      const start = at === 0 ? 0 : at + 1;
      return { path: `${file.slice(0, start + name.length)}/`, kind };
    }
    if (lower === n || lower.endsWith(`/${n}`)) return { path: file, kind };
  }
  return null;
}

/**
 * Whether a file a branch changes runs code once the person has the branch (review): a protected
 * name, or a file the copy keeps that git, a shell, CI or a package manager runs. `hooksPath` is
 * the person's `core.hooksPath` when it is inside their repository, relative to it.
 */
export function runsCodeOf(file: string, hooksPath: string | null): DawgCodeKind | null {
  const left = leftOutOf(file);
  if (left !== null) return left.kind;
  const lower = file.toLowerCase();
  const parts = lower.split("/");
  const name = parts.at(-1) ?? "";
  if (parts.slice(0, -1).some((part) => part === ".githooks" || part === ".husky")) {
    return "githooks";
  }
  const hooks = hooksPath?.toLowerCase().replace(/^\.\//, "").replace(/\/+$/, "") ?? "";
  if (hooks !== "" && hooks !== "." && lower.startsWith(`${hooks}/`)) return "githooks";
  if (name === ".gitattributes") return "attributes";
  if (name === ".envrc") return "environment";
  if (lower.startsWith(".github/workflows/") || lower.includes("/.github/workflows/")) {
    return "workflows";
  }
  if (name === "package.json") return "scripts";
  return null;
}

/** Splits output on NUL, the empty end left off. */
function nulSplit(out: Buffer): string[] {
  const parts = out.toString("utf8").split("\0");
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

function shown(text: string): string {
  return visibleText(text).slice(0, DAWG_WORKSPACE_LIMITS.text);
}

// ---------------------------------------------------------------------------------------------
// Making a copy
// ---------------------------------------------------------------------------------------------

/**
 * Copies the repository at `source` into `dest`, a folder of the dawg's home not there yet, in
 * its sandbox, the repository read for this one run. The commit and branch it started from.
 */
export async function makeCopy(
  sandbox: SessionSandbox,
  input: { source: string; dest: string },
): Promise<{ base: string; branch: string | null }> {
  const { source, dest } = input;
  const clone = commandLine([
    gitProgram(),
    ...OVER,
    "clone",
    "--quiet",
    "--no-local",
    "--no-checkout",
    "--no-recurse-submodules",
    "--template=",
    "--",
    source,
    dest,
  ]);
  const ran = await sectioned(
    sandbox,
    "(making a copy of a repository)",
    [
      `( set -o pipefail; ${clone} 2>&1 | tail -n 20 )`,
      git(dest, "sparse-checkout", "set", "--no-cone", ...sparsePatterns()),
      git(dest, "checkout", "--quiet"),
      git(dest, "rev-parse", "--verify", "-q", "HEAD^{commit}"),
      `${git(dest, "symbolic-ref", "-q", "--short", "HEAD")} || true`,
    ],
    { timeoutMs: COPY_TIMEOUT_MS, reads: [source] },
  ).catch((error: unknown) => {
    throw error instanceof CopyError ? error : new CopyError(String(error));
  });
  const failed = ran.findIndex((section) => section.code !== 0);
  if (failed >= 0) {
    throw new CopyError(WORKSPACE.copyFailed(said(ran[failed]?.out.toString("utf8") ?? "")));
  }
  const base = ran[3]?.out.toString("ascii").trim() ?? "";
  if (!COMMIT.test(base)) throw new CopyError(WORKSPACE.copyFailed(WORKSPACE.noCommit));
  const branch = ran[4]?.out.toString("utf8").trim() ?? "";
  return { base, branch: branch === "" ? null : branch };
}

/** Takes away what a copy that failed left in the home, inside the sandbox. */
export async function removeCopy(sandbox: SessionSandbox, dest: string): Promise<void> {
  await runInside(sandbox, `exec /bin/rm -rf -- ${commandLine([dest])}`, {
    what: "(taking away a copy that was not made)",
    timeoutMs: COPY_TIMEOUT_MS,
  }).catch(() => {});
}

// ---------------------------------------------------------------------------------------------
// Reading a copy
// ---------------------------------------------------------------------------------------------

export interface CopyState {
  /** The branch it has out, or null. */
  current: string | null;
  branches: { name: string; commit: string; commits: number | null }[];
  uncommitted: number | null;
  leftOut: DawgLeftOut[];
  leftOutMore: number;
}

/** Its branches, the one it has out, what is not committed and what was left out. */
export async function readCopy(
  sandbox: SessionSandbox,
  folder: string,
  base: string,
  limits: { branchesMs: number; statusMs: number } = COPY_READ_LIMITS,
): Promise<CopyState> {
  if (!COMMIT.test(base)) throw new CopyError(WORKSPACE.noCommit);
  const limit = String(DAWG_WORKSPACE_LIMITS.branches);
  const refs = git(
    folder,
    "for-each-ref",
    `--count=${limit}`,
    "--format=%(objectname) %(refname)",
    "refs/heads/",
  );
  // Commits on each branch since the copy was made, one line each, by a loop over the same list.
  const counts = `${refs} | while IFS=' ' read -r id ref; do n=$(${git(folder, "rev-list", "--count")} ${commandLine([`^${base}`])} "$id" 2>/dev/null || echo -); printf '%s %s\\n' "$n" "$ref"; done`;
  // What is not committed is counted on its own, with a short limit: `git status` runs the copy's
  // clean filters, and one that takes its time costs that count alone (review).
  const status = sectioned(
    sandbox,
    "(counting what a copy has not committed)",
    [
      `( set -o pipefail; ${git(folder, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal")} | tr -cd '\\000' | wc -c )`,
    ],
    { timeoutMs: limits.statusMs },
  ).catch(() => null);
  const listed = await sectioned(
    sandbox,
    "(reading a copy's branches)",
    [
      `${git(folder, "symbolic-ref", "-q", "HEAD")} || true`,
      refs,
      counts,
      git(folder, "ls-files", "-z", "--", ...leftOutPathspecs()),
    ],
    { timeoutMs: limits.branchesMs },
  );
  const counted = await status;
  const ran = [listed[0], listed[1], listed[2], counted?.[0], listed[3]];
  if (ran[1]?.code !== 0)
    throw new CopyError(WORKSPACE.couldNotRead(said(ran[1]?.out.toString() ?? "")));
  const head = ran[0]?.out.toString("utf8").trim() ?? "";
  const current = head.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null;
  const ahead = new Map<string, number>();
  for (const line of (ran[2]?.out.toString("utf8") ?? "").split("\n")) {
    const space = line.indexOf(" ");
    const n = Number.parseInt(line.slice(0, space), 10);
    if (space > 0 && !Number.isNaN(n) && n >= 0) ahead.set(line.slice(space + 1), n);
  }
  const branches: CopyState["branches"] = [];
  for (const line of (ran[1]?.out.toString("utf8") ?? "").split("\n")) {
    const space = line.indexOf(" ");
    const commit = line.slice(0, space);
    const ref = line.slice(space + 1);
    if (!COMMIT.test(commit) || !ref.startsWith("refs/heads/")) continue;
    branches.push({
      name: ref.slice("refs/heads/".length),
      commit,
      commits: ahead.get(ref) ?? null,
    });
  }
  const changed = Number.parseInt(ran[3]?.out.toString("ascii").trim() ?? "", 10);
  const found = new Map<string, DawgLeftOut>();
  let more = 0;
  if (ran[4]?.code === 0) {
    for (const file of nulSplit(ran[4].out)) {
      const left = leftOutOf(file);
      if (left === null) continue;
      const key = left.path;
      if (found.has(key)) continue;
      if (found.size >= DAWG_WORKSPACE_LIMITS.leftOut) {
        more += 1;
        continue;
      }
      found.set(key, { path: shown(left.path), kind: left.kind });
    }
  }
  return {
    current,
    branches,
    uncommitted: ran[3]?.code === 0 && !Number.isNaN(changed) ? changed : null,
    leftOut: [...found.values()],
    leftOutMore: more,
  };
}

/** The last commit of a branch now; null when there is no such branch. */
export async function tipOf(
  sandbox: SessionSandbox,
  folder: string,
  branch: string,
): Promise<string | null> {
  const [tip] = await sectioned(sandbox, "(reading a branch of a copy)", [
    git(folder, "rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`),
  ]);
  const commit = tip?.out.toString("ascii").trim() ?? "";
  return tip?.code === 0 && COMMIT.test(commit) ? commit : null;
}

/** What `readBranch` says of a branch. */
export interface BranchState {
  commit: string;
  /** Whether the copy has it out. */
  current: boolean;
  /** Commits on it since the copy was made; null when that cannot be told. */
  count: number | null;
  /** The newest of them. */
  commits: DawgCommit[];
  changes: DawgChange[];
  more: number;
}

/**
 * What a branch holds beyond the commit the copy started from: its commits, newest first, and
 * the files it changed, from where it parted from that commit. Null when there is no such branch.
 */
export async function readBranch(
  sandbox: SessionSandbox,
  folder: string,
  base: string,
  branch: string,
  /** The person's `core.hooksPath` inside their repository, relative to it; else null. */
  hooksPath: string | null = null,
): Promise<BranchState | null> {
  if (!COMMIT.test(base)) throw new CopyError(WORKSPACE.noCommit);
  const ref = `refs/heads/${branch}`;
  // Review: the branch is looked up once, and everything after reads that commit by its id, so a
  // branch the dawg moves meanwhile cannot show one commit's changes beside another's id.
  const range = `${base}..."$tip"`;
  const diff = [...DIFF, "-z"];
  const ran = await sectioned(sandbox, "(reading a branch of a copy)", [
    `tip=$(${git(folder, "rev-parse", "--verify", "-q", `${ref}^{commit}`)}) && printf '%s' "$tip"`,
    `${git(folder, "log", "-z", `--max-count=${DAWG_WORKSPACE_LIMITS.commits}`, "--format=%H%x1f%ct%x1f%s", `^${base}`)} "$tip" --`,
    `${git(folder, ...diff, "--numstat")} ${range} --`,
    `${git(folder, ...diff, "--name-status")} ${range} --`,
    `${git(folder, "symbolic-ref", "-q", "HEAD")} || true`,
    `${git(folder, "rev-list", "--count", `^${base}`)} "$tip" --`,
  ]);
  const tip = ran[0]?.out.toString("ascii").trim() ?? "";
  if (ran[0]?.code !== 0 || !COMMIT.test(tip)) return null;
  // A log or a diff git could not make is said, never shown as a branch with nothing on it.
  const broken = [ran[1], ran[2], ran[3]].find((section) => section?.code !== 0);
  if (broken !== undefined) {
    throw new CopyError(WORKSPACE.couldNotRead(said(broken?.out.toString("utf8") ?? "")));
  }
  const commits: DawgCommit[] = [];
  for (const record of nulSplit(ran[1]?.out ?? Buffer.alloc(0))) {
    const [commit = "", time = "", ...subject] = record.replace(/^\n/, "").split("\x1f");
    const at = Number.parseInt(time, 10);
    if (!COMMIT.test(commit) || Number.isNaN(at)) continue;
    commits.push({ commit, subject: shown(subject.join("\x1f")), at: at * 1000 });
  }
  // --name-status -z: the status, then the path, each ended by NUL.
  const statuses = new Map<string, DawgChange["status"]>();
  const names = nulSplit(ran[3]?.out ?? Buffer.alloc(0));
  for (let i = 0; i + 1 < names.length; i += 2) {
    const letter = names[i] ?? "";
    statuses.set(
      names[i + 1] ?? "",
      letter === "A" ? "added" : letter === "D" ? "removed" : "changed",
    );
  }
  // --numstat -z: "added<TAB>removed<TAB>path", "-" for each count of a file not read as text.
  const changes: DawgChange[] = [];
  let more = 0;
  for (const record of nulSplit(ran[2]?.out ?? Buffer.alloc(0))) {
    const [added = "", removed = "", ...rest] = record.split("\t");
    const file = rest.join("\t");
    if (file === "") continue;
    if (changes.length >= DAWG_WORKSPACE_LIMITS.changes) {
      more += 1;
      continue;
    }
    const count = (n: string) => (/^\d+$/.test(n) ? Number.parseInt(n, 10) : null);
    changes.push({
      path: shown(file),
      status: statuses.get(file) ?? "changed",
      added: count(added),
      removed: count(removed),
      // Review: left out of its files, such a file can still be changed by a commit (git's index
      // takes it without the file), and it would run code once the person opens the branch.
      code: runsCodeOf(file, hooksPath),
    });
  }
  // Review: git's count calls a file binary as the copy's own attributes say (`-diff`), which
  // nothing turns off. Such a file is counted again from its changes written as text.
  const unread = changes.filter((change) => change.added === null).map((change) => change.path);
  if (unread.length > 0) {
    const counted = await countAsText(sandbox, folder, base, tip, names, unread);
    for (const change of changes) {
      const found = counted.get(change.path);
      if (found !== undefined) Object.assign(change, found);
    }
  }
  const count = Number.parseInt(ran[5]?.out.toString("ascii").trim() ?? "", 10);
  return {
    commit: tip,
    current: ran[4]?.out.toString("utf8").trim() === ref,
    count: ran[5]?.code === 0 && !Number.isNaN(count) ? count : null,
    commits,
    changes,
    more,
  };
}

/**
 * Lines added and removed in each of `files` (as shown), counted from its changes written as
 * text, by the real paths `names` (name-status's list) holds for them. Truly binary files are
 * counted too: their bytes as lines, which is more than nothing.
 */
async function countAsText(
  sandbox: SessionSandbox,
  folder: string,
  base: string,
  tip: string,
  names: readonly string[],
  files: readonly string[],
): Promise<Map<string, { added: number; removed: number }>> {
  const real = new Map<string, string>();
  for (let i = 1; i < names.length; i += 2) {
    const file = names[i] ?? "";
    if (files.includes(shown(file))) real.set(shown(file), file);
  }
  const listed = [...real.entries()];
  if (listed.length === 0) return new Map();
  // After the first hunk's header every + and - line is the file's own.
  const awk = commandLine([
    "awk",
    "/^@@/ { h = 1; next } h && /^[+]/ { a++ } h && /^-/ { d++ } END { print a + 0, d + 0 }",
  ]);
  const ran = await sectioned(
    sandbox,
    "(counting a branch's changes)",
    listed.map(
      ([, file]) =>
        `( set -o pipefail; ${git(folder, "--literal-pathspecs", ...DIFF, "--unified=0", `${base}...${tip}`, "--", file)} | ${awk} )`,
    ),
  );
  const out = new Map<string, { added: number; removed: number }>();
  listed.forEach(([shownPath], i) => {
    const [added, removed] = (ran[i]?.out.toString("ascii").trim() ?? "").split(" ").map(Number);
    if (ran[i]?.code === 0 && Number.isInteger(added) && Number.isInteger(removed)) {
      out.set(shownPath, { added: added as number, removed: removed as number });
    }
  });
  return out;
}

/** One file's changes on a branch, since it parted from the commit the copy started from. */
export async function readDiff(
  sandbox: SessionSandbox,
  folder: string,
  base: string,
  commit: string,
  file: string,
): Promise<{ lines: DawgDiffLine[]; cut: boolean }> {
  if (!COMMIT.test(base) || !COMMIT.test(commit)) throw new CopyError(WORKSPACE.noCommit);
  // A path is a literal (`--literal-pathspecs`), after `--`; one git could not be given is none.
  if (file.includes("\0") || file.length > DAWG_WORKSPACE_LIMITS.text) {
    return { lines: [{ kind: "note", text: WORKSPACE.noDiff }], cut: false };
  }
  const ran = await sectioned(
    sandbox,
    "(reading a file's changes in a copy)",
    [git(folder, "--literal-pathspecs", ...DIFF, "--unified=3", `${base}...${commit}`, "--", file)],
    { maxBytes: DIFF_MAX_BYTES + 4096 },
  ).catch((error: unknown) => {
    if (error instanceof CopyError && error.message === WORKSPACE.saidTooMuch) return null;
    throw error;
  });
  if (ran === null) return { lines: [{ kind: "note", text: WORKSPACE.diffTooLong }], cut: true };
  const lines: DawgDiffLine[] = [];
  let cut = false;
  let body = false;
  for (const raw of (ran[0]?.out.toString("utf8") ?? "").split("\n")) {
    if (lines.length >= DAWG_WORKSPACE_LIMITS.diffLines) {
      cut = true;
      break;
    }
    if (raw.startsWith("diff --git ")) {
      body = false;
      continue;
    }
    if (raw.startsWith("@@")) {
      body = true;
      lines.push({ kind: "hunk", text: shown(raw) });
      continue;
    }
    if (!body) {
      if (raw.startsWith("Binary files ")) lines.push({ kind: "note", text: WORKSPACE.notText });
      continue;
    }
    const sign = raw[0];
    const rest = shown(raw.slice(1));
    if (sign === "+") lines.push({ kind: "added", text: rest });
    else if (sign === "-") lines.push({ kind: "removed", text: rest });
    else if (sign === " ") lines.push({ kind: "same", text: rest });
    else if (sign === "\\") lines.push({ kind: "note", text: WORKSPACE.noNewline });
  }
  if (lines.length === 0) lines.push({ kind: "note", text: WORKSPACE.noDiff });
  return { lines, cut };
}

// ---------------------------------------------------------------------------------------------
// A branch as data, to bring it in
// ---------------------------------------------------------------------------------------------

/**
 * Writes a bundle of a branch to `file`, a file of the engine's own outside the dawg's folders: git
 * in the sandbox prints it, and nothing of the dawg's is read here but what it printed. Without the
 * commits `exclude` holds when it is given, which the person's repository has. At most `maxBytes`.
 */
export async function writeBundle(
  sandbox: SessionSandbox,
  input: {
    folder: string;
    branch: string;
    exclude: string | null;
    file: string;
    maxBytes: number;
  },
): Promise<void> {
  const { folder, branch, exclude, file, maxBytes } = input;
  if (exclude !== null && !COMMIT.test(exclude)) throw new CopyError(WORKSPACE.noCommit);
  const fd = openSync(file, "wx", 0o600);
  let size = 0;
  let over = false;
  try {
    const ran = await runInside(
      sandbox,
      `${PRELUDE} exec ${git(folder, "bundle", "create", "--quiet", "-", `refs/heads/${branch}`, ...(exclude === null ? [] : [`^${exclude}`]))}`,
      {
        what: "(making a bundle of a branch)",
        timeoutMs: BUNDLE_TIMEOUT_MS,
        onOutput: (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            over = true;
            return false;
          }
          writeSync(fd, chunk);
          return undefined;
        },
      },
    );
    if (over) throw new CopyError(WORKSPACE.bundleTooLarge(maxBytes));
    if (ran.code !== 0) throw new CopyError(WORKSPACE.bundleFailed(said(ran.said)));
  } finally {
    closeSync(fd);
  }
}
