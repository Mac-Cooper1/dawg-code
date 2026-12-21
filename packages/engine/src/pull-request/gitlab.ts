/**
 * Round 8: a branch's GitLab merge request and its pipeline, through the GitLab CLI (glab), as
 * Claude Code documents for its `MR !N` badge and the status line's `pr.kind: "mr"`
 * (code.claude.com/docs/en/interactive-mode, "GitLab merge requests").
 *
 * - `glab mr view --output json` with no argument, in the session's folder: glab takes the branch
 *   checked out there and the remote whose host it is signed in to. No branch name or other text
 *   from the repository is ever an argument.
 * - The jobs of the merge request's head pipeline come from `glab api
 *   projects/<project>/pipelines/<pipeline>/jobs`, with only the numeric ids glab gave for the
 *   pipeline in the path. A job's log comes from `projects/<project>/jobs/<job>/trace`
 *   (./gitlab-log.ts), offered only for a job of the merge request's own project.
 * - glab runs without prompts, colour, links, update checks or telemetry, and without the
 *   environment's host, repository or token variables (`glabEnv`): the session's folder decides
 *   the project, and glab's own login (`glab auth login`) is the one used, as documented.
 *
 * How a GitLab host is recognised (decided here; the docs say only "gitlab.com or a self-managed
 * instance"): `origin` on gitlab.com always is one, and gh is never asked. On any other host gh is
 * asked first, as before round 8, and glab only when gh shows it does not know the host (../lookup.ts).
 * glab's answer counts only when it is about `origin`'s project: its page on `origin`'s host, or
 * under `origin`'s project path (an SSH alias such as `gitlab.com-work`). Nothing reads glab's or
 * git's configuration files.
 *
 * Both `glab api` calls name the host of the merge request's page (`--hostname`), so a remote
 * added or reordered later cannot point "Send log" at another instance's job.
 *
 * Round 9 (./gitlab-pipeline.ts): every page of the pipeline's jobs, its trigger jobs and the
 * pipelines they started (child and multi-project), and the approvals as the review decision,
 * each `glab api` call naming the same host, within bounds on calls, pipelines and time.
 */
import type { PullRequest, PullRequestCheck, PullRequestProblem, Repository } from "@dawg/protocol";
import { z } from "zod";
import { quietEnv } from "./git.ts";
import {
  type GlabApi,
  GlabBudget,
  projectPathOf,
  readPipelineChecks,
  readReviewDecision,
} from "./gitlab-pipeline.ts";
import type { ProcessRun, ProcessRunner } from "./run.ts";
import { CHECK_ORDER, checkId, clip, firstLine, httpsUrl } from "./shared.ts";

export const GLAB_TIMEOUT_MS = 20_000;
/** glab's answer for a merge request, or a page of a hundred jobs, is well under this. */
export const GLAB_MAX_BYTES = 2 * 1024 * 1024;
/** Jobs on one page: GitLab's largest. Round 9: more pages follow (./gitlab-pipeline.ts). */
export const MAX_JOBS = 100;

/**
 * Where a GitLab job's log is: the numeric ids of the merge request's own project and the job.
 * `partial` marks a job still running, whose log so far is what there is.
 */
export interface GitLabLogRef {
  kind: "gitlab";
  /** The host of the merge request's page (with its port, if any), for `--hostname`. */
  host: string;
  projectId: string;
  jobId: string;
  partial: boolean;
}

export type MergeRequestAnswer =
  | { kind: "merge-request"; pullRequest: PullRequest; logs: Map<string, GitLabLogRef> }
  /** The branch has no merge request. */
  | { kind: "none" }
  /** glab knows no GitLab host among the repository's remotes. */
  | { kind: "unknown-host" }
  /** glab answered for a merge request that is not of `origin`'s project. */
  | { kind: "other-project" }
  | { kind: "problem"; problem: PullRequestProblem };

