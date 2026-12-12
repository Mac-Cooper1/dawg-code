/**
 * Round 9: a merge request's whole pipeline through `glab api`, and its approvals (Phase 5 spec,
 * "PR status", the GitLab Left list):
 *
 * - **Every job**, a page of 100 at a time (`jobs?per_page=100&page=N`, GitLab's offset paging),
 *   until a page comes back short. The first page is asked exactly as before round 9.
 * - **Trigger jobs** (`trigger_jobs`, GitLab 19.2 and later; `bridges` on older instances, whose
 *   answer is the same), each a check of its own, and the **downstream pipelines** they started:
 *   child pipelines in the same project and multi-project ones in another, read the same way, to
 *   the depth GitLab allows for child pipelines (two levels below the merge request's).
 * - **Reviewers and approvals** (`merge_requests/<iid>/reviewers` and `…/approvals`, on every
 *   tier) as the review decision.
 *
 * Bounded, as every call to a host CLI is: at most `MAX_JOB_PAGES` pages of jobs per pipeline,
 * `MAX_PIPELINES` pipelines, and `MAX_CALLS` `glab api` calls per lookup, the review's calls
 * included (`GlabBudget`), each call with the usual time limit and output cap (the caller's
 * options), all within `PIPELINE_BUDGET_MS`. The pipeline leaves `REVIEW_CALLS` calls and
 * `REVIEW_RESERVE_MS` of the time to the review. What is past a bound is left out; what was read
 * so far stands.
 *
 * Everything glab prints is untrusted: ids are used only when they are numbers, a downstream
 * pipeline is followed only on the merge request's own host, a project named by its path is sent
 * percent-encoded, and a log is offered only for a job of the merge request's own project, as for
 * the head pipeline (./gitlab.ts).
 */
import type { PullRequest, PullRequestCheck } from "@dawg/protocol";
import { z } from "zod";
import {
  type GitLabLogRef,
  gitlabStatus,
  JobJson,
  jobEntries,
  MAX_JOBS,
  sortChecks,
} from "./gitlab.ts";
import type { ProcessRun } from "./run.ts";
import { checkId, clip, httpsUrl } from "./shared.ts";

/** `glab api` calls one lookup may make for the pipeline and the review, together. */
export const MAX_CALLS = 30;
/** Calls the pipeline leaves for the review: the reviewers and the approvals. */
export const REVIEW_CALLS = 2;
/** Time the pipeline leaves for the review's calls. */
export const REVIEW_RESERVE_MS = 10_000;
/** Pages of jobs read of one pipeline: a thousand jobs. */
export const MAX_JOB_PAGES = 10;
/** Pipelines read in one lookup: the merge request's and the ones downstream of it. */
export const MAX_PIPELINES = 10;
/** How far below the merge request's pipeline a downstream pipeline is followed. */
export const MAX_DEPTH = 2;
/** The time the pipeline's and the review's calls may take in all. */
export const PIPELINE_BUDGET_MS = 60_000;

/** How `glab api` is run: the caller's program, folder, environment and limits. */
export interface GlabApi {
  /** Runs `glab api <endpoint> --hostname=<host>` with at most `timeoutMs`. */
  call(endpoint: string, timeoutMs: number): Promise<ProcessRun>;
  /** The host of the merge request's page, lower case (with its port, if any). */
  host: string;
  /**
   * Hosts known to answer only `bridges` (their `trigger_jobs` said 404), kept between lookups
   * until the person refreshes (./tracker.ts).
   */
  routes?: Map<string, string>;
  now?: () => number;
}

/** A pipeline to read: where it ran, and how it was reached from the merge request's. */
export interface PipelineRef {
  /** Digits only. */
  id: string;
  /** The project's numeric id, or (multi-project) its path percent-encoded. */
  project: string;
  /** The project's path ("group/sub/name"), lower case, when known. */
  path: string | null;
}

export interface PipelineChecks {
  checks: PullRequestCheck[];
  logs: Map<string, GitLabLogRef>;
}

const Id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const DownstreamJson = z.object({
  id: Id,
  project_id: Id.optional().catch(undefined),
  status: z.string().catch(""),
  web_url: z.string().nullable().optional().catch(null),
});

const TriggerJson = z.object({
  id: Id,
  name: z.string().catch(""),
  stage: z.string().nullable().optional().catch(null),
  status: z.string().catch(""),
  allow_failure: z.boolean().optional().catch(false),
  web_url: z.string().nullable().optional().catch(null),
  downstream_pipeline: DownstreamJson.nullable().optional().catch(null),
});
type Trigger = z.infer<typeof TriggerJson>;
type Job = z.infer<typeof JobJson>;

