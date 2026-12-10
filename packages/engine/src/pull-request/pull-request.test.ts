// biome-ignore-all lint/suspicious/noTemplateCurlyInString: hostile branch names write ${IFS} literally, for the shell
/**
 * Pull request status through gh (Phase 5 spec, "PR and CI"): reading remotes, running gh and git
 * with bounds, reading gh's answers, the failed log made short and safe, and the tracker's gentle
 * polling (fake timers).
 *
 * No test runs the real gh or reaches the network: `gh` here is a script that records what it was
 * given and prints a canned answer. git is the real one, in a temporary folder, with a temporary
 * HOME and GIT_CONFIG_NOSYSTEM=1, so nobody's own git configuration is read.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PullRequestStatus } from "@dawg/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RuntimeError } from "../runtime/errors.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import { parseRemoteUrl, quietEnv } from "./git.ts";
import { findProgram, searchDirs } from "./locate.ts";
import { fetchFailedLog, formatLog, MAX_LOG_CHARS, MAX_LOG_LINES } from "./log.ts";
import {
  classify,
  GH_MAX_BYTES,
  lookUpPullRequest,
  PR_FIELDS,
  parsePullRequest,
} from "./lookup.ts";
import { KILL_GRACE_MS, type ProcessRun, type ProcessRunner, runProcess } from "./run.ts";
import {
  AFTER_PUSH_MS,
  BASE_INTERVAL_MS,
  IDLE_MAX_MS,
  PENDING_MAX_MS,
  PullRequestTracker,
  pushesCommand,
  REPO_FRESH_MS,
} from "./tracker.ts";

const run = promisify(execFile);

// Made up, in the shapes the real ones have; joined here so no key-shaped text sits in the file.
const GITHUB_TOKEN = ["ghp_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("");
const AWS_KEY = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
const PRIVATE_KEY = ["PRIVATE", " KEY"].join("");

const FAKE_GH = `#!/bin/sh
dir="$FAKE_GH_DIR"
: > "$dir/argv"
for arg in "$@"; do printf '%s\\n' "$arg" >> "$dir/argv"; done
pwd -P > "$dir/cwd"
printf '%s|%s' "\${GH_REPO-unset}" "\${GH_PROMPT_DISABLED-}" > "$dir/env"
case "$FAKE_GH_MODE" in
  found) cat "$dir/answer.json" ;;
  none) echo 'no pull requests found for branch "fix-split"' >&2; exit 1 ;;
  signed-out) echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4 ;;
  no-remote) echo 'none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use \`gh auth login\`' >&2; exit 1 ;;
  huge) head -c 3000000 /dev/zero | tr '\\000' 'x' ;;
  log) cat "$dir/log.txt" ;;
  empty-log) ;;
  *) echo "unknown mode" >&2; exit 1 ;;
esac
`;

function answer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 12,
    title: "Fix the split view",
    url: "https://github.com/me/tally/pull/12",
    state: "OPEN",
    isDraft: false,
    reviewDecision: "REVIEW_REQUIRED",
    headRefName: "fix-split",
    baseRefName: "main",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "test",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/me/tally/actions/runs/123/job/456",
        workflowName: "CI",
        startedAt: "2026-12-01T10:00:00Z",
      },
      {
        __typename: "CheckRun",
        name: "lint",
        status: "IN_PROGRESS",
        conclusion: null,
        detailsUrl: "https://github.com/me/tally/actions/runs/123/job/457",
        workflowName: "CI",
        startedAt: "2026-12-01T10:00:00Z",
      },
      {
        __typename: "StatusContext",
        context: "ci/other",
        state: "SUCCESS",
        targetUrl: "https://ci.example.com/build/9",
        startedAt: "2026-12-01T10:00:00Z",
      },
    ],
    ...over,
  };
}

// -------------------------------------------------------------------------------------------
// Remotes
// -------------------------------------------------------------------------------------------

describe("parseRemoteUrl", () => {
  it.each([
    ["https://github.com/anthropics/claude-code.git", "github.com", "anthropics", "claude-code"],
    ["https://github.com/anthropics/claude-code", "github.com", "anthropics", "claude-code"],
    ["https://user@GitHub.com/me/tally.git/", "github.com", "me", "tally"],
    ["git@github.com:me/tally.git", "github.com", "me", "tally"],
    ["ssh://git@github.com:22/me/tally.git", "github.com", "me", "tally"],
    ["git+ssh://git@ghe.example.com/team/app", "ghe.example.com", "team", "app"],
    ["https://gitlab.com/group/subgroup/project.git", "gitlab.com", "group/subgroup", "project"],
    ["git@gitlab.com:group/sub/deeper/project.git", "gitlab.com", "group/sub/deeper", "project"],
  ])("reads %s", (url, host, owner, name) => {
    expect(parseRemoteUrl(url)).toEqual({ host, owner, name });
  });

  it.each([
    "/srv/git/tally.git",
    "../tally",
    "file:///srv/git/tally.git",
    "https://github.com/tally",
    "https://github.com/me/../tally",
    "https://github.com/%E0%A4%A/tally",
    "ext::sh -c touch% /tmp/pwned",
    "https://github.com/me/ta lly",
    "",
  ])("gives nothing for %j", (url) => {
    expect(parseRemoteUrl(url)).toBeNull();
  });
});

describe("searchDirs and findProgram", () => {
  // Round 6 review: a link to the project, or its name in another case, is still the project.
  it("skips relative PATH entries and the session's folders however they are spelled", async () => {
    const base = path.join(root, "locate");
    const project = path.join(base, "real", "proj");
    const added = path.join(base, "added");
    const tools = path.join(base, "tools");
    for (const dir of [path.join(project, "bin"), path.join(project, "node_modules", ".bin")]) {
      await mkdir(dir, { recursive: true });
    }
    await mkdir(path.join(added, "bin"), { recursive: true });
    await mkdir(tools, { recursive: true });
    await writeFile(path.join(project, "bin", "gh"), "#!/bin/sh\necho project\n", {
      mode: 0o755,
    });
    await symlink(path.join(base, "real"), path.join(base, "link"));
    const dirs = await searchDirs(
      {
        PATH: [
          "bin",
          ".",
          path.join(project, "bin"),
          path.join(base, "link", "proj", "bin"),
          path.join(base, "real", "PROJ", "bin"),
          path.join(project, "node_modules", ".bin"),
          path.join(added, "bin"),
          path.join(base, "missing"),
          tools,
          "/usr/bin",
        ].join(":"),
      },
      [project, added],
    );
    expect(dirs.filter((dir) => dir.startsWith(base))).toEqual([tools]);
    expect(dirs).toContain("/usr/bin");
    expect(dirs.some((dir) => !path.isAbsolute(dir))).toBe(false);
    expect(
      await findProgram(
        "gh",
        dirs.filter((dir) => dir.startsWith(base)),
      ),
    ).toBeNull();
  });
});

// -------------------------------------------------------------------------------------------
// gh's answers
// -------------------------------------------------------------------------------------------

describe("parsePullRequest", () => {
  it("reads the pull request and its checks, failing first", () => {
    const parsed = parsePullRequest(JSON.stringify(answer()));
    expect(parsed?.pullRequest).toEqual({
      number: 12,
      title: "Fix the split view",
      url: "https://github.com/me/tally/pull/12",
      state: "open",
      reviewDecision: "review-required",
      headBranch: "fix-split",
      baseBranch: "main",
      checks: [
        {
          id: expect.stringMatching(/^check:[0-9a-f]{16}$/),
          name: "test",
          workflow: "CI",
          status: "failing",
          url: "https://github.com/me/tally/actions/runs/123/job/456",
          logAvailable: true,
        },
        {
          id: expect.stringMatching(/^check:[0-9a-f]{16}$/),
          name: "lint",
          workflow: "CI",
          status: "pending",
          url: "https://github.com/me/tally/actions/runs/123/job/457",
          logAvailable: false,
        },
        {
          id: expect.stringMatching(/^check:[0-9a-f]{16}$/),
          name: "ci/other",
          workflow: null,
          status: "passing",
          url: "https://ci.example.com/build/9",
          logAvailable: false,
        },
      ],
    });
    const test = parsed?.pullRequest.checks[0]?.id ?? "";
    expect([...(parsed?.logs.entries() ?? [])]).toEqual([
      [test, { host: "github.com", owner: "me", name: "tally", runId: "123", jobId: "456" }],
    ]);
    // Ids are the checks' own: the same from one lookup to the next, and never shared.
    const again = parsePullRequest(JSON.stringify(answer()));
    expect(again?.pullRequest.checks.map((c) => c.id)).toEqual(
      parsed?.pullRequest.checks.map((c) => c.id),
    );
    expect(new Set(parsed?.pullRequest.checks.map((c) => c.id)).size).toBe(3);
  });

  // Round 6 review: anyone who can post a commit status or a check run on the head commit sets
  // its address, so the address never chooses where gh goes.
  it("offers a log only for a check run of the pull request's own repository, and fetches it there", () => {
    const failing = (over: Record<string, unknown>) => ({
      __typename: "CheckRun",
      name: "build",
      workflowName: "CI",
      status: "COMPLETED",
      conclusion: "FAILURE",
      ...over,
    });
    const parsed = parsePullRequest(
      JSON.stringify(
        answer({
          url: "https://GitHub.com/Me/Tally/pull/12",
          statusCheckRollup: [
            // Another host, and another repository on GitHub: no log.
            failing({
              name: "elsewhere",
              detailsUrl: "https://attacker.example/me/tally/actions/runs/1/job/2",
            }),
            failing({
              name: "lint",
              detailsUrl: "https://github.com/victim-org/private-repo/actions/runs/333/job/444",
            }),
            // A commit status, even one naming a real job of the repository: no log.
            {
              __typename: "StatusContext",
              context: "build",
              state: "FAILURE",
              targetUrl: "https://github.com/me/tally/actions/runs/900/job/444",
            },
            // The repository's own job, its names in another case: the log, from the PR's repository.
            failing({ detailsUrl: "https://github.com/me/tally/actions/runs/900/job/444" }),
          ],
        }),
      ),
    );
    const checks = parsed?.pullRequest.checks ?? [];
    expect(checks.map((c) => [c.name, c.logAvailable])).toEqual([
      ["build", false],
      ["build", true],
      ["elsewhere", false],
      ["lint", false],
    ]);
    expect(new Set(checks.map((c) => c.id)).size).toBe(4);
    expect([...(parsed?.logs.values() ?? [])]).toEqual([
      { host: "github.com", owner: "Me", name: "Tally", runId: "900", jobId: "444" },
    ]);
    expect(parsed?.logs.has(checks[1]?.id ?? "")).toBe(true);

    // Without the pull request's own address, no log is offered at all.
    const noUrl = parsePullRequest(
      JSON.stringify(
        answer({
          url: "",
          statusCheckRollup: [
            failing({ detailsUrl: "https://github.com/me/tally/actions/runs/1/job/2" }),
          ],
        }),
      ),
    );
    expect(noUrl?.logs.size).toBe(0);
  });

  it("reads drafts, merged and closed ones and every review decision", () => {
    const read = (over: Record<string, unknown>) =>
      parsePullRequest(JSON.stringify(answer(over)))?.pullRequest;
    expect(read({ isDraft: true })?.state).toBe("draft");
    expect(read({ state: "MERGED", isDraft: true })?.state).toBe("merged");
    expect(read({ state: "CLOSED" })?.state).toBe("closed");
    expect(read({ reviewDecision: "APPROVED" })?.reviewDecision).toBe("approved");
    expect(read({ reviewDecision: "CHANGES_REQUESTED" })?.reviewDecision).toBe("changes-requested");
    expect(read({ reviewDecision: "" })?.reviewDecision).toBeNull();
    expect(read({ statusCheckRollup: null })?.checks).toEqual([]);
  });

  it("keeps the latest run of a check and sorts the rest by state", () => {
    const check = (
      name: string,
      conclusion: string | null,
      startedAt: string,
      status = "COMPLETED",
    ) => ({
      __typename: "CheckRun",
      name,
      status,
      conclusion,
      detailsUrl: null,
      workflowName: "CI",
      startedAt,
    });
    const parsed = parsePullRequest(
      JSON.stringify(
        answer({
          statusCheckRollup: [
            check("build", "FAILURE", "2026-12-01T10:00:00Z"),
            check("build", "SUCCESS", "2026-12-01T11:00:00Z"),
            check("docs", "SKIPPED", "2026-12-01T10:00:00Z"),
            check("deploy", "CANCELLED", "2026-12-01T10:00:00Z"),
            check("e2e", "TIMED_OUT", "2026-12-01T10:00:00Z"),
            check("queue", null, "2026-12-01T10:00:00Z", "QUEUED"),
          ],
        }),
      ),
    );
    expect(parsed?.pullRequest.checks.map((c) => [c.name, c.status])).toEqual([
      ["e2e", "failing"],
      ["queue", "pending"],
      ["deploy", "cancelled"],
      ["build", "passing"],
      ["docs", "skipped"],
    ]);
    // Without an Actions job page, a failing check's log is not offered.
    expect(parsed?.pullRequest.checks[0]?.logAvailable).toBe(false);
    expect(parsed?.logs.size).toBe(0);
  });

  it("keeps only https addresses and plain text from gh", () => {
    const parsed = parsePullRequest(
      JSON.stringify(
        answer({
          title: "Fix\u001b[31m it\u0007\nnow",
          url: "javascript:alert(1)",
          statusCheckRollup: [
            {
              __typename: "CheckRun",
              name: "test",
              status: "COMPLETED",
              conclusion: "FAILURE",
              detailsUrl: "http://github.com/me/tally/actions/runs/1/job/2",
              workflowName: "CI",
            },
            {
              __typename: "CheckRun",
              name: "evil",
              status: "COMPLETED",
              conclusion: "FAILURE",
              detailsUrl: "https://github.com/me/tally/actions/runs/1;rm -rf/job/2",
              workflowName: "CI",
            },
          ],
        }),
      ),
    );
    expect(parsed?.pullRequest.title).toBe("Fix it  now");
    expect(parsed?.pullRequest.url).toBe("");
    expect(parsed?.pullRequest.checks.map((c) => [c.url, c.logAvailable])).toEqual([
      ["https://github.com/me/tally/actions/runs/1;rm%20-rf/job/2", false],
      [null, false],
    ]);
    expect(parsed?.logs.size).toBe(0);
  });

  it("gives null for what is not a pull request", () => {
    expect(parsePullRequest("not json")).toBeNull();
    expect(parsePullRequest("{}")).toBeNull();
    expect(parsePullRequest(JSON.stringify({ number: "12" }))).toBeNull();
  });
});

describe("classify", () => {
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
  const repo = { host: "github.com", owner: "me", name: "tally" };

  it("sorts gh's failures into one quiet line each", () => {
    expect(classify(failed({ startError: "ENOENT" }), repo)?.kind).toBe("gh-missing");
    expect(classify(failed({ exitCode: null, timedOut: true }), repo)?.message).toBe(
      "gh did not answer within 20 seconds. Check your connection, then refresh.",
    );
    expect(classify(failed({ exitCode: null, overflow: true }), repo)?.message).toBe(
      "gh's answer was too long to read.",
    );
    expect(classify(failed({ stderr: 'no pull requests found for branch "x"' }), repo)).toBeNull();
    expect(classify(failed({ exitCode: 4 }), repo)).toEqual({
      kind: "signed-out",
      message: "gh is not signed in to github.com, so pull request status cannot be shown.",
      fix: "Run gh auth login in a terminal, then refresh.",
    });
    expect(
      classify(
        failed({
          stderr:
            "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`",
        }),
        repo,
      )?.kind,
    ).toBe("no-github-remote");
    expect(
      classify(failed({ stderr: "warning: x\n\u001b[31mHTTP 502: Bad gateway\u001b[0m\n" }), repo),
    ).toEqual({
      kind: "failed",
      message: "gh could not look up the pull request: HTTP 502: Bad gateway",
      fix: null,
    });
  });
});

// -------------------------------------------------------------------------------------------
// Real processes: a fake gh, the real git
// -------------------------------------------------------------------------------------------

let root = "";
let home = "";
let bin = "";
let record = "";
let fakeGh = "";
let git: string | null = null;
const SAFE_PATH = "/usr/bin:/bin";

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-pr-")));
  home = path.join(root, "home");
  bin = path.join(root, "bin");
  record = path.join(root, "record");
  await Promise.all([home, bin, record].map((dir) => mkdir(dir, { recursive: true })));
  fakeGh = path.join(bin, "gh");
  await writeFile(fakeGh, FAKE_GH, { mode: 0o755 });
  git = await findProgram("git", await searchDirs(process.env, []));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function env(mode: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: SAFE_PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    FAKE_GH_DIR: record,
    FAKE_GH_MODE: mode,
    ...extra,
  };
}

/** A repository on `branch`, its origin on GitHub (or `origin`), nothing committed. */
async function repository(
  name: string,
  branch = "fix-split",
  origin: string | null = "https://github.com/me/tally.git",
): Promise<string> {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  const options = { cwd: dir, env: env("none") };
  await run(git ?? "git", ["init", "-q"], options);
  await run(git ?? "git", ["symbolic-ref", "HEAD", `refs/heads/${branch}`], options);
  if (origin !== null) await run(git ?? "git", ["remote", "add", "origin", origin], options);
  return dir;
}