/** Settings glab reads from the environment that would prompt, colour, link, or run more. */
const GLAB_QUIET: Readonly<Record<string, string>> = {
  GLAB_NO_PROMPT: "true",
  NO_PROMPT: "true",
  PROMPT_DISABLED: "true",
  GLAB_COLOR: "never",
  GLAB_DISPLAY_HYPERLINKS: "false",
  DISPLAY_HYPERLINKS: "false",
  GLAB_PAGER: "cat",
  GLAB_CHECK_UPDATE: "false",
  CHECK_UPDATE: "false",
  GLAB_SEND_TELEMETRY: "false",
  GLAB_SHOW_WHATS_NEW: "false",
  GLAB_NOTIFY_SKILL_UPDATES: "false",
  GLAB_NO_MINDER_PROMPT: "true",
  GLAB_DEBUG: "false",
  // Never download or start another program by itself.
  GLAB_DUO_CLI_AUTO_DOWNLOAD: "false",
  DUO_CLI_AUTO_DOWNLOAD: "false",
  GLAB_DUO_CLI_AUTO_RUN: "false",
  DUO_CLI_AUTO_RUN: "false",
  GLAB_MINDER_CLI_AUTO_DOWNLOAD: "false",
  MINDER_CLI_AUTO_DOWNLOAD: "false",
  GLAB_MINDER_CLI_AUTO_RUN: "false",
  MINDER_CLI_AUTO_RUN: "false",
  GLAB_ORBIT_CLI_AUTO_DOWNLOAD: "false",
  ORBIT_CLI_AUTO_DOWNLOAD: "false",
  GLAB_ORBIT_CLI_AUTO_RUN: "false",
  ORBIT_CLI_AUTO_RUN: "false",
};

/** Variables glab would take over the session's folder or glab's own login. */
const GLAB_DROPPED = [
  // The host, the project and the remote: the session's folder decides them.
  "GITLAB_HOST",
  "GITLAB_URI",
  "GITLAB_URL",
  "GL_HOST",
  "GITLAB_API_HOST",
  "GITLAB_REPO",
  "GITLAB_GROUP",
  "GITLAB_HEAD_REPO",
  "GLAB_REMOTE_ALIAS",
  "GIT_REMOTE_URL_VAR",
  "GIT_REMOTE_ALIAS",
  "REMOTE_ALIAS",
  "REMOTE_NICKNAME",
  "GIT_REMOTE_NICKNAME",
  // A token in the environment: Claude Code documents that only glab's login is used.
  "GITLAB_TOKEN",
  "GITLAB_ACCESS_TOKEN",
  "OAUTH_TOKEN",
  "GLAB_ENABLE_CI_AUTOLOGIN",
  // Forced links, and a transport log that could print a token.
  "FORCE_HYPERLINKS",
  "GLAB_FORCE_HYPERLINKS",
  "GLAB_DEBUG_HTTP",
];

/** The environment glab runs in: quiet as gh's (./git.ts), and glab's own settings besides. */
export function glabEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...quietEnv(env), ...GLAB_QUIET };
  for (const name of GLAB_DROPPED) delete out[name];
  return out;
}

export interface MergeRequestDeps {
  glab: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  run: ProcessRunner;
  /** The repository `origin` names: the merge request must be its project's (`ofRepository`). */
  repo: Repository;
  /**
   * `origin` is an SSH address, whose host may be an alias: a page on another host counts when
   * its project path is `origin`'s. For an http(s) `origin` the host must be the same.
   */
  originSsh?: boolean;
  /**
   * Added (Phase 6, milestone 18): the merge request's number in `repo`, named to glab, which then
   * asks the folder nothing (./named.ts). `repo` must be on its real host.
   */
  number?: number;
  /** Added (round 9): the trigger job route each host answers (./gitlab-pipeline.ts). */
  routes?: Map<string, string>;
  signal?: AbortSignal;
}

function glabOptions(deps: Pick<MergeRequestDeps, "cwd" | "env" | "signal">) {
  return {
    cwd: deps.cwd,
    env: glabEnv(deps.env),
    timeoutMs: GLAB_TIMEOUT_MS,
    maxBytes: GLAB_MAX_BYTES,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  };
}

