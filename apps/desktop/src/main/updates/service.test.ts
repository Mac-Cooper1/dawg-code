/**
 * The updater with a fake Squirrel and fake timers: when it checks, what it offers on each
 * channel, how a download becomes ready, and that a copy that may not update never touches
 * Squirrel or the network.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateChannel, UpdateState, UpdateUnsupported } from "../../shared/updates.ts";
import { FeedError } from "./feed.ts";
import {
  CHANNEL_CHANGE_MS,
  CHECK_INTERVAL_MS,
  createUpdateService,
  FIRST_CHECK_MS,
  type UpdateServiceDeps,
} from "./service.ts";

class FakeSquirrel extends EventEmitter {
  feedUrls: { url: string; serverType?: string }[] = [];
  checks = 0;
  installs = 0;
  setFeedURL(options: { url: string; serverType?: "json" | "default" }): void {
    this.feedUrls.push(options);
  }
  checkForUpdates(): void {
    this.checks += 1;
  }
  quitAndInstall(): void {
    this.installs += 1;
  }
}

interface Harness {
  squirrel: FakeSquirrel;
  feeds: Record<UpdateChannel, string>;
  feedReads: string[];
  channel: UpdateChannel;
  states: UpdateState[];
  service: ReturnType<typeof createUpdateService>;
}

function harness(
  options: {
    current?: string;
    unsupported?: UpdateUnsupported | null;
    feeds?: Partial<Record<UpdateChannel, string>>;
    channel?: UpdateChannel;
    readFeed?: UpdateServiceDeps["readFeed"];
  } = {},
): Harness {
  const squirrel = new FakeSquirrel();
  const h = {
    squirrel,
    feeds: { stable: "1.2.0", beta: "1.3.0-beta.1", ...options.feeds },
    feedReads: [] as string[],
    channel: options.channel ?? "stable",
    states: [] as UpdateState[],
  } as Omit<Harness, "service"> as Harness;
  h.service = createUpdateService({
    currentVersion: options.current ?? "1.2.0",
    arch: "arm64",
    support: async () => (options.unsupported === undefined ? null : options.unsupported),
    channel: async () => h.channel,
    readFeed:
      options.readFeed ??
      (async (url, channel) => {
        h.feedReads.push(url);
        return { version: h.feeds[channel] };
      }),
    autoUpdater: squirrel,
    log: () => undefined,
  });
  h.service.onState((state) => h.states.push(state));
  return h;
}

/** Lets the service's promises settle under fake timers. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-06T09:00:00Z") });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a copy that may not update", () => {
  for (const reason of ["development", "unsigned", "test", "not-in-applications"] as const) {
    it(`never sets a feed or checks (${reason})`, async () => {
      const h = harness({ unsupported: reason, feeds: { stable: "9.0.0" } });
      await h.service.start();
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 3);
      const state = await h.service.check();
      expect(state.unsupported).toBe(reason);
      expect(state.status).toBe("idle");
      expect(h.feedReads).toEqual([]);
      expect(h.squirrel.feedUrls).toEqual([]);
      expect(h.squirrel.checks).toBe(0);
      expect(h.squirrel.listenerCount("update-downloaded")).toBe(0);
      expect(h.service.restart()).toBe(false);
      h.service.settingsChanged({ updateChannel: "beta" });
      await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_MS * 2);
      expect(h.feedReads).toEqual([]);
    });
  }

  it("treats a support check that fails as unsigned", async () => {
    const squirrel = new FakeSquirrel();
    const service = createUpdateService({
      currentVersion: "1.0.0",
      arch: "arm64",
      support: async () => {
        throw new Error("codesign crashed");
      },
      channel: async () => "stable",
      readFeed: async () => ({ version: "2.0.0" }),
      autoUpdater: squirrel,
      log: () => undefined,
    });
    await service.start();
    expect(service.state().unsupported).toBe("unsigned");
    expect(squirrel.feedUrls).toEqual([]);
  });

  it("says platform for an architecture dawg-code is not built for", async () => {
    const squirrel = new FakeSquirrel();
    const support = vi.fn(async () => null);
    const service = createUpdateService({
      currentVersion: "1.0.0",
      arch: null,
      support,
      channel: async () => "stable",
      readFeed: async () => ({ version: "2.0.0" }),
      autoUpdater: squirrel,
      log: () => undefined,
    });
    await service.start();
    expect(service.state().unsupported).toBe("platform");
    expect(support).not.toHaveBeenCalled();
  });
});

describe("the schedule", () => {
  it("checks a couple of minutes after launch, then daily", async () => {
    const h = harness();
    await h.service.start();
    expect(h.service.state()).toMatchObject({ status: "idle", unsupported: null });
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS - 1000);
    expect(h.feedReads).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.feedReads).toHaveLength(1);
    expect(h.service.state().status).toBe("up-to-date");
    expect(h.service.state().checkedAt).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS - 1000);
    expect(h.feedReads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.feedReads).toHaveLength(2);
  });

  it("goes by the wall clock, so a Mac that slept checks when it wakes", async () => {
    const h = harness();
    await h.service.start();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(h.feedReads).toHaveLength(1);
    // A day passes on the clock while timers stand still (asleep).
    vi.setSystemTime(Date.now() + CHECK_INTERVAL_MS);
    // At most an hour later it notices.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.feedReads).toHaveLength(2);
  });

  it("checks on demand, once however often it is asked", async () => {
    let release: (() => void) | null = null;
    const h = harness({
      readFeed: (url) =>
        new Promise((resolve) => {
          h.feedReads.push(url);
          release = () => resolve({ version: "1.2.0" });
        }),
    });
    await h.service.start();
    const first = h.service.check();
    const second = h.service.check();
    await settle();
    expect(h.feedReads).toHaveLength(1);
    expect(h.service.state().status).toBe("checking");
    (release as unknown as () => void)();
    expect((await first).status).toBe("up-to-date");
    expect((await second).status).toBe("up-to-date");
    // The scheduled first check was replaced by this one: the next is a day away.
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(h.feedReads).toHaveLength(1);
  });

  it("checks soon after the channel changes", async () => {
    const h = harness();
    await h.service.start();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(h.feedReads).toEqual([
      "https://github.com/Mac-Cooper1/dawg-code/releases/download/update-feeds/stable-arm64.json",
    ]);
    h.channel = "beta";
    h.service.settingsChanged({ updateChannel: "beta" });
    expect(h.service.state().channel).toBe("beta");
    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_MS);
    expect(h.feedReads[1]).toBe(
      "https://github.com/Mac-Cooper1/dawg-code/releases/download/update-feeds/beta-arm64.json",
    );
    expect(h.service.state()).toMatchObject({
      status: "downloading",
      availableVersion: "1.3.0-beta.1",
    });
  });

  it("a failed check says why and tries again the next day", async () => {
    let fail = true;
    const h = harness({
      readFeed: async () => {
        if (fail) throw new FeedError("Could not reach the update server.");
        return { version: "1.2.0" };
      },
    });
    await h.service.start();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(h.service.state()).toMatchObject({
      status: "failed",
      error: "Could not reach the update server.",
    });
    fail = false;
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(h.service.state()).toMatchObject({ status: "up-to-date", error: null });
  });
});

describe("what is offered", () => {
  it("never a version equal to or older than the running one", async () => {
    for (const offered of ["1.2.0", "1.1.9", "1.2.0-beta.3"]) {
      const h = harness({ current: "1.2.0", feeds: { stable: offered } });
      await h.service.start();
      await h.service.check();
      expect(h.service.state().status, offered).toBe("up-to-date");
      expect(h.squirrel.feedUrls, offered).toEqual([]);
    }
  });

  it("moves a beta to the release of the same version", async () => {
    const h = harness({ current: "1.3.0-beta.2", channel: "beta", feeds: { beta: "1.3.0" } });
    await h.service.start();
    await h.service.check();
    expect(h.squirrel.feedUrls).toEqual([
      {
        url: "https://github.com/Mac-Cooper1/dawg-code/releases/download/v1.3.0/update-arm64.json",
        serverType: "default",
      },
    ]);
  });

  it("hands Squirrel the chosen release's own file, built from the checked version", async () => {
    const h = harness({ feeds: { stable: "1.4.0" } });
    await h.service.start();
    const state = await h.service.check();
    expect(state).toMatchObject({ status: "downloading", availableVersion: "1.4.0" });
    expect(h.squirrel.feedUrls).toEqual([
      {
        url: "https://github.com/Mac-Cooper1/dawg-code/releases/download/v1.4.0/update-arm64.json",
        serverType: "default",
      },
    ]);
    expect(h.squirrel.checks).toBe(1);
  });
});

describe("downloading and installing", () => {
  it("is ready when Squirrel has downloaded, stops checking, and installs only when asked", async () => {
    const h = harness({ feeds: { stable: "1.4.0" } });
    await h.service.start();
    await h.service.check();
    expect(h.service.restart()).toBe(false);
    // Asked again while downloading: Squirrel is not asked twice.
    await h.service.check();
    expect(h.squirrel.checks).toBe(1);

    h.squirrel.emit("update-downloaded", {}, "", "dawg-code 1.4.0", new Date(), "");
    expect(h.service.state()).toMatchObject({ status: "ready", availableVersion: "1.4.0" });
    expect(h.squirrel.installs).toBe(0);

    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 3);
    await h.service.check();
    h.service.settingsChanged({ updateChannel: "beta" });
    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_MS * 2);
    expect(h.feedReads).toHaveLength(1);
    expect(h.squirrel.checks).toBe(1);
    // Still ready on the new channel: Squirrel installs it on quit whatever the channel says.
    expect(h.service.state().status).toBe("ready");

    expect(h.service.restart()).toBe(true);
    expect(h.squirrel.installs).toBe(1);
  });

  it("reports Squirrel's error in one line and tries again the next day", async () => {
    const h = harness({ feeds: { stable: "1.4.0" } });
    await h.service.start();
    await h.service.check();
    h.squirrel.emit(
      "error",
      new Error(
        "Code signature at URL file:///… did not pass validation:\n  code failed to satisfy specified code requirement(s)",
      ),
    );
    const state = h.service.state();
    expect(state.status).toBe("failed");
    expect(state.error).not.toMatch(/\n/);
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(h.squirrel.checks).toBe(2);
  });

  it("ignores a stray Squirrel error while nothing was asked", async () => {
    const h = harness();
    await h.service.start();
    h.squirrel.emit("error", new Error("stray"));
    expect(h.service.state().status).toBe("idle");
  });

  it("is up to date when the release's file offers nothing", async () => {
    const h = harness({ feeds: { stable: "1.4.0" } });
    await h.service.start();
    await h.service.check();
    h.squirrel.emit("update-not-available");
    expect(h.service.state()).toMatchObject({ status: "up-to-date", availableVersion: null });
  });

  it("tells listeners each step", async () => {
    const h = harness({ feeds: { stable: "1.4.0" } });
    await h.service.start();
    await h.service.check();
    h.squirrel.emit("update-downloaded", {}, "", "", new Date(), "");
    expect(h.states.map((state) => state.status)).toEqual([
      "idle",
      "checking",
      "downloading",
      "ready",
    ]);
  });
});

describe("close", () => {
  it("stops the schedule", async () => {
    const h = harness();
    await h.service.start();
    h.service.close();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 2);
    expect(h.feedReads).toEqual([]);
  });
});
