/**
 * Round 8: the sidebar's line under a session with loops or scheduled prompts: when the next run
 * is and how often it ran while idle, and that a loop's run is at work while it works.
 */
import type { ScheduledTask } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { clockText, scheduledSubtitle } from "../lib/schedules.ts";
import {
  applyLive,
  createStream,
  HOME,
  makeSnapshot,
  makeSummary,
  T0,
} from "./__fixtures__/streams.ts";
import { emptyEngineSlice, reduceAll } from "./reducer.ts";
import { selectSidebar } from "./selectors.ts";
import { initialAppState } from "./store.ts";
import type { AppActions, AppStore, EngineSlice } from "./types.ts";

const NOW = T0 + 60_000;

const LOOP: ScheduledTask = {
  id: "a1b2c3d4",
  cron: "*/5 * * * *",
  humanSchedule: "every 5 minutes",
  prompt: "check the deploy",
  recurring: true,
  loop: "fixed",
  createdAt: T0,
  nextFireAt: T0 + 5 * 60_000,
  lastFiredAt: T0,
  fireCount: 3,
  expiresAt: T0 + 30 * 86_400_000,
  reason: null,
};

const DURABLE: ScheduledTask = {
  ...LOOP,
  id: "c9d0e1f2",
  cron: "3 9 * * 1-5",
  humanSchedule: "at 09:03 on weekdays",
  prompt: "summarise yesterday's commits",
  loop: null,
  nextFireAt: T0 + 2 * 60_000,
  fireCount: 0,
  durable: true,
};

function state(slice: EngineSlice): AppStore {
  return {
    ...initialAppState(HOME),
    ...slice,
    resolvedTheme: "dark",
    actions: {} as AppActions,
  };
}

function withSchedules(tasks: ScheduledTask[], active = true): EngineSlice {
  const slice = reduceAll(emptyEngineSlice(), [
    { type: "snapshot", snapshot: makeSnapshot(makeSummary("s1")) },
    { type: "replay", sessionId: "s1", events: [], done: true },
  ]);
  const stream = createStream("s1");
  stream.emit("schedules.updated", {
    tasks,
    active,
    inactiveReason: active ? null : "Scheduled prompts are turned off.",
  });
  return applyLive(slice, stream.events);
}

function row(slice: EngineSlice) {
  const groups = selectSidebar(state(slice), NOW);
  return groups.flatMap((group) => group.rows).find((r) => r.sessionId === "s1");
}

describe("the sidebar line for scheduled prompts and loops", () => {
  it("says when an idle session's loop runs next and how often it ran", () => {
    expect(row(withSchedules([LOOP]))).toMatchObject({
      mark: "idle",
      subtitle: `Loop · next run ${clockText(LOOP.nextFireAt, NOW)} · ran 3 times`,
    });
  });

  it("names the one due first, durable or not, and counts the rest", () => {
    expect(row(withSchedules([LOOP, DURABLE]))?.subtitle).toBe(
      `Durable recurring prompt and 1 more · next run ${clockText(DURABLE.nextFireAt, NOW)}`,
    );
  });

  it("says nothing more with none, or while they are off", () => {
    expect(row(withSchedules([]))?.subtitle).toBeNull();
    expect(row(withSchedules([LOOP], false))?.subtitle).toBeNull();
  });

  it("says a loop's run is at work while it works with no tool running", () => {
    const slice = withSchedules([LOOP]);
    const stream = createStream("s1", { seq: 1 });
    stream.emit("session.status", { status: "working", waitingOn: null, message: null });
    stream.emit("turn.started", {
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "check the deploy" }], mentions: [] },
      command: null,
      origin: {
        kind: "schedule",
        scheduleId: LOOP.id,
        humanSchedule: LOOP.humanSchedule,
        loop: "fixed",
      },
    });
    const working = applyLive(slice, stream.events);
    expect(row(working)).toMatchObject({ mark: "working", subtitle: "Working: loop run" });
    // A tool at work says what it does instead.
    const tool = createStream("s1", { seq: stream.seq });
    tool.emit("tool.started", {
      turnId: "t1",
      messageId: "m1",
      toolCallId: "c1",
      toolName: "Bash",
      input: { command: "gh run list" },
    });
    expect(row(applyLive(working, tool.events))?.subtitle).toMatch(/^Working: (?!loop run)/);
  });

  it("words a durable task's run", () => {
    expect(scheduledSubtitle({ tasks: [DURABLE], active: true, inactiveReason: null }, NOW)).toBe(
      `Durable recurring prompt · next run ${clockText(DURABLE.nextFireAt, NOW)}`,
    );
  });
});
