/**
 * Round 9: a merge request's whole pipeline (every page of jobs, trigger jobs and the pipelines
 * downstream of them) and its approvals, read through a fake `glab api` that answers from a table
 * and records each endpoint. Nothing runs a program or reaches the network.
 */
import { describe, expect, it } from "vitest";
import {
  approvalsDecision,
  type GlabApi,
  GlabBudget,
  MAX_CALLS,
  MAX_JOB_PAGES,
  projectPathOf,
  readPipelineChecks,
  readReviewDecision,
  reviewerAskedForChanges,
} from "./gitlab-pipeline.ts";
import type { ProcessRun } from "./run.ts";

function answer(stdout: string, exitCode = 0, extra: Partial<ProcessRun> = {}): ProcessRun {
  return {
    exitCode,
    stdout,
    stderr: exitCode === 0 ? "" : "glab: 404 Not Found (HTTP 404)",
    stdoutBytes: stdout.length,
    timedOut: false,
    overflow: false,
    aborted: false,
    startError: null,
    ...extra,
  };
}

const NOT_FOUND = answer("", 1);

/** A glab that answers endpoints from `table` (a function for a pattern), 404 otherwise. */
function fakeApi(
  table: Record<string, unknown>,
  options: { routes?: Map<string, string>; now?: () => number; host?: string } = {},
): GlabApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    host: options.host ?? "gitlab.com",
    ...(options.routes === undefined ? {} : { routes: options.routes }),
    ...(options.now === undefined ? {} : { now: options.now }),
    call: async (endpoint) => {
      calls.push(endpoint);
      if (!(endpoint in table)) return NOT_FOUND;
      const value = table[endpoint];
      if (value instanceof Error) return answer("", 1, { timedOut: true });
      return answer(typeof value === "string" ? value : JSON.stringify(value));
    },
  };
}

function jobs(count: number, from: number, over: Record<string, unknown> = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: from + i,
    name: `job ${from + i}`,
    stage: "test",
    status: "success",
    web_url: `https://gitlab.com/group/app/-/jobs/${from + i}`,
    ...over,
  }));
}

const TOP = { id: "900", project: "42", path: "group/app" };
const JOBS = (project: string, pipeline: number, page = 1) =>
  `projects/${project}/pipelines/${pipeline}/jobs?per_page=100${page === 1 ? "" : `&page=${page}`}`;
const TRIGGERS = (project: string, pipeline: number, route = "trigger_jobs") =>
  `projects/${project}/pipelines/${pipeline}/${route}?per_page=100`;

describe("every page of a pipeline's jobs", () => {
  it("reads page after page until one comes back short", async () => {
    const api = fakeApi({
      [JOBS("42", 900)]: jobs(100, 1),
      [JOBS("42", 900, 2)]: jobs(100, 101),
      [JOBS("42", 900, 3)]: jobs(37, 201),
    });
    const read = await readPipelineChecks(api, TOP, "42");
    expect(read?.checks).toHaveLength(237);
    expect(api.calls.slice(0, 3)).toEqual([
      JOBS("42", 900),
      JOBS("42", 900, 2),
      JOBS("42", 900, 3),
    ]);
    // No page 4 was asked for.
    expect(api.calls).not.toContain(JOBS("42", 900, 4));
  });

  it("stops at a thousand jobs, and keeps what it read when a later page fails", async () => {
    const table: Record<string, unknown> = {};
    for (let page = 1; page <= MAX_JOB_PAGES + 5; page += 1) {
      table[JOBS("42", 900, page)] = jobs(100, (page - 1) * 100 + 1);
    }
    const many = fakeApi(table);
    expect((await readPipelineChecks(many, TOP, "42"))?.checks).toHaveLength(MAX_JOB_PAGES * 100);
    expect(many.calls.filter((call) => call.includes("/jobs?"))).toHaveLength(MAX_JOB_PAGES);

    const broken = fakeApi({ [JOBS("42", 900)]: jobs(100, 1), [JOBS("42", 900, 2)]: "not json" });
    expect((await readPipelineChecks(broken, TOP, "42"))?.checks).toHaveLength(100);
    // Not even the first page: the caller shows the pipeline alone.
    expect(await readPipelineChecks(fakeApi({}), TOP, "42")).toBeNull();
  });

  it("stays within its time budget", async () => {
    let now = 0;
    const table: Record<string, unknown> = {};
    for (let page = 1; page <= 5; page += 1) table[JOBS("42", 900, page)] = jobs(100, page * 100);
    const api = fakeApi(table, { now: () => now });
    const call = api.call;
    api.call = async (endpoint, timeoutMs) => {
      // Each call takes 25 s of the minute.
      expect(timeoutMs).toBeLessThanOrEqual(60_000 - now);
      now += 25_000;
      return call(endpoint, timeoutMs);
    };
    const read = await readPipelineChecks(api, TOP, "42");
    // Two calls started within the 50 s the pipeline has (ten are kept for the review).
    expect(api.calls).toHaveLength(2);
    expect(read?.checks).toHaveLength(200);
  });
});

