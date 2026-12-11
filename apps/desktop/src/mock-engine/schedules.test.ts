/** Round 6 in the mock engine: /loop, its scheduled run, cancelling, and a monitor's lines. */
import { ErrorCodes } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { checkConformance } from "./conformance.ts";
import { parseLoop } from "./schedules.ts";
import { all, type Harness, HOME, harness, type Peer } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

async function session(): Promise<{ peer: Peer; id: string }> {
  h = harness();
  const peer = await h.connect();
  const snapshot = await peer.request("session.create", { cwd: `${HOME}/code/tally` });
  return { peer, id: snapshot.session.id };
}

describe("/loop in the mock engine", () => {
  it("runs now, lists the loop, runs it again as a scheduled turn, and cancels", async () => {
    const { peer, id } = await session();
    const result = await peer.request("session.command", {
      sessionId: id,
      name: "loop",
      args: "5m check the deploy",
    });
    expect(result.output).toMatch(/runs every 5 minutes; the first run is now/);
    expect(result.output).toMatch(/only while dawg is open/);
    expect(result.turnId).not.toBeNull();
    const listed = all(peer.of(id), "schedules.updated").at(-1)?.payload;
    expect(listed?.tasks).toEqual([
      expect.objectContaining({
        loop: "fixed",
        humanSchedule: "every 5 minutes",
        prompt: "check the deploy",
      }),
    ]);
    const loopId = listed?.tasks[0]?.id ?? "";

    // The /loop turn, then (a few seconds later) the scheduled run.
    await h.advance(10_000);
    const turns = all(peer.of(id), "turn.started").map((e) => e.payload);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ command: { name: "loop", args: "5m check the deploy" } });
    expect(turns[0]?.origin).toBeUndefined();
    expect(turns[1]).toMatchObject({
      command: null,
      origin: {
        kind: "schedule",
        scheduleId: loopId,
        humanSchedule: "every 5 minutes",
        loop: "fixed",
      },
      prompt: { content: [{ type: "text", text: "check the deploy" }] },
    });
    // Its next run is listed at the real interval, and it does not come by itself in the mock.
    const after = await peer.request("session.resume", { sessionId: id });
    expect(after.schedules?.tasks[0]).toMatchObject({ fireCount: 1 });
    await h.runAll();
    expect(all(peer.of(id), "turn.started")).toHaveLength(2);

    expect(await peer.request("schedules.cancel", { sessionId: id, id: loopId })).toEqual({
      cancelled: true,
    });
    expect(await peer.request("schedules.cancel", { sessionId: id, id: loopId })).toEqual({
      cancelled: false,
    });
    const snapshot = await peer.request("session.resume", { sessionId: id });
    expect(snapshot.schedules?.tasks).toEqual([]);
    expect(snapshot.commands.map((c) => c.name)).toEqual(expect.arrayContaining(["loop", "tasks"]));
    expect(checkConformance(peer.of(id), { requireClosed: true })).toEqual([]);
    expect(peer.problems).toEqual([]);
  });

  it("waits for a turn that is running before the scheduled run", async () => {
    const { peer, id } = await session();
    await peer.request("session.command", { sessionId: id, name: "loop", args: "1m tick" });
    await h.advance(3_000);
    // The person's own turn is running when the loop comes due.
    await peer.request("session.prompt", {
      sessionId: id,
      prompt: { content: [{ type: "text", text: "explain the parser" }] },
    });
    await h.runAll();
    const events = peer.of(id);
    const scheduled = events.findIndex(
      (e) => e.event === "turn.started" && e.payload.origin !== undefined,
    );
    const second = events.filter((e) => e.event === "turn.finished")[1];
    expect(scheduled).toBeGreaterThan(events.indexOf(second as (typeof events)[number]));
    expect(checkConformance(events, { requireClosed: true })).toEqual([]);
  });

  // Review (round 8): `schedules.hold`.
  it("holds a due run while the composer has a draft, and runs it once let go", async () => {
    const { peer, id } = await session();
    await peer.request("session.command", { sessionId: id, name: "loop", args: "1m tick" });
    expect(await peer.request("schedules.hold", { sessionId: id, held: true })).toEqual({
      held: true,
    });
    await h.runAll();
    expect(all(peer.of(id), "turn.started")).toHaveLength(1);
    expect(await peer.request("schedules.hold", { sessionId: id, held: false })).toEqual({
      held: false,
    });
    await h.runAll();
    const turns = all(peer.of(id), "turn.started").map((e) => e.payload);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.origin).toMatchObject({ kind: "schedule", loop: "fixed" });
    expect(checkConformance(peer.of(id), { requireClosed: true })).toEqual([]);
    expect(peer.problems).toEqual([]);
  });

  it("a self-paced loop lists the model's next run with its reason; /tasks lists and cancels", async () => {
    const { peer, id } = await session();
    await peer.request("session.command", { sessionId: id, name: "loop", args: "check CI" });
    await h.runAll();
    const task = all(peer.of(id), "schedules.updated").at(-1)?.payload.tasks[0];
    expect(task).toMatchObject({ loop: "self-paced", cron: null, reason: expect.any(String) });
    // It never comes by itself in the mock.
    expect(all(peer.of(id), "turn.started")).toHaveLength(1);
    const list = await peer.request("session.command", { sessionId: id, name: "tasks", args: "" });
    expect(list.output).toContain(task?.id ?? "?");
    const cancel = await peer.request("session.command", {
      sessionId: id,
      name: "tasks",
      args: `cancel ${task?.id}`,
    });
    expect(cancel.output).toBe(`Cancelled \`${task?.id}\`.`);
    const missing = await peer.failure("session.command", {
      sessionId: id,
      name: "tasks",
      args: "cancel nope",
    });
    expect(missing.code).toBe(ErrorCodes.InvalidParams);
  });

  it("reads intervals as the real engine does, rounding seconds up to a minute", () => {
    expect(parseLoop("5m check the deploy")).toEqual({ minutes: 5, prompt: "check the deploy" });
    expect(parseLoop("2h")).toEqual({ minutes: 120, prompt: "" });
    expect(parseLoop("30s ping")).toEqual({ minutes: 1, prompt: "ping" });
    expect(parseLoop("check CI")).toEqual({ minutes: null, prompt: "check CI" });
  });
});

