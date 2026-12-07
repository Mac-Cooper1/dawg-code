/**
 * One lookup of a session's pull request: git for the branch and `origin`, then
 * `gh pr view --json …` in the session's folder. With no argument gh takes the branch checked
 * out there (the worktree's, for a worktree session) and the remote it is pushed to, so neither
 * the branch's name nor anything else from the repository is ever an argument gh could read as a
 * flag. gh's exit codes (`gh help exit-codes`: 4 means it needs signing in) and its messages
 * sort the answers that are not a pull request into one quiet line each.
 */
import { createHash } from "node:crypto";
import type { PullRequest, PullRequestCheck, PullRequestProblem, Repository } from "@dawg/protocol";
import { z } from "zod";
import { quietEnv, readGitState } from "./git.ts";
import type { ProcessRun, ProcessRunner } from "./run.ts";

/** What gh is asked for: the pull request and the latest run of each check. */
export const PR_FIELDS = [
  "number",
  "title",
  "url",
  "state",
  "isDraft",
  "reviewDecision",
  "headRefName",
  "baseRefName",
  "statusCheckRollup",
].join(",");

export const GH_TIMEOUT_MS = 20_000;
/** gh's answer for a pull request with hundreds of checks is well under this. */
export const GH_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Where a failing GitHub Actions job's log is: everything `gh run view` is given. The repository
 * is the pull request's own, from the address gh gave for it; only the run and job ids come from
 * the check, whose address anyone who can post a status or a check run on the commit can set.
 */
export interface LogRef {
  host: string;
  owner: string;
  name: string;
  runId: string;
  jobId: string;
}

export interface LookupResult {
  branch: string | null;
  repo: Repository | null;
  pullRequest: PullRequest | null;
  problem: PullRequestProblem | null;
  /** The failing checks whose logs can be fetched, by check id. */
  logs: Map<string, LogRef>;
}

export interface LookupDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  run: ProcessRunner;
  /** Finds a program outside the project (./locate.ts); null when it is not installed. */
  find(name: "gh" | "git"): Promise<string | null>;
  signal?: AbortSignal;
}

