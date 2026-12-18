/** Phase 6, milestone 16: `dawg.settings` says which process runs the dawgs' work. */
import { describe, expect, it } from "vitest";
import { DawgHostSchema } from "./dawg-host.ts";
import { methods } from "./methods.ts";

const result = methods["dawg.settings"].result;

describe("the host in dawg.settings", () => {
  it("is optional, so an older engine's answer still reads", () => {
    expect(result.safeParse({ settings: { order: [] }, problem: null }).success).toBe(true);
  });

  it("names the process that holds the lock, and the battery", () => {
    const host = {
      here: false,
      holder: {
        pid: 4242,
        host: "studio.local",
        since: "2026-12-16T09:00:00.000Z",
        by: "app",
        lock: "/d/dawgs/host.lock",
      },
      problem: null,
      onBattery: true,
    };
    expect(result.parse({ settings: { order: [] }, problem: null, host }).host).toEqual(host);
    expect(
      DawgHostSchema.parse({ here: true, holder: null, problem: null, onBattery: false }).here,
    ).toBe(true);
  });

  it("refuses a holder it cannot name", () => {
    const holder = { pid: -1, host: "x", since: "now", by: "app", lock: "/l" };
    expect(
      DawgHostSchema.safeParse({ here: false, holder, problem: null, onBattery: false }).success,
    ).toBe(false);
    const by = { pid: 1, host: "x", since: "now", by: "launchd", lock: "/l" };
    expect(
      DawgHostSchema.safeParse({ here: false, holder: by, problem: null, onBattery: false })
        .success,
    ).toBe(false);
  });
});
