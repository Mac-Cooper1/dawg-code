/**
 * Phase 6, milestone 18, over the protocol: a dawg asks for a job that starts on an event, the card
 * carries it whole, a yes is refused while there is no room for it and the card stays, and the
 * person's own client lists it with their jobs by time, pauses it, runs it now and deletes it. The
 * roster's watchers hear when one is watched otherwise than before. The folder is watched by the
 * system's own watcher here.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import {
  type DawgJob,
  ErrorCodes,
  type PermissionRequest,
  type RosterEvent,
  type RpcError,
} from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ask, type Setup, setup } from "../host/__fixtures__/setup.ts";
import { TRIGGERS } from "./words.ts";

let s: Setup;
beforeEach(async () => {
  s = await setup({
    engine: {
      dawgRuns: { lookMs: 20, tickMs: 20 },
      backgroundWork: { behaviour: () => "share" },
    },
  });
});
afterEach(() => s.close());

const REX = { name: "Rex", role: "Researcher", description: "Finds and reads sources." };
const PROMPT = "Say what is new.";

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("It was not refused");
    },
    ({ code, message, data }: RpcError) => ({ code, message, data }),
  );

async function until<T>(look: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const ends = Date.now() + 25_000;
  for (;;) {
    const found = await look();
    if (found !== undefined) return found;
    if (Date.now() > ends) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("triggers over the protocol", () => {
  it("are asked for on a card, and managed from the person's client with their jobs", async () => {
    s.engine.runner.start();
    const c = await s.connect();
    const roster: RosterEvent[] = [];
    c.client.onEvent((event) => roster.push(event as RosterEvent));
    const { dawg } = await c.client.request("dawg.create", REX);
    const dawgId = dawg.id;
    await c.client.request("dawg.watch", {});
    const { session } = await c.client.request("dawg.openChat", { dawgId });
    const home = s.engine.dawgs.store.folder(dawgId);
    await mkdir(path.join(home, "home", "inbox"), { recursive: true });
    const one = async (): Promise<DawgJob | undefined> =>
      (await c.client.request("dawg.jobs", { dawgId })).jobs.find(
        (job) => job.trigger !== undefined,
      );

    s.mock.addReplies(
      toolCall("CronCreate", { folder: "inbox", prompt: PROMPT, name: "Inbox" }),
      text("It is in my Jobs."),
    );
    await c.client.request("session.prompt", {
      sessionId: session.id,
      prompt: ask("When something lands in your inbox folder, tell me."),
    });
    const { payload } = await c.waitFor((e) => e.event === "permission.requested");
    const { request } = payload as { request: PermissionRequest };
    expect(request.title).toBe(
      "Rex wants to run this when something changes in inbox, in its own folder",
    );
    expect(request.dawgJob?.trigger).toEqual({
      kind: "folder",
      path: path.join(home, "home", "inbox"),
      own: true,
    });

    // Ten others took the room meanwhile: a yes is refused in words, and the card stays.
    const { triggers } = s.engine.runner;
    const made: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const extra = await triggers.make(dawgId, {
        name: `Other ${i}`,
        event: { kind: "folder", own: true, path: "" },
        prompt: "x",
        mode: "default",
        sessionId: session.id,
        replaces: null,
      });
      made.push(extra.id);
    }
    const yes = {
      sessionId: session.id,
      requestId: request.requestId,
      response: { behavior: "allow", scope: "once" } as const,
    };
    expect(await refusal(c.client.request("permission.respond", yes))).toMatchObject({
      code: ErrorCodes.InvalidState,
      message: TRIGGERS.tooManyFolders("Rex", 10),
    });
    for (const jobId of made) await c.client.request("dawg.job.remove", { dawgId, jobId });
    expect(await one()).toBeUndefined();
    await c.client.request("permission.respond", yes);
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === session.id);

    const job = await until(async () => {
      const found = await one();
      return found?.trigger?.watching === true ? found : undefined;
    });
    expect(job).toMatchObject({
      name: "Inbox",
      cron: "",
      nextAt: 0,
      paused: false,
      madeIn: { sessionId: session.id },
      trigger: { event: request.dawgJob?.trigger, why: null, held: null, lastFiredAt: null },
    });
    // It has no next time, so the roster says none.
    const { dawgs } = await c.client.request("dawg.list", {});
    expect(dawgs[0]).not.toHaveProperty("nextJobAt");
    expect(roster.some((e) => e.event === "dawg.jobsChanged")).toBe(true);

    // A file lands there, seen by the system's own watcher.
    await new Promise((resolve) => setTimeout(resolve, 300));
    s.mock.addReplies(text("A letter came."));
    await writeFile(path.join(home, "home", "inbox", "letter.md"), "hello\n");
    const ran = await until(async () => {
      const found = await one();
      // Ended is said a moment before its report is written.
      return found?.lastRun?.report != null ? found : undefined;
    });
    expect(ran.lastRun?.run).toMatchObject({ cause: "trigger", job: { name: "Inbox" } });
    expect(ran.lastRun?.report?.answer).toBe("A letter came.");
    expect(ran.trigger?.lastFiredAt).toBeGreaterThan(0);

    // A schedule is refused; paused it watches nothing, and Run now still starts it.
    const jobId = job.id;
    expect(
      await refusal(c.client.request("dawg.job.update", { dawgId, jobId, cron: "0 9 * * *" })),
    ).toMatchObject({ code: ErrorCodes.InvalidParams, data: { field: "cron" } });
    const heard = roster.length;
    const paused = await c.client.request("dawg.job.update", { dawgId, jobId, paused: true });
    expect(paused.job).toMatchObject({ paused: true, trigger: { watching: false, why: null } });
    await until(() =>
      roster.slice(heard).some((e) => e.event === "dawg.jobsChanged") ? true : undefined,
    );
    s.mock.addReplies(text("Nothing new."));
    const { run } = await c.client.request("dawg.job.run", { dawgId, jobId });
    expect(run.run.cause).toBe("trigger");
    await until(async () => {
      const last = (await one())?.lastRun;
      return last?.runId === run.runId && last.report !== null ? true : undefined;
    });
    expect((await c.client.request("dawg.job.remove", { dawgId, jobId })).removed).toBe(true);
    expect((await c.client.request("dawg.jobs", { dawgId })).jobs).toEqual([]);
  }, 60_000);
});