const DIGITS = /^\d{1,20}$/;
/** A project path as the API takes it in place of an id: percent-encoded, nothing else. */
const ENCODED_PATH = /^[A-Za-z0-9._~%-]{1,1000}$/;

/** A page of a list endpoint: its items that parse, and how many items it held. */
function parsePage<T>(stdout: string, schema: z.ZodType<T>): { items: T[]; count: number } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const items: T[] = [];
  for (const item of raw.slice(0, MAX_JOBS)) {
    const parsed = schema.safeParse(item);
    if (parsed.success) items.push(parsed.data);
  }
  return { items, count: raw.length };
}

/** A project's path from one of its pages (`https://host/<path>/-/…`), lower case; or null. */
export function projectPathOf(url: string | null, host: string): string | null {
  const page = httpsUrl(url);
  if (page === null) return null;
  const parsed = new URL(page);
  if (parsed.host.toLowerCase() !== host) return null;
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  const at = path.indexOf("/-/");
  if (at <= 0) return null;
  const project = path.slice(0, at).replace(/^\/+|\/+$/g, "");
  // Plain path parts only: no empty part, no "." or "..".
  if (project === "" || project.split("/").some((part) => part === "" || /^\.+$/.test(part))) {
    return null;
  }
  return project.toLowerCase();
}

/**
 * Round 9 (review): one lookup's `glab api` calls, the pipeline's and the review's: at most
 * `MAX_CALLS`, all within `PIPELINE_BUDGET_MS` of the first.
 */
export class GlabBudget {
  readonly #now: () => number;
  readonly #deadline: number;
  #calls = 0;

  constructor(now: () => number = Date.now) {
    this.#now = now;
    this.#deadline = now() + PIPELINE_BUDGET_MS;
  }

  /** Calls made so far. */
  get calls(): number {
    return this.#calls;
  }

  /**
   * One call within the bounds, leaving `reserve` calls and time for later ones; null when none
   * is left.
   */
  async call(
    api: GlabApi,
    endpoint: string,
    reserve: { calls: number; ms: number } = { calls: 0, ms: 0 },
  ): Promise<ProcessRun | null> {
    const left = this.#deadline - this.#now() - reserve.ms;
    if (this.#calls + reserve.calls >= MAX_CALLS || left < 1000) return null;
    this.#calls += 1;
    return api.call(endpoint, left);
  }
}

/** What the pipeline's calls leave for the review's. */
const FOR_REVIEW = { calls: REVIEW_CALLS, ms: REVIEW_RESERVE_MS };

/** A failed call's answer was GitLab's 404 (the route or the thing is not there). */
function notFound(run: ProcessRun): boolean {
  return /\b404\b/.test(run.stderr.slice(0, 2000));
}

/** One lookup's reading of a pipeline and what is downstream of it. */
class Reader {
  readonly #api: GlabApi;
  readonly #own: string | null;
  readonly #budget: GlabBudget;
  #pipelines = 0;
  readonly #seen = new Set<string>();
  readonly checks: PullRequestCheck[] = [];
  readonly logs = new Map<string, GitLabLogRef>();

  constructor(api: GlabApi, ownProject: string | null, budget: GlabBudget) {
    this.#api = api;
    this.#own = ownProject;
    this.#budget = budget;
  }

  /** One `glab api` call within the bounds, leaving the review its share; null when none is left. */
  #call(endpoint: string): Promise<ProcessRun | null> {
    return this.#budget.call(this.#api, endpoint, FOR_REVIEW);
  }

