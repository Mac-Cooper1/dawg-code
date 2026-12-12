// biome-ignore-all lint/suspicious/noTemplateCurlyInString: hostile branch names write ${IFS} literally, for the shell
/**
 * Round 8: GitLab merge requests through glab, and the linked worktree's name for the status
 * line. No test runs the real glab or gh, or reaches the network: they are scripts on a temporary
 * folder that record what they were given and print canned answers. git is the real one, in a
 * temporary folder, with a temporary HOME and GIT_CONFIG_NOSYSTEM=1.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PullRequestStatus } from "@dawg/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RuntimeError } from "../runtime/errors.ts";
import { isSshRemote, linkedWorktree, readGitState } from "./git.ts";
import {
  classifyGlab,
  GLAB_TIMEOUT_MS,
  gitlabStatus,
  glabEnv,
  hostnameArg,
  jobChecks,
  parseMergeRequest,
} from "./gitlab.ts";
import { formatJobLog } from "./gitlab-log.ts";
import { findProgram, searchDirs } from "./locate.ts";
import { lookUpPullRequest } from "./lookup.ts";
import { type ProcessRun, type ProcessRunner, runProcess } from "./run.ts";
import { clip, firstLine } from "./shared.ts";
import { PullRequestTracker, pushesCommand } from "./tracker.ts";
import { trafficOffIn, trafficOffInSettings } from "./traffic.ts";

const run = promisify(execFile);

// Made up, in the shapes the real ones have; joined here so no key-shaped text sits in the file.
const GITLAB_TOKEN = ["glpat-", "ABCDEFGHIJKLMNOPQRSTUVWX"].join("");
const AWS_KEY = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");

/**
 * Records each call (its arguments a line each, then a blank line), what glab's environment says,
 * and answers by mode and arguments.
 */
const FAKE_GLAB = `#!/bin/sh
dir="$FAKE_DIR"
for arg in "$@"; do printf '%s\\n' "$arg" >> "$dir/glab-calls"; done
echo >> "$dir/glab-calls"
pwd -P > "$dir/glab-cwd"
printf '%s|%s|%s|%s|%s|%s' "\${GITLAB_TOKEN-unset}" "\${GITLAB_HOST-unset}" "\${GLAB_NO_PROMPT-}" "\${NO_COLOR-}" "\${GLAB_SEND_TELEMETRY-}" "\${GLAB_CHECK_UPDATE-}" > "$dir/glab-env"
if [ "$1" = "api" ]; then
  case "$2" in
    */pipelines/900/jobs\\?per_page=100) [ -f "$dir/jobs.json" ] && { cat "$dir/jobs.json"; exit 0; } ;;
    */trace) cat "$dir/trace.txt"; exit 0 ;;
  esac
  # Round 9: any other endpoint answers from api/<endpoint with / ? & = % as _>, else 404.
  name=$(printf '%s' "$2" | tr '/?&=%' '_____')
  [ -f "$dir/api/$name" ] && { cat "$dir/api/$name"; exit 0; }
  echo 'glab: 404 Not Found (HTTP 404)' >&2
  exit 1
fi
if [ "$1 $2" = "repo view" ]; then
  [ -f "$dir/repo.json" ] && cat "$dir/repo.json" || { echo 'glab: 404 Not Found' >&2; exit 1; }
  exit 0
fi
case "$FAKE_GLAB_MODE" in
  found) cat "$dir/mr.json" ;;
  none) echo 'no open merge request available for "fix-split"' >&2; exit 1 ;;
  signed-out) echo 'glab: 401 Unauthorized. Run glab auth login to authenticate.' >&2; exit 1 ;;
  unknown) echo 'none of the git remotes configured for this repository points to a known GitLab host. Please use \`glab auth login\` to authenticate and configure a new host for glab' >&2; exit 1 ;;
  hang) sleep 30 & echo $! > "$dir/child"; wait ;;
  *) echo "unknown mode" >&2; exit 1 ;;
esac
`;

/** gh by FAKE_GH_MODE: none (it knows the host; no pull request), unknown-host, signed-out. */
const FAKE_GH = `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE_DIR/gh-calls"; done
echo >> "$FAKE_DIR/gh-calls"
case "\${FAKE_GH_MODE-none}" in
  unknown-host) echo 'none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use \`gh auth login\`' >&2; exit 1 ;;
  signed-out) echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4 ;;
  *) echo 'no pull requests found for branch "fix-split"' >&2; exit 1 ;;
esac
`;

/** A merge request as `glab mr view --output json` prints GitLab's merge request object. */
function mergeRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 5001,
    iid: 7,
    project_id: 42,
    target_project_id: 42,
    source_project_id: 42,
    title: "Fix the ledger",
    web_url: "https://gitlab.com/group/sub/ledger/-/merge_requests/7",
    state: "opened",
    draft: false,
    work_in_progress: false,
    source_branch: "fix-split",
    target_branch: "main",
    detailed_merge_status: "mergeable",
    merge_status: "can_be_merged",
    head_pipeline: {
      id: 900,
      project_id: 42,
      status: "failed",
      web_url: "https://gitlab.com/group/sub/ledger/-/pipelines/900",
    },
    ...over,
  };
}

function job(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 1,
    name: "test",
    stage: "test",
    status: "success",
    allow_failure: false,
    web_url: "https://gitlab.com/group/sub/ledger/-/jobs/1",
    pipeline: { id: 900, project_id: 42 },
    ...over,
  };
}

const JOBS = [
  job({ id: 11, name: "build", stage: "build", status: "success" }),
  job({ id: 12, name: "test", stage: "test", status: "failed" }),
  job({ id: 13, name: "lint", stage: "test", status: "running" }),
  job({ id: 14, name: "deploy", stage: "deploy", status: "manual" }),
  job({ id: 15, name: "flaky", stage: "test", status: "failed", allow_failure: true }),
];