describe("downstream pipelines", () => {
  const child = {
    id: 70,
    name: "deploy-child",
    stage: "deploy",
    status: "failed",
    web_url: "https://gitlab.com/group/app/-/jobs/70",
    downstream_pipeline: {
      id: 901,
      status: "failed",
      web_url: "https://gitlab.com/group/app/-/pipelines/901",
    },
  };
  const multi = {
    id: 71,
    name: "notify",
    stage: "deploy",
    status: "success",
    downstream_pipeline: {
      id: 77,
      status: "success",
      web_url: "https://gitlab.com/Other/Docs/-/pipelines/77",
    },
  };

  it("shows trigger jobs, a child pipeline's jobs with logs, and a multi-project's without", async () => {
    const api = fakeApi({
      [JOBS("42", 900)]: jobs(2, 1),
      [TRIGGERS("42", 900)]: [child, multi],
      [JOBS("42", 901)]: [
        { id: 31, name: "smoke", stage: "test", status: "failed" },
        { id: 32, name: "e2e", stage: "test", status: "running" },
      ],
      [JOBS("other%2Fdocs", 77)]: [{ id: 41, name: "publish", stage: "deploy", status: "failed" }],
    });
    const read = await readPipelineChecks(api, TOP, "42");
    const rows = read?.checks.map((check) => [check.name, check.workflow, check.status]);
    expect(rows).toEqual([
      ["deploy-child", "deploy", "failing"],
      ["publish", "notify › deploy", "failing"],
      ["smoke", "deploy-child › test", "failing"],
      ["e2e", "deploy-child › test", "pending"],
      ["job 1", "test", "passing"],
      ["job 2", "test", "passing"],
      ["notify", "deploy", "passing"],
    ]);
    const check = (name: string) => read?.checks.find((c) => c.name === name);
    // The trigger job has no log; the child pipeline ran in the merge request's own project.
    expect(check("deploy-child")).toMatchObject({
      logAvailable: false,
      url: "https://gitlab.com/group/app/-/pipelines/901",
    });
    expect(check("smoke")?.logAvailable).toBe(true);
    expect(check("e2e")).toMatchObject({ logAvailable: true, logPartial: true });
    expect(read?.logs.get(check("smoke")?.id ?? "")).toEqual({
      kind: "gitlab",
      host: "gitlab.com",
      projectId: "42",
      jobId: "31",
      partial: false,
    });
    // Another project's pipeline, named by its path, encoded: shown, but no log.
    expect(check("publish")?.logAvailable).toBe(false);
    expect(api.calls).toContain(JOBS("other%2Fdocs", 77));
    // Ids differ from a job of the same name and stage in the merge request's own pipeline.
    expect(new Set(read?.checks.map((c) => c.id)).size).toBe(read?.checks.length);
  });

  it("falls back to the older bridges route, and remembers which one the host answers", async () => {
    const routes = new Map<string, string>();
    const table = {
      [JOBS("42", 900)]: jobs(1, 1),
      [TRIGGERS("42", 900, "bridges")]: [child],
      [JOBS("42", 901)]: [{ id: 31, name: "smoke", stage: "test", status: "success" }],
    };
    const first = fakeApi(table, { routes });
    expect((await readPipelineChecks(first, TOP, "42"))?.checks).toHaveLength(3);
    expect(first.calls).toContain(TRIGGERS("42", 900));
    expect(routes.get("gitlab.com")).toBe("bridges");
    const second = fakeApi(table, { routes });
    await readPipelineChecks(second, TOP, "42");
    expect(second.calls).not.toContain(TRIGGERS("42", 900));
  });

  it("follows two levels down, never round in a circle, and never to another host", async () => {
    const trigger = (id: number, pipeline: number, host = "gitlab.com") => ({
      id,
      name: `level ${pipeline}`,
      stage: "deploy",
      status: "success",
      downstream_pipeline: {
        id: pipeline,
        status: "success",
        web_url: `https://${host}/group/app/-/pipelines/${pipeline}`,
      },
    });
    const api = fakeApi({
      [JOBS("42", 900)]: [],
      [TRIGGERS("42", 900)]: [trigger(1, 901), trigger(2, 900), trigger(3, 950, "evil.example")],
      [JOBS("42", 901)]: [],
      [TRIGGERS("42", 901)]: [trigger(4, 902)],
      [JOBS("42", 902)]: [],
      [TRIGGERS("42", 902)]: [trigger(5, 903)],
      [JOBS("42", 903)]: [],
    });
    const read = await readPipelineChecks(api, TOP, "42");
    expect(read?.checks.map((check) => check.name).sort()).toEqual([
      "level 900",
      "level 901",
      "level 902",
      "level 903",
      "level 950",
    ]);
    // 900 is not read again; 903 is listed as a trigger job, not read; nothing of evil.example.
    expect(api.calls.filter((call) => call === JOBS("42", 900))).toHaveLength(1);
    expect(api.calls).not.toContain(JOBS("42", 903));
    expect(api.calls.some((call) => call.includes("950"))).toBe(false);
    expect(read?.checks.find((c) => c.name === "level 903")?.workflow).toBe(
      "level 901 › level 902 › deploy",
    );
  });

  it("never makes more than its share of calls", async () => {
    // Every pipeline triggers ten more: the bounds, not the pipeline, decide when it stops.
    const api = fakeApi({});
    api.call = async (endpoint) => {
      api.calls.push(endpoint);
      const pipeline = Number(/pipelines\/(\d+)/.exec(endpoint)?.[1] ?? 0);
      if (endpoint.includes("/jobs?")) return answer(JSON.stringify(jobs(100, pipeline * 1000)));
      return answer(
        JSON.stringify(
          Array.from({ length: 10 }, (_, i) => ({
            id: pipeline * 10 + i,
            name: `t${i}`,
            stage: "s",
            status: "success",
            downstream_pipeline: {
              id: pipeline * 10 + i,
              status: "success",
              web_url: `https://gitlab.com/group/app/-/pipelines/${pipeline * 10 + i}`,
            },
          })),
        ),
      );
    };
    await readPipelineChecks(api, TOP, "42");
    expect(api.calls.length).toBeLessThanOrEqual(MAX_CALLS);
  });

  it("keeps hostile answers out: bad ids, odd paths and other hosts' pages", async () => {
    const api = fakeApi({
      [JOBS("42", 900)]: [],
      [TRIGGERS("42", 900)]: [
        { id: 1, name: "a", stage: "s", status: "success", downstream_pipeline: { id: "9; rm" } },
        {
          id: 2,
          name: "b",
          stage: "s",
          status: "success",
          downstream_pipeline: { id: 5, web_url: "https://gitlab.com/-/pipelines/5" },
        },
        {
          id: 3,
          name: "c‮",
          stage: "s",
          status: "success",
          downstream_pipeline: { id: 6, web_url: "http://gitlab.com/group/app/-/pipelines/6" },
        },
      ],
    });
    const read = await readPipelineChecks(api, TOP, "42");
    expect(read?.checks.map((check) => check.name).sort()).toEqual(["a", "b", "c"]);
    // None was followed: no jobs call beyond the merge request's pipeline.
    expect(api.calls.filter((call) => call.includes("/jobs?"))).toEqual([JOBS("42", 900)]);
    expect(projectPathOf("https://gitlab.com/group/sub/app/-/pipelines/1", "gitlab.com")).toBe(
      "group/sub/app",
    );
    expect(projectPathOf("https://gitlab.com/group//app/-/pipelines/1", "gitlab.com")).toBeNull();
    expect(projectPathOf("https://other.example/group/app/-/pipelines/1", "gitlab.com")).toBeNull();
  });
});

