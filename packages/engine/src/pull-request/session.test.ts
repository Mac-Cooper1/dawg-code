// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the status line script writes ${pr:-none} literally, for the shell
/**
 * A session's pull request on a whole engine: the protocol's methods and event through the host,
 * watching that ends with the connection, and the status line's `pr` and `workspace.repo`. gh and
 * git are a fake runner here (./pull-request.test.ts runs real processes).
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ErrorCodes, type PullRequestStatus, RpcError, type StatusLine } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Setup, setup } from "../host/__fixtures__/setup.ts";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import { isStreamingEvent } from "../runtime/event-log.ts";
import type { ProcessRun, ProcessRunner } from "./run.ts";
import type { PullRequestOptions } from "./tracker.ts";

const ANSWER = {
  number: 12,
  title: "Fix the split view",
  url: "https://github.com/me/tally/pull/12",
  state: "OPEN",
  isDraft: false,
  reviewDecision: "APPROVED",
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
    },
  ],
};

function done(over: Partial<ProcessRun>): ProcessRun {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    stdoutBytes: 0,
    timedOut: false,
    overflow: false,
    aborted: false,
    startError: null,
    ...over,
  };
}

function fakeOptions(): PullRequestOptions & { calls: string[][] } {
  const calls: string[][] = [];
  const run: ProcessRunner = async (file, args) => {
    calls.push([path.basename(file), ...args]);
    if (file.endsWith("git")) {
      return done({
        stdout: args[0] === "symbolic-ref" ? "fix-split\n" : "git@github.com:me/tally.git\n",
      });
    }
    if (args[0] === "run") return done({ stdout: "test\tRun tests\t2026-12-01T10:00:00Z boom\n" });
    return done({ stdout: JSON.stringify(ANSWER) });
  };
  return { run, find: async (name) => `/fake/${name}`, env: () => ({ HOME: "/nowhere" }), calls };
}

async function rpcError(promise: Promise<unknown>): Promise<RpcError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RpcError) return error;
    throw error;
  }
  throw new Error("expected the request to fail");
}

let s: Setup | null = null;
let h: Harness | null = null;
afterEach(async () => {
  await s?.close();
  await h?.close();
  s = null;
  h = null;
});

describe("pull requests through the host", () => {
  it("looks up only while watched, answers each method, and stops with the connection", async () => {
    const fake = fakeOptions();
    s = await setup({ engine: { pullRequests: fake } });
    const c = await s.connect();
    const snap = await c.client.request("session.create", { cwd: s.project });
    const sessionId = snap.session.id;
    expect(snap.pullRequest).toMatchObject({ pullRequest: null, checkedAt: null, checking: false });
    expect(fake.calls).toEqual([]);

    await c.client.request("pullRequest.watch", { sessionId, watching: true });
    const event = await c.waitFor(
      (e) =>
        e.event === "pullRequest.updated" &&
        (e.payload.status as PullRequestStatus).pullRequest !== null,
    );
    const status = (event.payload as { status: PullRequestStatus }).status;
    expect(status).toMatchObject({
      branch: "fix-split",
      repo: { host: "github.com", owner: "me", name: "tally" },
      problem: null,
      checking: false,
    });
    const failing = status.pullRequest?.checks[0];
    expect(failing).toMatchObject({ name: "test", logAvailable: true });
    expect(c.problems).toEqual([]);
    expect(isStreamingEvent("pullRequest.updated")).toBe(true);

    const asked = await c.client.request("pullRequest.status", { sessionId });
    expect(asked.status).toEqual(status);
    const refreshed = await c.client.request("pullRequest.status", { sessionId, refresh: true });
    expect(refreshed.status.checkedAt).not.toBeNull();
    expect(s.engine.get(sessionId)?.snapshot().pullRequest?.pullRequest?.number).toBe(12);

    const { log } = await c.client.request("pullRequest.failedLog", {
      sessionId,
      checkId: failing?.id ?? "",
    });
    expect(log).toMatchObject({ checkName: "test", number: 12, text: "== Run tests ==\nboom" });
    const unknown = await rpcError(
      c.client.request("pullRequest.failedLog", { sessionId, checkId: "job:999" }),
    );
    expect(unknown.code).toBe(ErrorCodes.InvalidParams);

    const tracker = s.engine.get(sessionId)?.pullRequest;
    expect(tracker?.watched).toBe(true);
    c.client.close();
    await c.host.done;
    expect(tracker?.watched).toBe(false);
  });

  it("has no lookups on an engine that turns them off", async () => {
    s = await setup({ engine: { pullRequests: false } });
    const c = await s.connect();
    const snap = await c.client.request("session.create", { cwd: s.project });
    expect(snap).not.toHaveProperty("pullRequest");
    const refused = await rpcError(
      c.client.request("pullRequest.watch", { sessionId: snap.session.id, watching: true }),
    );
    expect(refused.code).toBe(ErrorCodes.InvalidState);
  });
});

describe("the status line's pr and workspace.repo", () => {
  it("reads the repository before anyone watches, and the pull request once looked up", async () => {
    const fake = fakeOptions();
    h = await startHarness({ engine: { pullRequests: fake } });
    const script = path.join(h.home, ".dawg", "line.sh");
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(
      script,
      [
        "#!/bin/sh",
        "read input",
        `repo=$(echo "$input" | sed -n 's/.*"repo":{[^}]*"name":"\\([^"]*\\)".*/\\1/p')`,
        `pr=$(echo "$input" | sed -n 's/.*"pr":{"number":\\([0-9]*\\).*/\\1/p')`,
        'printf "repo %s pr %s\\n" "$repo" "${pr:-none}"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({ statusLine: { type: "command", command: script } }),
    );
    const session = await h.engine.createSession({ cwd: h.project });
    const shows = (text: string) => (e: { event: string; payload: Record<string, unknown> }) =>
      e.event === "statusLine.updated" &&
      e.payload.sessionId === session.id &&
      (e.payload.statusLine as StatusLine | null)?.lines[0] === text;
    await h.waitFor(shows("repo tally pr none"), 10_000);
    // Only git so far: nobody watches, so gh is not asked.
    expect(fake.calls.every(([program]) => program === "git")).toBe(true);

    session.pullRequest?.watch("window", true);
    await h.waitFor(shows("repo tally pr 12"), 10_000);
    expect(h.problems).toEqual([]);
  });
});