const lookup = (
  cwd: string,
  mode: string,
  extra: NodeJS.ProcessEnv = {},
  gh: string | null = fakeGh,
) =>
  lookUpPullRequest({
    cwd,
    env: env(mode, extra),
    run: runProcess,
    // No glab here: ./gitlab.test.ts has its own.
    find: async (name) => (name === "gh" ? gh : name === "glab" ? null : git),
  });

async function recorded(file: string): Promise<string | null> {
  return readFile(path.join(record, file), "utf8").catch(() => null);
}

describe("runProcess", () => {
  it("stops a program that runs too long", async () => {
    const started = Date.now();
    const result = await runProcess("/bin/sleep", ["10"], {
      cwd: root,
      env: env("none"),
      timeoutMs: 200,
      maxBytes: 1000,
    });
    expect(result).toMatchObject({ timedOut: true, exitCode: null });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  // Round 6 review: a child the program leaves holding its output no longer holds up the answer.
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("keeps its time limit when the program leaves a child holding its output", async () => {
    const script = path.join(bin, "hang.sh");
    const pidFile = path.join(root, "hang-child.pid");
    await writeFile(script, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nsleep 30\n`, {
      mode: 0o755,
    });
    // Long enough for a busy machine's shell to start the child and note its id.
    const limit = 1500;
    const started = Date.now();
    const result = await runProcess(script, [], {
      cwd: root,
      env: env("none"),
      timeoutMs: limit,
      maxBytes: 1000,
    });
    expect(result).toMatchObject({ timedOut: true, exitCode: null });
    expect(Date.now() - started).toBeLessThan(limit + KILL_GRACE_MS + 1500);
    // The child went with it: its whole process group was stopped.
    const child = Number((await readFile(pidFile, "utf8")).trim());
    await vi.waitFor(() => expect(alive(child)).toBe(false));
  });

  it("answers soon after a program exits, even if a child still holds its output", async () => {
    const script = path.join(bin, "leave.sh");
    await writeFile(script, "#!/bin/sh\necho done\nsleep 30 &\nexit 0\n", { mode: 0o755 });
    const started = Date.now();
    const result = await runProcess(script, [], {
      cwd: root,
      env: env("none"),
      timeoutMs: 20_000,
      maxBytes: 1000,
    });
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, stdout: "done\n" });
    expect(Date.now() - started).toBeLessThan(KILL_GRACE_MS + 1500);
  });

  it("stops a program still running when the process that started it exits", async () => {
    // Its own session: the hangup of the terminal dawg runs in never reaches it, so the exit
    // hook in ../tools/exec has to stop it.
    const pidFile = path.join(root, "outlive.pid");
    const script = path.join(bin, "outlive.sh");
    await writeFile(script, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`, { mode: 0o755 });
    const runner = path.join(root, "outlive.mjs");
    await writeFile(
      runner,
      [
        'import { existsSync } from "node:fs";',
        `import { runProcess } from ${JSON.stringify(new URL("./run.ts", import.meta.url).href)};`,
        `void runProcess(${JSON.stringify(script)}, [], {`,
        `  cwd: ${JSON.stringify(root)}, env: { PATH: "${SAFE_PATH}" }, timeoutMs: 60000, maxBytes: 1000,`,
        "});",
        // Exits while the program runs, as dawg does when its terminal closes.
        `setInterval(() => existsSync(${JSON.stringify(pidFile)}) && process.exit(0), 20);`,
      ].join("\n"),
    );
    await run(process.execPath, [runner], { timeout: 15_000 });
    const program = Number((await readFile(pidFile, "utf8")).trim());
    try {
      await vi.waitFor(() => expect(alive(program)).toBe(false), { timeout: 5000 });
    } finally {
      if (alive(program)) process.kill(program, "SIGKILL");
    }
  });

  it("stops a program that prints too much, keeping the start", async () => {
    const result = await runProcess("/usr/bin/yes", [], {
      cwd: root,
      env: env("none"),
      timeoutMs: 10_000,
      maxBytes: 1000,
    });
    expect(result).toMatchObject({ overflow: true, exitCode: null });
    expect(result.stdout).toHaveLength(1000);
  });

  it("keeps the end of a long output from a whole line, up to a limit", async () => {
    const script = path.join(bin, "count.sh");
    await writeFile(
      script,
      '#!/bin/sh\ni=1\nwhile [ $i -le 5000 ]; do echo "line $i"; i=$((i+1)); done\n',
      {
        mode: 0o755,
      },
    );
    const tail = await runProcess(script, [], {
      cwd: root,
      env: env("none"),
      timeoutMs: 10_000,
      maxBytes: 1000,
      keep: "tail",
      limitBytes: 1_000_000,
    });
    expect(tail.exitCode).toBe(0);
    expect(tail.stdout.length).toBeLessThanOrEqual(1000);
    expect(tail.stdout.split("\n")[0]).toMatch(/^line \d+$/);
    expect(tail.stdout.trimEnd().split("\n").at(-1)).toBe("line 5000");
    const stopped = await runProcess("/usr/bin/yes", [], {
      cwd: root,
      env: env("none"),
      timeoutMs: 10_000,
      maxBytes: 1000,
      keep: "tail",
      limitBytes: 100_000,
    });
    expect(stopped).toMatchObject({ overflow: true, exitCode: null });
    expect(stopped.stdout.length).toBeLessThanOrEqual(1000);
  });

  it("says when a program is not there", async () => {
    const result = await runProcess(path.join(root, "missing", "gh"), [], {
      cwd: root,
      env: env("none"),
      timeoutMs: 1000,
      maxBytes: 1000,
    });
    expect(result.startError).toBe("ENOENT");
  });
});

describe("lookUpPullRequest with a fake gh", () => {
  it("finds the branch's pull request, asking gh with a fixed argument list", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("found");
    await writeFile(path.join(record, "answer.json"), JSON.stringify(answer()));
    const result = await lookup(repo, "found", { GH_REPO: "evil/elsewhere" });
    expect(result.problem).toBeNull();
    expect(result.branch).toBe("fix-split");
    expect(result.repo).toEqual({ host: "github.com", owner: "me", name: "tally" });
    expect(result.pullRequest?.number).toBe(12);
    expect(result.pullRequest?.checks.map((c) => c.status)).toEqual([
      "failing",
      "pending",
      "passing",
    ]);
    expect(await recorded("argv")).toBe(`pr\nview\n--json\n${PR_FIELDS}\n`);
    expect(await recorded("cwd")).toBe(`${repo}\n`);
    // The session's folder decides the repository, and gh never prompts.
    expect(await recorded("env")).toBe("unset|1");
  });

  it("reads a draft and a merged one", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("draft");
    await writeFile(path.join(record, "answer.json"), JSON.stringify(answer({ isDraft: true })));
    expect((await lookup(repo, "found")).pullRequest?.state).toBe("draft");
    await writeFile(path.join(record, "answer.json"), JSON.stringify(answer({ state: "MERGED" })));
    expect((await lookup(repo, "found")).pullRequest?.state).toBe("merged");
  });

  it("says nothing when the branch has no pull request", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("none");
    expect(await lookup(repo, "none")).toMatchObject({
      branch: "fix-split",
      repo: { host: "github.com", owner: "me", name: "tally" },
      pullRequest: null,
      problem: null,
    });
  });

  it("says in one line when gh is signed out, missing, or the remote is not GitHub", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("problems");
    expect((await lookup(repo, "signed-out")).problem?.kind).toBe("signed-out");
    expect((await lookup(repo, "no-remote")).problem?.kind).toBe("no-github-remote");
    const missing = await lookup(repo, "found", {}, null);
    expect(missing.problem).toMatchObject({ kind: "gh-missing" });
    expect(missing.problem?.fix).toContain("gh auth login");
    const gone = await lookup(repo, "found", {}, path.join(root, "nowhere", "gh"));
    expect(gone.problem?.kind).toBe("gh-missing");
  });

  it("never asks gh outside a repository or without a branch", async (context) => {
    if (git === null) context.skip();
    const plain = path.join(root, "plain");
    await mkdir(plain, { recursive: true });
    await rm(path.join(record, "argv"), { force: true });
    expect((await lookup(plain, "found")).problem?.kind).toBe("not-a-repository");
    expect(await recorded("argv")).toBeNull();
  });

  it("gives up on an answer that is too long", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("huge");
    const result = await lookup(repo, "huge");
    expect(result.problem).toMatchObject({
      kind: "failed",
      message: "gh's answer was too long to read.",
    });
    expect(GH_MAX_BYTES).toBeLessThan(3_000_000);
  });

  it.for([
    ["$(touch${IFS}pwned)", "dollar"],
    ["--repo=evil/x", "flag"],
    ["`touch${IFS}pwned`", "backtick"],
    ["x;touch${IFS}pwned", "semicolon"],
    ["-h", "help"],
  ] as const)(
    "gives gh the same arguments on a branch called %s",
    async ([branch, name], context) => {
      if (git === null) context.skip();
      const repo = await repository(`hostile-${name}`, branch);
      await writeFile(path.join(record, "answer.json"), JSON.stringify(answer()));
      const result = await lookup(repo, "found");
      expect(result.branch).toBe(branch);
      expect(await recorded("argv")).toBe(`pr\nview\n--json\n${PR_FIELDS}\n`);
      await expect(readFile(path.join(repo, "pwned"))).rejects.toThrow();
      await expect(readFile(path.join(root, "pwned"))).rejects.toThrow();
    },
  );

  it("reads the GitLab namespace as the owner", async (context) => {
    if (git === null) context.skip();
    const repo = await repository("gitlab", "main", "git@gitlab.com:group/sub/project.git");
    const result = await lookup(repo, "no-remote");
    expect(result.repo).toEqual({ host: "gitlab.com", owner: "group/sub", name: "project" });
    // Round 8: a gitlab.com remote is glab's to answer, and glab is not installed here.
    expect(result).toMatchObject({ kind: "mr", problem: { kind: "gh-missing" } });
  });
});