describe("approvals as the review decision", () => {
  const json = (value: Record<string, unknown>) => JSON.stringify(value);

  it("reads GitLab's approvals the way GitHub's decision reads", () => {
    // Rules ask for approvals.
    const ee = { approvals_required: 2, approvals_left: 1, approved: false, approved_by: [{}] };
    expect(approvalsDecision(json(ee), "not_approved")).toBe("review-required");
    expect(approvalsDecision(json({ ...ee, approvals_left: 0, approved: true }), "mergeable")).toBe(
      "approved",
    );
    // No rules: approved once someone has (the Free edition's `approved`), else nothing.
    expect(approvalsDecision(json({ approved: true, approved_by: [{}] }), "mergeable")).toBe(
      "approved",
    );
    expect(approvalsDecision(json({ approved: true, approved_by: [] }), "mergeable")).toBeNull();
    expect(approvalsDecision(json({ approved: false, approved_by: [] }), "not_approved")).toBe(
      "review-required",
    );
    // A reviewer asked for changes: that comes first.
    expect(approvalsDecision(json(ee), "requested_changes")).toBe("changes-requested");
    // Unreadable approvals: only what the merge status says.
    expect(approvalsDecision("not json", "not_approved")).toBe("review-required");
    expect(approvalsDecision(null, "mergeable")).toBeNull();
    expect(approvalsDecision(json({ approvals_left: "many" }), null)).toBeNull();
  });

  it("asks for the reviewers and approvals by numeric ids only, and not when changes are requested", async () => {
    const api = fakeApi({
      "projects/42/merge_requests/7/approvals": { approved: true, approved_by: [{ id: 1 }] },
    });
    // No reviewers answer (a 404): the decision is made without them.
    expect(await readReviewDecision(api, "42", 7, "mergeable")).toBe("approved");
    expect(api.calls).toEqual([
      "projects/42/merge_requests/7/reviewers",
      "projects/42/merge_requests/7/approvals",
    ]);
    expect(await readReviewDecision(api, "42", 7, "requested_changes")).toBe("changes-requested");
    expect(await readReviewDecision(api, "group%2Fapp", 7, "not_approved")).toBe("review-required");
    expect(api.calls).toHaveLength(2);
  });

  it("reads changes requested from any reviewer, whatever blocker the merge status names (review)", async () => {
    const approvals = { approved: true, approvals_required: 1, approvals_left: 0 };
    const reviewers = [
      { user: { username: "ana" }, state: "approved" },
      { user: { username: "bo" }, state: "requested_changes" },
    ];
    // A draft, a running pipeline or open threads: `detailed_merge_status` names that instead.
    for (const blocker of ["draft_status", "ci_still_running", "discussions_not_resolved"]) {
      const api = fakeApi({
        "projects/42/merge_requests/7/reviewers": reviewers,
        "projects/42/merge_requests/7/approvals": approvals,
      });
      expect(await readReviewDecision(api, "42", 7, blocker), blocker).toBe("changes-requested");
    }
    // Nobody asked for changes: the approvals decide.
    const fine = fakeApi({
      "projects/42/merge_requests/7/reviewers": [{ state: "approved" }, { state: "unreviewed" }],
      "projects/42/merge_requests/7/approvals": approvals,
    });
    expect(await readReviewDecision(fine, "42", 7, "ci_still_running")).toBe("approved");
    // The reviewers cannot be read (a failure, or nonsense): as without them.
    const broken = fakeApi({
      "projects/42/merge_requests/7/reviewers": "not json",
      "projects/42/merge_requests/7/approvals": approvals,
    });
    expect(await readReviewDecision(broken, "42", 7, "ci_still_running")).toBe("approved");
    expect(reviewerAskedForChanges(JSON.stringify({ state: "requested_changes" }))).toBe(false);
  });
});