describe("a durable task in the mock engine (round 8)", () => {
  it("makes a CronCreate call with durable: true and lists the task as durable", async () => {
    const { peer, id } = await session();
    await peer.request("session.prompt", {
      sessionId: id,
      prompt: {
        content: [
          { type: "text", text: "Every weekday, summarise the commits, kept across restarts" },
        ],
      },
    });
    await h.runAll();
    const started = all(peer.of(id), "tool.started").at(-1)?.payload;
    expect(started).toMatchObject({ toolName: "CronCreate", input: { durable: true } });
    const finished = all(peer.of(id), "tool.finished").at(-1)?.payload;
    expect(finished?.outcome).toBe("success");
    const task = all(peer.of(id), "schedules.updated").at(-1)?.payload.tasks[0];
    expect(task).toMatchObject({
      durable: true,
      loop: null,
      recurring: true,
      humanSchedule: "at 09:03 on weekdays",
    });
    // It never fires by itself in the mock: one turn, the person's.
    expect(all(peer.of(id), "turn.started")).toHaveLength(1);
    const list = await peer.request("session.command", { sessionId: id, name: "tasks", args: "" });
    expect(list.output).toContain("(durable: kept for this folder)");
    const snapshot = await peer.request("session.resume", { sessionId: id });
    expect(snapshot.schedules?.tasks[0]?.durable).toBe(true);
    expect(await peer.request("schedules.cancel", { sessionId: id, id: task?.id ?? "" })).toEqual({
      cancelled: true,
    });
    expect(checkConformance(peer.of(id), { requireClosed: true })).toEqual([]);
    expect(peer.problems).toEqual([]);
  });
});

describe("a monitor in the mock engine", () => {
  it("starts as a background command, and its lines start a turn marked as the monitor's", async () => {
    const { peer, id } = await session();
    await peer.request("session.prompt", {
      sessionId: id,
      prompt: { content: [{ type: "text", text: "Watch the build log and fix what breaks" }] },
    });
    await h.runAll();
    const events = peer.of(id);
    const finished = all(events, "tool.finished")[0]?.payload;
    expect(finished).toMatchObject({ toolName: "Monitor", outcome: "success" });
    const taskId = finished?.display?.kind === "command" ? finished.display.backgroundTaskId : null;
    expect(taskId).toBeTruthy();
    const task = all(events, "background.updated").at(-1)?.payload.task;
    expect(task).toMatchObject({
      taskId,
      status: "running",
      monitor: { deadlineAt: expect.any(Number) },
    });
    const turns = all(events, "turn.started").map((e) => e.payload);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.origin).toEqual({
      kind: "monitor",
      taskId,
      description: "build log",
      lines: 2,
    });
    const text = turns[1]?.prompt.content[0];
    expect(text?.type === "text" ? text.text : "").toContain("error TS2322");
    // Its output can be read, and it stops like any background command.
    const output = await peer.request("background.output", { sessionId: id, taskId: taskId ?? "" });
    expect(output.text).toContain("error TS2322");
    expect(await peer.request("background.stop", { sessionId: id, taskId: taskId ?? "" })).toEqual({
      stopped: true,
    });
    expect(checkConformance(peer.of(id), { requireClosed: true })).toEqual([]);
    expect(peer.problems).toEqual([]);
  });
});
