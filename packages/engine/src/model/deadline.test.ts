import { describe, expect, it } from "vitest";
import { runAgentHook } from "../hooks/agent.ts";
import { SessionWork } from "../runtime/work.ts";
import { FakeClock } from "./__fixtures__/clock.ts";
import { limitWithoutWaits } from "./deadline.ts";

describe("a time limit that leaves out waiting for the model", () => {
  it("runs out on time when nothing waited", () => {
    const clock = new FakeClock();
    let late = 0;
    limitWithoutWaits(clock, () => 0)(1_000, () => {
      late += 1;
    });
    clock.advance(999);
    expect(late).toBe(0);
    clock.advance(1);
    expect([late, clock.timers]).toEqual([1, 0]);
  });

  it("counts only the time outside waits, however many and however long", () => {
    const clock = new FakeClock();
    const work = new SessionWork(null, () => clock.now());
    const agent = new SessionWork(work);
    let late = 0;
    limitWithoutWaits(clock, () => work.waitedMs)(1_000, () => {
      late += 1;
    });
    clock.advance(400);
    // Two waits at once, the session's own and its agent's, are one.
    const own = work.waiting();
    const agents = agent.waiting();
    clock.advance(3_600_000);
    own();
    own();
    clock.advance(1_000);
    agents();
    expect([work.waitedMs, agent.waitedMs]).toEqual([3_601_000, 3_601_000]);
    clock.advance(500);
    const again = work.waiting();
    clock.advance(5_000);
    again();
    expect(late).toBe(0);
    clock.advance(99);
    expect(late).toBe(0);
    // At most one more look, as long as the last wait it had not counted.
    clock.advance(5_000);
    expect([late, clock.timers]).toEqual([1, 0]);
  });

  it("is cancelled for good, before it ran out and while it starts again", () => {
    const clock = new FakeClock();
    let waited = 0;
    const never = () => {
      throw new Error("cancelled");
    };
    const limit = limitWithoutWaits(clock, () => waited);
    limit(1_000, never)();
    const cancel = limit(1_000, never);
    clock.advance(500);
    waited = 500;
    clock.advance(500);
    expect(clock.timers).toBe(1);
    cancel();
    expect(clock.timers).toBe(0);
  });
});

describe("an agent hook in a background session", () => {
  it("is late only after its own time, however long its agent waited for the model", async () => {
    const clock = new FakeClock();
    const work = new SessionWork(null, () => clock.now());
    let stopped = false;
    const run = runAgentHook({
      event: "PreToolUse",
      prompt: "May it?",
      input: "{}",
      agents: {
        check: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              stopped = true;
              reject(new Error("stopped"));
            });
          }),
      },
      timeoutMs: 60_000,
      limit: limitWithoutWaits(clock, () => work.waitedMs),
      turnId: "turn-1",
      toolCallId: "call-1",
    });
    const over = work.waiting();
    clock.advance(3_600_000);
    over();
    clock.advance(59_999);
    expect(stopped).toBe(false);
    clock.advance(1);
    expect(await run).toMatchObject({ kind: "failed", outcome: "timeout" });
    expect([stopped, clock.timers]).toEqual([true, 0]);
  });
});