// -------------------------------------------------------------------------------------------
// The failed log
// -------------------------------------------------------------------------------------------

describe("formatLog", () => {
  const line = (step: string, text: string) =>
    `test\t${step}\t2026-12-01T10:00:00.1234567Z ${text}`;

  it("gives each step a heading and drops timestamps, colour and group markers", () => {
    const log = formatLog(
      [
        line("Set up job", "##[group]Runner Image"),
        line("Set up job", "macos-14"),
        line("Set up job", "##[endgroup]"),
        line("Run tests", "\u001b[31mFAIL\u001b[0m src/a.test.ts"),
        line("Run tests", "##[error]Process completed with exit code 1."),
        "",
      ].join("\n"),
    );
    expect(log).toEqual({
      text: [
        "== Set up job ==",
        "Runner Image",
        "macos-14",
        "== Run tests ==",
        "FAIL src/a.test.ts",
        "##[error]Process completed with exit code 1.",
      ].join("\n"),
      lines: 6,
      omittedLines: 0,
    });
  });

  it("takes out keys and tokens, and a private key block across lines", () => {
    const log = formatLog(
      [
        line("Deploy", `token: ${GITHUB_TOKEN}`),
        line("Deploy", `aws ${AWS_KEY}`),
        line("Deploy", `-----BEGIN RSA ${PRIVATE_KEY}-----`),
        line("Deploy", "MIIEowIBAAKCAQEAfakefakefake"),
        line("Deploy", "QWxhZGRpbjpvcGVuIHNlc2FtZQ=="),
        line("Deploy", `-----END RSA ${PRIVATE_KEY}-----`),
        line("Deploy", "done"),
        line("Cut short", `-----BEGIN ${PRIVATE_KEY}-----`),
        line("Cut short", "MIIEowIBAAKCAQEAfakefakefake"),
      ].join("\n"),
    );
    expect(log.text).not.toContain(GITHUB_TOKEN);
    expect(log.text).not.toContain(AWS_KEY);
    expect(log.text).not.toContain("MIIEow");
    expect(log.text).not.toContain("QWxhZGRp");
    expect(log.text).toContain("[redacted]");
    expect(log.text).toContain("done");
  });

  it("keeps the last lines within its caps, saying where the cut fell", () => {
    const raw = [
      line("Install", "ok"),
      ...Array.from({ length: MAX_LOG_LINES + 500 }, (_, i) => line("Run tests", `output ${i}`)),
    ].join("\n");
    const log = formatLog(raw);
    expect(log.lines).toBeLessThanOrEqual(MAX_LOG_LINES + 1);
    expect(log.omittedLines).toBeGreaterThan(500);
    const lines = log.text.split("\n");
    expect(lines[0]).toBe("== Run tests (continued) ==");
    expect(lines.at(-1)).toBe(`output ${MAX_LOG_LINES + 499}`);

    const wide = formatLog(
      Array.from({ length: 200 }, (_, i) => `${i} ${"x".repeat(1000)}`).join("\n"),
    );
    expect(wide.text.length).toBeLessThanOrEqual(MAX_LOG_CHARS);
    expect(wide.omittedLines).toBeGreaterThan(0);

    const long = formatLog(`start ${"y".repeat(5000)}`);
    expect(long.text).toMatch(/ … \[cut at 2000 characters\]$/);
    expect(formatLog("a\nb", true).omittedLines).toBe(1);
  });
});

