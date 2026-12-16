/**
 * Phase 6, milestone 12, over the protocol: `dawg.send`, `dawg.runs`, `dawg.stop`, and
 * `dawg.run.updated` to the roster's watchers. A run's ask is answered by its session's id from a
 * connection that never opened it; the limits on runs are set per dawg and as the defaults.
 */
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import {
  type DawgRunInfo,
  ErrorCodes,
  type PermissionRequest,
  type RosterEvent,
  type RpcError,
} from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Setup, setup } from "../host/__fixtures__/setup.ts";

let s: Setup;
beforeEach(async () => {
  s = await setup({ engine: { dawgRuns: { lookMs: 20, tickMs: 20 } } });
});
afterEach(() => s.close());

const REX = { name: "Rex", role: "Researcher", description: "Finds and reads sources." };

async function until<T>(look: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const ends = Date.now() + 10_000;
  for (;;) {
    const found = await look();
    if (found !== undefined) return found;
    if (Date.now() > ends) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("runs over the protocol", () => {
  it("are sent, watched, answered from any connection, listed and reported", async () => {
    s.engine.runner.start();
    const watcher = await s.connect();
    const runs: DawgRunInfo[] = [];
    watcher.client.onEvent((event) => {
      const roster = event as RosterEvent;
      if (roster.event === "dawg.run.updated") runs.push(roster.payload.run);
    });
    const { dawg } = await watcher.client.request("dawg.create", REX);
    await watcher.client.request("dawg.watch", {});
    s.mock.addReplies(
      toolCall("Write", { file_path: path.join(s.project, "out.md"), content: "x\n" }),
      text("Went on."),
    );
    const { run } = await watcher.client.request("dawg.send", {
      dawgId: dawg.id,
      message: "Write out.md in the project.",
    });
    expect(run).toMatchObject({ status: "queued", run: { cause: "send", from: null } });
    const waiting = await until(() => runs.find((r) => r.status === "waiting"));
    const sessionId = waiting.sessionId as string;

    // Its ask is in its own transcript, which replays though no connection opened it.
    const { events } = await watcher.client.request("session.replay", { sessionId, afterSeq: 0 });
    const asked = events.find((e) => e.event === "permission.requested");
    if (asked === undefined) throw new Error("The run's ask was not in its transcript.");
    const { request } = asked.payload as unknown as { request: PermissionRequest };

    // A connection that never opened the run answers it by the run's session id.
    const other = await s.connect();
    await other.client.request("permission.respond", {
      sessionId,
      requestId: request.requestId,
      response: { behavior: "allow", scope: "once" },
    });
    const ended = await until(() => runs.find((r) => r.status === "ended"));
    expect(ended.report).toMatchObject({ outcome: "finished", answer: "Went on." });
    expect(runs.map((r) => r.status)).toEqual(["queued", "working", "waiting", "working", "ended"]);

    const { runs: listed } = await other.client.request("dawg.runs", { dawgId: dawg.id });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ runId: run.runId, status: "ended" });
    expect(
      (await other.client.request("dawg.stop", { dawgId: dawg.id, runId: run.runId })).stopped,
    ).toBe(false);
    // An ask of a session open nowhere, and no run's, is still refused as before.
    const refused = await other.client
      .request("permission.respond", {
        sessionId: "nobody",
        requestId: "r1",
        response: { behavior: "allow", scope: "once" },
      })
      .then(
        () => null,
        (error: RpcError) => error.code,
      );
    expect(refused).not.toBeNull();
  });

  it("refuses a message to no dawg, or one too long", async () => {
    const c = await s.connect();
    const code = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (error: RpcError) => error.code,
      );
    expect(await code(c.client.request("dawg.send", { dawgId: "d-00000000", message: "Hi" }))).toBe(
      ErrorCodes.InvalidParams,
    );
    const { dawg } = await c.client.request("dawg.create", REX);
    expect(
      await code(c.client.request("dawg.send", { dawgId: dawg.id, message: "x".repeat(20_001) })),
    ).toBe(ErrorCodes.InvalidParams);
  });

  it("keeps a dawg's own limits and the defaults, and Pause all", async () => {
    const c = await s.connect();
    const { dawg } = await c.client.request("dawg.create", REX);
    await c.client.request("dawg.update", {
      dawgId: dawg.id,
      budgets: { minutesPerRun: 10, runsPerDay: 5 },
    });
    expect((await c.client.request("dawg.get", { dawgId: dawg.id })).budgets).toEqual({
      minutesPerRun: 10,
      runsPerDay: 5,
    });
    await c.client.request("dawg.update", { dawgId: dawg.id, budgets: { runsPerDay: null } });
    expect((await c.client.request("dawg.get", { dawgId: dawg.id })).budgets).toEqual({
      minutesPerRun: 10,
    });
    const { settings } = await c.client.request("dawg.setSettings", {
      pauseAll: true,
      budgets: { minutesPerDay: 60 },
    });
    expect(settings).toMatchObject({ pauseAll: true, budgets: { minutesPerDay: 60 } });
    expect((await c.client.request("dawg.settings", {})).settings.pauseAll).toBe(true);
  });
});
