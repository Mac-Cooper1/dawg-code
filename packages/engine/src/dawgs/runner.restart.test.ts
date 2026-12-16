/**
 * Phase 6, milestone 12: a run outlives the engine that held it. One waiting on the person is let
 * go as it is and brought back by the next runner, here after a restart, with what is left of its
 * wait; one at work ends stopped. And two processes running the inboxes never both run a message.
 */
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { activityOf, askIn, reportOf, runBecomes, startRuns } from "./__fixtures__/runs.ts";
import { DawgInbox } from "./inbox.ts";
import { RUNS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const PROCESS = fileURLToPath(new URL("./__fixtures__/runner-process.ts", import.meta.url));

/** A run of Rex's that asks to write outside its home, and waits. */
async function waitingRun() {
  const rex = await h.make();
  h.mock.addReplies(
    toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
    text("Went on after the restart."),
  );
  const sent = await h.engine.runner.send(rex, "Write out.md in the project.");
  const waiting = await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "waiting");
  const sessionId = waiting.sessionId as string;
  const asked = await askIn(h, sessionId);
  const { requestId } = (asked.payload as unknown as { request: PermissionRequest }).request;
  return { rex, sent, sessionId, requestId };
}

describe("a run waiting on the person", () => {
  it("is let go as it is when the engine closes, and waits again after a restart", async () => {
    h = await startRuns();
    const { rex, sent, sessionId, requestId } = await waitingRun();
    await h.engine.close();
    // Nothing was reported: it waits still.
    expect(await activityOf(h, rex)).toEqual([]);

    const again = h.newEngine();
    again.runner.start();
    const back = await runBecomes(again, rex, sent.runId, (run) => run.status === "waiting");
    expect(back.sessionId).toBe(sessionId);
    const held = again.runner.session(sessionId);
    expect(
      held?.pending().map((p) => (p.kind === "permission" ? p.request.requestId : "")),
    ).toEqual([requestId]);
    held?.respondPermission(requestId, { behavior: "allow", scope: "once" });
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({
      outcome: "finished",
      answer: "Went on after the restart.",
    });
    expect(line.sessionId).toBe(sessionId);
  });

  it("is refused after a restart once its wait is over, and goes on", async () => {
    h = await startRuns({ waitMs: 10 * 60_000 });
    const { rex, sent } = await waitingRun();
    await h.engine.close();
    // The wait ran out while nothing ran.
    h.advanceClock(11 * 60_000);
    const again = h.newEngine({ limits: { handoffWaitMs: 10 * 60_000 } });
    again.runner.start();
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report.outcome).toBe("needs-you");
    expect(line.report.unanswered).toHaveLength(1);
    expect(line.report.answer).toBe("Went on after the restart.");
  });
});

describe("a run at work when the engine closes", () => {
  it("ends stopped, saying why", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies({ text: "Working", fault: { type: "stall", afterEvents: 1 } });
    const sent = await h.engine.runner.send(rex, "Long work.");
    await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "working");
    await h.engine.close();
    const [line] = await activityOf(h, rex);
    expect(line?.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedByClosing });
    expect(
      await new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot }).waiting(rex),
    ).toEqual([]);
  });
});

describe("two processes", () => {
  it("never both run one message", async () => {
    h = await startRuns();
    const rex = await h.make();
    const scout = await h.make({ name: "Scout", role: "Scout", description: "Finds things." });
    const replies = Array.from({ length: 12 }, () => text("Done."));
    h.mock.addReplies(...replies);
    // Messages wait before either process looks.
    const inbox = new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot });
    const sent: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      for (const id of [rex, scout]) {
        sent.push((await inbox.leave(id, `Message ${i}.`, { cause: "send", from: null })).id);
      }
    }
    const child = spawn(
      process.execPath,
      [PROCESS, h.storeRoot, h.home, JSON.stringify(h.mock.endpoint), "400"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let said = "";
    child.stdout?.on("data", (chunk) => {
      said += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    // This process runs them too, meanwhile.
    await h.engine.runner.look();
    expect(await exited).toBe(0);
    expect(said).toContain("done");
    for (const id of [rex, scout]) {
      const until = Date.now() + 15_000;
      while ((await activityOf(h, id)).length < 6 && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    const lines = [...(await activityOf(h, rex)), ...(await activityOf(h, scout))];
    expect(lines.map((line) => line.runId).sort()).toEqual([...sent].sort());
    expect(lines.every((line) => line.report.outcome === "finished")).toBe(true);
    // One session each, and the model was asked once for each.
    const runs = [
      ...(await readdir(h.of(rex, "runs"))),
      ...(await readdir(h.of(scout, "runs"))),
    ].filter((name) => name.endsWith(".jsonl"));
    expect(runs).toHaveLength(12);
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toHaveLength(12);
  });

  it("hold one dawg's inbox one at a time", async () => {
    h = await startRuns();
    const rex = await h.make();
    const one = new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot });
    const two = new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot });
    await one.leave(rex, "Hello.", { cause: "send", from: null });
    await h.engine.close();
    const held = await one.hold(rex);
    expect(held).not.toBeNull();
    expect(await two.hold(rex)).toBeNull();
    await held?.release();
    const next = await two.hold(rex);
    expect(next).not.toBeNull();
    await next?.release();
  });
});
