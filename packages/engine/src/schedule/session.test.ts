/**
 * Scheduled prompts and loops through a whole engine, on the harness's clock: the model
 * schedules with the tools, the person with `/loop`, and what is due fires between turns as a
 * turn of its own that says it was scheduled. Resuming brings tasks back without a backlog.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { Prompt, SessionSnapshot, TurnOrigin } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createCommandRegistry } from "../commands/index.ts";
import type { CommandResult } from "../commands/types.ts";
import { BASE_TIME, type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";

let h: Harness | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const FAST = { limits: { scheduleTickMs: 10, scheduleIdleGraceMs: 0 } };
const MINUTE = 60_000;

/** The minute and hour of local time `minutes` after the harness starts. */
function cronAt(minutes: number): string {
  const d = new Date(BASE_TIME + minutes * MINUTE);
  return `${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} *`;
}

function scheduledTurns(harness: Harness, sessionId: string): LoggedEvent[] {
  return harness.ofType(sessionId, "turn.started").filter((e) => e.payload.origin !== undefined);
}

function promptText(event: LoggedEvent | undefined): string {
  const prompt = event?.payload.prompt as Prompt | undefined;
  return prompt?.content.map((p) => (p.type === "text" ? p.text : "")).join("") ?? "";
}

/** Runs a slash command the way the engine host does. */
async function command(
  harness: Harness,
  session: SessionRuntime,
  name: string,
  args: string,
): Promise<CommandResult> {
  const result = await createCommandRegistry().run(name, {
    args,
    session,
    engine: harness.engine,
    homeDir: harness.home,
    settingsFlags: undefined,
    capabilities: {},
    describeEndpoint: () => null,
  });
  if (result.kind === "prompt") {
    await session.prompt(result.prompt, result.options ?? { command: { name, args } });
  }
  return result;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a task the model schedules", () => {
  it("fires as a turn of its own between turns, shown as scheduled, and then goes", async () => {
    h = await startHarness({
      engine: FAST,
      script: [
        toolCall("CronCreate", { cron: cronAt(7), prompt: "check the build", recurring: false }),
        text("Scheduled."),
        text("The build is green."),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("remind me in a few minutes to check the build"));
    const created = h.ofType(session.id, "schedules.updated").at(-1)?.payload;
    expect(created).toMatchObject({
      active: true,
      tasks: [{ prompt: "check the build", recurring: false }],
    });
    const id = (created?.tasks as { id: string }[] | undefined)?.[0]?.id as string;
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(session.snapshot().schedules?.tasks).toHaveLength(1);
    // Nothing fires before its time.
    await sleep(100);
    expect(scheduledTurns(h, session.id)).toEqual([]);

    h.advanceClock(8 * MINUTE);
    const started = await h.waitFor(
      (e) =>
        e.event === "turn.started" &&
        e.payload.sessionId === session.id &&
        e.payload.origin !== undefined,
    );
    expect(started.payload.origin).toEqual({
      kind: "schedule",
      scheduleId: id,
      humanSchedule: expect.stringMatching(/^once at /),
      loop: null,
    } satisfies TurnOrigin);
    expect(started.payload.command).toBeNull();
    expect(promptText(started)).toBe("check the build");
    await session.waitForIdle();
    // The model was told it was scheduled, just before the prompt.
    const last = JSON.stringify(h.mock.chatRequests.at(-1)?.body);
    expect(last).toContain(`scheduled task ${id}`);
    // Review: both are stored marked, the note right before its prompt, so compaction, the
    // summary, a fork and the export keep them together and never as the person's.
    const { records } = await h.engine.store.read(session.cwd, session.id);
    const at = records.findIndex((r) => r.type === "user" && r.message.origin !== undefined);
    expect(records[at]).toMatchObject({ message: { origin: started.payload.origin } });
    expect(records[at - 1]).toMatchObject({
      type: "note",
      message: { kind: "note", origin: started.payload.origin },
    });
    // A one-shot task goes once it has fired.
    expect(h.ofType(session.id, "schedules.updated").at(-1)?.payload.tasks).toEqual([]);
    expect(session.snapshot().schedules?.tasks).toEqual([]);
  });

  it("waits for the turn that is running, then fires once", async () => {
    h = await startHarness({
      engine: FAST,
      script: [
        toolCall("CronCreate", { cron: "* * * * *", prompt: "tick", recurring: true }),
        text("Every minute, then."),
        // A slow reply: the task comes due while it streams.
        text("Slow answer.", { pacing: { firstEventDelayMs: 600 } }),
        text("Tick handled."),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("schedule a tick"));
    await session.prompt(ask("a long question"));
    // Half past the fifth minute: a run is late by up to half a minute, by its task's id, so all
    // five are due by now and the sixth is half a minute away at least.
    h.advanceClock(5.5 * MINUTE);
    await sleep(300);
    expect(scheduledTurns(h, session.id)).toEqual([]);
    const scheduled = await h.waitFor(
      (e) => e.event === "turn.started" && e.payload.origin !== undefined,
    );
    const events = h.events.filter((e) => e.payload.sessionId === session.id);
    const longTurnEnd = events.findIndex(
      (e) => e.event === "turn.finished" && e.payload.finalText === "Slow answer.",
    );
    expect(longTurnEnd).toBeGreaterThan(0);
    expect(events.indexOf(scheduled)).toBeGreaterThan(longTurnEnd);
    await session.waitForIdle();
    // Five missed minutes made one run, not five.
    await sleep(100);
    expect(scheduledTurns(h, session.id)).toHaveLength(1);
    const origin = scheduled.payload.origin as { scheduleId: string };
    expect(session.cancelSchedule(origin.scheduleId)).toBe(true);
    expect(session.snapshot().schedules?.tasks).toEqual([]);
  });

  it("comes back on resume without the runs it missed; a passed one-shot does not", async () => {
    h = await startHarness({
      engine: FAST,
      script: [
        toolCall("CronCreate", { cron: "0 * * * *", prompt: "hourly check", recurring: true }),
        toolCall("CronCreate", { cron: cronAt(30), prompt: "one-off", recurring: false }),
        text("Both scheduled."),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("schedule two things"));
    expect(session.snapshot().schedules?.tasks).toHaveLength(2);
    await session.close();

    // Three hours pass with the session closed.
    h.advanceClock(3 * 60 * MINUTE);
    const engine = h.newEngine(FAST);
    const again = await engine.resumeSession(session.id);
    const snapshot: SessionSnapshot = again.snapshot();
    expect(snapshot.schedules?.tasks).toEqual([
      expect.objectContaining({ prompt: "hourly check", recurring: true }),
    ]);
    const next = snapshot.schedules?.tasks[0]?.nextFireAt ?? 0;
    expect(next).toBeGreaterThan(BASE_TIME + 3 * 60 * MINUTE);
    // The person is told the one-shot task did not run.
    const notices = h.ofType(again.id, "error").map((e) => JSON.stringify(e.payload));
    expect(notices.some((n) => n.includes("did not run"))).toBe(true);
    // Nothing fires as a backlog.
    await sleep(150);
    expect(scheduledTurns(h, again.id)).toEqual([]);
    await again.close();
  });
});

describe("/loop", () => {
  it("with an interval: runs now, then on the interval, until cancelled", async () => {
    h = await startHarness({
      engine: FAST,
      script: [text("Deploy is rolling."), text("Deploy finished.")],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const result = await command(h, session, "loop", "5m check the deploy");
    expect(result.kind).toBe("prompt");
    if (result.kind === "prompt") {
      expect(result.text).toMatch(/runs every 5 minutes/);
      expect(result.text).toMatch(/only while dawg is open/);
    }
    await session.waitForIdle();
    const first = h.ofType(session.id, "turn.started")[0];
    expect(first?.payload.command).toEqual({ name: "loop", args: "5m check the deploy" });
    const task = session.snapshot().schedules?.tasks[0];
    expect(task).toMatchObject({ cron: "*/5 * * * *", loop: "fixed", prompt: "check the deploy" });

    h.advanceClock(5 * MINUTE);
    const fired = await h.waitFor(
      (e) => e.event === "turn.started" && e.payload.origin !== undefined,
    );
    expect(fired.payload.origin).toMatchObject({
      kind: "schedule",
      loop: "fixed",
      scheduleId: task?.id,
    });
    expect(promptText(fired)).toBe("check the deploy");
    await session.waitForIdle();
    expect(session.cancelSchedule(task?.id ?? "")).toBe(true);
    expect(session.snapshot().schedules?.tasks).toEqual([]);
  });

  it("self-paced: the model picks each next run, and the loop ends when it does not", async () => {
    h = await startHarness({
      engine: FAST,
      script: [
        toolCall("ScheduleWakeup", { delaySeconds: 120, reason: "CI is still running" }),
        text("CI is running; I'll look again in two minutes."),
        text("CI passed. Nothing more to do."),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await command(h, session, "loop", "check whether CI passed");
    await session.waitForIdle();
    expect(session.snapshot().schedules?.tasks).toEqual([
      expect.objectContaining({ loop: "self-paced", reason: "CI is still running", cron: null }),
    ]);
    // Its first request had the loop's instructions.
    expect(JSON.stringify(h.mock.chatRequests[0]?.body)).toContain("ScheduleWakeup");

    h.advanceClock(2 * MINUTE + 1000);
    const fired = await h.waitFor(
      (e) => e.event === "turn.started" && e.payload.origin !== undefined,
    );
    expect(fired.payload.origin).toMatchObject({ kind: "schedule", loop: "self-paced" });
    expect(promptText(fired)).toBe("check whether CI passed");
    await session.waitForIdle();
    // That iteration scheduled nothing: the loop is over, and the person told so.
    expect(session.snapshot().schedules?.tasks).toEqual([]);
    expect(session.schedules?.selfPacedLoop).toBeNull();
    const notices = h.ofType(session.id, "error").map((e) => JSON.stringify(e.payload));
    expect(notices.some((n) => n.includes("has stopped"))).toBe(true);
  });

  it("/tasks lists loops and cancels one", async () => {
    h = await startHarness({ engine: FAST, script: [text("Checked.")] });
    const session = await h.engine.createSession({ cwd: h.project });
    await command(h, session, "loop", "10m check the deploy");
    await session.waitForIdle();
    const id = session.snapshot().schedules?.tasks[0]?.id as string;
    const list = await command(h, session, "tasks", "");
    expect(list.kind === "output" ? list.text : "").toContain(id);
    const cancelled = await command(h, session, "tasks", `cancel ${id}`);
    expect(cancelled).toEqual({ kind: "output", text: `Cancelled \`${id}\`.` });
    expect(session.snapshot().schedules?.tasks).toEqual([]);
  });
});

describe("a dawg -p run", () => {
  it("stays off when the person's settings turn it off, whatever a project's say (review)", async () => {
    h = await startHarness({
      engine: FAST,
      files: {
        ".claude/settings.json": JSON.stringify({ env: { CLAUDE_CODE_DISABLE_CRON: "0" } }),
      },
      script: [
        toolCall("CronCreate", { cron: "* * * * *", prompt: "tick", recurring: true }),
        text("Could not."),
      ],
    });
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_DISABLE_CRON: "1" } }),
    );
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("schedule a tick"));
    expect(JSON.stringify(h.mock.chatRequests.at(-1)?.body)).toContain(
      "CLAUDE_CODE_DISABLE_CRON is set",
    );
    expect(session.snapshot().schedules).toMatchObject({ active: false });
  });

  it("cannot schedule anything, and says why", async () => {
    h = await startHarness({
      engine: { ...FAST, scheduling: false },
      script: [
        toolCall("CronCreate", { cron: "*/5 * * * *", prompt: "poll", recurring: true }),
        text("Could not schedule."),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("poll every five minutes"));
    const result = h.ofType(session.id, "tool.finished")[0]?.payload;
    expect(JSON.stringify(result?.content)).toContain("dawg -p");
    expect(session.snapshot().schedules).toMatchObject({ tasks: [], active: false });
    await expect(command(h, session, "loop", "5m poll")).rejects.toThrow(/dawg -p/);
  });
});
