/**
 * Phase 6, milestone 18, in the mock engine: jobs that start on an event: Biscuit's three, the card a
 * dawg raises for each kind, and what the person does to one. The protocol's schemas hold for all of
 * it (the harness checks every answer and event).
 */
import { ErrorCodes, type PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ALONE_IDS } from "./dawg-team.ts";
import { type Harness, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

describe("jobs that start on an event, in the mock engine", () => {
  it("Biscuit has one of each kind, with no next time", async () => {
    h = harness({ dawgs: "alone" });
    const peer = await h.connect();
    const dawgId = ALONE_IDS.biscuit;
    const { jobs } = await peer.request("dawg.jobs", { dawgId });
    expect(jobs.map((job) => [job.trigger?.event.kind, job.cron, job.nextAt])).toEqual([
      ["folder", "", 0],
      ["command", "", 0],
      ["pull-request", "", 0],
    ]);
    expect(jobs[0]?.lastRun?.run.cause).toBe("trigger");
    const { dawgs } = await peer.request("dawg.list", {});
    expect(dawgs.find((dawg) => dawg.id === dawgId)?.nextJobAt).toBeUndefined();
    const jobId = jobs[0]?.id as string;
    const refused = await peer.failure("dawg.job.update", { dawgId, jobId, cron: "0 9 * * *" });
    expect(refused).toMatchObject({ code: ErrorCodes.InvalidParams, data: { field: "cron" } });
    const { run } = await peer.request("dawg.job.run", { dawgId, jobId });
    expect(run.run.cause).toBe("trigger");
    expect(peer.problems).toEqual([]);
  });

  it.each([
    ["When something changes in my notes, tell me.", "folder"],
    ["When a build fails, tell me.", "command"],
    ["When the checks on pull request 12 change, tell me.", "pull-request"],
  ])("%s asks for one that starts on it", async (text, kind) => {
    h = harness({ dawgs: "alone", speed: Number.POSITIVE_INFINITY });
    const peer = await h.connect();
    const dawgId = ALONE_IDS.moose;
    const chat = await peer.request("dawg.openChat", { dawgId, chat: { kind: "main" } });
    const sessionId = chat.session.id;
    await peer.request("session.prompt", {
      sessionId,
      prompt: { content: [{ type: "text", text }], mentions: [] },
    });
    await h.advance(10_000);
    const { events } = await peer.request("session.replay", { sessionId, afterSeq: 0 });
    const asked = events.findLast((e) => e.event === "permission.requested");
    if (asked === undefined) throw new Error("no card");
    const { request } = asked.payload as unknown as { request: PermissionRequest };
    expect(request.dawgJob).toMatchObject({ cron: "", firstAt: 0, trigger: { kind } });
    expect(request.title).toBe(`Moose wants to run this ${request.dawgJob?.schedule}`);
    await peer.request("permission.respond", {
      sessionId,
      requestId: request.requestId,
      response: { behavior: "allow", scope: "once" },
    });
    const { jobs } = await peer.request("dawg.jobs", { dawgId });
    expect(jobs.at(-1)?.trigger).toEqual({
      event: request.dawgJob?.trigger,
      watching: true,
      why: null,
      held: null,
      lastFiredAt: null,
    });
    expect(peer.problems).toEqual([]);
  });
});
