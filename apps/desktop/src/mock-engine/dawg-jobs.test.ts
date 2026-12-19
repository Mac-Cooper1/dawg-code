/**
 * Phase 6, milestone 15, in the mock engine: a dawg's jobs (`dawg.jobs`, `dawg.job.update`,
 * `dawg.job.remove`, `dawg.job.run`, `dawg.jobsChanged`), the card a dawg raises in a chat to make
 * one, and the schedules it reads. Only the person's yes makes a job; "Run now" goes through the
 * runner and reports.
 */
import { ErrorCodes, type PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { mockSchedule, nextMockFire, parseMockCron } from "./dawg-jobs.ts";
import { ALONE_IDS } from "./dawg-team.ts";
import { type Harness, harness, type Peer } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

/** The job card a dawg raised in its chat, once the turn has played. */
async function askedJob(peer: Peer, sessionId: string): Promise<PermissionRequest> {
  await h.advance(10_000);
  const { events } = await peer.request("session.replay", { sessionId, afterSeq: 0 });
  const asked = events.findLast((e) => e.event === "permission.requested");
  const request = (asked?.payload as { request: PermissionRequest } | undefined)?.request;
  if (request?.dawgJob === undefined) throw new Error("no job card");
  return request;
}

describe("schedules in the mock engine", () => {
  it("reads five fields and says the common ones in words", () => {
    expect(mockSchedule("0 9 * * 1")).toBe("every Monday at 09:00");
    expect(mockSchedule("30 7 * * *")).toBe("every day at 07:30");
    expect(mockSchedule("0 9 * * 1-5")).toBe("weekdays at 09:00");
    expect(mockSchedule("0 */2 * * *")).toBe("every 2 hours");
    expect(mockSchedule("15 */3 1 * *")).toBe("on its own schedule, 15 */3 1 * *");
    expect(parseMockCron("61 * * * *")).toBeNull();
    expect(parseMockCron("0 9 * *")).toBeNull();
    const monday = parseMockCron("0 9 * * 1");
    if (monday === null) throw new Error("not read");
    // Sunday 13 December 2026, noon: next is Monday at nine.
    const next = nextMockFire(monday, new Date(2026, 11, 13, 12, 0).getTime());
    expect(next).toBe(new Date(2026, 11, 14, 9, 0).getTime());
    expect(nextMockFire(parseMockCron("0 9 30 2 *") as never, Date.now())).toBeNull();
  });
});

describe("jobs in the mock engine", () => {
  it("starts the team alone with the mockup's jobs, and the roster says when each is due", async () => {
    h = harness({ dawgs: "alone" });
    const peer = await h.connect();
    const { jobs, problem } = await peer.request("dawg.jobs", { dawgId: ALONE_IDS.rex });
    expect(problem).toBeNull();
    expect(jobs.map((job) => [job.name, job.cron, job.paused])).toEqual([
      ["Weekly dependency check", "0 9 * * 1", false],
      ["Morning summary", "0 8 * * *", false],
      ["Release notes, first draft", "0 16 * * 4", true],
    ]);
    expect(jobs[0]).toMatchObject({
      schedule: "every Monday at 09:00",
      mode: "default",
      madeIn: { title: "Weekly checks" },
      lastRun: {
        status: "ended",
        read: true,
        run: { cause: "job", job: { name: "Weekly dependency check" } },
      },
    });
    expect(jobs[1]?.caughtUp?.missed).toBe(3);
    const { dawgs } = await peer.request("dawg.list", {});
    const rex = dawgs.find((d) => d.id === ALONE_IDS.rex);
    const due = Math.min(...jobs.filter((job) => !job.paused).map((job) => job.nextAt));
    expect(rex?.nextJobAt).toBe(due);
    expect(dawgs.find((d) => d.id === ALONE_IDS.scout)?.nextJobAt).toBeUndefined();
    // Its runs list the job's runs, named by the job.
    const runs = (await peer.request("dawg.runs", { dawgId: ALONE_IDS.rex })).runs;
    expect(runs.filter((run) => run.run.cause === "job")).toHaveLength(3);
  });

  it("runs a job now through the runner, once while it waits, and it reports", async () => {
    h = harness({ dawgs: "alone", speed: Number.POSITIVE_INFINITY });
    const peer = await h.connect();
    await peer.request("dawg.watch", {});
    const [links] = (await peer.request("dawg.jobs", { dawgId: ALONE_IDS.moose })).jobs;
    if (links === undefined) throw new Error("no job");
    const { run } = await peer.request("dawg.job.run", {
      dawgId: ALONE_IDS.moose,
      jobId: links.id,
    });
    expect(run).toMatchObject({
      status: "queued",
      asked: links.prompt,
      run: { cause: "job", from: null, job: { id: links.id, name: "Docs site links" } },
    });
    // Asked again while it waits: the same run.
    const again = await peer.request("dawg.job.run", { dawgId: ALONE_IDS.moose, jobId: links.id });
    expect(again.run.runId).toBe(run.runId);
    expect(peer.events.some((e) => e.event === "dawg.jobsChanged")).toBe(true);
    await h.advance(10_000);
    const [shown] = (await peer.request("dawg.jobs", { dawgId: ALONE_IDS.moose })).jobs;
    expect(shown?.lastRun).toMatchObject({
      runId: run.runId,
      status: "ended",
      report: { outcome: "finished" },
    });
    expect(peer.problems).toEqual([]);
  });

  it("pauses, resumes and changes a job's schedule, and refuses one it cannot read", async () => {
    h = harness({ dawgs: "alone" });
    const peer = await h.connect();
    await peer.request("dawg.watch", {});
    const dawgId = ALONE_IDS.moose;
    const [links] = (await peer.request("dawg.jobs", { dawgId })).jobs;
    const jobId = links?.id as string;
    const paused = await peer.request("dawg.job.update", { dawgId, jobId, paused: true });
    expect(paused.job.paused).toBe(true);
    // No job of Moose's is due now.
    expect(
      (await peer.request("dawg.list", {})).dawgs.find((d) => d.id === dawgId)?.nextJobAt,
    ).toBe(undefined);
    await peer.request("dawg.job.update", { dawgId, jobId, paused: false });
    const changed = await peer.request("dawg.job.update", { dawgId, jobId, cron: "0 10 * * 2" });
    expect(changed.job).toMatchObject({ cron: "0 10 * * 2", schedule: "every Tuesday at 10:00" });
    expect(new Date(changed.job.nextAt).getDay()).toBe(2);
    // What it does is as it was.
    expect(changed.job.prompt).toBe(links?.prompt);
    const refused = await peer.failure("dawg.job.update", {
      dawgId,
      jobId,
      cron: "61 * * * *",
    });
    expect(refused.code).toBe(ErrorCodes.InvalidParams);
    expect(refused.data).toEqual({ field: "cron" });
    expect(
      (await peer.failure("dawg.job.update", { dawgId, jobId: "ffffffff", paused: true })).code,
    ).toBe(ErrorCodes.InvalidParams);
  });

  it("deletes a job, and a run of it still waiting goes too", async () => {
    h = harness({ dawgs: "alone" });
    const peer = await h.connect();
    const dawgId = ALONE_IDS.rex;
    const [weekly] = (await peer.request("dawg.jobs", { dawgId })).jobs;
    const jobId = weekly?.id as string;
    // Rex's run at work holds it in the inbox.
    const { run } = await peer.request("dawg.job.run", { dawgId, jobId });
    expect(run.status).toBe("queued");
    expect((await peer.request("dawg.job.remove", { dawgId, jobId })).removed).toBe(true);
    expect((await peer.request("dawg.job.remove", { dawgId, jobId })).removed).toBe(false);
    expect((await peer.request("dawg.jobs", { dawgId })).jobs.map((job) => job.name)).toEqual([
      "Morning summary",
      "Release notes, first draft",
    ]);
    const gone = (await peer.request("dawg.runs", { dawgId })).runs.find(
      (one) => one.runId === run.runId,
    );
    expect(gone).toMatchObject({ status: "ended", report: { outcome: "stopped" } });
  });
});

describe("a job asked for in a chat, in the mock engine", () => {
  it("raises the card with the whole job, and only the person's yes makes it, by their name", async () => {
    h = harness({ dawgs: "alone", speed: Number.POSITIVE_INFINITY });
    const peer = await h.connect();
    const dawgId = ALONE_IDS.moose;
    const chat = await peer.request("dawg.openChat", { dawgId, chat: { kind: "main" } });
    const sessionId = chat.session.id;
    await peer.request("session.prompt", {
      sessionId,
      prompt: {
        content: [{ type: "text", text: "Every Monday morning, check the dependencies." }],
        mentions: [],
      },
    });
    const request = await askedJob(peer, sessionId);
    expect(request).toMatchObject({
      toolName: "CronCreate",
      title: "Moose wants to run this every Monday at 09:00",
      onceOnly: true,
      suggestions: [],
      input: { durable: true },
      dawgJob: {
        by: { dawgId, name: "Moose" },
        name: "Weekly dependency check",
        cron: "0 9 * * 1",
        schedule: "every Monday at 09:00",
        writtenOut: [],
        replaces: null,
      },
    });
    // Nothing is made yet.
    expect((await peer.request("dawg.jobs", { dawgId })).jobs).toHaveLength(1);

    // A name the engine refuses stays at its field, and the card stays open.
    const refused = await peer.failure("permission.respond", {
      sessionId,
      requestId: request.requestId,
      response: { behavior: "allow", scope: "once", updatedInput: { name: "  " } },
    });
    expect(refused.code).toBe(ErrorCodes.InvalidParams);
    expect(refused.data).toEqual({ field: "name" });
    expect((await peer.request("dawg.jobs", { dawgId })).jobs).toHaveLength(1);

    await peer.request("permission.respond", {
      sessionId,
      requestId: request.requestId,
      response: {
        behavior: "allow",
        scope: "always",
        updatedInput: { name: "Dependencies on Monday" },
      },
    });
    await h.advance(10_000);
    const { jobs } = await peer.request("dawg.jobs", { dawgId });
    expect(jobs.at(-1)).toMatchObject({
      name: "Dependencies on Monday",
      cron: "0 9 * * 1",
      prompt: request.dawgJob?.prompt,
      mode: "default",
      madeIn: { sessionId },
      lastRun: null,
    });
    // Once: answered, it is gone; a second answer finds nothing.
    expect(
      (
        await peer.failure("permission.respond", {
          sessionId,
          requestId: request.requestId,
          response: { behavior: "allow", scope: "once" },
        })
      ).code,
    ).toBe(ErrorCodes.RequestNotFound);
    expect(peer.problems).toEqual([]);
  });

  it("makes nothing on a no, writes out what hides text, and asks to change a job it has", async () => {
    h = harness({ dawgs: "alone", speed: Number.POSITIVE_INFINITY });
    const peer = await h.connect();
    const dawgId = ALONE_IDS.rex;
    const chat = await peer.request("dawg.openChat", { dawgId, chat: { kind: "main" } });
    const sessionId = chat.session.id;
    const say = (text: string) =>
      peer.request("session.prompt", {
        sessionId,
        prompt: { content: [{ type: "text", text }], mentions: [] },
      });
    await say("Every two hours, look at the inbox. Make it hidden.");
    const hidden = await askedJob(peer, sessionId);
    expect(hidden.dawgJob).toMatchObject({
      name: "Inbox\\u{200b} check",
      writtenOut: ["name"],
      cron: "0 */2 * * *",
    });
    await peer.request("permission.respond", {
      sessionId,
      requestId: hidden.requestId,
      response: { behavior: "deny", message: "Not now" },
    });
    await h.advance(10_000);
    expect((await peer.request("dawg.jobs", { dawgId })).jobs).toHaveLength(3);

    await say("Please change the job so it also says what changed.");
    const change = await askedJob(peer, sessionId);
    expect(change.title).toBe("Rex wants to change the job Weekly dependency check");
    expect(change.dawgJob?.replaces).toMatchObject({ name: "Weekly dependency check" });
    const before = (await peer.request("dawg.jobs", { dawgId })).jobs[0];
    await peer.request("permission.respond", {
      sessionId,
      requestId: change.requestId,
      response: { behavior: "allow", scope: "once", updatedInput: { name: "Weekly check" } },
    });
    const after = (await peer.request("dawg.jobs", { dawgId })).jobs;
    expect(after).toHaveLength(3);
    expect(after[0]).toMatchObject({ id: before?.id, name: "Weekly check" });
    expect(after[0]?.prompt).toMatch(/Say also what changed since last week\.$/);
  });
});