describe("one budget for the pipeline and the review (review)", () => {
  it("keeps every call of a lookup, the review's included, within the calls and the minute", async () => {
    let now = 0;
    const api = fakeApi({}, { now: () => now });
    const timeouts: number[] = [];
    api.call = async (endpoint, timeoutMs) => {
      api.calls.push(endpoint);
      timeouts.push(timeoutMs);
      expect(timeoutMs).toBeLessThanOrEqual(60_000 - now);
      now += 1500;
      if (endpoint.endsWith("/reviewers")) return answer("[]");
      if (endpoint.endsWith("/approvals")) return answer(JSON.stringify({ approved: false }));
      // Every pipeline has a thousand jobs: the pipeline alone would use every call.
      return answer(JSON.stringify(jobs(100, 1)));
    };
    const budget = new GlabBudget(() => now);
    await readPipelineChecks(api, TOP, "42", budget);
    const decision = await readReviewDecision(api, "42", 7, "not_approved", budget);
    expect(decision).toBe("review-required");
    expect(api.calls.length).toBeLessThanOrEqual(MAX_CALLS);
    // The review's two calls were made, within the same bound.
    expect(api.calls.slice(-2)).toEqual([
      "projects/42/merge_requests/7/reviewers",
      "projects/42/merge_requests/7/approvals",
    ]);
    expect(budget.calls).toBe(api.calls.length);
    expect(Math.max(...timeouts)).toBeLessThanOrEqual(60_000);
  });

  it("leaves the review nothing past the minute", async () => {
    let now = 0;
    const api = fakeApi({}, { now: () => now });
    const timeouts: number[] = [];
    api.call = async (endpoint, timeoutMs) => {
      api.calls.push(endpoint);
      timeouts.push(timeoutMs);
      now += 25_000;
      return answer(JSON.stringify(jobs(100, 1)));
    };
    const budget = new GlabBudget(() => now);
    await readPipelineChecks(api, TOP, "42", budget);
    // The pipeline stopped with ten seconds left: the reviewers' call gets them, limited to
    // them, and the approvals' call, past the minute, is not made.
    await readReviewDecision(api, "42", 7, "not_approved", budget);
    expect(api.calls).toHaveLength(3);
    expect(api.calls.at(-1)).toBe("projects/42/merge_requests/7/reviewers");
    expect(timeouts).toEqual([50_000, 25_000, 10_000]);
  });
});

