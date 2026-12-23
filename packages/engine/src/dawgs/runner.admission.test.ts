/**
 * Phase 6, milestone 12: what starts when. One run per dawg; across dawgs as many as the model's
 * background room, a run waiting on the person holding none of it; a paused dawg, or "Pause all",
 * starts nothing; the person stops a run at work or one still in the inbox.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { laneFor } from "./__fixtures__/handoffs.ts";
import { askIn, reportOf, runBecomes, startRuns } from "./__fixtures__/runs.ts";
import { type HomeMeasure, measureHome } from "./budgets.ts";
import { REPORTS, RUNS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const endless: ScriptReply = { text: "Working", fault: { type: "stall", afterEvents: 1 } };
/** Two whole looks at the inboxes, the second begun after anything sent before the call. */
const looks = async () => {
  await h.engine.runner.look();
  await h.engine.runner.look();
};

async function two() {
  const rex = await h.make({ name: "Rex" });
  const scout = await h.make({ name: "Scout", role: "Scout", description: "Finds things." });
  return { rex, scout };
}

async function stateOf(id: string) {
  const { dawgs } = await h.engine.dawgs.list();
  return dawgs.find((dawg) => dawg.id === id);
}

describe("one dawg", () => {
  it("runs one message at a time, in order; the person stops one at work or still waiting", async () => {
    h = await startRuns();
    const rex = await h.make();
    // The first run waits on the person: it is at work, and holds its dawg.
    h.mock.addReplies(
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
      text("The second."),
    );
    const first = await h.engine.runner.send(rex, "First.");
    const second = await h.engine.runner.send(rex, "Second.");
    const third = await h.engine.runner.send(rex, "Third.");
    await runBecomes(h.engine, rex, first.runId, (run) => run.status === "waiting");
    // Whole looks go by, and the others wait their turn.
    await looks();
    const listed = await h.engine.runner.runs(rex);
    expect(listed.map((run) => [run.runId, run.status])).toEqual([
      [third.runId, "queued"],
      [second.runId, "queued"],
      [first.runId, "waiting"],
    ]);

    // Taken out of the inbox before it starts: it ends stopped, and never runs.
    expect(await h.engine.runner.stop(rex, third.runId)).toBe(true);
    const gone = await reportOf(h, rex, third.runId);
    expect(gone).toMatchObject({ sessionId: null, startedAt: null });
    expect(gone.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedBeforeStart });

    // Stopped at work: its turn ends, and the next one starts.
    expect(await h.engine.runner.stop(rex, first.runId)).toBe(true);
    expect((await reportOf(h, rex, first.runId)).report).toMatchObject({
      outcome: "stopped",
      why: RUNS.stoppedByPerson,
    });
    expect((await reportOf(h, rex, second.runId)).report.answer).toBe("The second.");
    expect(await h.engine.runner.stop(rex, second.runId)).toBe(false);
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toHaveLength(2);
  });

  it("starts nothing while it is paused, and its messages wait", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { paused: true });
    h.mock.addReplies(text("Back to work."));
    const sent = await h.engine.runner.send(rex, "When you can.");
    await looks();
    expect((await h.engine.runner.runs(rex))[0]?.status).toBe("queued");
    expect(h.mock.chatRequests).toHaveLength(0);
    await h.engine.dawgs.store.update(rex, { paused: false });
    expect((await reportOf(h, rex, sent.runId)).report.answer).toBe("Back to work.");
  });

  it("starts nothing for any dawg under Pause all, and says so on the roster", async () => {
    h = await startRuns();
    const { rex, scout } = await two();
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    laneFor(h, "rex", "rex", text("Rex is back."));
    laneFor(h, "scout", "scout", text("Scout is back."));
    const forRex = await h.engine.runner.send(rex, "When you can.");
    const forScout = await h.engine.runner.send(scout, "You too.");
    await vi.waitFor(async () =>
      expect(await stateOf(rex)).toMatchObject({ state: "paused", stateDetail: RUNS.allPaused }),
    );
    await looks();
    expect(h.mock.chatRequests).toHaveLength(0);
    await h.engine.dawgs.store.setSettings({ pauseAll: false });
    expect((await reportOf(h, rex, forRex.runId)).report.answer).toBe("Rex is back.");
    expect((await reportOf(h, scout, forScout.runId)).report.answer).toBe("Scout is back.");
    // Milestone 13: resting, with its report to read.
    await vi.waitFor(async () =>
      expect(await stateOf(rex)).toMatchObject({ state: "finished", stateDetail: REPORTS.toRead }),
    );
  });
});