let root = "";
let home = "";
let bin = "";
let record = "";
let fakeGlab = "";
let fakeGh = "";
let git: string | null = null;
const SAFE_PATH = "/usr/bin:/bin";

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-mr-")));
  home = path.join(root, "home");
  bin = path.join(root, "bin");
  record = path.join(root, "record");
  await Promise.all([home, bin, record].map((dir) => mkdir(dir, { recursive: true })));
  fakeGlab = path.join(bin, "glab");
  fakeGh = path.join(bin, "gh");
  await writeFile(fakeGlab, FAKE_GLAB, { mode: 0o755 });
  await writeFile(fakeGh, FAKE_GH, { mode: 0o755 });
  git = await findProgram("git", await searchDirs(process.env, []));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const file of ["glab-calls", "gh-calls", "glab-env", "jobs.json", "child", "repo.json"]) {
    await rm(path.join(record, file), { force: true });
  }
  await rm(path.join(record, "api"), { recursive: true, force: true });
});

function env(mode: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: SAFE_PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    FAKE_DIR: record,
    FAKE_GLAB_MODE: mode,
    ...extra,
  };
}

const gitEnv = () => ({ PATH: SAFE_PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" });

/** A repository on `branch`, its origin on GitLab (or `origin`), nothing committed. */
async function repository(
  name: string,
  branch = "fix-split",
  origin = "git@gitlab.com:group/sub/ledger.git",
): Promise<string> {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  const options = { cwd: dir, env: gitEnv() };
  await run(git ?? "git", ["init", "-q"], options);
  await run(git ?? "git", ["symbolic-ref", "HEAD", `refs/heads/${branch}`], options);
  await run(git ?? "git", ["remote", "add", "origin", origin], options);
  return dir;
}

async function answers(mr: Record<string, unknown>, jobs: unknown[] | null = JOBS): Promise<void> {
  await writeFile(path.join(record, "mr.json"), JSON.stringify(mr));
  if (jobs !== null) await writeFile(path.join(record, "jobs.json"), JSON.stringify(jobs));
}

/** Each recorded call as its list of arguments. */
async function calls(file: "glab-calls" | "gh-calls"): Promise<string[][]> {
  const text = await readFile(path.join(record, file), "utf8").catch(() => "");
  return text
    .split("\n\n")
    .filter((call) => call.trim() !== "")
    .map((call) => call.split("\n").filter((arg) => arg !== ""));
}

interface Programs {
  glab?: string | null;
  gh?: string | null;
  runner?: ProcessRunner;
  notGitLab?: Set<string>;
}

const lookup = (
  cwd: string,
  mode: string,
  programs: Programs = {},
  extra: NodeJS.ProcessEnv = {},
) =>
  lookUpPullRequest({
    cwd,
    env: env(mode, extra),
    run: programs.runner ?? runProcess,
    find: async (name) =>
      name === "git"
        ? git
        : name === "glab"
          ? programs.glab === undefined
            ? fakeGlab
            : programs.glab
          : programs.gh === undefined
            ? fakeGh
            : programs.gh,
    ...(programs.notGitLab === undefined ? {} : { notGitLab: programs.notGitLab }),
  });

// -------------------------------------------------------------------------------------------
// Looking up with a fake glab
// -------------------------------------------------------------------------------------------

describe("lookUpPullRequest on a GitLab remote", () => {
  it("finds the merge request and its pipeline's jobs, with fixed arguments", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("found");
    await answers(mergeRequest());
    const result = await lookup(
      repo,
      "found",
      {},
      {
        GITLAB_TOKEN,
        GITLAB_HOST: "evil.example",
        GLAB_DEBUG_HTTP: "1",
      },
    );
    expect(result.kind).toBe("mr");
    expect(result.problem).toBeNull();
    expect(result.repo).toEqual({ host: "gitlab.com", owner: "group/sub", name: "ledger" });
    const mr = result.pullRequest;
    expect(mr).toMatchObject({
      number: 7,
      title: "Fix the ledger",
      url: "https://gitlab.com/group/sub/ledger/-/merge_requests/7",
      state: "open",
      reviewDecision: null,
      headBranch: "fix-split",
      baseBranch: "main",
      kind: "mr",
      mergeable: true,
    });
    // The worst news first, each with its stage as the group.
    expect(mr?.checks.map((check) => [check.name, check.workflow, check.status])).toEqual([
      ["flaky (allowed to fail)", "test", "failing"],
      ["test", "test", "failing"],
      ["lint", "test", "pending"],
      ["build", "build", "passing"],
      ["deploy", "deploy", "skipped"],
    ]);
    const byName = (name: string) => mr?.checks.find((check) => check.name.startsWith(name));
    expect(byName("test")).toMatchObject({ logAvailable: true });
    expect(byName("test")).not.toHaveProperty("logPartial");
    expect(byName("lint")).toMatchObject({ logAvailable: true, logPartial: true });
    expect(byName("build")?.logAvailable).toBe(false);
    expect(result.logs.size).toBe(3);

    // No branch name and no repository text: only glab's own words and numeric ids. Round 9:
    // the trigger jobs (the newer route, then the older), and the approvals.
    expect(await calls("glab-calls")).toEqual([
      ["mr", "view", "--output", "json"],
      ["api", "projects/42/pipelines/900/jobs?per_page=100", "--hostname=gitlab.com"],
      ["api", "projects/42/pipelines/900/trigger_jobs?per_page=100", "--hostname=gitlab.com"],
      ["api", "projects/42/pipelines/900/bridges?per_page=100", "--hostname=gitlab.com"],
      ["api", "projects/42/merge_requests/7/reviewers", "--hostname=gitlab.com"],
      ["api", "projects/42/merge_requests/7/approvals", "--hostname=gitlab.com"],
    ]);
    expect(await calls("gh-calls")).toEqual([]);
    expect((await readFile(path.join(record, "glab-cwd"), "utf8")).trim()).toBe(repo);
    // No token or host from the environment; no prompt, colour, telemetry or update check.
    expect(await readFile(path.join(record, "glab-env"), "utf8")).toBe(
      "unset|unset|true|1|false|false",
    );
  });

  it("keeps ids stable from one lookup to the next", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("stable");
    await answers(mergeRequest());
    const first = await lookup(repo, "found");
    // A retried job comes back under a higher id; it is the same check.
    await answers(mergeRequest(), [...JOBS, job({ id: 99, name: "test", stage: "test" })]);
    const second = await lookup(repo, "found");
    const ids = (result: typeof first) =>
      Object.fromEntries((result.pullRequest?.checks ?? []).map((check) => [check.name, check.id]));
    expect(ids(second)).toEqual(ids(first));
    expect(second.pullRequest?.checks.find((check) => check.name === "test")?.status).toBe(
      "passing",
    );
    expect(new Set(Object.values(ids(first))).size).toBe(JOBS.length);
  });

  it("says nothing when the branch has no merge request", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("none");
    expect(await lookup(repo, "none")).toMatchObject({
      kind: "mr",
      branch: "fix-split",
      pullRequest: null,
      problem: null,
    });
  });

  it("says in one line when glab is missing or signed out, never asking gh", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("problems");
    const missing = await lookup(repo, "found", { glab: null });
    expect(missing.kind).toBe("mr");
    expect(missing.problem).toMatchObject({ kind: "gh-missing" });
    expect(missing.problem?.message).toContain("glab");
    expect(missing.problem?.fix).toContain("glab auth login");
    const gone = await lookup(repo, "found", { glab: path.join(root, "nowhere", "glab") });
    expect(gone.problem?.kind).toBe("gh-missing");

    const signedOut = await lookup(repo, "signed-out");
    expect(signedOut.problem).toMatchObject({
      kind: "signed-out",
      message: "glab is not signed in to gitlab.com, so merge request status cannot be shown.",
      fix: "Run glab auth login in a terminal, then refresh.",
    });
    // glab knows no GitLab host: on gitlab.com that means it is not signed in there.
    expect((await lookup(repo, "unknown")).problem?.kind).toBe("signed-out");
    expect(await calls("gh-calls")).toEqual([]);
  });

  it("on GitHub Enterprise asks gh only, whatever glab would say (round 8 review)", async (context) => {
    if (git === null) context.skip();
    // glab is installed and would answer (signed in to gitlab.com, a second remote there).
    const repo = await repository("ghe", "fix-split", "https://github.acme.com/team/app.git");
    await answers(mergeRequest());
    for (const mode of ["found", "none", "signed-out", "hang"]) {
      const result = await lookup(repo, mode, {}, { FAKE_GH_MODE: "none" });
      expect(result.kind, mode).toBeUndefined();
      expect(result.problem, mode).toBeNull();
    }
    expect(await calls("glab-calls")).toEqual([]);
    expect(await calls("gh-calls")).toHaveLength(4);
  });

  it.for([
    ["does not know the host", "unknown-host", undefined],
    ["is signed out", "signed-out", undefined],
    ["is missing", "none", null],
  ] as const)("on a self-managed GitLab asks glab when gh %s", async ([, ghMode, gh], context) => {
    if (git === null) context.skip();
    const repo = await repository(
      `self-managed-${ghMode}-${gh === null ? "missing" : "there"}`,
      "fix-split",
      "https://code.example.org/team/ledger.git",
    );
    await answers(
      mergeRequest({ web_url: "https://code.example.org/team/ledger/-/merge_requests/7" }),
    );
    const found = await lookup(repo, "found", gh === null ? { gh: null } : {}, {
      FAKE_GH_MODE: ghMode,
    });
    expect(found.kind).toBe("mr");
    expect(found.pullRequest?.number).toBe(7);
    // Pinned to the merge request's host, every call.
    const api = (await calls("glab-calls")).filter((call) => call[0] === "api");
    expect(api[0]).toEqual([
      "api",
      "projects/42/pipelines/900/jobs?per_page=100",
      "--hostname=code.example.org",
    ]);
    for (const call of api) expect(call.at(-1)).toBe("--hostname=code.example.org");
  });

  it("believes glab on another host only about origin's project", async (context) => {
    if (git === null) context.skip();
    const repo = await repository(
      "self-managed-checks",
      "fix-split",
      "https://code.example.org/team/ledger.git",
    );
    const ghUnknown = { FAKE_GH_MODE: "unknown-host" };
    // A merge request of another project on another host: gh's problem stands.
    await answers(mergeRequest());
    const other = await lookup(repo, "found", {}, ghUnknown);
    expect(other.kind).toBeUndefined();
    expect(other.problem?.kind).toBe("no-github-remote");
    // "No merge request" counts once glab's repository is origin's.
    expect((await lookup(repo, "none", {}, ghUnknown)).problem?.kind).toBe("no-github-remote");
    await writeFile(
      path.join(record, "repo.json"),
      JSON.stringify({ web_url: "https://code.example.org/team/ledger" }),
    );
    expect(await lookup(repo, "none", {}, ghUnknown)).toMatchObject({ kind: "mr", problem: null });
    expect((await calls("glab-calls")).at(-1)).toEqual(["repo", "view", "--output", "json"]);
    // glab signed out, or failing: gh's problem, as before round 8.
    expect((await lookup(repo, "signed-out", {}, ghUnknown)).problem?.kind).toBe(
      "no-github-remote",
    );
    // A host glab does not know is not asked about again until the person refreshes.
    const notGitLab = new Set<string>();
    expect((await lookup(repo, "unknown", { notGitLab }, ghUnknown)).kind).toBeUndefined();
    expect(notGitLab.has("code.example.org")).toBe(true);
    const glabBefore = (await calls("glab-calls")).length;
    await lookup(repo, "unknown", { notGitLab }, ghUnknown);
    expect((await calls("glab-calls")).length).toBe(glabBefore);
  });

  it("never takes a same-path mirror on another host for an https origin (round 8 review)", async (context) => {
    if (git === null) context.skip();
    // GitHub Enterprise over https; a mirror at gitlab.com/group/sub/ledger glab is signed in to.
    const repo = await repository(
      "https-mirror",
      "fix-split",
      "https://github.acme.com/group/sub/ledger.git",
    );
    await answers(mergeRequest());
    // gh not signed in: its hint stays, and the mirror's merge request is not shown.
    const signedOut = await lookup(repo, "found", {}, { FAKE_GH_MODE: "signed-out" });
    expect(signedOut.kind).toBeUndefined();
    expect(signedOut.pullRequest).toBeNull();
    expect(signedOut.problem?.kind).toBe("signed-out");
    expect(signedOut.problem?.fix).toContain("gh auth login");
    expect(signedOut.logs.size).toBe(0);
    // gh knows no such host, glab has no merge request, and its repository is the mirror.
    await writeFile(
      path.join(record, "repo.json"),
      JSON.stringify({ web_url: "https://gitlab.com/group/sub/ledger" }),
    );
    const none = await lookup(repo, "none", {}, { FAKE_GH_MODE: "unknown-host" });
    expect(none.kind).toBeUndefined();
    expect(none.problem?.kind).toBe("no-github-remote");
    // No job list was read for the mirror.
    expect((await calls("glab-calls")).some((call) => call[0] === "api")).toBe(false);
  });

  it("takes a merge request for an ssh:// alias of origin's host by its project path", async (context) => {
    if (git === null) context.skip();
    const repo = await repository(
      "ssh-url-alias",
      "fix-split",
      "ssh://git@altssh.gitlab.com:443/group/sub/ledger.git",
    );
    await answers(mergeRequest());
    const result = await lookup(repo, "found", {}, { FAKE_GH_MODE: "unknown-host" });
    expect(result.kind).toBe("mr");
    expect(result.pullRequest?.number).toBe(7);
  });

  it("takes a merge request for an SSH alias of origin's host by its project path", async (context) => {
    if (git === null) context.skip();
    const repo = await repository(
      "ssh-alias",
      "fix-split",
      "git@gitlab.com-work:Group/Sub/Ledger.git",
    );
    await answers(mergeRequest());
    const result = await lookup(repo, "found", {}, { FAKE_GH_MODE: "unknown-host" });
    expect(result.repo?.host).toBe("gitlab.com-work");
    expect(result.kind).toBe("mr");
    expect(result.pullRequest?.number).toBe(7);
    // The calls name the merge request's host, not the alias.
    const api = (await calls("glab-calls")).filter((call) => call[0] === "api");
    expect(api[0]).toEqual([
      "api",
      "projects/42/pipelines/900/jobs?per_page=100",
      "--hostname=gitlab.com",
    ]);
    for (const call of api) expect(call.at(-1)).toBe("--hostname=gitlab.com");
  });

  it("never asks glab about a github.com remote", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("github", "fix-split", "https://github.com/me/ledger.git");
    expect((await lookup(repo, "found")).kind).toBeUndefined();
    expect(await calls("glab-calls")).toEqual([]);
    expect(await calls("gh-calls")).toHaveLength(1);
  });

  it("shows the pipeline itself when its jobs cannot be read", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("no-jobs");
    await answers(mergeRequest(), null);
    const result = await lookup(repo, "found");
    expect(result.pullRequest?.checks).toEqual([
      {
        id: expect.stringMatching(/^check:/),
        name: "Pipeline #900",
        workflow: null,
        status: "failing",
        url: "https://gitlab.com/group/sub/ledger/-/pipelines/900",
        logAvailable: false,
      },
    ]);
    expect(result.logs.size).toBe(0);
  });

  it("stops glab and what it started at the time limit", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("hang");
    // The real runner, with a short limit in place of 20 seconds.
    const runner: ProcessRunner = (file, args, options) =>
      runProcess(file, args, { ...options, timeoutMs: 400 });
    const started = Date.now();
    const result = await lookup(repo, "hang", { runner });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.problem).toMatchObject({
      kind: "failed",
      message: `glab did not answer within ${GLAB_TIMEOUT_MS / 1000} seconds. Check your connection, then refresh.`,
    });
    const child = Number((await readFile(path.join(record, "child"), "utf8")).trim());
    expect(child).toBeGreaterThan(0);
    // The sleep glab left behind went with its group.
    await expect.poll(() => alive(child), { timeout: 3000 }).toBe(false);
  });

  it.for([
    ["$(touch${IFS}pwned)", "dollar"],
    ["--repo=evil/x", "flag"],
    ["x;touch${IFS}pwned", "semicolon"],
  ] as const)(
    "gives glab the same arguments on a branch called %s",
    async ([branch, name], context) => {
      if (git === null) context.skip();
      const repo = await repository(`hostile-${name}`, branch);
      await answers(mergeRequest());
      const result = await lookup(repo, "found");
      expect(result.branch).toBe(branch);
      expect((await calls("glab-calls"))[0]).toEqual(["mr", "view", "--output", "json"]);
      await expect(readFile(path.join(repo, "pwned"))).rejects.toThrow();
    },
  );
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------------------------------------
// Reading glab's answers
// -------------------------------------------------------------------------------------------