describe("the trigger jobs' route (review)", () => {
  const trigger = { id: 70, name: "deploy", stage: "deploy", status: "success" };
  const failing = (stderr: string) => answer("", 1, { stderr });

  it("keeps bridges only after trigger_jobs answered 404, never after a passing failure", async () => {
    const routes = new Map<string, string>();
    const api = fakeApi({ [JOBS("42", 900)]: [] }, { routes });
    const call = api.call;
    let lookup = 1;
    api.call = async (endpoint, timeoutMs) => {
      if (endpoint === TRIGGERS("42", 900)) {
        api.calls.push(endpoint);
        return lookup === 1
          ? failing("glab: 502 Bad Gateway (HTTP 502)")
          : answer(JSON.stringify([trigger]));
      }
      if (endpoint === TRIGGERS("42", 900, "bridges")) {
        api.calls.push(endpoint);
        return answer(JSON.stringify([trigger]));
      }
      return call(endpoint, timeoutMs);
    };
    expect((await readPipelineChecks(api, TOP, "42"))?.checks).toHaveLength(1);
    // A 502 says nothing about the route: bridges answered this time, and is not kept.
    expect(routes.has("gitlab.com")).toBe(false);
    lookup = 2;
    api.calls.length = 0;
    expect((await readPipelineChecks(api, TOP, "42"))?.checks).toHaveLength(1);
    expect(api.calls).toContain(TRIGGERS("42", 900));
    expect(api.calls).not.toContain(TRIGGERS("42", 900, "bridges"));
  });

  it("tries trigger_jobs again when the kept bridges route fails, and keeps it once it answers", async () => {
    const routes = new Map<string, string>([["gitlab.com", "bridges"]]);
    const api = fakeApi(
      {
        [JOBS("42", 900)]: [],
        [TRIGGERS("42", 900)]: [trigger],
      },
      { routes },
    );
    const call = api.call;
    api.call = async (endpoint, timeoutMs) => {
      if (endpoint === TRIGGERS("42", 900, "bridges")) {
        api.calls.push(endpoint);
        return failing("glab: 410 Gone (HTTP 410)");
      }
      return call(endpoint, timeoutMs);
    };
    expect((await readPipelineChecks(api, TOP, "42"))?.checks).toHaveLength(1);
    expect(api.calls).toEqual([
      JOBS("42", 900),
      TRIGGERS("42", 900, "bridges"),
      TRIGGERS("42", 900),
    ]);
    expect(routes.has("gitlab.com")).toBe(false);
  });
});