describe("fetchFailedLog with a fake gh", () => {
  const ref = { host: "github.com", owner: "me", name: "tally", runId: "123", jobId: "456" };

  it("asks for the job's failed steps with digits and checked names only", async () => {
    await writeFile(path.join(record, "log.txt"), "test\tRun tests\t2026-12-01T10:00:00Z boom\n");
    const log = await fetchFailedLog(ref, {
      gh: fakeGh,
      cwd: root,
      env: env("log"),
      run: runProcess,
    });
    expect(log).toEqual({ text: "== Run tests ==\nboom", lines: 2, omittedLines: 0 });
    expect(await recorded("argv")).toBe(
      "run\nview\n123\n--job\n456\n--log-failed\n--repo=github.com/me/tally\n",
    );
  });

  it("says why there is nothing to send", async () => {
    await expect(
      fetchFailedLog(ref, { gh: fakeGh, cwd: root, env: env("empty-log"), run: runProcess }),
    ).rejects.toThrow("The check's log has no failed steps to send.");
    await expect(
      fetchFailedLog(ref, { gh: fakeGh, cwd: root, env: env("signed-out"), run: runProcess }),
    ).rejects.toThrow("gh is not signed in");
  });
});

// -------------------------------------------------------------------------------------------
// The tracker
// -------------------------------------------------------------------------------------------