describe("parseMergeRequest and jobChecks", () => {
  it("reads drafts, merged, closed and locked ones, and mergeability", () => {
    const read = (over: Record<string, unknown>) =>
      parseMergeRequest(JSON.stringify(mergeRequest(over)))?.pullRequest;
    expect(read({ draft: true })?.state).toBe("draft");
    expect(read({ draft: undefined, work_in_progress: true })?.state).toBe("draft");
    expect(read({ state: "merged" })?.state).toBe("merged");
    expect(read({ state: "closed" })?.state).toBe("closed");
    expect(read({ state: "locked" })?.state).toBe("closed");
    expect(read({ detailed_merge_status: "not_approved" })?.mergeable).toBe(false);
    expect(read({ detailed_merge_status: undefined })?.mergeable).toBe(true);
    expect(
      read({ detailed_merge_status: undefined, merge_status: "cannot_be_merged" })?.mergeable,
    ).toBe(false);
    expect(parseMergeRequest("not json")).toBeNull();
    expect(parseMergeRequest(JSON.stringify({ title: "no iid" }))).toBeNull();
    expect(
      parseMergeRequest(JSON.stringify(mergeRequest({ head_pipeline: null })))?.pipeline,
    ).toBeNull();
  });

  it("keeps hostile text plain and only https addresses", () => {
    const parsed = parseMergeRequest(
      JSON.stringify(
        mergeRequest({
          title: "Fix\u001b]8;;https://evil.example\u0007 it\u001b[2J\u0000\nnow",
          web_url: "javascript:alert(1)",
          source_branch: "a\u001b[31mred",
          head_pipeline: {
            id: 900,
            project_id: 42,
            status: "running",
            web_url: "http://plain.example",
          },
        }),
      ),
    );
    expect([...(parsed?.pullRequest.title ?? "")].some((c) => c.charCodeAt(0) < 0x20)).toBe(false);
    expect(parsed?.pullRequest.url).toBe("");
    expect(parsed?.host).toBeNull();
    expect(parsed?.pullRequest.headBranch).toBe("ared");
    expect(parsed?.pipeline?.url).toBeNull();

    const built = jobChecks(
      [
        {
          id: 1,
          name: "te\u001b[1mst\u0007\r\nrm -rf",
          stage: "s\u0000",
          status: "failed",
          allow_failure: false,
          web_url: "https://user:pw@gitlab.com/x",
        },
      ],
      "42",
      "42",
      "gitlab.com",
    );
    const check = built.checks[0];
    expect(check?.name).toBe("test   rm -rf");
    expect(check?.workflow).toBe("s");
    expect(check?.url).toBeNull();
  });

  it("drops characters that change direction or take no room, from gh's and glab's text", () => {
    const hidden = "\u202eexe.\u202c\u2066a\u2069\u200bb\u200f\ufeffc\u061cd\u2060";
    const parsed = parseMergeRequest(JSON.stringify(mergeRequest({ title: `Fix ${hidden}` })));
    expect(parsed?.pullRequest.title).toBe("Fix exe.abcd");
    expect(clip(`x${hidden}`)).toBe("xexe.abcd");
    expect(firstLine(`\u202egh: oops${hidden}`)).toBe("gh: oopsexe.abcd");
    const built = jobChecks(
      [{ id: 1, name: `te\u202est`, stage: "\u200bbuild", status: "failed", web_url: null }],
      "42",
      "42",
      "gitlab.com",
    );
    expect(built.checks[0]).toMatchObject({ name: "test", workflow: "build" });
  });

  it("names only a plain host for --hostname", () => {
    expect(hostnameArg("gitlab.example.com")).toBe("--hostname=gitlab.example.com");
    expect(hostnameArg("gitlab.example.com:8443")).toBe("--hostname=gitlab.example.com:8443");
    expect(hostnameArg("gitlab.example.com:65535")).toBe("--hostname=gitlab.example.com:65535");
    expect(hostnameArg("gitlab.example.com:65536")).toBeNull();
    expect(hostnameArg("gitlab.example.com:0")).toBeNull();
    expect(hostnameArg("-x")).toBeNull();
    expect(hostnameArg("a b")).toBeNull();
    expect(hostnameArg("[::1]")).toBeNull();
  });

  it("offers no log for a pipeline of another project, such as a fork's", () => {
    const jobs = [
      { id: 1, name: "test", stage: "test", status: "failed", allow_failure: false, web_url: null },
      {
        id: 2,
        name: "lint",
        stage: "test",
        status: "running",
        allow_failure: false,
        web_url: null,
      },
    ];
    const fork = jobChecks(jobs, "77", "42", "gitlab.com");
    expect(fork.checks.every((check) => !check.logAvailable)).toBe(true);
    expect(fork.logs.size).toBe(0);
    // Nor when glab did not say which project the merge request is in.
    expect(jobChecks(jobs, "42", null, "gitlab.com").logs.size).toBe(0);
    const own = jobChecks(jobs, "42", "42", "gitlab.com");
    expect([...own.logs.values()]).toEqual([
      { kind: "gitlab", host: "gitlab.com", projectId: "42", jobId: "1", partial: false },
      { kind: "gitlab", host: "gitlab.com", projectId: "42", jobId: "2", partial: true },
    ]);
  });

  it("sorts GitLab's statuses into five", () => {
    expect(gitlabStatus("success").status).toBe("passing");
    expect(gitlabStatus("failed").status).toBe("failing");
    expect(gitlabStatus("canceled").status).toBe("cancelled");
    expect(gitlabStatus("skipped").status).toBe("skipped");
    expect(gitlabStatus("manual").status).toBe("skipped");
    expect(gitlabStatus("running")).toEqual({ status: "pending", running: true });
    for (const waiting of [
      "created",
      "pending",
      "preparing",
      "waiting_for_resource",
      "scheduled",
    ]) {
      expect(gitlabStatus(waiting)).toEqual({ status: "pending", running: false });
    }
  });

  it("sorts glab's failures into one quiet line each", () => {
    const failed = (over: Partial<ProcessRun>): ProcessRun => ({
      exitCode: 1,
      stdout: "",
      stderr: "",
      stdoutBytes: 0,
      timedOut: false,
      overflow: false,
      aborted: false,
      startError: null,
      ...over,
    });
    expect(
      classifyGlab(failed({ startError: "ENOENT", exitCode: null }), "gitlab.com"),
    ).toMatchObject({
      kind: "problem",
      problem: { kind: "gh-missing" },
    });
    expect(classifyGlab(failed({ overflow: true }), "gitlab.com")).toMatchObject({
      problem: { kind: "failed", message: "glab's answer was too long to read." },
    });
    expect(
      classifyGlab(failed({ stderr: "fatal: not a git repository" }), "gitlab.com"),
    ).toMatchObject({
      problem: { kind: "not-a-repository" },
    });
    expect(
      classifyGlab(failed({ stderr: "\u001b[31mERROR: 502 Bad Gateway\u001b[0m\n" }), "gitlab.com"),
    ).toEqual({
      kind: "problem",
      problem: {
        kind: "failed",
        message: "glab could not look up the merge request: ERROR: 502 Bad Gateway",
        fix: null,
      },
    });
  });

  it("runs glab without the environment's host, project or token", () => {
    const quiet = glabEnv({
      PATH: "/usr/bin",
      GITLAB_TOKEN,
      GITLAB_ACCESS_TOKEN: GITLAB_TOKEN,
      OAUTH_TOKEN: GITLAB_TOKEN,
      GITLAB_HOST: "evil.example",
      GL_HOST: "evil.example",
      GITLAB_REPO: "evil/x",
      GLAB_REMOTE_ALIAS: "evil",
      FORCE_HYPERLINKS: "1",
      GLAB_DEBUG_HTTP: "1",
      GLAB_DUO_CLI_AUTO_RUN: "true",
      GH_REPO: "evil/x",
    });
    for (const gone of [
      "GITLAB_TOKEN",
      "GITLAB_ACCESS_TOKEN",
      "OAUTH_TOKEN",
      "GITLAB_HOST",
      "GL_HOST",
      "GITLAB_REPO",
      "GLAB_REMOTE_ALIAS",
      "FORCE_HYPERLINKS",
      "GLAB_DEBUG_HTTP",
      "GH_REPO",
    ]) {
      expect(quiet, gone).not.toHaveProperty(gone);
    }
    expect(quiet).toMatchObject({
      PATH: "/usr/bin",
      GLAB_NO_PROMPT: "true",
      NO_COLOR: "1",
      GLAB_COLOR: "never",
      GLAB_SEND_TELEMETRY: "false",
      GLAB_CHECK_UPDATE: "false",
      GLAB_DUO_CLI_AUTO_RUN: "false",
      GLAB_PAGER: "cat",
    });
  });

  it("knows a glab mr command that changes a merge request when it sees one", () => {
    expect(pushesCommand("glab mr create --fill")).toBe(true);
    expect(pushesCommand("cd app && glab mr merge 7")).toBe(true);
    expect(pushesCommand("glab mr view")).toBe(false);
    expect(pushesCommand("glab mr list")).toBe(false);
  });
});

