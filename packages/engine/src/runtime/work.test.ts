/**
 * Round 9 (review): a session's request time, measured in the client from sending to the end of
 * the reply, an error or an abort, and passed on to the parent session's totals.
 */
import { describe, expect, it } from "vitest";
import type { ModelClient, ModelRequest, ModelStreamEvent } from "../contracts/model.ts";
import { SessionWork, timedClient } from "./work.ts";

/** A client whose replies take `steps` ticks of a fake clock, then end, or fail. */
function fakeClient(clock: { now: number }, steps: number, fail = false): ModelClient {
  return {
    endpoint: { model: "m", contextWindow: 1000 } as unknown as ModelClient["endpoint"],
    countTokens: async () => null,
    async *stream(): AsyncGenerator<ModelStreamEvent> {
      for (let i = 0; i < steps; i += 1) {
        clock.now += 100;
        yield { type: "text", delta: "x" } as unknown as ModelStreamEvent;
      }
      if (fail) throw new Error("connection reset");
      yield { type: "finished" } as unknown as ModelStreamEvent;
    },
  };
}

const request = { messages: [], tools: [] } as unknown as ModelRequest;

describe("the time spent waiting for the model's replies", () => {
  it("counts each request from sending to its last byte, without the server's timings", async () => {
    const clock = { now: 0 };
    const work = new SessionWork();
    const client = timedClient(fakeClient(clock, 5), work, () => clock.now);
    for await (const _ of client.stream(request)) {
      // read it all
    }
    expect(work.apiDurationMs).toBe(500);
    for await (const _ of client.stream(request)) {
      // a second request adds to it
    }
    expect(work.apiDurationMs).toBe(1000);
  });

  it("counts a request that failed, and one the reader stopped (an abort)", async () => {
    const clock = { now: 0 };
    const work = new SessionWork();
    const failing = timedClient(fakeClient(clock, 3, true), work, () => clock.now);
    await expect(
      (async () => {
        for await (const _ of failing.stream(request)) {
          // until it throws
        }
      })(),
    ).rejects.toThrow("connection reset");
    expect(work.apiDurationMs).toBe(300);
    const long = timedClient(fakeClient(clock, 10), work, () => clock.now);
    let read = 0;
    for await (const _ of long.stream(request)) {
      read += 1;
      if (read === 2) break;
    }
    expect(work.apiDurationMs).toBe(500);
  });

  it("adds a subagent's time and lines to its parent's, and its parent's parent's", () => {
    const session = new SessionWork();
    const agent = new SessionWork(session);
    const nested = new SessionWork(agent);
    nested.addApiTime(250.4);
    nested.addLines(4, 1);
    agent.addApiTime(100);
    session.addLines(2, 0);
    expect([session.apiDurationMs, session.linesAdded, session.linesRemoved]).toEqual([350, 6, 1]);
    expect([agent.apiDurationMs, agent.linesAdded]).toEqual([350, 4]);
    // Nonsense adds nothing.
    session.addApiTime(Number.NaN);
    session.addApiTime(-5);
    session.addLines(-1, Number.POSITIVE_INFINITY);
    expect([session.apiDurationMs, session.linesAdded, session.linesRemoved]).toEqual([350, 6, 1]);
  });
});