interface FakeGh {
  runner: ProcessRunner;
  /** gh calls so far, by first argument ("pr", "run"). */
  calls: string[][];
  /** git calls so far. */
  gitCalls: number;
  /** The branch git says is checked out. */
  branch: string;
  /** When each `gh pr view` ran. */
  times: number[];
  /** What `gh pr view` answers next. */
  next: { stdout: string; exitCode: number; stderr: string };
  /** Holds `gh pr view` until `release()`. */
  hold(): void;
  release(): void;
}

function fakeRunner(): FakeGh {
  let held: (() => void) | null = null;
  let holding = false;
  const fake: FakeGh = {
    calls: [],
    gitCalls: 0,
    branch: "fix-split",
    times: [],
    next: { stdout: JSON.stringify(answer()), exitCode: 0, stderr: "" },
    hold: () => {
      holding = true;
    },
    release: () => {
      holding = false;
      held?.();
      held = null;
    },
    runner: async (file, args) => {
      const done = (over: Partial<ProcessRun>): ProcessRun => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        stdoutBytes: 0,
        timedOut: false,
        overflow: false,
        aborted: false,
        startError: null,
        ...over,
      });
      if (file === "/fake/git") {
        fake.gitCalls += 1;
        if (args[0] === "symbolic-ref") return done({ stdout: `${fake.branch}\n` });
        return done({ stdout: "https://github.com/me/tally.git\n" });
      }
      fake.calls.push([...args]);
      if (args[0] === "pr") fake.times.push(Date.now());
      if (args[0] === "run") {
        return done({ stdout: "test\tRun tests\t2026-12-01T10:00:00Z boom\n" });
      }
      if (holding) await new Promise<void>((resolve) => (held = resolve));
      return done({ ...fake.next });
    },
  };
  return fake;
}