/** The `--hostname` argument for a page's host, or null when the host is not a plain one. */
export function hostnameArg(host: string): string | null {
  const match = /^[a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?(?::(\d{1,5}))?$/.exec(host);
  if (match === null) return null;
  const port = match[1] === undefined ? null : Number(match[1]);
  return port === null || (port >= 1 && port <= 65_535) ? `--hostname=${host}` : null;
}

export async function lookUpMergeRequest(deps: MergeRequestDeps): Promise<MergeRequestAnswer> {
  const options = glabOptions(deps);
  const { number, repo } = deps;
  const named =
    number === undefined
      ? []
      : [String(number), `--repo=https://${repo.host}/${repo.owner}/${repo.name}`];
  const view = await deps.run(deps.glab, ["mr", "view", ...named, "--output", "json"], options);
  if (view.exitCode !== 0) return classifyGlab(view, deps.repo.host);
  const parsed = parseMergeRequest(view.stdout);
  if (parsed === null) {
    return { kind: "problem", problem: problem("failed", "glab's answer could not be read.") };
  }
  // glab may choose another remote than `origin`: only `origin`'s project's answer counts.
  const page = parsed.pullRequest.url === "" ? null : new URL(parsed.pullRequest.url);
  if (page === null || !ofRepository(page, deps.repo, deps.originSsh === true)) {
    return { kind: "other-project" };
  }
  // Milestone 18: a named one must be that project's, and that number.
  if (number !== undefined && (parsed.pullRequest.number !== number || !ofProject(page, repo))) {
    return { kind: "other-project" };
  }
  const hostname = hostnameArg(page.host.toLowerCase());

  const pipeline = parsed.pipeline;
  const host = page.host.toLowerCase();
  // Round 9: every `glab api` call names the merge request's host, as the jobs call always did.
  const api: GlabApi | null =
    hostname === null
      ? null
      : {
          call: (endpoint, timeoutMs) =>
            deps.run(deps.glab, ["api", endpoint, hostname], {
              ...options,
              timeoutMs: Math.min(GLAB_TIMEOUT_MS, timeoutMs),
            }),
          host,
          ...(deps.routes === undefined ? {} : { routes: deps.routes }),
        };
  // Round 9 (review): one budget for the pipeline's calls and the review's.
  const budget = new GlabBudget();
  let checks: Built;
  if (pipeline === null) {
    checks = { checks: [], logs: new Map() };
  } else if (api === null) {
    // A host glab could not be pinned to: the pipeline alone, without logs.
    checks = pipelineCheck(pipeline);
  } else {
    // Round 9: every page of jobs, the trigger jobs and the pipelines downstream of them.
    const read = await readPipelineChecks(
      api,
      {
        id: pipeline.id,
        project: pipeline.projectId,
        path: projectPathOf(pipeline.url, host) ?? projectPathOf(parsed.pullRequest.url, host),
      },
      parsed.projectId,
      budget,
    );
    // The jobs could not be read: the pipeline stands for them, without logs.
    checks = read ?? pipelineCheck(pipeline);
  }
  // Round 9: an open merge request's approvals, as its review decision.
  const open = parsed.pullRequest.state === "open" || parsed.pullRequest.state === "draft";
  const reviewDecision =
    api !== null && open && parsed.projectId !== null
      ? await readReviewDecision(
          api,
          parsed.projectId,
          parsed.pullRequest.number,
          parsed.detailedMergeStatus,
          budget,
        )
      : null;
  return {
    kind: "merge-request",
    pullRequest: { ...parsed.pullRequest, reviewDecision, checks: checks.checks },
    logs: checks.logs,
  };
}

/**
 * Whether a GitLab page (a merge request's or a project's) belongs to `origin`'s project: on the
 * same host, or, only for an SSH `origin` (`ssh`: an alias such as `gitlab.com-work`,
 * `altssh.gitlab.com`, a separate SSH host), under the same project path, nested groups
 * included, compared without case. An http(s) `origin` names its real host, so another host with
 * the same path (a mirror) is another project.
 */
export function ofRepository(page: URL, repo: Repository, ssh: boolean): boolean {
  if (page.hostname.toLowerCase() === repo.host.toLowerCase()) return true;
  return ssh && ofProject(page, repo);
}

/** Whether a page's project path is the repository's, nested groups included, without case. */
function ofProject(page: URL, repo: Repository): boolean {
  let path: string;
  try {
    path = decodeURIComponent(page.pathname);
  } catch {
    return false;
  }
  const project = (path.split("/-/")[0] ?? "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
  return project !== "" && project === `${repo.owner}/${repo.name}`.toLowerCase();
}

/**
 * Whether the repository glab resolves in the folder is `origin`'s project
 * (`glab repo view --output json`), so its "no merge request" can be believed on a host that is
 * not gitlab.com.
 */
export async function glabProjectIsOrigin(deps: MergeRequestDeps): Promise<boolean> {
  const view = await deps.run(deps.glab, ["repo", "view", "--output", "json"], glabOptions(deps));
  if (view.exitCode !== 0) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(view.stdout);
  } catch {
    return false;
  }
  const url = httpsUrl(
    typeof raw === "object" && raw !== null && "web_url" in raw && typeof raw.web_url === "string"
      ? raw.web_url
      : null,
  );
  return url !== null && ofRepository(new URL(url), deps.repo, deps.originSsh === true);
}

function problem(
  kind: PullRequestProblem["kind"],
  message: string,
  fix: string | null = null,
): PullRequestProblem {
  return { kind, message, fix };
}

/** glab is not installed: the problem kind is gh's, the words glab's (`kind: "mr"` says which). */
export function glabMissing(): PullRequestProblem {
  return problem(
    "gh-missing",
    "The GitLab CLI (glab) is not installed, so merge request status cannot be shown.",
    "Install it from gitlab.com/gitlab-org/cli or with Homebrew (brew install glab), then run glab auth login.",
  );
}

export function glabSignedOut(host: string): PullRequestProblem {
  return problem(
    "signed-out",
    `glab is not signed in to ${host}, so merge request status cannot be shown.`,
    "Run glab auth login in a terminal, then refresh.",
  );
}

/** A failed `glab mr view`: no merge request, no GitLab host, or the problem in one line. */
export function classifyGlab(run: ProcessRun, host: string): MergeRequestAnswer {
  const answer = (found: PullRequestProblem): MergeRequestAnswer => ({
    kind: "problem",
    problem: found,
  });
  if (run.startError !== null) {
    if (run.startError === "ENOENT") return answer(glabMissing());
    return answer(problem("failed", `glab could not start (${firstLine(run.startError)}).`));
  }
  if (run.timedOut) {
    return answer(
      problem(
        "failed",
        `glab did not answer within ${Math.round(GLAB_TIMEOUT_MS / 1000)} seconds. Check your connection, then refresh.`,
      ),
    );
  }
  if (run.overflow) return answer(problem("failed", "glab's answer was too long to read."));
  const said = `${run.stderr}\n${run.stdout.slice(0, 4096)}`;
  if (/no (?:open )?merge requests? (?:available|found)/i.test(said)) return { kind: "none" };
  if (/not a git repository/i.test(said)) {
    return answer(problem("not-a-repository", "This folder is not in a git repository."));
  }
  // Before the sign-in words: this message ends by suggesting `glab auth login` for a new host.
  if (/none of the git remotes|known GitLab host|no git remotes/i.test(said)) {
    return { kind: "unknown-host" };
  }
  if (
    /glab auth login|\b401\b|unauthori[sz]ed|not authenticated|not logged in|invalid token|token (?:is )?(?:expired|revoked)/i.test(
      said,
    )
  ) {
    return answer(glabSignedOut(host));
  }
  const line = firstLine(said);
  return answer(
    problem(
      "failed",
      line === ""
        ? "glab could not look up the merge request."
        : `glab could not look up the merge request: ${line}`,
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Reading glab's answers
// ---------------------------------------------------------------------------------------------

/** A numeric id as GitLab's API gives it; anything else is not used. */
const Id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const PipelineJson = z.object({
  id: Id,
  project_id: Id.optional().catch(undefined),
  status: z.string().catch(""),
  web_url: z.string().nullable().optional().catch(null),
});

const MergeRequestJson = z.object({
  iid: Id,
  project_id: Id.optional().catch(undefined),
  target_project_id: Id.optional().catch(undefined),
  title: z.string().catch(""),
  web_url: z.string().catch(""),
  state: z.string().catch("opened"),
  draft: z.boolean().optional().catch(undefined),
  work_in_progress: z.boolean().optional().catch(undefined),
  source_branch: z.string().catch(""),
  target_branch: z.string().catch(""),
  detailed_merge_status: z.string().nullable().optional().catch(undefined),
  merge_status: z.string().nullable().optional().catch(undefined),
  head_pipeline: PipelineJson.nullable().optional().catch(null),
  pipeline: PipelineJson.nullable().optional().catch(null),
});

/** Exported (round 9) for further pages and downstream pipelines (./gitlab-pipeline.ts). */
export const JobJson = z.object({
  id: Id,
  name: z.string().catch(""),
  stage: z.string().nullable().optional().catch(null),
  status: z.string().catch(""),
  allow_failure: z.boolean().optional().catch(false),
  web_url: z.string().nullable().optional().catch(null),
});
type Job = z.infer<typeof JobJson>;

interface Pipeline {
  /** Digits only. */
  id: string;
  /** The project the pipeline ran in (a fork's, for a merge request from a fork); digits only. */
  projectId: string;
  status: string;
  url: string | null;
}

interface ParsedMergeRequest {
  /** Without its checks, which the pipeline's jobs give. */
  pullRequest: PullRequest;
  /** The host of its page, lower case; null when glab gave no https page. */
  host: string | null;
  /** The merge request's own (target) project; digits only, null when glab did not say. */
  projectId: string | null;
  pipeline: Pipeline | null;
  /** Added (round 9): GitLab's `detailed_merge_status`, for the review decision; or null. */
  detailedMergeStatus: string | null;
}

function mergeRequestState(state: string, draft: boolean): PullRequest["state"] {
  switch (state.toLowerCase()) {
    case "merged":
      return "merged";
    case "closed":
    case "locked":
      return "closed";
    default:
      return draft ? "draft" : "open";
  }
}

/** `glab mr view --output json` as a merge request, or null when it is not one. */
export function parseMergeRequest(stdout: string): ParsedMergeRequest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = MergeRequestJson.safeParse(raw);
  if (!parsed.success) return null;
  const json = parsed.data;
  const url = httpsUrl(json.web_url);
  const draft = json.draft === true || json.work_in_progress === true;
  // GitLab's own word for "can be merged now" (approvals, pipeline and conflicts included); the
  // older `merge_status` only when the newer field is missing.
  const mergeable =
    json.detailed_merge_status != null
      ? json.detailed_merge_status === "mergeable"
      : json.merge_status === "can_be_merged";
  const projectId = json.project_id ?? json.target_project_id;
  const pipeline = json.head_pipeline ?? json.pipeline ?? null;
  const pipelineProject = pipeline?.project_id ?? projectId;
  return {
    pullRequest: {
      number: json.iid,
      title: clip(json.title),
      url: url ?? "",
      state: mergeRequestState(json.state, draft),
      // Round 9: the approvals, read with their own call (./gitlab-pipeline.ts), fill it in.
      reviewDecision: null,
      headBranch: clip(json.source_branch, 250),
      baseBranch: clip(json.target_branch, 250),
      checks: [],
      kind: "mr",
      mergeable,
    },
    host: url === null ? null : new URL(url).hostname.toLowerCase(),
    detailedMergeStatus: json.detailed_merge_status ?? null,
    projectId: projectId === undefined ? null : String(projectId),
    pipeline:
      pipeline === null || pipelineProject === undefined
        ? null
        : {
            id: String(pipeline.id),
            projectId: String(pipelineProject),
            status: pipeline.status,
            url: httpsUrl(pipeline.web_url),
          },
  };
}

/** A page of `glab api …/jobs` as jobs, or null when it is not a list of them. */
export function parseJobs(stdout: string): Job[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const jobs: Job[] = [];
  for (const item of raw.slice(0, MAX_JOBS)) {
    const job = JobJson.safeParse(item);
    if (job.success) jobs.push(job.data);
  }
  return jobs;
}

/**
 * A GitLab job's or pipeline's status as one of five, and whether it is running now:
 * success; failed; canceled (and canceling); skipped, and manual (waiting for a person to start
 * it); everything else (created, pending, preparing, waiting, scheduled, running) is pending.
 */
export function gitlabStatus(status: string): {
  status: PullRequestCheck["status"];
  running: boolean;
} {
  switch (status.toLowerCase()) {
    case "success":
      return { status: "passing", running: false };
    case "failed":
      return { status: "failing", running: false };
    case "canceled":
    case "canceling":
      return { status: "cancelled", running: false };
    case "skipped":
    case "manual":
      return { status: "skipped", running: false };
    case "running":
      return { status: "pending", running: true };
    default:
      return { status: "pending", running: false };
  }
}

interface Built {
  checks: PullRequestCheck[];
  logs: Map<string, GitLabLogRef>;
}

/** The worst news first, then by name. Exported (round 9) for ./gitlab-pipeline.ts. */
export function sortChecks(checks: PullRequestCheck[]): PullRequestCheck[] {
  return checks.sort(
    (a, b) =>
      CHECK_ORDER[a.status] - CHECK_ORDER[b.status] ||
      a.name.localeCompare(b.name) ||
      (a.workflow ?? "").localeCompare(b.workflow ?? ""),
  );
}

/**
 * The pipeline's jobs as checks, the latest run of each (a retried job is listed again, under a
 * higher id). A log is offered for a failed job, or one running now, only when the pipeline ran
 * in the merge request's own project: a fork's pipeline is the fork's.
 */
export function jobChecks(
  jobs: readonly Job[],
  pipelineProject: string,
  ownProject: string | null,
  host: string,
): Built {
  const built = jobEntries(jobs, pipelineProject, ownProject, host);
  return { checks: sortChecks(built.checks), logs: built.logs };
}

/**
 * `jobChecks` without the sorting (round 9), for a pipeline among several. `via` names the
 * trigger jobs that led to a downstream pipeline (./gitlab-pipeline.ts): it goes into each
 * check's id, so a job of the same name in another pipeline is another check, and in front of
 * its stage ("deploy › test"). The merge request's own pipeline has none, and its ids are as
 * they were before round 9.
 */
export function jobEntries(
  jobs: readonly Job[],
  pipelineProject: string,
  ownProject: string | null,
  host: string,
  via?: { key: string; label: string },
): Built {
  const latest = new Map<string, Job>();
  const prefix = via === undefined ? "" : `${via.key}\u0000`;
  for (const job of jobs) {
    const key = `GitLabJob\u0000${prefix}${job.stage ?? ""}\u0000${job.name}`;
    const seen = latest.get(key);
    if (seen === undefined || seen.id < job.id) latest.set(key, job);
  }
  const logs = new Map<string, GitLabLogRef>();
  const ours = ownProject !== null && ownProject === pipelineProject;
  const checks = [...latest.entries()].map(([key, job]): PullRequestCheck => {
    const { status, running } = gitlabStatus(job.status);
    const id = checkId(key);
    const name = clip(job.name, 200);
    const logAvailable = ours && (status === "failing" || running);
    if (logAvailable) {
      logs.set(id, {
        kind: "gitlab",
        host,
        projectId: pipelineProject,
        jobId: String(job.id),
        partial: running,
      });
    }
    return {
      id,
      // A job allowed to fail leaves the pipeline passing; its name says so.
      name: status === "failing" && job.allow_failure === true ? `${name} (allowed to fail)` : name,
      workflow: stageLabel(via?.label ?? null, job.stage ? clip(job.stage, 200) : null),
      status,
      url: httpsUrl(job.web_url),
      logAvailable,
      ...(logAvailable && running ? { logPartial: true } : {}),
    };
  });
  return { checks, logs };
}

/** A job's stage, after the trigger jobs that led to its pipeline. */
function stageLabel(via: string | null, stage: string | null): string | null {
  if (via === null) return stage;
  return stage === null ? via : `${via} › ${stage}`;
}

/** The pipeline as the one check, when its jobs could not be read. */
function pipelineCheck(pipeline: Pipeline): Built {
  return {
    checks: [
      {
        id: checkId("GitLabPipeline"),
        name: `Pipeline #${pipeline.id}`,
        workflow: null,
        status: gitlabStatus(pipeline.status).status,
        url: pipeline.url,
        logAvailable: false,
      },
    ],
    logs: new Map(),
  };
}
