/**
 * Phase 6, milestone 13: reports in the app, the engine's half. "Pause all" stops a run at work and
 * starts nothing (the approved design's change to milestone 12); a report is unread until the
 * person opens it, and the roster says so while its dawg rests; what the person ended is read
 * from the start; and the marks are the person's alone.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { httpError, type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { DawgRunInfo, RosterEvent } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { reportOf, runBecomes, startRuns, stateOf } from "./__fixtures__/runs.ts";
import { READ_FILE } from "./reads.ts";
import { REPORTS, RUNS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

/** A reply that never ends: the run stays at work until something stops it. */
const endless: ScriptReply = { text: "Working", fault: { type: "stall", afterEvents: 1 } };

/** Every `dawg.run.updated` the roster tells, from now on. */
async function told(): Promise<DawgRunInfo[]> {
  const runs: DawgRunInfo[] = [];
  await h.engine.dawgs.watch((event: RosterEvent) => {
    if (event.event === "dawg.run.updated") runs.push(event.payload.run);
  });
  return runs;
}

describe("Pause all (the approved design, 2026-12-16)", () => {
  it("stops a run at work where it is, and starts nothing until it is turned off", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies(endless, text("The second, after the pause."));
    const first = await h.engine.runner.send(rex, "Work until you are stopped.");
    const second = await h.engine.runner.send(rex, "Then this.");
    await runBecomes(h.engine, rex, first.runId, (run) => run.status === "working");
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1));

    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    const stopped = await reportOf(h, rex, first.runId);
    expect(stopped.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedPausedAll });
    // The person's own act: its report is read from the start.
    await runBecomes(h.engine, rex, first.runId, (r) => r.status === "ended" && r.read === true);

    // Nothing else starts: the next message waits in the inbox, and the model hears nothing.
    await h.engine.runner.look();
    await h.engine.runner.look();
    expect((await h.engine.runner.runs(rex)).find((r) => r.runId === second.runId)?.status).toBe(
      "queued",
    );
    expect(h.mock.chatRequests).toHaveLength(1);
    await vi.waitFor(async () =>
      expect(await stateOf(h, rex)).toMatchObject({ state: "paused", stateDetail: RUNS.allPaused }),
    );

    await h.engine.dawgs.store.setSettings({ pauseAll: false });
    expect((await reportOf(h, rex, second.runId)).report.answer).toBe(
      "The second, after the pause.",
    );
  });

  it("leaves a run that waits on the person waiting: its ask stays open, and an answer goes on", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies(
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
      text("Wrote it once you said yes."),
    );
    const sent = await h.engine.runner.send(rex, "Write out.md.");
    const waiting = await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "waiting");
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    await h.engine.runner.look();
    await h.engine.runner.look();
    const session = h.engine.runner.session(waiting.sessionId as string);
    expect(session?.status).toBe("waiting");
    const [ask] = session?.pending() ?? [];
    expect(ask?.kind).toBe("permission");
    if (ask?.kind !== "permission") return;
    session?.respondPermission(ask.request.requestId, { behavior: "allow", scope: "once" });
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({
      outcome: "finished",
      answer: "Wrote it once you said yes.",
    });
  });
});

describe("reports to read", () => {
  it("are unread until the person opens them, and the roster says so while the dawg rests", async () => {
    h = await startRuns();
    const rex = await h.make();
    const runs = await told();
    h.mock.addReplies(text("Done: three things changed."));
    const sent = await h.engine.runner.send(rex, "Check the dependencies.");
    await reportOf(h, rex, sent.runId);
    const ended = await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "ended");
    expect(ended.read).toBe(false);
    // Told so as it ended, and the roster's line is dawg-code's words, never the report's.
    await vi.waitFor(() =>
      expect(runs.find((r) => r.runId === sent.runId && r.status === "ended")?.read).toBe(false),
    );
    await vi.waitFor(async () =>
      expect(await stateOf(h, rex)).toMatchObject({
        state: "finished",
        stateDetail: REPORTS.toRead,
      }),
    );

    await h.engine.runner.markRead(rex, [sent.runId]);
    expect((await runBecomes(h.engine, rex, sent.runId, () => true)).read).toBe(true);
    expect(runs.at(-1)).toMatchObject({ runId: sent.runId, read: true });
    await vi.waitFor(async () => expect((await stateOf(h, rex))?.state).toBe("resting"));
    const kept = JSON.parse(await readFile(h.of(rex, READ_FILE), "utf8"));
    expect(kept).toEqual({ v: 1, runs: [sent.runId] });
    // Marking again, or a run that is not there, writes nothing and tells nothing.
    const before = runs.length;
    await h.engine.runner.markRead(rex, [sent.runId, "r-000000000000"]);
    expect(runs).toHaveLength(before);
  });

  it("say a run could not finish, or stopped at a limit, by the newest one", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies(httpError(400, "The model fell over."));
    const failed = await h.engine.runner.send(rex, "Try this.");
    expect((await reportOf(h, rex, failed.runId)).report.outcome).toBe("failed");
    await vi.waitFor(async () =>
      expect(await stateOf(h, rex)).toMatchObject({
        state: "failed",
        stateDetail: REPORTS.couldNotFinish,
      }),
    );
    // A paused dawg shows its pause, however many reports wait.
    await h.engine.dawgs.store.update(rex, { paused: true });
    await vi.waitFor(async () => expect((await stateOf(h, rex))?.state).toBe("paused"));
  });

  it("are read from the start when the person stopped the run, before it started or at work", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies(endless);
    const working = await h.engine.runner.send(rex, "Work.");
    const waiting = await h.engine.runner.send(rex, "Later.");
    await runBecomes(h.engine, rex, working.runId, (run) => run.status === "working");
    expect(await h.engine.runner.stop(rex, waiting.runId)).toBe(true);
    expect(await h.engine.runner.stop(rex, working.runId)).toBe(true);
    const listed = await h.engine.runner.runs(rex);
    expect(listed.map(({ runId, read }) => [runId, read])).toEqual([
      [working.runId, true],
      [waiting.runId, true],
    ]);
    await vi.waitFor(async () => expect((await stateOf(h, rex))?.state).toBe("resting"));
  });

  it("keep their marks for the runs that are listed, and a file that is not theirs counts as none", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies(text("One."), text("Two."));
    const one = await h.engine.runner.send(rex, "One.");
    await reportOf(h, rex, one.runId);
    // Something wrote over the marks: nothing is read, and the next mark writes it afresh.
    await writeFile(h.of(rex, READ_FILE), JSON.stringify({ v: 1, runs: ["not a run"] }));
    expect((await runBecomes(h.engine, rex, one.runId, () => true)).read).toBe(false);
    const two = await h.engine.runner.send(rex, "Two.");
    await reportOf(h, rex, two.runId);
    await h.engine.runner.markRead(rex, [one.runId, two.runId]);
    const kept = JSON.parse(await readFile(h.of(rex, READ_FILE), "utf8"));
    expect(kept.runs.sort()).toEqual([one.runId, two.runId].sort());
  });
});

