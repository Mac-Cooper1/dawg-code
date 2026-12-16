/**
 * Phase 6, milestone 12, in the mock engine: `dawg.send`, `dawg.runs` and `dawg.stop`, and
 * `dawg.run.updated` to the roster's watchers. With no runner, a message waits until it is stopped.
 */
import { ErrorCodes } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

describe("runs in the mock engine", () => {
  it("leaves a message, lists it, stops it, and tells the roster's watchers", async () => {
    h = harness();
    const peer = await h.connect();
    const { dawg } = await peer.request("dawg.create", {
      name: "Rex",
      role: "Researcher",
      description: "Finds.",
    });
    await peer.request("dawg.watch", {});
    const { run } = await peer.request("dawg.send", { dawgId: dawg.id, message: " Check it. " });
    expect(run).toMatchObject({ status: "queued", asked: "Check it.", run: { cause: "send" } });
    expect((await peer.request("dawg.runs", { dawgId: dawg.id })).runs).toEqual([run]);
    expect((await peer.request("dawg.stop", { dawgId: dawg.id, runId: run.runId })).stopped).toBe(
      true,
    );
    expect((await peer.request("dawg.stop", { dawgId: dawg.id, runId: run.runId })).stopped).toBe(
      false,
    );
    const [ended] = (await peer.request("dawg.runs", { dawgId: dawg.id })).runs;
    expect(ended).toMatchObject({ status: "ended", report: { outcome: "stopped" } });
    const told = peer.events.flatMap((e) =>
      e.event === "dawg.run.updated" ? [e.payload.run] : [],
    );
    expect(told.map((r) => r.status)).toEqual(["queued", "ended"]);
    expect(peer.problems).toEqual([]);
  });

  it("refuses a message to no dawg, or an empty one", async () => {
    h = harness();
    const peer = await h.connect();
    expect(
      (await peer.failure("dawg.send", { dawgId: "d-00000000", message: "Hi." })).code,
    ).not.toBe(0);
    const { dawg } = await peer.request("dawg.create", {
      name: "Rex",
      role: "Researcher",
      description: "Finds.",
    });
    expect((await peer.failure("dawg.send", { dawgId: dawg.id, message: "  " })).code).toBe(
      ErrorCodes.InvalidParams,
    );
  });

  it("keeps a dawg's own limits, the defaults and Pause all", async () => {
    h = harness();
    const peer = await h.connect();
    const { dawg } = await peer.request("dawg.create", {
      name: "Rex",
      role: "Researcher",
      description: "Finds.",
    });
    await peer.request("dawg.update", { dawgId: dawg.id, budgets: { runsPerDay: 3 } });
    expect((await peer.request("dawg.get", { dawgId: dawg.id })).budgets).toEqual({
      runsPerDay: 3,
    });
    const { settings } = await peer.request("dawg.setSettings", { pauseAll: true });
    expect(settings.pauseAll).toBe(true);
  });
});