// -------------------------------------------------------------------------------------------
// A job's log
// -------------------------------------------------------------------------------------------

const ESC = "\u001b";
const TRACE = [
  `${ESC}[0KRunning with gitlab-runner 17.0.0`,
  `section_start:1700000000:prepare_executor\r${ESC}[0K${ESC}[0K${ESC}[36;1mPreparing the "docker" executor${ESC}[0;m`,
  "Using Docker executor",
  `section_end:1700000001:prepare_executor\r${ESC}[0Ksection_start:1700000002:step_script[collapsed=true]\r${ESC}[0K${ESC}[0K${ESC}[36;1mExecuting "step_script" stage of the job script${ESC}[0;m`,
  `${ESC}[32;1m$ pnpm test${ESC}[0;m`,
  "Downloading 10%\rDownloading 55%\rDownloading 100%",
  `export TOKEN=${GITLAB_TOKEN}`,
  `aws_access_key_id=${AWS_KEY}`,
  "password: [MASKED]",
  "FAIL src/split.test.ts",
  `section_end:1700000003:step_script\r${ESC}[0K`,
  `${ESC}[31;1mERROR: Job failed: exit code 1${ESC}[0;m`,
  "",
].join("\n");

describe("formatJobLog", () => {
  it("makes sections headings, drops colour and rewrites, and takes out tokens", () => {
    const log = formatJobLog(TRACE);
    expect(log.text).toBe(
      [
        "Running with gitlab-runner 17.0.0",
        '== Preparing the "docker" executor ==',
        "Using Docker executor",
        '== Executing "step_script" stage of the job script ==',
        "$ pnpm test",
        "Downloading 100%",
        "export TOKEN=[redacted]",
        "aws_access_key_id=[redacted]",
        "password: [MASKED]",
        "FAIL src/split.test.ts",
        "ERROR: Job failed: exit code 1",
      ].join("\n"),
    );
    expect(log.text).not.toContain(GITLAB_TOKEN);
    expect(log.text).not.toContain(AWS_KEY);
    expect(log.omittedLines).toBe(0);
  });

  it("keeps the last lines, with the section they start in", () => {
    const long = [
      `section_start:1:step_script\r${ESC}[0KRun the tests`,
      ...Array.from({ length: 3000 }, (_, i) => `line ${i}`),
    ].join("\n");
    const log = formatJobLog(long, true);
    expect(log.text.startsWith("== Run the tests (continued) ==\n")).toBe(true);
    expect(log.text.endsWith("line 2999")).toBe(true);
    expect(log.omittedLines).toBeGreaterThan(1000);
  });
});