describe("what holds runs back (review)", () => {
  it("starts nothing while the Dawgs settings cannot be used, and says why", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies(text("Ran once the settings were mended."));
    // One limit that is not what dawg-code writes: no default limit is taken as none.
    await writeFile(
      path.join(h.storeRoot, "dawgs", "settings.json"),
      JSON.stringify({ v: 1, order: [], budgets: { runsPerDay: "many" } }),
    );
    const sent = await h.engine.runner.send(rex, "When you can.");
    await vi.waitFor(async () =>
      expect((await stateOf(rex))?.stateDetail).toContain(
        `mend ${path.join(h.storeRoot, "dawgs", "settings.json")}`,
      ),
    );
    expect((await stateOf(rex))?.stateDetail).toContain("Removing those two fields");
    expect((await stateOf(rex))?.state).toBe("needs-you");
    expect(h.mock.chatRequests).toHaveLength(0);
    // A file that is no JSON at all holds them back too.
    await writeFile(path.join(h.storeRoot, "dawgs", "settings.json"), "{");
    await h.engine.runner.look();
    expect(h.mock.chatRequests).toHaveLength(0);
    await writeFile(
      path.join(h.storeRoot, "dawgs", "settings.json"),
      JSON.stringify({ v: 1, order: [], budgets: {} }),
    );
    expect((await reportOf(h, rex, sent.runId)).report.answer).toBe(
      "Ran once the settings were mended.",
    );
  });

  it("walks a home before a run holding no room on the model (second look)", async () => {
    let finish = (_measured: HomeMeasure) => {};
    const slow = new Promise<HomeMeasure>((resolve) => {
      finish = resolve;
    });
    let rexHome = "";
    h = await startRuns({
      slots: 1,
      measure: (home, limits) => (home === rexHome ? slow : measureHome(home, limits)),
    });
    const { rex, scout } = await two();
    rexHome = h.of(rex, "home");
    laneFor(h, "rex", "rex", text("Rex's answer."));
    laneFor(h, "scout", "scout", text("Scout's answer."));
    const forRex = await h.engine.runner.send(rex, "First, and slow to measure.");
    const forScout = await h.engine.runner.send(scout, "Second.");
    // Rex's home is still being walked: Scout's run has the one room meanwhile.
    expect((await reportOf(h, scout, forScout.runId)).report.answer).toBe("Scout's answer.");
    expect((await h.engine.runner.runs(rex))[0]?.status).toBe("queued");
    finish({ bytes: 0, files: new Map(), complete: true });
    expect((await reportOf(h, rex, forRex.runId)).report.answer).toBe("Rex's answer.");
  });

  it("walks no home while there is no room for its run (last check)", async () => {
    let walks = 0;
    let rexHome = "";
    h = await startRuns({
      slots: 1,
      // A walk serves its run however slow the machine is: the one walk counted is the one before
      // the run, never a second for a result gone stale on the way.
      walkFreshMs: 60_000,
      measure: (home, limits) => {
        if (home === rexHome) walks += 1;
        return measureHome(home, limits);
      },
    });
    const { rex, scout } = await two();
    rexHome = h.of(rex, "home");
    laneFor(h, "scout", "scout", endless);
    laneFor(h, "rex", "rex", text("Rex's answer."));
    const long = await h.engine.runner.send(scout, "Long work.");
    await runBecomes(h.engine, scout, long.runId, (run) => run.status === "working");
    const forRex = await h.engine.runner.send(rex, "Small job.");
    await vi.waitFor(async () =>
      expect(await stateOf(rex)).toMatchObject({ state: "waiting-for-model" }),
    );
    for (let i = 0; i < 5; i += 1) await looks();
    expect(walks).toBe(0);
    await h.engine.runner.stop(scout, long.runId);
    // Once there is room: one walk, and the run it let start.
    await runBecomes(h.engine, rex, forRex.runId, (run) => run.status !== "queued");
    expect(walks).toBe(1);
    expect((await reportOf(h, rex, forRex.runId)).report.answer).toBe("Rex's answer.");
  });

  it("keeps a walk of a home until a run starts, and walks again only once it is stale (last check)", async () => {
    let walks = 0;
    let rexHome = "";
    h = await startRuns({
      walkFreshMs: 60_000,
      measure: (home, limits) => {
        if (home === rexHome) walks += 1;
        return measureHome(home, limits);
      },
    });
    const rex = await h.make();
    rexHome = h.of(rex, "home");
    await h.engine.dawgs.store.update(rex, { budgets: { homeBytes: 1000 } });
    await mkdir(rexHome, { recursive: true });
    await writeFile(path.join(rexHome, "big.bin"), Buffer.alloc(64 * 1024, 1));
    await h.engine.runner.send(rex, "Tidy up.");
    await vi.waitFor(async () =>
      expect((await stateOf(rex))?.stateDetail).toContain("no room in its home"),
    );
    // Looked at again many times over (`recheckMs` is 50 ms), and walked no more while the walk is
    // fresh: nothing to wait for, so the looks go on for a while.
    const until = Date.now() + 500;
    while (Date.now() < until) await looks();
    expect(walks).toBe(1);
  });

  it("walks a home too big to measure again only after waits that grow, saying why throughout (second look)", async () => {
    const walks: number[] = [];
    let rexHome = "";
    h = await startRuns({
      walkWaitMs: 60_000,
      measure: async (home, limits) => {
        if (home !== rexHome) return measureHome(home, limits);
        walks.push(Date.now());
        return { bytes: 0, files: new Map(), complete: false };
      },
    });
    const rex = await h.make();
    rexHome = h.of(rex, "home");
    await h.engine.runner.send(rex, "Tidy up.");
    await vi.waitFor(async () =>
      expect((await stateOf(rex))?.stateDetail).toContain("more than Dawg Code measures"),
    );
    const said = (await stateOf(rex))?.stateDetail;
    for (let i = 0; i < 5; i += 1) {
      await looks();
      expect((await stateOf(rex))?.stateDetail).toBe(said);
    }
    expect(walks).toHaveLength(1);
  });

  it("waits longer each time a home is too big to measure (second look)", async () => {
    const walks: number[] = [];
    let rexHome = "";
    h = await startRuns({
      walkWaitMs: 100,
      // A busy machine may look at a walk late: one gone stale would be walked again with no wait.
      walkFreshMs: 60_000,
      measure: async (home, limits) => {
        if (home !== rexHome) return measureHome(home, limits);
        walks.push(Date.now());
        return { bytes: 0, files: new Map(), complete: false };
      },
    });
    const rex = await h.make();
    rexHome = h.of(rex, "home");
    await h.engine.runner.send(rex, "Tidy up.");
    await vi.waitFor(() => expect(walks.length).toBeGreaterThanOrEqual(3), { timeout: 10_000 });
    const [first = 0, second = 0, third = 0] = walks;
    // The waits are 100 and 200 ms by the system's clock, which a CI machine sets right by a few
    // milliseconds now and then.
    const slack = 50;
    expect(second - first).toBeGreaterThanOrEqual(100 - slack);
    expect(third - second).toBeGreaterThanOrEqual(200 - slack);
  });

  it("says when another Dawg Code holds a dawg's inbox, and how to free it", async () => {
    h = await startRuns();
    const rex = await h.make();
    const inbox = h.of(rex, "inbox");
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    // A holder this Mac cannot see into: as after the Mac was renamed.
    const holder = {
      pid: 4242,
      hostname: "another-mac",
      since: new Date().toISOString(),
      token: "t",
    };
    await writeFile(path.join(inbox, "run.lock"), `${JSON.stringify(holder)}\n`);
    await h.engine.runner.send(rex, "When you can.");
    await vi.waitFor(async () =>
      expect((await stateOf(rex))?.stateDetail).toContain(
        "Its messages are run by another Dawg Code (process 4242 on another-mac)",
      ),
    );
    expect((await stateOf(rex))?.stateDetail).toContain(path.join(inbox, "run.lock"));
    expect(h.mock.chatRequests).toHaveLength(0);
  });

  it("lists in the report what its home defines that waits for approval", async () => {
    h = await startRuns();
    const rex = await h.make();
    const skill = h.of(rex, "home", ".dawg", "skills", "build");
    await mkdir(skill, { recursive: true });
    await writeFile(
      path.join(skill, "SKILL.md"),
      "---\nname: build\ndescription: Builds\n---\nRun this:\n\n!`echo built`\n",
    );
    h.mock.addReplies(toolCall("Skill", { skill: "build" }), text("Could not build."));
    const sent = await h.engine.runner.send(rex, "Build it.");
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report.outcome).toBe("needs-you");
    expect(line.report.notRun).toEqual([
      expect.stringContaining(`Code in ${path.join(skill, "SKILL.md")} was not run`),
    ]);
  });
});

