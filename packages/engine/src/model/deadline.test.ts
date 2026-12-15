import { describe, expect, it } from "vitest";
import { runAgentHook } from "../hooks/agent.ts";
import { FakeClock } from "./__fixtures__/clock.ts";
import { limitWithoutWaits, ModelWaits } from "./deadline.ts";

describe("the time a thing's requests did not get", () => {
  it("counts waits at the same time once, and leaves no gap between them out", () => {
    const clock = new FakeClock();
    const waits = new ModelWaits(clock);
    const first = waits.waiting();
    clock.advance(10);
    const second = waits.waiting();
    clock.advance(10);
    first();
    first();
    clock.advance(10);
    second();
    expect(waits.ms).toBe(30);
    clock.advance(100);
    const third = waits.waiting();
    clock.advance(5);
    expect(waits.ms).toBe(35);
    third();
    expect(waits.ms).toBe(35);
  });

  it("takes in a reply only when it was thrown away, from when it was sent", () => {
    const clock = new FakeClock();
    const waits = new ModelWaits(clock);
    waits.sent();
    clock.advance(10);
    const thrown = waits.sent();
    clock.advance(10);
    expect(waits.ms).toBe(0);
    // Another of its requests waits meanwhile: the time they share is left out once.
    const wait = waits.waiting();
    clock.advance(10);
    thrown();
    thrown();
    expect(waits.ms).toBe(20);
    clock.advance(10);
    expect(waits.ms).toBe(30);
    wait();
    clock.advance(50);
    expect(waits.ms).toBe(30);
    const late = waits.sent();
    clock.advance(1);
    late();
    expect(waits.ms).toBe(31);
  });

  it("is told to what it is part of, and to nothing else", () => {
    const clock = new FakeClock();
    const hook = new ModelWaits(clock);
    const check = new ModelWaits(clock, hook);
    const other = new ModelWaits(clock, hook);
    const over = check.waiting();
    clock.advance(10);
    over();
    const thrown = other.sent();
    clock.advance(10);
    thrown();
    expect([check.ms, other.ms, hook.ms]).toEqual([10, 10, 20]);
  });
});

describe("a time limit that leaves out waiting for the model", () => {
  function late(clock: FakeClock, ms: number, outer?: ModelWaits) {
    const state = { late: 0 };
    const deadline = limitWithoutWaits(clock, outer)(ms, () => {
      state.late += 1;
    });
    return Object.assign(state, deadline, { waits: deadline.waits as ModelWaits });
  }

  it("runs out on time when nothing waited", () => {
    const clock = new FakeClock();
    const limit = late(clock, 1_000);
    clock.advance(999);
    expect(limit.late).toBe(0);
    clock.advance(1);
    expect([limit.late, clock.timers]).toEqual([1, 0]);
  });

  it("counts only the time outside its waits and thrown away replies, however many", () => {
    const clock = new FakeClock();
    const limit = late(clock, 1_000);
    clock.advance(400);
    for (let i = 0; i < 3; i += 1) {
      const over = limit.waits.waiting();
      clock.advance(3_600_000);
      over();
      const thrown = limit.waits.sent();
      clock.advance(500);
      thrown();
    }
    clock.advance(599);
    expect(limit.late).toBe(0);
    clock.advance(1);
    expect([limit.late, clock.timers]).toEqual([1, 0]);
  });

  it("runs out while a sibling waits: a hook's own hour counts, whoever else is in line", () => {
    const clock = new FakeClock();
    const session = new ModelWaits(clock);
    const sibling = late(clock, 60_000, session);
    const hook = late(clock, 60_000, session);
    sibling.waits.waiting();
    clock.advance(59_999);
    expect(hook.late).toBe(0);
    clock.advance(1);
    expect([hook.late, sibling.late]).toEqual([1, 0]);
    clock.advance(3_600_000);
    expect(sibling.late).toBe(0);
  });

  it("is cancelled for good, before it ran out and while it starts again", () => {
    const clock = new FakeClock();
    late(clock, 1_000).cancel();
    const limit = late(clock, 1_000);
    const over = limit.waits.waiting();
    clock.advance(1_500);
    over();
    expect(clock.timers).toBe(1);
    limit.cancel();
    clock.advance(10_000);
    expect([limit.late, clock.timers]).toEqual([0, 0]);
  });
});

describe("an agent hook in a background session", () => {
  it("is late only after its own time, however long its agent waited for the model", async () => {
    const clock = new FakeClock();
    let stopped = false;
    let waits: ModelWaits | undefined;
    const run = runAgentHook({
      event: "PreToolUse",
      prompt: "May it?",
      input: "{}",
      agents: {
        check: (task) =>
          new Promise((_resolve, reject) => {
            waits = task.waits as ModelWaits;
            task.signal.addEventListener("abort", () => {
              stopped = true;
              reject(new Error("stopped"));
            });
          }),
      },
      timeoutMs: 60_000,
      limit: limitWithoutWaits(clock),
      turnId: "turn-1",
      toolCallId: "call-1",
    });
    const over = waits?.waiting();
    clock.advance(3_600_000);
    over?.();
    clock.advance(59_999);
    expect(stopped).toBe(false);
    clock.advance(1);
    expect(await run).toMatchObject({ kind: "failed", outcome: "timeout" });
    expect([stopped, clock.timers]).toEqual([true, 0]);
  });
});