describe("Pause all while a run's session opens (review)", () => {
  it("starts nothing: the session goes, and the message waits until Pause all is off", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies(text("Ran once the person resumed."));
    const chats = h.engine.chats;
    const real = chats.openUnattended.bind(chats);
    let opened!: () => void;
    const gate = new Promise<void>((resolve) => {
      opened = resolve;
    });
    let opening = false;
    chats.openUnattended = async (...args: Parameters<typeof real>) => {
      const session = await real(...args);
      opening = true;
      await gate;
      return session;
    };
    const sent = await h.engine.runner.send(rex, "Do the thing.");
    await vi.waitFor(() => expect(opening).toBe(true));
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    // The runner's looks while it opens find nothing at work to stop.
    await h.engine.runner.look();
    await h.engine.runner.look();
    opened();
    // Let go, it waits in the inbox under Pause all, as the roster says.
    await vi.waitFor(
      async () =>
        expect(await stateOf(h, rex)).toMatchObject({
          state: "paused",
          stateDetail: RUNS.allPaused,
        }),
      { timeout: 10_000 },
    );
    expect((await h.engine.runner.runs(rex)).find((r) => r.runId === sent.runId)?.status).toBe(
      "queued",
    );
    await h.engine.runner.look();
    expect(h.mock.chatRequests).toHaveLength(0);
    // No run's session is left behind for it.
    chats.openUnattended = real;
    await h.engine.dawgs.store.setSettings({ pauseAll: false });
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report.answer).toBe("Ran once the person resumed.");
  });
});

describe("a handoff's run (review)", () => {
  it("is read from the start only when it finished, or was stopped", async () => {
    h = await startRuns();
    const rex = await h.make();
    const account = await h.engine.runner.account(rex, { cause: "handoff", from: null }, "Help.");
    if ("refused" in account) throw new Error(account.refused);
    const runs = await told();
    await account.end({
      sessionId: "s-1",
      outcome: "needs-you",
      why: null,
      answer: "Half of it.",
    });
    await vi.waitFor(() => expect(runs.at(-1)).toMatchObject({ status: "ended", read: false }));
    const done = await h.engine.runner.account(rex, { cause: "handoff", from: null }, "Again.");
    if ("refused" in done) throw new Error(done.refused);
    await done.end({
      sessionId: "s-2",
      outcome: "finished",
      why: null,
      answer: "All of it.",
    });
    await vi.waitFor(() => expect(runs.at(-1)).toMatchObject({ status: "ended", read: true }));
  });
});

describe("what nobody answered (review)", () => {
  it("offers the grant that would let a site's fetch through from now on", async () => {
    h = await startRuns({ waitMs: 300 });
    const rex = await h.make();
    h.mock.addReplies(
      toolCall("WebFetch", { url: "https://docs.example.org/dates", prompt: "How?" }),
      text("Went on without the page."),
    );
    const sent = await h.engine.runner.send(rex, "Read the page on dates.");
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report.outcome).toBe("needs-you");
    expect(line.report.unanswered).toHaveLength(1);
    expect(line.report.offers).toEqual([
      { line: 0, dawgId: rex, grant: { kind: "host", host: "docs.example.org" } },
    ]);
  });
});

describe("what nobody answered, offered (second look)", () => {
  it("is only ever the one site fetched: no wildcard, nothing a person could not be granted", async () => {
    h = await startRuns({ waitMs: 300 });
    const rex = await h.make();
    h.mock.addReplies(
      toolCall("WebFetch", { url: "https://*.co.uk/", prompt: "How?" }),
      toolCall("WebFetch", { url: "https://*.github.com/x", prompt: "How?" }),
      toolCall("WebFetch", { url: "http://0x7f.1/", prompt: "How?" }),
      toolCall("WebFetch", { url: "https://good.example@evil.example/", prompt: "How?" }),
      text("Went on without them."),
    );
    const sent = await h.engine.runner.send(rex, "Read the pages.");
    const line = await reportOf(h, rex, sent.runId);
    const offered = (line.report.offers ?? []).map((offer) => offer.grant);
    for (const grant of offered) {
      expect(grant.kind === "host" && grant.host.includes("*")).toBe(false);
    }
    // The one site whose name stands on its own is offered as itself, and nothing else.
    expect(offered.every((grant) => grant.kind === "host" && grant.host === "evil.example")).toBe(
      true,
    );
  });
});