describe("across dawgs", () => {
  it("runs as many at once as there is room on the model, the others waiting for it", async () => {
    h = await startRuns({ slots: 1 });
    const { rex, scout } = await two();
    laneFor(h, "rex", "rex", endless);
    laneFor(h, "scout", "scout", text("Scout's answer."));
    const forRex = await h.engine.runner.send(rex, "Long work.");
    await runBecomes(h.engine, rex, forRex.runId, (run) => run.status === "working");
    const forScout = await h.engine.runner.send(scout, "Short work.");
    await vi.waitFor(async () =>
      expect(await stateOf(scout)).toMatchObject({ state: "waiting-for-model" }),
    );
    expect((await h.engine.runner.runs(scout))[0]?.status).toBe("queued");
    await h.engine.runner.stop(rex, forRex.runId);
    expect((await reportOf(h, scout, forScout.runId)).report.answer).toBe("Scout's answer.");
  });

  it("with room for two, runs two at once", async () => {
    h = await startRuns({ slots: 2 });
    const { rex, scout } = await two();
    laneFor(h, "rex", "rex", endless);
    laneFor(h, "scout", "scout", endless);
    const forRex = await h.engine.runner.send(rex, "Long work.");
    const forScout = await h.engine.runner.send(scout, "Long work too.");
    await runBecomes(h.engine, rex, forRex.runId, (run) => run.status === "working");
    await runBecomes(h.engine, scout, forScout.runId, (run) => run.status === "working");
    await h.engine.runner.stop(rex, forRex.runId);
    await h.engine.runner.stop(scout, forScout.runId);
  });

  it("keeps the room of a run that waits while its subagent works (review)", async () => {
    h = await startRuns({ slots: 1 });
    const { rex, scout } = await two();
    h.mock.addLane("helper", { match: { lastUser: "HELPER-JOB" }, replies: [endless] });
    laneFor(
      h,
      "rex",
      "rex",
      toolCall("Agent", { description: "Heavy", prompt: "HELPER-JOB", run_in_background: true }),
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
      text("Rex is done."),
    );
    laneFor(h, "scout", "scout", text("Scout's answer."));
    const forRex = await h.engine.runner.send(rex, "Work beside.");
    await runBecomes(h.engine, rex, forRex.runId, (run) => run.status === "waiting");
    await vi.waitFor(() =>
      expect(h.mock.chatRequests.filter((r) => r.lane === "helper")).toHaveLength(1),
    );
    const forScout = await h.engine.runner.send(scout, "Short work.");
    // Several looks go by: Scout's message waits for the room Rex's helper holds.
    await vi.waitFor(async () =>
      expect(await stateOf(scout)).toMatchObject({ state: "waiting-for-model" }),
    );
    expect((await h.engine.runner.runs(scout))[0]?.status).toBe("queued");
    await h.engine.runner.stop(rex, forRex.runId);
    expect((await reportOf(h, scout, forScout.runId)).report.answer).toBe("Scout's answer.");
  });

  it("gives the room of a run that waits on the person to another dawg's", async () => {
    h = await startRuns({ slots: 1 });
    const { rex, scout } = await two();
    laneFor(
      h,
      "rex",
      "rex",
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
      text("Rex wrote it."),
    );
    laneFor(h, "scout", "scout", text("Scout's answer."));
    const forRex = await h.engine.runner.send(rex, "Write out.md in the project.");
    const waiting = await runBecomes(
      h.engine,
      rex,
      forRex.runId,
      (run) => run.status === "waiting",
    );
    const forScout = await h.engine.runner.send(scout, "Short work.");
    expect((await reportOf(h, scout, forScout.runId)).report.answer).toBe("Scout's answer.");

    const asked = await askIn(h, waiting.sessionId as string);
    const { requestId } = (asked.payload as unknown as { request: PermissionRequest }).request;
    h.engine.runner
      .session(waiting.sessionId as string)
      ?.respondPermission(requestId, { behavior: "deny", message: "Not today." });
    expect((await reportOf(h, rex, forRex.runId)).report).toMatchObject({
      outcome: "finished",
      unanswered: [],
    });
  });
});