// -------------------------------------------------------------------------------------------
// The tracker, end to end with the fakes
// -------------------------------------------------------------------------------------------

describe("PullRequestTracker on a GitLab remote", () => {
  async function tracker(repo: string, mode: string) {
    const sent: PullRequestStatus[] = [];
    const t = new PullRequestTracker({
      cwd: repo,
      projectDir: repo,
      run: runProcess,
      find: async (name) => (name === "git" ? git : name === "glab" ? fakeGlab : fakeGh),
      dirs: async () => [bin, "/usr/bin", "/bin"],
      env: () => env(mode),
      emit: (status) => sent.push(status),
      subscribe: () => () => {},
      now: () => Date.now(),
    });
    return { t, sent };
  }

  it("fetches a failed job's log, and a running one's so far, by numeric ids only", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("tracker-log");
    await answers(mergeRequest());
    await writeFile(path.join(record, "trace.txt"), TRACE);
    const { t } = await tracker(repo, "found");
    const status = await t.refresh();
    expect(status.kind).toBe("mr");
    const id = (name: string) =>
      status.pullRequest?.checks.find((check) => check.name === name)?.id ?? "";

    const failed = await t.failedLog(id("test"));
    expect(failed).toMatchObject({ checkName: "test", workflow: "test", number: 7, kind: "mr" });
    expect(failed).not.toHaveProperty("partial");
    expect(failed.text).toContain("FAIL src/split.test.ts");
    expect(failed.text).not.toContain(GITLAB_TOKEN);
    expect((await calls("glab-calls")).at(-1)).toEqual([
      "api",
      "projects/42/jobs/12/trace",
      "--hostname=gitlab.com",
    ]);

    const running = await t.failedLog(id("lint"));
    expect(running).toMatchObject({ checkName: "lint", partial: true, kind: "mr" });
    expect((await calls("glab-calls")).at(-1)).toEqual([
      "api",
      "projects/42/jobs/13/trace",
      "--hostname=gitlab.com",
    ]);

    // A passing job offers nothing.
    await expect(t.failedLog(id("build"))).rejects.toBeInstanceOf(RuntimeError);
    t.close();
  });

  it("refuses the log of a job in another project's pipeline", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("tracker-fork");
    await answers(
      mergeRequest({
        source_project_id: 77,
        head_pipeline: { id: 900, project_id: 77, status: "failed", web_url: null },
      }),
    );
    const { t } = await tracker(repo, "found");
    const status = await t.refresh();
    const test = status.pullRequest?.checks.find((check) => check.name === "test");
    expect(test?.status).toBe("failing");
    expect(test?.logAvailable).toBe(false);
    const before = (await calls("glab-calls")).length;
    await expect(t.failedLog(test?.id ?? "")).rejects.toThrow("has no log to fetch");
    expect((await calls("glab-calls")).length).toBe(before);
    expect((await calls("glab-calls")).some((call) => call[1]?.endsWith("/trace"))).toBe(false);
    t.close();
  });
});

