/**
 * Round 9: the review of auto mode's rules through the store and the protocol: it waits longer
 * than the engine's own two minutes (not the connection's 30-second default), and aborting its
 * signal cancels the request, so the engine's handler is told to stop (its own signal aborts).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createFakeBridge, type FakeBridge } from "./__fixtures__/fake-bridge.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import { autoModeRuleActions, CRITIQUE_REQUEST_TIMEOUT_MS } from "./auto-mode-rules.ts";
import { type AppStoreApi, createAppStore } from "./store.ts";

const harnesses: { store: AppStoreApi; bridge: FakeBridge }[] = [];

afterEach(() => {
  for (const { store, bridge } of harnesses.splice(0)) {
    store.getState().actions.stop();
    bridge.close();
  }
});

async function started(engine: FakeEngine): Promise<AppStoreApi> {
  const bridge = createFakeBridge({ engine });
  const store = createAppStore({ bridge });
  harnesses.push({ store, bridge });
  await store.getState().actions.start();
  return store;
}

describe("stopping the review", () => {
  it("cancels the request, and the engine's handler is told to stop", async () => {
    const engine = new FakeEngine();
    let stopped = false;
    let reached = false;
    engine.overrides["autoMode.critique"] = (_params, rpc) =>
      new Promise((resolve) => {
        reached = true;
        rpc.signal.addEventListener("abort", () => {
          stopped = true;
          resolve({ kind: "failed", reason: "The review was stopped." });
        });
      });
    const store = await started(engine);
    const stop = new AbortController();
    const review = store.getState().actions.critiqueAutoMode(stop.signal);
    await expect.poll(() => reached).toBe(true);
    stop.abort();
    // The action never throws: it answers with a sentence, which the page does not show.
    expect(await review).toEqual({ error: expect.any(String) });
    await expect.poll(() => stopped).toBe(true);
  });

  it("waits longer than the engine's own limit on a review, and passes the signal on", async () => {
    const seen: unknown[] = [];
    const actions = autoModeRuleActions(async (method, _params, options) => {
      seen.push([method, options]);
      return { kind: "nothing", notes: [] } as never;
    }, String);
    const stop = new AbortController();
    await actions.critiqueAutoMode(stop.signal);
    await actions.critiqueAutoMode();
    expect(seen).toEqual([
      ["autoMode.critique", { timeoutMs: CRITIQUE_REQUEST_TIMEOUT_MS, signal: stop.signal }],
      ["autoMode.critique", { timeoutMs: CRITIQUE_REQUEST_TIMEOUT_MS }],
    ]);
    expect(CRITIQUE_REQUEST_TIMEOUT_MS).toBeGreaterThan(120_000);
  });
});
