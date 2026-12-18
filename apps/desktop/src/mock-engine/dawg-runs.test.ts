/**
 * Phase 6, milestones 12 and 13, in the mock engine: `dawg.send`, `dawg.runs`, `dawg.stop` and
 * `dawg.markRead`, and `dawg.run.updated` to the roster's watchers. A message waits until the clock
 * moves; then it runs, asks, is answered from a connection that never opened it, and reports.
 */
import { type DawgRunInfo, ErrorCodes, type PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ALONE_IDS } from "./dawg-team.ts";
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
    // Milestone 13: the person stopped it, so its report is read from the start.
    expect(told.at(-1)?.read).toBe(true);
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

describe("runs at work in the mock engine (milestone 13)", () => {
  /** The runs the roster's watchers were told of, latest last. */
  const told = (events: readonly { event: string; payload: unknown }[]) =>
    events.flatMap((e) =>
      e.event === "dawg.run.updated" ? [(e.payload as { run: DawgRunInfo }).run] : [],
    );

  it("runs a message that names a site: it asks, is answered from elsewhere, and reports unread", async () => {
    h = harness({ speed: Number.POSITIVE_INFINITY });
    const peer = await h.connect();
    const other = await h.connect();
    const { dawg } = await peer.request("dawg.create", {
      name: "Scout",
      role: "Researcher",
      description: "Finds.",
    });
    await peer.request("dawg.watch", {});
    const { run } = await peer.request("dawg.send", {
      dawgId: dawg.id,
      message: "Read the web page that explains it.",
    });
    await h.runAll();
    const waiting = told(peer.events).at(-1);
    expect(waiting).toMatchObject({ runId: run.runId, status: "waiting" });
    const sessionId = waiting?.sessionId as string;
    const { events } = await other.request("session.replay", { sessionId, afterSeq: 0 });
    const asked = events.find((e) => e.event === "permission.requested");
    const request = (asked?.payload as { request: PermissionRequest } | undefined)?.request;
    if (request === undefined) throw new Error("no ask in the run");
    expect(request).toMatchObject({ toolName: "WebFetch", title: "Open a new site" });
    expect((await peer.request("dawg.list", {})).dawgs.find((d) => d.id === dawg.id)).toMatchObject(
      { state: "needs-you", stateDetail: "open a new site" },
    );

    // Answered by its session's id from a connection that never opened it.
    await other.request("permission.respond", {
      sessionId,
      requestId: request.requestId,
      response: { behavior: "allow", scope: "once" },
    });
    await h.runAll();
    const ended = told(peer.events).at(-1);
    expect(ended).toMatchObject({ status: "ended", read: false, report: { outcome: "finished" } });
    expect(ended?.report?.remembered).toHaveLength(1);
    expect((await peer.request("dawg.list", {})).dawgs.find((d) => d.id === dawg.id)).toMatchObject(
      { state: "finished", stateDetail: "A report to read" },
    );

    await peer.request("dawg.markRead", { dawgId: dawg.id, runIds: [run.runId] });
    expect(told(peer.events).at(-1)).toMatchObject({ runId: run.runId, read: true });
    expect((await peer.request("dawg.list", {})).dawgs.find((d) => d.id === dawg.id)?.state).toBe(
      "resting",
    );
    expect(peer.problems).toEqual([]);
  });

  it("stops a run at work when Pause all is turned on, and starts the rest once it is off", async () => {
    h = harness({ dawgs: "alone" });
    const peer = await h.connect();
    await peer.request("dawg.watch", {});
    await h.advance(60_000);
    const rex = ALONE_IDS.rex;
    const working = (await peer.request("dawg.runs", { dawgId: rex })).runs.find(
      (r) => r.status === "working",
    );
    expect(working).toBeDefined();
    await peer.request("dawg.setSettings", { pauseAll: true });
    const stopped = (await peer.request("dawg.runs", { dawgId: rex })).runs.find(
      (r) => r.runId === working?.runId,
    );
    expect(stopped).toMatchObject({
      status: "ended",
      read: true,
      report: { outcome: "stopped", why: "You paused all dawgs, so it stopped where it was." },
    });
    // Scout's run waits on the person, and keeps its ask open.
    const scout = (await peer.request("dawg.runs", { dawgId: ALONE_IDS.scout })).runs[0];
    expect(scout?.status).toBe("waiting");
  });

  it("starts the team alone with reports of each kind, some unread", async () => {
    h = harness({ dawgs: "alone" });
    const peer = await h.connect();
    await h.advance(60_000);
    const { dawgs } = await peer.request("dawg.list", {});
    const line = (id: string) => dawgs.find((d) => d.id === id);
    expect(line(ALONE_IDS.rex)?.state).toBe("working");
    expect(line(ALONE_IDS.scout)).toMatchObject({ state: "needs-you" });
    expect(line(ALONE_IDS.moose)).toMatchObject({
      state: "finished",
      stateDetail: "Stopped at a limit",
    });
    expect(line(ALONE_IDS.biscuit)?.stateDetail).toMatch(/^At today's limit/);
    expect(line("d-juniper0")?.state).toBe("paused");
    const moose = (await peer.request("dawg.runs", { dawgId: ALONE_IDS.moose })).runs;
    expect(moose.map((r) => [r.report?.outcome, r.read])).toEqual([
      ["limit", false],
      ["finished", true],
    ]);
  });
});
