/**
 * Phase 6, milestone 16: the offer to keep dawgs working and open at login is made once, at the
 * first approved job, whether or not the person answers it; and the settings of working while the
 * person is away go through the bridge as the others do.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopSettings } from "../../shared/bridge.ts";
import { createFakeBridge } from "./__fixtures__/fake-bridge.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import { createAppStore } from "./store.ts";

const started: (() => void)[] = [];
afterEach(() => {
  for (const stop of started.splice(0)) stop();
});

async function setup(settings: Partial<DesktopSettings>) {
  const bridge = createFakeBridge({ engine: new FakeEngine(), settings });
  const store = createAppStore({ bridge });
  started.push(() => {
    store.getState().actions.stop();
    bridge.close();
  });
  await store.getState().actions.start();
  return { bridge, store, actions: store.getState().actions };
}

/** The request whose card made the first job. */
const FIRST = "p-first";

describe("the offer at the first job", () => {
  it("shows once, is kept as made at once, and never shows again", async () => {
    const { bridge, store, actions } = await setup({});
    expect(store.getState().awayOffer).toBeNull();
    expect(actions.offerBackgroundWork(FIRST)).toBe(true);
    expect(store.getState().awayOffer).toBe(FIRST);
    await vi.waitFor(() => expect(bridge.settingsUpdates).toEqual([{ awayOfferMade: true }]));
    actions.endBackgroundOffer();
    expect(store.getState().awayOffer).toBeNull();
    expect(actions.offerBackgroundWork("p-second")).toBe(false);
    expect(store.getState().awayOffer).toBeNull();
  });

  it("is not made after a restart, nor with both on already", async () => {
    const made = await setup({ awayOfferMade: true });
    expect(made.actions.offerBackgroundWork(FIRST)).toBe(false);
    const both = await setup({ keepDawgsWorking: true, openAtLogin: true });
    expect(both.actions.offerBackgroundWork(FIRST)).toBe(false);
    expect(both.bridge.settingsUpdates).toEqual([]);
    const one = await setup({ openAtLogin: true });
    expect(one.actions.offerBackgroundWork(FIRST)).toBe(true);
  });
});

describe("working while the person is away", () => {
  it("saves each switch as the others are saved", async () => {
    const { bridge, store, actions } = await setup({});
    await actions.setAwaySettings({ keepDawgsWorking: true });
    await actions.setAwaySettings({ pauseOnBattery: false });
    expect(bridge.settingsUpdates).toEqual([{ keepDawgsWorking: true }, { pauseOnBattery: false }]);
    expect(store.getState().settings).toMatchObject({
      keepDawgsWorking: true,
      pauseOnBattery: false,
    });
  });
});