  /** Every job of a pipeline, page by page; null when not even the first page could be read. */
  async jobs(pipeline: PipelineRef): Promise<Job[] | null> {
    const jobs: Job[] = [];
    for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
      const query = page === 1 ? `per_page=${MAX_JOBS}` : `per_page=${MAX_JOBS}&page=${page}`;
      const run = await this.#call(
        `projects/${pipeline.project}/pipelines/${pipeline.id}/jobs?${query}`,
      );
      const read = run !== null && run.exitCode === 0 ? parsePage(run.stdout, JobJson) : null;
      if (read === null) return page === 1 ? null : jobs;
      jobs.push(...read.items);
      if (read.count < MAX_JOBS) return jobs;
    }
    return jobs;
  }

  /**
   * A pipeline's trigger jobs, through whichever route the host answers: `trigger_jobs` first,
   * `bridges` when it fails. Round 9 (review): `bridges` is kept for the host only once
   * `trigger_jobs` answered 404 (an instance older than 19.2), never after a passing failure (a
   * 502, a 429); and when the kept route fails, the other is tried, and kept if it answers.
   */
  async triggers(pipeline: PipelineRef): Promise<Trigger[]> {
    const routes = this.#api.routes;
    const host = this.#api.host;
    const order =
      routes?.get(host) === "bridges" ? ["bridges", "trigger_jobs"] : ["trigger_jobs", "bridges"];
    let triggerJobsMissing = false;
    for (const route of order) {
      const run = await this.#call(
        `projects/${pipeline.project}/pipelines/${pipeline.id}/${route}?per_page=${MAX_JOBS}`,
      );
      if (run === null) return [];
      const read = run.exitCode === 0 ? parsePage(run.stdout, TriggerJson) : null;
      if (read !== null) {
        if (route === "trigger_jobs") routes?.delete(host);
        else if (triggerJobsMissing) routes?.set(host, "bridges");
        return read.items;
      }
      // A timeout says nothing about the route: do not ask the other one in vain.
      if (run.timedOut || run.startError !== null) return [];
      if (route === "trigger_jobs" && notFound(run)) triggerJobsMissing = true;
    }
    return [];
  }

  /**
   * Reads a pipeline's jobs and trigger jobs as checks, and follows each trigger job to the
   * pipeline it started. `via` names the trigger jobs on the way (none for the merge request's).
   */
  async read(pipeline: PipelineRef, via: Via | null, depth: number): Promise<boolean> {
    const key = `${pipeline.project}/${pipeline.id}`;
    if (this.#seen.has(key) || this.#pipelines >= MAX_PIPELINES) return false;
    this.#seen.add(key);
    this.#pipelines += 1;
    const jobs = await this.jobs(pipeline);
    if (jobs === null) return false;
    const ours = DIGITS.test(pipeline.project) ? pipeline.project : null;
    const built = jobEntries(jobs, ours ?? "", this.#own, this.#api.host, via ?? undefined);
    this.checks.push(...built.checks);
    for (const [id, ref] of built.logs) this.logs.set(id, ref);
    for (const trigger of await this.triggers(pipeline)) {
      const next = this.#trigger(trigger, pipeline, via);
      if (next !== null && depth < MAX_DEPTH) await this.read(next.pipeline, next.via, depth + 1);
    }
    return true;
  }

  /** A trigger job as a check, and the pipeline it started when that can be followed. */
  #trigger(
    trigger: Trigger,
    parent: PipelineRef,
    via: Via | null,
  ): { pipeline: PipelineRef; via: Via } | null {
    const stage = trigger.stage ? clip(trigger.stage, 200) : null;
    const name = clip(trigger.name, 200);
    const { status } = gitlabStatus(trigger.status);
    const downstream = trigger.downstream_pipeline ?? null;
    const viaKey = via === null ? "" : `${via.key}\u0000`;
    this.checks.push({
      id: checkId(`GitLabTrigger\u0000${viaKey}${trigger.stage ?? ""}\u0000${trigger.name}`),
      name:
        status === "failing" && trigger.allow_failure === true ? `${name} (allowed to fail)` : name,
      workflow: joinLabel(via?.label ?? null, stage),
      status,
      url: httpsUrl(downstream?.web_url ?? trigger.web_url ?? null),
      // A trigger job has no log of its own; its pipeline's jobs have theirs.
      logAvailable: false,
    });
    if (downstream === null) return null;
    const next: Via = {
      key: `${viaKey}${trigger.stage ?? ""}\u0000${trigger.name}`,
      label: joinLabel(via?.label ?? null, name) ?? name,
    };
    const project = this.#projectOf(downstream, parent);
    return project === null
      ? null
      : { pipeline: { id: String(downstream.id), ...project }, via: next };
  }

  /**
   * Where a downstream pipeline ran: its numeric project when GitLab gives one, the parent's when
   * its page is under the parent's project (a child pipeline), or another project on the same
   * host by its path (a multi-project pipeline). Null when it cannot be told, or is elsewhere.
   */
  #projectOf(
    downstream: z.infer<typeof DownstreamJson>,
    parent: PipelineRef,
  ): Pick<PipelineRef, "project" | "path"> | null {
    const path = projectPathOf(downstream.web_url ?? null, this.#api.host);
    if (downstream.project_id !== undefined)
      return { project: String(downstream.project_id), path };
    if (path === null) return null;
    if (parent.path !== null && path === parent.path) return { project: parent.project, path };
    const encoded = encodeURIComponent(path);
    return ENCODED_PATH.test(encoded) ? { project: encoded, path } : null;
  }
}