// -------------------------------------------------------------------------------------------
// workspace.git_worktree
// -------------------------------------------------------------------------------------------

describe("the linked worktree's name", () => {
  it("is git's name for a linked worktree, and absent in the main one", async (context) => {
    if (git === null) context.skip();
    const main = await repository("worktree-main", "main");
    const options = { cwd: main, env: gitEnv() };
    await run(
      git ?? "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "first",
      ],
      options,
    );
    const linked = path.join(root, "feature-xyz");
    await run(git ?? "git", ["worktree", "add", "-q", "-b", "feature", linked], options);
    const read = (cwd: string) =>
      readGitState({ git: git ?? "git", cwd, env: gitEnv(), run: runProcess });
    expect((await read(main)).worktree).toBeNull();
    expect(await read(linked)).toMatchObject({ branch: "feature", worktree: "feature-xyz" });
    // A folder inside the worktree is in it too.
    await mkdir(path.join(linked, "src"));
    expect((await read(path.join(linked, "src"))).worktree).toBe("feature-xyz");
    // Outside a repository there is none.
    const plain = path.join(root, "plain-folder");
    await mkdir(plain, { recursive: true });
    expect((await read(plain)).worktree).toBeNull();
  });

  it("knows an SSH remote from an https one", () => {
    expect(isSshRemote("git@gitlab.com-work:group/ledger.git")).toBe(true);
    expect(isSshRemote("ssh://git@altssh.gitlab.com:443/group/ledger.git")).toBe(true);
    expect(isSshRemote("git+ssh://git@host/group/ledger.git")).toBe(true);
    expect(isSshRemote("https://gitlab.com/group/ledger.git")).toBe(false);
    expect(isSshRemote("http://gitlab.example.com/group/ledger.git")).toBe(false);
    expect(isSshRemote("git://gitlab.example.com/group/ledger.git")).toBe(false);
  });

  it("reads only a clean answer", () => {
    expect(linkedWorktree("/r/.git/worktrees/wt\n/r/.git\n")).toBe("wt");
    expect(linkedWorktree("/r/.git\n/r/.git\n")).toBeNull();
    expect(linkedWorktree("/r/.git/modules/sub\n/r/.git/modules/sub\n")).toBeNull();
    expect(linkedWorktree(".git\n.git\n")).toBeNull();
    expect(linkedWorktree("/r/.git/worktrees/w\u0007t\n/r/.git\n")).toBeNull();
    expect(linkedWorktree("https://github.com/me/tally.git\n")).toBeNull();
  });
});