export async function lookUpPullRequest(deps: LookupDeps): Promise<LookupResult> {
  const empty = { pullRequest: null, logs: new Map<string, LogRef>() };
  const git = (await deps.find("git")) ?? "git";
  const state = await readGitState({ git, cwd: deps.cwd, env: deps.env, run: deps.run });
  if (state.problem !== null) {
    return { ...empty, branch: null, repo: null, problem: problem("failed", state.problem) };
  }
  if (!state.inRepository) {
    return {
      ...empty,
      branch: null,
      repo: null,
      problem: problem("not-a-repository", "This folder is not in a git repository."),
    };
  }
  const base = { ...empty, branch: state.branch, repo: state.repo };
  if (state.branch === null) {
    return {
      ...base,
      problem: problem(
        "no-branch",
        "No branch is checked out here, so there is no pull request to show.",
      ),
    };
  }
  const gh = await deps.find("gh");
  if (gh === null) {
    return {
      ...base,
      problem: problem(
        "gh-missing",
        "The GitHub CLI (gh) is not installed, so pull request status cannot be shown.",
        "Install it from cli.github.com or with Homebrew (brew install gh), then run gh auth login.",
      ),
    };
  }
  const run = await deps.run(gh, ["pr", "view", "--json", PR_FIELDS], {
    cwd: deps.cwd,
    env: quietEnv(deps.env),
    timeoutMs: GH_TIMEOUT_MS,
    maxBytes: GH_MAX_BYTES,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  if (run.exitCode === 0) {
    const parsed = parsePullRequest(run.stdout);
    if (parsed === null) {
      return { ...base, problem: problem("failed", "gh's answer could not be read.") };
    }
    return { ...base, ...parsed, problem: null };
  }
  const answer = classify(run, state.repo);
  return { ...base, pullRequest: null, problem: answer };
}

function problem(
  kind: PullRequestProblem["kind"],
  message: string,
  fix: string | null = null,
): PullRequestProblem {
  return { kind, message, fix };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences is the point.
const ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** gh's words, cut to one plain line a person can read: no control characters, no flood. */
export function firstLine(text: string, max = 200): string {
  const line =
    text
      .replace(ESCAPE, "")
      .split(/\r?\n/)
      .map((part) => part.replace(CONTROL, " ").trim())
      .find((part) => part !== "" && !/^warning:/i.test(part)) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A failed `gh pr view`: no pull request (null), or the problem in one line. */
export function classify(run: ProcessRun, repo: Repository | null): PullRequestProblem | null {
  if (run.startError !== null) {
    if (run.startError === "ENOENT") {
      return problem(
        "gh-missing",
        "The GitHub CLI (gh) is not installed, so pull request status cannot be shown.",
        "Install it from cli.github.com or with Homebrew (brew install gh), then run gh auth login.",
      );
    }
    return problem("failed", `gh could not start (${firstLine(run.startError)}).`);
  }
  if (run.timedOut) {
    return problem(
      "failed",
      `gh did not answer within ${Math.round(GH_TIMEOUT_MS / 1000)} seconds. Check your connection, then refresh.`,
    );
  }
  if (run.overflow) return problem("failed", "gh's answer was too long to read.");
  const said = run.stderr;
  if (/no (?:open )?pull requests? found/i.test(said)) return null;
  const host = repo?.host ?? "GitHub";
  const signedOut = problem(
    "signed-out",
    `gh is not signed in to ${host}, so pull request status cannot be shown.`,
    "Run gh auth login in a terminal, then refresh.",
  );
  // gh's own code for "authentication required".
  if (run.exitCode === 4) return signedOut;
  if (/not a git repository/i.test(said)) {
    return problem("not-a-repository", "This folder is not in a git repository.");
  }
  // Before the sign-in words: this message ends by suggesting `gh auth login` for a new host.
  if (
    /none of the git remotes|no git remotes|known GitHub host|could not determine (?:the )?(?:base|current) repo|unable to determine (?:the )?base repo/i.test(
      said,
    )
  ) {
    return problem(
      "no-github-remote",
      "This repository has no remote on GitHub, so it has no pull requests to show.",
    );
  }
  if (/could not determine (?:the )?current branch|not on any branch/i.test(said)) {
    return problem(
      "no-branch",
      "No branch is checked out here, so there is no pull request to show.",
    );
  }
  if (/gh auth login|not logged in|authentication required|HTTP 401|bad credentials/i.test(said)) {
    return signedOut;
  }
  const line = firstLine(said);
  return problem(
    "failed",
    line === ""
      ? "gh could not look up the pull request."
      : `gh could not look up the pull request: ${line}`,
  );
}

// ---------------------------------------------------------------------------------------------
// Reading gh's answer
// ---------------------------------------------------------------------------------------------

const MAX_TEXT = 300;

/** Text from gh's answer, shown as plain text: no escape sequences or control characters. */
function clip(text: string, max = MAX_TEXT): string {
  const plain = text.replace(ESCAPE, "").replace(CONTROL, " ").trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

const PullRequestJson = z.object({
  number: z.number().int().positive(),
  title: z.string().catch(""),
  url: z.string().catch(""),
  state: z.string().catch("OPEN"),
  isDraft: z.boolean().catch(false),
  reviewDecision: z.string().nullable().catch(null),
  headRefName: z.string().catch(""),
  baseRefName: z.string().catch(""),
  statusCheckRollup: z.array(z.unknown()).nullable().catch([]),
});

const CheckJson = z.object({
  __typename: z.string().optional().catch(undefined),
  // A check run (GitHub Actions and other apps).
  name: z.string().optional().catch(undefined),
  status: z.string().optional().catch(undefined),
  conclusion: z.string().nullable().optional().catch(undefined),
  detailsUrl: z.string().nullable().optional().catch(undefined),
  workflowName: z.string().nullable().optional().catch(undefined),
  // A commit status (older CI services).
  context: z.string().optional().catch(undefined),
  state: z.string().optional().catch(undefined),
  targetUrl: z.string().nullable().optional().catch(undefined),
  startedAt: z.string().nullable().optional().catch(undefined),
});

/** An https address, or null: gh's answer is shown and opened, so nothing else is kept. */
export function httpsUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === ""
      ? url.href
      : null;
  } catch {
    return null;
  }
}

const HOST = "([A-Za-z0-9](?:[A-Za-z0-9.-]{0,252}[A-Za-z0-9])?)";
const PART = "([A-Za-z0-9_.][A-Za-z0-9_.-]{0,99})";

/**
 * A GitHub Actions job's page: `https://<host>/<owner>/<repo>/actions/runs/<run>/job/<job>`.
 * Every part is checked, so what `gh run view` is given is digits and plain names only.
 */
const ACTIONS_JOB = new RegExp(
  `^https://${HOST}/${PART}/${PART}/actions/runs/(\\d{1,20})/job/(\\d{1,20})(?:[/?#].*)?$`,
);
/** A pull request's page: `https://<host>/<owner>/<repo>/pull/<number>`. */
const PULL_PAGE = new RegExp(`^https://${HOST}/${PART}/${PART}/pull/\\d{1,20}(?:[/?#].*)?$`);

function plainParts(owner: string, name: string): boolean {
  return ![owner, name].some((part) => part === "." || part === "..");
}

export function actionsJob(url: string | null): LogRef | null {
  if (url === null) return null;
  const match = ACTIONS_JOB.exec(url);
  if (match === null) return null;
  const [, host = "", owner = "", name = "", runId = "", jobId = ""] = match;
  if (!plainParts(owner, name)) return null;
  return { host: host.toLowerCase(), owner, name, runId, jobId };
}

/** The repository a pull request's page belongs to, or null. */
export function pullRequestRepo(url: string | null): Repository | null {
  if (url === null) return null;
  const match = PULL_PAGE.exec(url);
  if (match === null) return null;
  const [, host = "", owner = "", name = ""] = match;
  if (!plainParts(owner, name)) return null;
  return { host: host.toLowerCase(), owner, name };
}

/** One repository, as GitHub compares names: the host, the owner and the name without case. */
export function sameRepository(a: Repository, b: Repository): boolean {
  const lower = (repo: Repository) =>
    [repo.host, repo.owner, repo.name].map((part) => part.toLowerCase()).join("/");
  return lower(a) === lower(b);
}

/** A check run (GitHub Actions and other apps) or a commit status (older CI services). */
function checkKind(check: z.infer<typeof CheckJson>): "CheckRun" | "StatusContext" {
  if (check.__typename === "CheckRun" || check.__typename === "StatusContext") {
    return check.__typename;
  }
  return check.context !== undefined && check.name === undefined ? "StatusContext" : "CheckRun";
}

/** A check's state as one of five, as `gh pr checks` sorts them into buckets. */
export function checkStatus(check: z.infer<typeof CheckJson>): PullRequestCheck["status"] {
  const conclusion = (check.conclusion ?? "").toUpperCase();
  const status = (check.status ?? "").toUpperCase();
  const state = (check.state ?? "").toUpperCase();
  if (check.context !== undefined || (check.state !== undefined && check.name === undefined)) {
    // A commit status: success, failure, error, pending or expected.
    if (state === "SUCCESS") return "passing";
    if (state === "FAILURE" || state === "ERROR") return "failing";
    return "pending";
  }
  if (status !== "" && status !== "COMPLETED") return "pending";
  switch (conclusion) {
    case "SUCCESS":
    case "NEUTRAL":
      return "passing";
    case "SKIPPED":
    case "STALE":
      return "skipped";
    case "CANCELLED":
      return "cancelled";
    case "FAILURE":
    case "TIMED_OUT":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE":
    case "ERROR":
      return "failing";
    default:
      return "pending";
  }
}

const ORDER: Record<PullRequestCheck["status"], number> = {
  failing: 0,
  pending: 1,
  cancelled: 2,
  passing: 3,
  skipped: 4,
};

function pullRequestState(state: string, draft: boolean): PullRequest["state"] {
  switch (state.toUpperCase()) {
    case "MERGED":
      return "merged";
    case "CLOSED":
      return "closed";
    default:
      return draft ? "draft" : "open";
  }
}

function reviewDecision(value: string | null): PullRequest["reviewDecision"] {
  switch ((value ?? "").toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "REVIEW_REQUIRED":
      return "review-required";
    default:
      return null;
  }
}

/** gh's JSON as a pull request, or null when it is not one. */
export function parsePullRequest(
  stdout: string,
): { pullRequest: PullRequest; logs: Map<string, LogRef> } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = PullRequestJson.safeParse(raw);
  if (!parsed.success) return null;
  const json = parsed.data;

  const pullUrl = httpsUrl(json.url);
  const ownRepo = pullRequestRepo(pullUrl);

  // The latest run of each check: a re-run lists the check again. A commit status never stands
  // in for a check run of the same name, or the other way round.
  const latest = new Map<string, { check: z.infer<typeof CheckJson>; key: string }>();
  for (const item of json.statusCheckRollup ?? []) {
    const check = CheckJson.safeParse(item);
    if (!check.success) continue;
    const name = check.data.name ?? check.data.context;
    if (name === undefined) continue;
    const kind = checkKind(check.data);
    const key = `${kind}\u0000${check.data.workflowName ?? ""}\u0000${name}`;
    const seen = latest.get(key);
    const started = check.data.startedAt ?? "";
    if (seen === undefined || (seen.check.startedAt ?? "") <= started) {
      latest.set(key, { check: check.data, key });
    }
  }

  const logs = new Map<string, LogRef>();
  const checks = [...latest.values()]
    .map(({ check, key }) => {
      const url = httpsUrl(check.detailsUrl ?? check.targetUrl);
      const status = checkStatus(check);
      // Only a check run (GitHub Actions reports its jobs as check runs) whose page is a job in
      // the pull request's own repository; gh is then pointed at that repository, never at a
      // host or a repository the check's address names.
      const page = checkKind(check) === "CheckRun" ? actionsJob(url) : null;
      const job =
        page !== null && ownRepo !== null && sameRepository(page, ownRepo)
          ? { ...ownRepo, runId: page.runId, jobId: page.jobId }
          : null;
      return {
        // The same check keeps its id from one lookup to the next, and no two share one.
        id: `check:${createHash("sha256").update(key).digest("hex").slice(0, 16)}`,
        name: clip(check.name ?? check.context ?? "", 200),
        workflow: check.workflowName ? clip(check.workflowName, 200) : null,
        status,
        url,
        job,
      };
    })
    .sort(
      (a, b) =>
        ORDER[a.status] - ORDER[b.status] ||
        a.name.localeCompare(b.name) ||
        (a.workflow ?? "").localeCompare(b.workflow ?? ""),
    )
    .map((check): PullRequestCheck => {
      const logAvailable = check.status === "failing" && check.job !== null;
      if (logAvailable && check.job !== null) logs.set(check.id, check.job);
      return {
        id: check.id,
        name: check.name,
        workflow: check.workflow,
        status: check.status,
        url: check.url,
        logAvailable,
      };
    });

  return {
    pullRequest: {
      number: json.number,
      title: clip(json.title),
      url: pullUrl ?? "",
      state: pullRequestState(json.state, json.isDraft),
      reviewDecision: reviewDecision(json.reviewDecision),
      headBranch: clip(json.headRefName, 250),
      baseBranch: clip(json.baseRefName, 250),
      checks,
    },
    logs,
  };
}