/** How a downstream pipeline was reached: the trigger jobs on the way, as a key and as words. */
export interface Via {
  key: string;
  label: string;
}

function joinLabel(before: string | null, next: string | null): string | null {
  if (before === null) return next;
  return next === null ? before : `${before} › ${next}`;
}

/**
 * The checks of the merge request's pipeline and those downstream of it, sorted; null when not
 * even the first page of its jobs could be read (the caller shows the pipeline alone).
 */
export async function readPipelineChecks(
  api: GlabApi,
  pipeline: PipelineRef,
  ownProject: string | null,
  budget: GlabBudget = new GlabBudget(api.now),
): Promise<PipelineChecks | null> {
  const reader = new Reader(api, ownProject, budget);
  if (!(await reader.read(pipeline, null, 0))) return null;
  return { checks: sortChecks(reader.checks), logs: reader.logs };
}

// ---------------------------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------------------------

const ApprovalsJson = z.object({
  approved: z.boolean().optional().catch(undefined),
  approvals_required: z.number().int().nonnegative().optional().catch(undefined),
  approvals_left: z.number().int().nonnegative().optional().catch(undefined),
  approved_by: z.array(z.unknown()).optional().catch(undefined),
});

/**
 * GitLab's approvals as a review decision (decided here; GitLab has no single field for it):
 *
 * - a reviewer asked for changes (`detailed_merge_status` "requested_changes"; the reviewers'
 *   own states are read first, by `readReviewDecision`): changes-requested;
 * - approvals are required (a rule asks for some, or some are left): approved once `approved`
 *   says the rules are met and none are left, review-required until then;
 * - none required: approved when someone approved it (GitLab's Free edition says `approved`
 *   once anyone has), review-required when GitLab says it is not approved, otherwise null.
 */
export function approvalsDecision(
  stdout: string | null,
  detailedStatus: string | null,
): PullRequest["reviewDecision"] {
  if (detailedStatus === "requested_changes") return "changes-requested";
  let json: z.infer<typeof ApprovalsJson> | null = null;
  if (stdout !== null) {
    try {
      const parsed = ApprovalsJson.safeParse(JSON.parse(stdout));
      json = parsed.success ? parsed.data : null;
    } catch {
      json = null;
    }
  }
  const notApproved = detailedStatus === "not_approved" ? "review-required" : null;
  if (json === null) return notApproved;
  const left = json.approvals_left ?? 0;
  if ((json.approvals_required ?? 0) > 0 || left > 0) {
    return json.approved === true && left === 0 ? "approved" : "review-required";
  }
  if (json.approved === true && (json.approved_by?.length ?? 0) > 0) return "approved";
  return notApproved;
}

const ReviewerJson = z.object({ state: z.string().catch("") });

/** Whether any reviewer in a `reviewers` answer asked for changes; false when unreadable. */
export function reviewerAskedForChanges(stdout: string): boolean {
  const read = parsePage(stdout, ReviewerJson);
  return read?.items.some((reviewer) => reviewer.state === "requested_changes") === true;
}

/**
 * The merge request's review decision from its reviewers and approvals; null when they cannot be
 * read. Round 9 (review): `detailed_merge_status` names one blocker at a time (a draft, a running
 * pipeline or open threads hide "requested_changes"), so each reviewer's own state is read first:
 * any one in `requested_changes` makes it changes-requested. When that call fails, the decision
 * is made without it. Both calls are in the lookup's budget.
 */
export async function readReviewDecision(
  api: GlabApi,
  projectId: string,
  iid: number,
  detailedStatus: string | null,
  budget: GlabBudget = new GlabBudget(api.now),
): Promise<PullRequest["reviewDecision"]> {
  if (detailedStatus === "requested_changes") return "changes-requested";
  if (!DIGITS.test(projectId)) return approvalsDecision(null, detailedStatus);
  const mergeRequest = `projects/${projectId}/merge_requests/${iid}`;
  const reviewers = await budget.call(api, `${mergeRequest}/reviewers`);
  if (reviewers !== null && reviewers.exitCode === 0 && reviewerAskedForChanges(reviewers.stdout)) {
    return "changes-requested";
  }
  const run = await budget.call(api, `${mergeRequest}/approvals`);
  return approvalsDecision(run !== null && run.exitCode === 0 ? run.stdout : null, detailedStatus);
}