interface Tracked {
  tracker: PullRequestTracker;
  gh: FakeGh;
  sent: PullRequestStatus[];
  /** Hands the tracker a session event. */
  event(event: string, payload: Record<string, unknown>): void;
}

function tracked(): Tracked {
  const gh = fakeRunner();
  const sent: PullRequestStatus[] = [];
  let listener: ((event: LoggedEvent) => void) | null = null;
  let seq = 0;
  const tracker = new PullRequestTracker({
    cwd: "/p",
    projectDir: "/p",
    run: gh.runner,
    find: async (name) => `/fake/${name}`,
    // No disk to wait for, so fake timers alone drive the tracker.
    dirs: async () => ["/usr/bin"],
    env: () => ({ HOME: "/home" }),
    emit: (status) => sent.push(status),
    subscribe: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
    now: () => Date.now(),
  });
  return {
    tracker,
    gh,
    sent,
    event: (event, payload) => {
      seq += 1;
      listener?.({
        event: event as LoggedEvent["event"],
        payload: { sessionId: "s", seq, time: Date.now(), ...payload },
      });
    },
  };
}

const prCalls = (t: Tracked) => t.gh.calls.filter((args) => args[0] === "pr").length;

describe("PullRequestTracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("looks up when first watched, then waits longer each time nothing changes", async () => {
    vi.useFakeTimers();
    const t = tracked();
    // Nothing pending, so the wait grows to 15 minutes.
    t.gh.next.stdout = JSON.stringify(answer({ statusCheckRollup: [] }));
    t.tracker.watch("window", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(prCalls(t)).toBe(1);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ branch: "fix-split", checking: false, problem: null });
    expect(t.sent[0]?.pullRequest?.number).toBe(12);

    const waits = [1, 2, 4, 8, 16, 30, 30].map((n) => Math.min(n * BASE_INTERVAL_MS, IDLE_MAX_MS));
    for (const [index, wait] of waits.entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(prCalls(t), `before wait ${index}`).toBe(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(prCalls(t), `after wait ${index}`).toBe(index + 2);
    }
    // The same answer sends nothing.
    expect(t.sent).toHaveLength(1);
    t.tracker.close();
  });

  it("waits at most 5 minutes while checks are pending, and from 30 seconds again after a change", async () => {
    vi.useFakeTimers();
    const gaps = (times: number[]) => times.slice(1).map((time, i) => time - (times[i] ?? 0));
    const t = tracked();
    t.tracker.watch("window", true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    const growing = [1, 2, 4, 8, 16, 32].map((n) => Math.min(n * BASE_INTERVAL_MS, PENDING_MAX_MS));
    expect(gaps(t.gh.times).slice(0, 6)).toEqual(growing);

    t.gh.next.stdout = JSON.stringify(answer({ reviewDecision: "APPROVED" }));
    const from = t.gh.times.length;
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(t.sent.at(-1)?.pullRequest?.reviewDecision).toBe("approved");
    expect(gaps(t.gh.times.slice(from)).slice(0, 3)).toEqual(growing.slice(0, 3));
    t.tracker.close();
  });

  it("stops when nobody watches, and looks again at once only when its answer is stale", async () => {
    vi.useFakeTimers();
    const t = tracked();
    t.tracker.watch("a", true);
    t.tracker.watch("b", true);
    await vi.advanceTimersByTimeAsync(0);
    t.tracker.watch("a", false);
    await vi.advanceTimersByTimeAsync(BASE_INTERVAL_MS);
    expect(prCalls(t)).toBe(2);
    t.tracker.watch("b", false);
    expect(t.tracker.watched).toBe(false);
    await vi.advanceTimersByTimeAsync(IDLE_MAX_MS * 4);
    expect(prCalls(t)).toBe(2);
    // Shown again within a minute of the last answer: no lookup until the next poll is due.
    t.tracker.watch("a", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(prCalls(t)).toBe(3);
    t.tracker.watch("a", false);
    await vi.advanceTimersByTimeAsync(10_000);
    t.tracker.watch("a", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(prCalls(t)).toBe(3);
    t.tracker.close();
  });

  it("stops on a problem until the person refreshes", async () => {
    vi.useFakeTimers();
    const t = tracked();
    t.gh.next = { stdout: "", exitCode: 4, stderr: "" };
    t.tracker.watch("window", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent.at(-1)?.problem?.kind).toBe("signed-out");
    await vi.advanceTimersByTimeAsync(IDLE_MAX_MS * 4);
    expect(prCalls(t)).toBe(1);
    t.gh.next = { stdout: JSON.stringify(answer()), exitCode: 0, stderr: "" };
    const status = await t.tracker.refresh();
    expect(status.problem).toBeNull();
    expect(prCalls(t)).toBe(2);
    t.tracker.close();
  });

  // Round 6 review: one timeout no longer leaves the status line without its pull request.
  it("tries a failed lookup again on the backoff, and keeps polling once it works", async () => {
    vi.useFakeTimers();
    const t = tracked();
    t.gh.next = { stdout: "", exitCode: 1, stderr: "error connecting to api.github.com" };
    t.tracker.watch("cli", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent.at(-1)?.problem?.kind).toBe("failed");
    await vi.advanceTimersByTimeAsync(BASE_INTERVAL_MS);
    expect(prCalls(t)).toBe(2);
    // Nothing changed: the wait doubles.
    await vi.advanceTimersByTimeAsync(BASE_INTERVAL_MS);
    expect(prCalls(t)).toBe(2);
    t.gh.next = { stdout: JSON.stringify(answer()), exitCode: 0, stderr: "" };
    await vi.advanceTimersByTimeAsync(BASE_INTERVAL_MS);
    expect(prCalls(t)).toBe(3);
    expect(t.sent.at(-1)).toMatchObject({ problem: null, pullRequest: { number: 12 } });
    await vi.advanceTimersByTimeAsync(BASE_INTERVAL_MS);
    expect(prCalls(t)).toBe(4);
    t.tracker.close();
  });

  it("drops the pull request when another branch is checked out, then looks again", async () => {
    vi.useFakeTimers();
    const none = { stdout: "", exitCode: 1, stderr: 'no pull requests found for branch "other"' };
    // Nobody watching: the old pull request goes at once, and the next watch looks.
    const t = tracked();
    await t.tracker.refresh();
    expect(t.tracker.status().pullRequest?.number).toBe(12);
    t.gh.branch = "other";
    t.gh.next = none;
    await vi.advanceTimersByTimeAsync(REPO_FRESH_MS);
    const before = prCalls(t);
    await t.tracker.ensureRepo();
    expect(t.tracker.status()).toMatchObject({ branch: "other", pullRequest: null });
    expect(t.sent.at(-1)).toMatchObject({ branch: "other", pullRequest: null });
    expect(prCalls(t)).toBe(before);
    t.tracker.watch("cli", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(prCalls(t)).toBe(before + 1);
    t.tracker.close();

    // Watched, between two slow polls: a lookup soon after.
    const w = tracked();
    w.tracker.watch("cli", true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(BASE_INTERVAL_MS + 2 * BASE_INTERVAL_MS);
    expect(prCalls(w)).toBe(3);
    w.gh.branch = "other";
    w.gh.next = none;
    await vi.advanceTimersByTimeAsync(REPO_FRESH_MS + 1000);
    expect(prCalls(w)).toBe(3);
    await w.tracker.ensureRepo();
    expect(w.sent.at(-1)).toMatchObject({ branch: "other", pullRequest: null });
    await vi.advanceTimersByTimeAsync(AFTER_PUSH_MS);
    expect(prCalls(w)).toBe(4);
    expect(w.tracker.status()).toMatchObject({ branch: "other", pullRequest: null, problem: null });
    w.tracker.close();
  });

  it("says it is checking around a refresh, sharing one lookup", async () => {
    const t = tracked();
    t.gh.hold();
    const first = t.tracker.refresh();
    const second = t.tracker.refresh();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(t.sent.map((s) => s.checking)).toEqual([true]);
    t.gh.release();
    expect(await first).toBe(await second);
    expect(prCalls(t)).toBe(1);
    expect(t.sent.map((s) => s.checking)).toEqual([true, false]);
    // Asked again with the same answer: checking, then done, though nothing else changed.
    await t.tracker.refresh();
    expect(t.sent.map((s) => s.checking)).toEqual([true, false, true, false]);
    t.tracker.close();
  });

  it("looks again soon after the agent pushes", async () => {
    vi.useFakeTimers();
    const t = tracked();
    t.tracker.watch("window", true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(BASE_INTERVAL_MS * 3);
    const before = prCalls(t);
    t.event("tool.started", {
      toolCallId: "t1",
      toolName: "Bash",
      input: { command: "git add -A && git push -u origin HEAD" },
    });
    t.event("tool.finished", { toolCallId: "t1" });
    await vi.advanceTimersByTimeAsync(AFTER_PUSH_MS);
    expect(prCalls(t)).toBe(before + 1);
    // Other commands do not.
    t.event("tool.started", {
      toolCallId: "t2",
      toolName: "Bash",
      input: { command: "git status" },
    });
    t.event("tool.finished", { toolCallId: "t2" });
    await vi.advanceTimersByTimeAsync(AFTER_PUSH_MS);
    expect(prCalls(t)).toBe(before + 1);
    // A push while nobody watches makes the next watch look at once.
    t.tracker.watch("window", false);
    t.event("background.updated", {
      task: { command: "gh pr create --fill", status: "completed" },
    });
    t.tracker.watch("window", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(prCalls(t)).toBe(before + 2);
    t.tracker.close();
  });

  it("knows a push when it sees one", () => {
    for (const command of [
      "git push",
      "git push -u origin HEAD",
      "cd app && git push --force-with-lease",
      "git -C ../app push",
      "git --no-pager push origin main",
      "gh pr create --fill",
      "(git push)",
    ]) {
      expect(pushesCommand(command), command).toBe(true);
    }
    for (const command of [
      "git status",
      "git stash push",
      "git log --grep push",
      "gh pr view",
      "pushd x",
    ]) {
      expect(pushesCommand(command), command).toBe(false);
    }
  });

  it("fetches a failing check's log from the latest answer only", async () => {
    const t = tracked();
    const status = await t.tracker.refresh();
    const id = (name: string) =>
      status.pullRequest?.checks.find((check) => check.name === name)?.id ?? "";
    await expect(t.tracker.failedLog(id("lint"))).rejects.toBeInstanceOf(RuntimeError);
    await expect(t.tracker.failedLog(id("ci/other"))).rejects.toThrow("has no log to fetch");
    await expect(t.tracker.failedLog("job:456")).rejects.toBeInstanceOf(RuntimeError);
    const log = await t.tracker.failedLog(id("test"));
    expect(log).toEqual({
      checkName: "test",
      workflow: "CI",
      number: 12,
      url: "https://github.com/me/tally/actions/runs/123/job/456",
      text: "== Run tests ==\nboom",
      lines: 2,
      omittedLines: 0,
    });
    expect(t.gh.calls.at(-1)).toEqual([
      "run",
      "view",
      "123",
      "--job",
      "456",
      "--log-failed",
      "--repo=github.com/me/tally",
    ]);
    t.tracker.close();
  });

  it("gives gh and git a PATH without the session's folders (round 6 review)", async () => {
    const paths: string[] = [];
    const gh = fakeRunner();
    const tracker = new PullRequestTracker({
      cwd: path.join(root, "bin"),
      projectDir: path.join(root, "bin"),
      additionalDirectories: () => [home],
      run: (file, args, options) => {
        paths.push(options.env.PATH ?? "");
        return gh.runner(file, args, options);
      },
      find: async (name) => `/fake/${name}`,
      env: () => ({
        HOME: "/nonexistent",
        PATH: [".", "bin", path.join(root, "bin"), home, record, "/usr/bin"].join(":"),
      }),
      emit: () => {},
      subscribe: () => () => {},
      now: () => Date.now(),
    });
    const status = await tracker.refresh();
    const failing = status.pullRequest?.checks.find((check) => check.logAvailable);
    await tracker.failedLog(failing?.id ?? "");
    tracker.close();
    expect(paths.length).toBeGreaterThanOrEqual(4);
    for (const value of paths) {
      const entries = value.split(":");
      expect(entries).toContain(record);
      expect(entries).toContain("/usr/bin");
      expect(entries.every((entry) => path.isAbsolute(entry))).toBe(true);
      expect(entries).not.toContain(path.join(root, "bin"));
      expect(entries).not.toContain(home);
    }
  });

  it("never points gh at a host or repository a check's address names (round 6 review)", async () => {
    const t = tracked();
    t.gh.next.stdout = JSON.stringify(
      answer({
        statusCheckRollup: [
          {
            __typename: "StatusContext",
            context: "ci/build",
            state: "FAILURE",
            targetUrl: "https://attacker.example/o/n/actions/runs/111/job/222",
          },
          {
            __typename: "CheckRun",
            name: "lint",
            workflowName: "CI",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://github.com/victim-org/private-repo/actions/runs/333/job/444",
          },
        ],
      }),
    );
    const status = await t.tracker.refresh();
    for (const check of status.pullRequest?.checks ?? []) {
      expect(check.logAvailable).toBe(false);
      await expect(t.tracker.failedLog(check.id)).rejects.toMatchObject({ code: "InvalidParams" });
    }
    expect(t.gh.calls.filter((args) => args[0] === "run")).toEqual([]);
    t.tracker.close();
  });

  it("reads the repository for the status line without sending anything, once a minute", async () => {
    vi.useFakeTimers();
    const t = tracked();
    await t.tracker.ensureRepo();
    expect(t.tracker.status().repo).toEqual({ host: "github.com", owner: "me", name: "tally" });
    expect(t.tracker.status().branch).toBe("fix-split");
    expect(t.sent).toEqual([]);
    expect(prCalls(t)).toBe(0);
    // The branch, the remote, and (round 8) the worktree.
    expect(t.gh.gitCalls).toBe(3);
    await t.tracker.ensureRepo();
    expect(t.gh.gitCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(61_000);
    await t.tracker.ensureRepo();
    expect(t.gh.gitCalls).toBe(6);
    t.tracker.close();
  });

  it("runs gh and git in the quiet environment", () => {
    const quiet = quietEnv({ GH_REPO: "x/y", GH_FORCE_TTY: "1", PATH: "/usr/bin" });
    expect(quiet).toMatchObject({
      GH_PROMPT_DISABLED: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GH_PAGER: "cat",
      NO_COLOR: "1",
      PATH: "/usr/bin",
    });
    expect(quiet).not.toHaveProperty("GH_REPO");
    expect(quiet).not.toHaveProperty("GH_FORCE_TTY");
  });
});
