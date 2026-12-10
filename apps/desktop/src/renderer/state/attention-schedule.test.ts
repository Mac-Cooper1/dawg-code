/**
 * Round 8: a notification when a scheduled prompt or loop starts a run while the window is
 * hidden, in the schedule's words and never its prompt; nothing while the window shows.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeBridge, type FakeBridge } from "./__fixtures__/fake-bridge.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import { ATTENTION_BODY, type AttentionWatcher, createAttentionWatcher } from "./attention.ts";
import { type AppStoreApi, createAppStore } from "./store.ts";

interface Harness {
  bridge: FakeBridge;
  store: AppStoreApi;
  watcher: AttentionWatcher;
  view: { hidden: boolean };
}

const harnesses: Harness[] = [];

afterEach(() => {
  for (const { store, bridge, watcher } of harnesses.splice(0)) {
    watcher.dispose();
    store.getState().actions.stop();
    bridge.close();
  }
});

async function setup(engine: FakeEngine, hidden: boolean): Promise<Harness> {
  const bridge = createFakeBridge({ engine });
  const store = createAppStore({ bridge });
  const view = { hidden };
  const watcher = createAttentionWatcher({
    store,
    notifications: bridge.notifications,
    isWindowFocused: () => false,
    isWindowHidden: () => view.hidden,
    badgeDelayMs: 5,
  });
  const harness = { bridge, store, watcher, view };
  harnesses.push(harness);
  await store.getState().actions.start();
  await vi.waitFor(() => expect(store.getState().sessions.s1?.loaded).toBe(true));
  return harness;
}

function scheduledTurn(
  engine: FakeEngine,
  turnId: string,
  origin: { loop: "fixed" | "self-paced" | null; durable?: true },
): void {
  engine.emit("s1", "session.status", { status: "working", waitingOn: null, message: null });
  engine.emit("s1", "turn.started", {
    turnId,
    prompt: { content: [{ type: "text", text: "check the secret deploy" }], mentions: [] },
    command: null,
    origin: {
      kind: "schedule",
      scheduleId: "a1b2c3d4",
      humanSchedule: origin.loop === null ? "at 09:03 on weekdays" : "every 5 minutes",
      ...origin,
    },
  });
}

function typedTurn(engine: FakeEngine, turnId: string): void {
  engine.emit("s1", "session.status", { status: "working", waitingOn: null, message: null });
  engine.emit("s1", "turn.started", {
    turnId,
    prompt: { content: [{ type: "text", text: "Fix the split" }], mentions: [] },
    command: null,
  });
}

function finish(engine: FakeEngine, turnId: string): void {
  engine.emit("s1", "turn.finished", {
    turnId,
    stopReason: "interrupted",
    finalText: null,
    error: null,
    durationMs: 10,
  });
  engine.emit("s1", "session.status", { status: "idle", waitingOn: null, message: null });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

describe("a scheduled run starting", () => {
  it("is told while the window is hidden, in the schedule's words", async () => {
    const engine = new FakeEngine();
    engine.addSession("s1", { title: "Watch the deploy" });
    const harness = await setup(engine, true);

    scheduledTurn(engine, "t1", { loop: "fixed" });
    await vi.waitFor(() =>
      expect(harness.bridge.notificationsShown).toEqual([
        {
          sessionId: "s1",
          reason: "scheduled",
          title: "Watch the deploy",
          body: `${ATTENTION_BODY.scheduled}: Loop, every 5 minutes`,
        },
      ]),
    );
    // Never the prompt: a notification can show on a locked screen.
    expect(JSON.stringify(harness.bridge.notificationsShown)).not.toContain("secret");

    finish(engine, "t1");
    scheduledTurn(engine, "t2", { loop: null, durable: true });
    await vi.waitFor(() => expect(harness.bridge.notificationsShown).toHaveLength(2));
    expect(harness.bridge.notificationsShown[1]?.body).toBe(
      `${ATTENTION_BODY.scheduled}: Durable scheduled prompt, at 09:03 on weekdays`,
    );
  });

  it("is not told while the window shows, nor for a turn the person typed", async () => {
    const engine = new FakeEngine();
    engine.addSession("s1", { title: "Watch the deploy" });
    const harness = await setup(engine, false);

    scheduledTurn(engine, "t1", { loop: "self-paced" });
    await settle();
    expect(harness.bridge.notificationsShown).toEqual([]);

    finish(engine, "t1");
    harness.view.hidden = true;
    typedTurn(engine, "t2");
    await settle();
    expect(harness.bridge.notificationsShown).toEqual([]);
  });
});