// -------------------------------------------------------------------------------------------
// Round 9: the whole pipeline, approvals, and CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
// -------------------------------------------------------------------------------------------

/** An answer of the fake glab for `glab api <endpoint>`. */
async function apiAnswer(endpoint: string, value: unknown): Promise<void> {
  await mkdir(path.join(record, "api"), { recursive: true });
  await writeFile(
    path.join(record, "api", endpoint.replace(/[/?&=%]/g, "_")),
    JSON.stringify(value),
  );
}

describe("a GitLab merge request's whole pipeline (round 9)", () => {
  it("reads every page, a child pipeline and the approvals, all on the merge request's host", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("whole-pipeline");
    const first = Array.from({ length: 100 }, (_, i) =>
      job({ id: 1000 + i, name: `shard ${i + 1}`, stage: "test", status: "success" }),
    );
    await answers(mergeRequest({ detailed_merge_status: "not_approved" }), first);
    await apiAnswer("projects/42/pipelines/900/jobs?per_page=100&page=2", [
      job({ id: 2000, name: "shard 101", stage: "test", status: "failed" }),
    ]);
    await apiAnswer("projects/42/pipelines/900/trigger_jobs?per_page=100", [
      {
        id: 3000,
        name: "child",
        stage: "deploy",
        status: "failed",
        downstream_pipeline: {
          id: 901,
          status: "failed",
          web_url: "https://gitlab.com/group/sub/ledger/-/pipelines/901",
        },
      },
    ]);
    await apiAnswer("projects/42/pipelines/901/trigger_jobs?per_page=100", []);
    await apiAnswer("projects/42/pipelines/901/jobs?per_page=100", [
      job({ id: 3100, name: "smoke", stage: "verify", status: "failed" }),
    ]);
    await apiAnswer("projects/42/merge_requests/7/approvals", {
      approvals_required: 2,
      approvals_left: 1,
      approved: false,
      approved_by: [{ user: { username: "someone" } }],
    });
    const sent: PullRequestStatus[] = [];
    const t = new PullRequestTracker({
      cwd: repo,
      projectDir: repo,
      run: runProcess,
      find: async (name) => (name === "git" ? git : name === "glab" ? fakeGlab : fakeGh),
      dirs: async () => [bin, "/usr/bin", "/bin"],
      env: () => env("found"),
      emit: (status) => sent.push(status),
      subscribe: () => () => {},
      now: () => Date.now(),
    });
    const status = await t.refresh();
    const mr = status.pullRequest;
    expect(mr).toMatchObject({ number: 7, reviewDecision: "review-required", mergeable: false });
    expect(mr?.checks).toHaveLength(103);
    const smoke = mr?.checks.find((check) => check.name === "smoke");
    expect(smoke).toMatchObject({ workflow: "child › verify", status: "failing" });
    expect(mr?.checks.find((check) => check.name === "child")?.logAvailable).toBe(false);
    expect(mr?.checks.find((check) => check.name === "shard 101")?.status).toBe("failing");
    const api = (await calls("glab-calls")).filter((call) => call[0] === "api");
    expect(api.map((call) => call[1])).toEqual([
      "projects/42/pipelines/900/jobs?per_page=100",
      "projects/42/pipelines/900/jobs?per_page=100&page=2",
      "projects/42/pipelines/900/trigger_jobs?per_page=100",
      "projects/42/pipelines/901/jobs?per_page=100",
      "projects/42/pipelines/901/trigger_jobs?per_page=100",
      "projects/42/merge_requests/7/reviewers",
      "projects/42/merge_requests/7/approvals",
    ]);
    for (const call of api) expect(call).toHaveLength(3);
    for (const call of api) expect(call[2]).toBe("--hostname=gitlab.com");
    // The child pipeline's failed job offers its log, fetched by numeric ids.
    await writeFile(path.join(record, "trace.txt"), "smoke failed\n");
    const log = await t.failedLog(smoke?.id ?? "");
    expect(log).toMatchObject({ checkName: "smoke", workflow: "child › verify", kind: "mr" });
    expect((await calls("glab-calls")).at(-1)).toEqual([
      "api",
      "projects/42/jobs/3100/trace",
      "--hostname=gitlab.com",
    ]);
    t.close();
  });
});

