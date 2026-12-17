/**
 * Phase 6, milestone 15, over the protocol: a dawg asks for a job in a chat, a name the engine
 * refuses is refused at its field and the card stays, the person's yes makes it, and the person's
 * own client lists it, pauses it, changes its schedule, runs it now and deletes it. The roster's
 * watchers hear `dawg.jobsChanged`, the dawg's next time, and the job's run by its name.
 */
import { text, toolCall } from "@dawg/mock-model";
import {
  type DawgRunInfo,
  ErrorCodes,
  type PermissionRequest,
  type RosterEvent,
  type RpcError,
} from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ask, type Setup, setup } from "../host/__fixtures__/setup.ts";

let s: Setup;
beforeEach(async () => {
  s = await setup({
    engine: {
      dawgRuns: { lookMs: 20, tickMs: 20 },
      // The chat's turn would hold the run back for half a minute: here it goes side by side.
      backgroundWork: { behaviour: () => "share" },
    },
  });
});
afterEach(() => s.close());

const REX = { name: "Rex", role: "Researcher", description: "Finds and reads sources." };
const PROMPT = "Check the dependencies for new versions.";

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("It was not refused");
    },
    ({ code, data }: RpcError) => ({ code, data }),
  );

async function until<T>(look: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const ends = Date.now() + 10_000;
  for (;;) {
    const found = await look();
    if (found !== undefined) return found;
    if (Date.now() > ends) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("jobs over the protocol", () => {
  it("are asked for on a card, made by the person's yes, and managed from their client", async () => {
    s.engine.runner.start();
    const c = await s.connect();
    const roster: RosterEvent[] = [];
    c.client.onEvent((event) => roster.push(event as RosterEvent));
    const { dawg } = await c.client.request("dawg.create", REX);
    await c.client.request("dawg.watch", {});
    const { session } = await c.client.request("dawg.openChat", { dawgId: dawg.id });
    s.mock.addReplies(
      toolCall("CronCreate", { cron: "0 9 * * 1", prompt: PROMPT, durable: true, name: "Deps" }),
      text("It is in my Jobs."),
    );
    await c.client.request("session.prompt", {
      sessionId: session.id,
      prompt: ask("Every Monday, check the dependencies."),
    });
    const { payload } = await c.waitFor((e) => e.event === "permission.requested");
    const { request } = payload as { request: PermissionRequest };
    expect(request.title).toBe("Rex wants to run this every Monday at 09:00");
    expect(request.dawgJob).toMatchObject({ name: "Deps", prompt: PROMPT, cron: "0 9 * * 1" });

    // A name the engine refuses is refused at its field, and the card stays for another answer.
    const refused = await refusal(
      c.client.request("permission.respond", {
        sessionId: session.id,
        requestId: request.requestId,
        response: { behavior: "allow", scope: "once", updatedInput: { name: "  " } },
      }),
    );
    expect(refused).toMatchObject({ code: ErrorCodes.InvalidParams, data: { field: "name" } });
    const { jobs: none } = await c.client.request("dawg.jobs", { dawgId: dawg.id });
    expect(none).toEqual([]);
    await c.client.request("permission.respond", {
      sessionId: session.id,
      requestId: request.requestId,
      response: { behavior: "allow", scope: "once", updatedInput: { name: "Weekly check" } },
    });
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === session.id);

    // It is listed, and the roster's watchers heard of it, and of its next time.
    const { jobs, problem } = await c.client.request("dawg.jobs", { dawgId: dawg.id });
    expect(problem).toBeNull();
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    if (job === undefined) throw new Error("No job");
    expect(job).toMatchObject({
      name: "Weekly check",
      cron: "0 9 * * 1",
      schedule: "every Monday at 09:00",
      prompt: PROMPT,
      paused: false,
      mode: "default",
      madeIn: { sessionId: session.id },
      lastRun: null,
      caughtUp: null,
    });
    await until(() =>
      roster.find((e) => e.event === "dawg.jobsChanged" && e.payload.dawgId === dawg.id),
    );
    const updated = await until(() =>
      roster.find((e) => e.event === "dawg.updated" && e.payload.dawg?.nextJobAt === job.nextAt),
    );
    expect(updated).toBeDefined();

    // Paused: no next time on the roster; a new schedule; resumed.
    const paused = await c.client.request("dawg.job.update", {
      dawgId: dawg.id,
      jobId: job.id,
      paused: true,
    });
    expect(paused.job.paused).toBe(true);
    await until(() =>
      roster.find(
        (e) =>
          e.event === "dawg.updated" &&
          e.payload.dawg?.id === dawg.id &&
          e.payload.dawg.nextJobAt === undefined,
      ),
    );
    const moved = await c.client.request("dawg.job.update", {
      dawgId: dawg.id,
      jobId: job.id,
      cron: "30 8 * * *",
      paused: false,
    });
    expect(moved.job).toMatchObject({
      paused: false,
      cron: "30 8 * * *",
      schedule: "every day at 08:30",
      prompt: PROMPT,
    });
    expect(
      await refusal(
        c.client.request("dawg.job.update", { dawgId: dawg.id, jobId: job.id, cron: "noon" }),
      ),
    ).toMatchObject({ code: ErrorCodes.InvalidParams, data: { field: "cron" } });

    // Run now: a run of the job, under its name, that reports.
    s.mock.addReplies(text("Nothing to update."));
    const { run } = await c.client.request("dawg.job.run", { dawgId: dawg.id, jobId: job.id });
    expect(run.run).toEqual({
      cause: "job",
      from: null,
      job: { id: job.id, name: "Weekly check", schedule: "every day at 08:30" },
    });
    const ended = await until(() =>
      roster
        .flatMap((e) => (e.event === "dawg.run.updated" ? [e.payload.run as DawgRunInfo] : []))
        .find((r) => r.runId === run.runId && r.status === "ended"),
    );
    expect(ended.report).toMatchObject({ outcome: "finished", answer: "Nothing to update." });
    const { jobs: after } = await c.client.request("dawg.jobs", { dawgId: dawg.id });
    expect(after[0]?.lastRun).toMatchObject({ runId: run.runId, status: "ended" });

    // Deleted.
    expect(
      (await c.client.request("dawg.job.remove", { dawgId: dawg.id, jobId: job.id })).removed,
    ).toBe(true);
    expect((await c.client.request("dawg.jobs", { dawgId: dawg.id })).jobs).toEqual([]);
    expect(
      await refusal(c.client.request("dawg.job.run", { dawgId: dawg.id, jobId: job.id })),
    ).toMatchObject({ code: ErrorCodes.InvalidParams });
  });
});
