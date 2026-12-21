/**
 * Phase 6, milestones 13 and 14 together: a handoff that did not wait is a run like any other for
 * the reports in the app. Its report is unread until the person opens it (the card and the
 * notification come from that), "Pause all" holds it in the inbox and stops it at work, and a
 * turn its report woke that waits on the person puts the sender among those that need them (the
 * badge).
 */
import { readFile } from "node:fs/promises";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { DawgRunInfo, RosterEvent } from "@dawg/protocol";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { LoggedEvent } from "../runtime/event-log.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import { type ChatHarness, MAIN, say } from "./__fixtures__/chats.ts";
import { bodiesOf, grantHandoffs, handoffsIn, laneFor, makeTeam } from "./__fixtures__/handoffs.ts";
import { reportOf, runBecomes, startRuns, stateOf } from "./__fixtures__/runs.ts";
import { REPORTS, RUNS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

/** A reply that never ends: the run stays at work until something stops it. */
const endless: ScriptReply = { text: "Working", fault: { type: "stall", afterEvents: 1 } };
const later = (to: string, message: string) => ({
  toolCalls: [{ id: `later-${to}`, name: "DawgSend", arguments: { to, message, wait: false } }],
});

async function team(sandbox: boolean) {
  h = await startRuns({ share: true, sandbox });
  const ids = await makeTeam(h);
  await grantHandoffs(h, ids.rex, ids.scout);
  return ids;
}

/** Waits for the turn a report woke in a chat to end, so nothing writes as the test closes. */
async function wokenTurnEnds(sessionId: string): Promise<void> {
  const woke = await h.waitFor(
    (e) =>
      e.event === "turn.started" && e.payload.sessionId === sessionId && e.payload.wake === true,
    20_000,
  );
  await h.waitFor(
    (e) =>
      e.event === "turn.finished" &&
      e.payload.sessionId === sessionId &&
      e.payload.turnId === woke.payload.turnId,
    20_000,
  );
}

describe.each([
  { sandbox: true, where: "with the sandbox" },
  { sandbox: false, where: "where the sandbox cannot run" },
])("a handoff that did not wait, in the app's reports, $where", ({ sandbox }) => {
  it("is a report to read, handed over by its sender, told as it ends", async () => {
    const { rex, scout } = await team(sandbox);
    const runs: DawgRunInfo[] = [];
    const { stop } = await h.engine.dawgs.watch((event: RosterEvent) => {
      if (event.event === "dawg.run.updated") runs.push(event.payload.run);
    });
    // Stopped before the harness closes: a look of the roster's lists the chats, which writes.
    onTestFinished(stop);
    laneFor(h, "rex", "rex", later("scout", "Check it."), text("Handed."), text("Noted."));
    laneFor(h, "scout", "scout", text("Checked: nothing to change."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Have Scout check it."));
    const runId = handoffsIn(h, chat.id)[0]?.dawg?.runId as string;
    await reportOf(h, scout, runId);
    const ended = await runBecomes(h.engine, scout, runId, (run) => run.status === "ended");
    expect(ended).toMatchObject({ read: false, run: { cause: "handoff", from: { id: rex } } });
    // The engine host's notification and the badge come from what the roster told.
    await vi.waitFor(() =>
      expect(runs.find((r) => r.runId === runId && r.status === "ended")?.read).toBe(false),
    );
    await vi.waitFor(async () =>
      expect(await stateOf(h, scout)).toMatchObject({
        state: "finished",
        stateDetail: REPORTS.toRead,
      }),
    );
    await wokenTurnEnds(chat.id);
    await chat.waitForIdle();
    stop();
  });

  it("waits in the inbox under Pause all, and is stopped by it at work, its sender told", async () => {
    const { rex, scout } = await team(sandbox);
    laneFor(h, "rex", "rex", later("scout", "Check it."), text("Handed."), text("Noted."));
    laneFor(h, "scout", "scout", endless);
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Have Scout check it."));
    const runId = handoffsIn(h, chat.id)[0]?.dawg?.runId as string;
    await h.engine.runner.look();
    await h.engine.runner.look();
    expect((await runBecomes(h.engine, scout, runId, () => true)).status).toBe("queued");
    expect(handoffsIn(h, chat.id)[0]?.status).toBe("queued");

    await h.engine.dawgs.store.setSettings({ pauseAll: false });
    await runBecomes(h.engine, scout, runId, (run) => run.status === "working");
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    const stopped = await reportOf(h, scout, runId);
    expect(stopped.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedPausedAll });
    await vi.waitFor(() => expect(handoffsIn(h, chat.id)[0]?.status).toBe("stopped"));
  });

  it("puts its sender among those that need the person while the turn it woke waits on them", async () => {
    const { rex, scout } = await team(sandbox);
    // With a host granted, a command that does more than read asks in a turn a report woke.
    await h.engine.chats.grant(rex, { kind: "host", host: "example.com" });
    laneFor(
      h,
      "rex",
      "rex",
      later("scout", "Check it."),
      text("Handed."),
      toolCall("Bash", { command: "touch woke.txt" }),
      text("Not run."),
    );
    laneFor(h, "scout", "scout", text("Checked."));
    const chat = await h.engine.chats.open(rex, MAIN);
    let asked: string | null = null;
    const stop = chat.subscribe((event: LoggedEvent) => {
      if (event.event !== "permission.requested") return;
      asked = (event.payload as unknown as { request: { requestId: string } }).request.requestId;
    });
    try {
      await chat.run(say("Have Scout check it."));
      await reportOf(h, scout, handoffsIn(h, chat.id)[0]?.dawg?.runId as string);
      await vi.waitFor(() => expect(asked).not.toBeNull(), { timeout: 20_000 });
      await vi.waitFor(async () => expect((await stateOf(h, rex))?.state).toBe("needs-you"));
      chat.respondPermission(asked as unknown as string, { behavior: "deny" });
      await chat.waitForIdle();
      await vi.waitFor(async () => expect((await stateOf(h, rex))?.state).not.toBe("needs-you"));
    } finally {
      stop();
    }
  });
});

describe("a handoff that did not wait, with coding sessions refused in the dawgs' folder (milestone 17)", () => {
  // With the sandbox only where it runs, which CI's Linux runner does not.
  const sandboxRuns = new SandboxHost().availability().available;
  it.each(
    [
      { sandbox: true, where: "with the sandbox" },
      { sandbox: false, where: "where the sandbox cannot run" },
    ].filter(({ sandbox }) => sandboxRuns || !sandbox),
  )("works in its own home, and so does the turn it wakes, $where", async ({ sandbox }) => {
    h = await startRuns({ share: true, sandbox });
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    const write = (content: string) =>
      toolCall("Write", { file_path: "found.md", content: `${content}\n` });
    laneFor(
      h,
      "rex",
      "rex",
      later("scout", "Write down what you find."),
      text("Handed."),
      write("Rex"),
      text("Noted."),
    );
    laneFor(h, "scout", "scout", write("Scout"), text("Written."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Have Scout look."));
    const runId = handoffsIn(h, chat.id)[0]?.dawg?.runId as string;
    expect((await reportOf(h, scout, runId)).report).toMatchObject({
      outcome: "finished",
      answer: "Written.",
    });
    await wokenTurnEnds(chat.id);
    await chat.waitForIdle();
    const found = (id: string) => readFile(h.of(id, "home", "found.md"), "utf8").catch(() => null);
    // Where the sandbox cannot run, a dawg's file tools write nothing (milestone 3), in words of
    // their own; the run still starts, ends and wakes its sender.
    expect(await found(scout)).toBe(sandbox ? "Scout\n" : null);
    expect(await found(rex)).toBe(sandbox ? "Rex\n" : null);
    const said = JSON.stringify([bodiesOf(h, "scout"), bodiesOf(h, "rex")]);
    expect(said.includes("only in its sandbox")).toBe(!sandbox);
    expect(said).not.toContain("is a dawg's folder");
    // The same folder is no place for a coding session.
    await expect(h.engine.createSession({ cwd: h.of(scout, "home") })).rejects.toThrow(
      /is a dawg's folder/,
    );
  });
});