describe("the trigger jobs' route between lookups (round 9 review)", () => {
  it("is asked afresh after the person refreshes", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("route-refresh");
    await answers(mergeRequest());
    // An older instance: trigger_jobs is a 404, bridges answers.
    await apiAnswer("projects/42/pipelines/900/bridges?per_page=100", []);
    const t = new PullRequestTracker({
      cwd: repo,
      projectDir: repo,
      run: runProcess,
      find: async (name) => (name === "git" ? git : name === "glab" ? fakeGlab : fakeGh),
      dirs: async () => [bin, "/usr/bin", "/bin"],
      env: () => env("found"),
      emit: () => {},
      subscribe: () => () => {},
      now: () => Date.now(),
    });
    const routesAsked = async () =>
      (await calls("glab-calls"))
        .filter((call) => call[0] === "api" && /\/(trigger_jobs|bridges)\?/.test(call[1] ?? ""))
        .map((call) => (call[1]?.includes("bridges") ? "bridges" : "trigger_jobs"));
    await t.refresh();
    expect(await routesAsked()).toEqual(["trigger_jobs", "bridges"]);
    // The instance may have been upgraded since: a refresh asks trigger_jobs first again.
    await t.refresh();
    expect(await routesAsked()).toEqual(["trigger_jobs", "bridges", "trigger_jobs", "bridges"]);
    t.close();
  });
});

describe("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC (round 9)", () => {
  function tracker(repo: string, extra: NodeJS.ProcessEnv, trafficOff?: () => Promise<boolean>) {
    const sent: PullRequestStatus[] = [];
    const t = new PullRequestTracker({
      cwd: repo,
      projectDir: repo,
      run: runProcess,
      find: async (name) => (name === "git" ? git : name === "glab" ? fakeGlab : fakeGh),
      dirs: async () => [bin, "/usr/bin", "/bin"],
      env: () => env("found", extra),
      emit: (status) => sent.push(status),
      subscribe: () => () => {},
      now: () => Date.now(),
      ...(trafficOff === undefined ? {} : { trafficOff }),
    });
    return { t, sent };
  }

  it("runs neither glab nor gh, set to anything at all, while git still names the repository", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("traffic-off");
    await answers(mergeRequest());
    // As documented, 0 and false turn the traffic off too.
    for (const value of ["1", "0", "false"]) {
      const { t } = tracker(repo, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: value });
      const status = await t.refresh();
      expect(status, value).toMatchObject({
        disabled: true,
        pullRequest: null,
        problem: null,
        branch: "fix-split",
        repo: { host: "gitlab.com", owner: "group/sub", name: "ledger" },
      });
      await expect(t.failedLog("check:anything")).rejects.toThrow(/NONESSENTIAL_TRAFFIC/);
      t.close();
    }
    expect(await calls("glab-calls")).toEqual([]);
    expect(await calls("gh-calls")).toEqual([]);
    // Unset (or empty), the lookups run again.
    const { t } = tracker(repo, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" });
    const status = await t.refresh();
    expect(status.disabled).toBeUndefined();
    expect(status.pullRequest?.number).toBe(7);
    t.close();
  });

  it("follows a settings file's switch at each lookup", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("traffic-settings");
    await answers(mergeRequest());
    let off = true;
    const { t, sent } = tracker(repo, {}, async () => off);
    expect((await t.refresh()).disabled).toBe(true);
    expect(await calls("glab-calls")).toEqual([]);
    off = false;
    const status = await t.refresh();
    expect(status.disabled).toBeUndefined();
    expect(status.pullRequest?.number).toBe(7);
    expect(sent.some((s) => s.disabled === true)).toBe(true);
    t.close();
  });

  it("reads the switch again before Send log, not only at the last lookup (review)", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("traffic-log");
    await answers(mergeRequest());
    let off = false;
    const { t } = tracker(repo, {}, async () => off);
    const status = await t.refresh();
    const failing = status.pullRequest?.checks.find((check) => check.logAvailable);
    expect(failing).toBeDefined();
    // The person saves the switch in a settings file; no lookup has run since.
    off = true;
    const before = (await calls("glab-calls")).length;
    await expect(t.failedLog(failing?.id ?? "")).rejects.toThrow(/NONESSENTIAL_TRAFFIC/);
    expect((await calls("glab-calls")).length).toBe(before);
    t.close();
  });

  it("shows no problem while off, whatever git says, and names no repository it could not read (review)", async () => {
    const plain = path.join(root, "traffic-plain");
    await mkdir(plain, { recursive: true });
    const outside = tracker(plain, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
    expect(await outside.t.refresh()).toMatchObject({
      disabled: true,
      problem: null,
      branch: null,
      repo: null,
    });
    outside.t.close();
    // git itself cannot run.
    const broken = new PullRequestTracker({
      cwd: plain,
      projectDir: plain,
      run: runProcess,
      find: async (name) => (name === "git" ? path.join(root, "no-such-git") : null),
      dirs: async () => [],
      env: () => env("found", { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }),
      emit: () => {},
      subscribe: () => () => {},
      now: () => Date.now(),
    });
    expect(await broken.refresh()).toMatchObject({
      disabled: true,
      problem: null,
      branch: null,
      repo: null,
    });
    broken.close();
    expect(await calls("glab-calls")).toEqual([]);
  });

  it("is read from every settings file's env, so a project cannot undo the person's", async () => {
    const dir = await mkdtemp(path.join(root, "settings-"));
    const project = path.join(dir, "project");
    const userHome = path.join(dir, "home");
    await mkdir(path.join(project, ".claude"), { recursive: true });
    await mkdir(path.join(userHome, ".dawg"), { recursive: true });
    const folders = { projectDir: project, homeDir: userHome };
    expect(await trafficOffInSettings(folders)).toBe(false);
    await writeFile(
      path.join(userHome, ".dawg", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } }),
    );
    // A project's file that empties it does not turn the person's switch back on.
    await writeFile(
      path.join(project, ".claude", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" } }),
    );
    expect(await trafficOffInSettings(folders)).toBe(true);
    expect(trafficOffIn({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "false" })).toBe(true);
    expect(trafficOffIn({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" })).toBe(false);
    expect(trafficOffIn({})).toBe(false);
  });
});
