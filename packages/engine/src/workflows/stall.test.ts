/**
 * Round 8: the stall watchdog on a hand-driven clock. What runs the window down is the agent
 * writing nothing in the middle of a reply; waiting on its first token, a tool, a permission
 * prompt, a compaction, a turn's setup or its Stop hooks does not.
 */
import { describe, expect, it } from "vitest";
import { manualClock } from "./__fixtures__/clock.ts";
import {
  DEFAULT_STALL_MS,
  MAX_STALL_MS,
  MIN_STALL_MS,
  STALL_VARIABLE,
  StallWatch,
  stallWindow,
} from "./stall.ts";

function watch(windowMs = 1_000) {
  const clock = manualClock();
  let stalls = 0;
  const w = new StallWatch(windowMs, clock, () => {
    stalls += 1;
  });
  return {
    w,
    clock,
    get stalls() {
      return stalls;
    },
  };
}

describe("StallWatch", () => {
  /** A running agent part way through a reply. */
  function writing(t: ReturnType<typeof watch>) {
    t.w.running(true);
    t.w.pulse({ kind: "request" });
    t.w.pulse({ kind: "output" });
  }

  it("fires once when an agent writes nothing more of its reply for its window", () => {
    const t = watch();
    writing(t);
    expect(t.w.counting).toBe(true);
    t.clock.advance(999);
    expect(t.stalls).toBe(0);
    t.clock.advance(1);
    expect(t.stalls).toBe(1);
    t.clock.advance(10_000);
    expect(t.stalls).toBe(1);
    expect(t.w.counting).toBe(false);
  });

  it("starts the window again with each part of a reply, on one timer", () => {
    const t = watch();
    t.w.running(true);
    t.w.pulse({ kind: "request" });
    for (let i = 0; i < 20; i += 1) {
      t.w.pulse({ kind: "output" });
      t.clock.advance(900);
    }
    expect(t.stalls).toBe(0);
    expect(t.clock.pending).toBe(1);
    t.clock.advance(100);
    expect(t.stalls).toBe(1);
  });

  it("does not count a request's wait for its first token, however long", () => {
    const t = watch();
    t.w.running(true);
    t.w.pulse({ kind: "request" });
    expect(t.w.counting).toBe(false);
    t.clock.advance(60 * 60_000);
    expect(t.stalls).toBe(0);
    // The first token starts the window; silence after it counts.
    t.w.pulse({ kind: "output" });
    t.clock.advance(999);
    expect(t.stalls).toBe(0);
    t.clock.advance(1);
    expect(t.stalls).toBe(1);
  });

  it("does not count while a tool runs (a permission prompt included) or the conversation compacts", () => {
    const t = watch();
    writing(t);
    t.w.pulse({ kind: "tool", id: "a", running: true });
    t.w.pulse({ kind: "tool", id: "b", running: true });
    t.clock.advance(30 * 60_000);
    t.w.pulse({ kind: "tool", id: "a", running: false });
    expect(t.w.counting).toBe(false);
    t.clock.advance(30 * 60_000);
    t.w.pulse({ kind: "tool", id: "b", running: false });
    expect(t.w.counting).toBe(true);
    t.clock.advance(999);
    t.w.pulse({ kind: "compaction", running: true });
    t.clock.advance(30 * 60_000);
    t.w.pulse({ kind: "compaction", running: false });
    t.clock.advance(999);
    expect(t.stalls).toBe(0);
    t.clock.advance(1);
    expect(t.stalls).toBe(1);
  });

  it("does not count a turn's setup, or its Stop and SubagentStop hooks after the last reply (review, round 8)", () => {
    const t = watch(30_000);
    // Running, but no request yet: the turn is setting up (hooks, the prompt).
    t.w.running(true);
    expect(t.w.counting).toBe(false);
    t.clock.advance(10 * 60_000);
    t.w.pulse({ kind: "request" });
    t.clock.advance(5 * 60_000);
    t.w.pulse({ kind: "output" });
    t.w.pulse({ kind: "tool", id: "t1", running: true });
    t.clock.advance(10 * 60_000);
    t.w.pulse({ kind: "tool", id: "t1", running: false });
    t.w.pulse({ kind: "ended" });
    t.w.pulse({ kind: "request" });
    t.clock.advance(2_000);
    t.w.pulse({ kind: "output" });
    t.w.pulse({ kind: "ended" });
    // The final answer is in; a SubagentStop hook runs the test suite for 45 seconds.
    expect(t.w.counting).toBe(false);
    t.clock.advance(45_000);
    expect(t.stalls).toBe(0);
    // A reply that breaks off and is retried is timed again only from its new output.
    t.w.pulse({ kind: "request" });
    t.w.pulse({ kind: "output" });
    t.clock.advance(30_000);
    expect(t.stalls).toBe(1);
  });

  it("forgets a tool whose end it missed once the next request goes out", () => {
    const t = watch();
    t.w.running(true);
    t.w.pulse({ kind: "tool", id: "lost", running: true });
    t.w.pulse({ kind: "request" });
    t.w.pulse({ kind: "output" });
    expect(t.w.counting).toBe(true);
  });

  it("does not count while the agent waits for a seat, or once stopped", () => {
    const t = watch();
    t.clock.advance(10_000);
    expect(t.stalls).toBe(0);
    writing(t);
    t.clock.advance(500);
    t.w.running(false);
    t.clock.advance(10_000);
    expect(t.stalls).toBe(0);
    t.w.running(true);
    t.clock.advance(500);
    t.w.stop();
    expect(t.clock.pending).toBe(0);
    t.clock.advance(10_000);
    expect(t.stalls).toBe(0);
  });
});

describe("stallWindow", () => {
  it("takes the variable from the first place that sets it, and the default otherwise", () => {
    expect(stallWindow()).toEqual({ ms: DEFAULT_STALL_MS, problem: null });
    expect(stallWindow({}, { [STALL_VARIABLE]: "120000" })).toEqual({ ms: 120_000, problem: null });
    expect(stallWindow({ [STALL_VARIABLE]: "5000" }, { [STALL_VARIABLE]: "120000" })).toEqual({
      ms: 5_000,
      problem: null,
    });
    expect(stallWindow({ [STALL_VARIABLE]: "1" }).ms).toBe(MIN_STALL_MS);
    expect(stallWindow({ [STALL_VARIABLE]: "99999999999" }).ms).toBe(MAX_STALL_MS);
  });

  it("ignores a value that is not a whole number of milliseconds, and says so", () => {
    for (const raw of ["ten", "1.5", "-3", "0"]) {
      const out = stallWindow({ [STALL_VARIABLE]: raw });
      expect(out.ms).toBe(DEFAULT_STALL_MS);
      expect(out.problem).toContain(STALL_VARIABLE);
    }
  });
});
