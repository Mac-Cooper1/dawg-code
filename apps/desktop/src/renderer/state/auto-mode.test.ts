/**
 * Auto mode in the app's store (Phase 5, round 7): Shift+Tab's cycle reaches auto after plan;
 * when the engine refuses it (no working sandbox) a notice says why and leads to the setting, the
 * session keeps its mode, and the next press goes on past auto. A call auto mode's check let run
 * keeps what the check said.
 */
import { ErrorCodes, RpcError } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeBridge, type FakeBridge } from "./__fixtures__/fake-bridge.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import { type AppStoreApi, createAppStore } from "./store.ts";

interface Harness {
  engine: FakeEngine;
  bridge: FakeBridge;
  store: AppStoreApi;
}

const harnesses: Harness[] = [];

afterEach(() => {
  for (const { store, bridge } of harnesses.splice(0)) {
    store.getState().actions.stop();
    bridge.close();
  }
});

async function started(engine: FakeEngine): Promise<Harness> {
  const bridge = createFakeBridge({ engine });
  const store = createAppStore({ bridge });
  const harness = { engine, bridge, store };
  harnesses.push(harness);
  await store.getState().actions.start();
  return harness;
}

const REFUSAL =
  "Auto mode needs the sandbox on and working. The sandbox is off. Turn the sandbox on, then choose auto mode again.";

describe("Shift+Tab and auto mode", () => {
  it("cycles into auto after plan, and back to default after it", async () => {
    const engine = new FakeEngine();
    engine.addSession("s1", { mode: "plan" });
    const h = await started(engine);
    await vi.waitFor(() => expect(h.store.getState().sessions.s1?.summary.mode).toBe("plan"));
    await h.store.getState().actions.cycleMode("s1");
    expect(engine.callsOf("session.setMode").at(-1)).toEqual({ sessionId: "s1", mode: "auto" });
    await vi.waitFor(() => expect(h.store.getState().sessions.s1?.summary.mode).toBe("auto"));
    await h.store.getState().actions.cycleMode("s1");
    expect(engine.callsOf("session.setMode").at(-1)).toEqual({ sessionId: "s1", mode: "default" });
  });

  it("moves one mode on for each press, however quick", async () => {
    const engine = new FakeEngine();
    engine.addSession("s1", { mode: "default" });
    const h = await started(engine);
    await vi.waitFor(() => expect(h.store.getState().sessions.s1?.summary.mode).toBe("default"));
    const { cycleMode } = h.store.getState().actions;
    await Promise.all([cycleMode("s1"), cycleMode("s1")]);
    expect(engine.callsOf("session.setMode").map((call) => call.mode)).toEqual([
      "acceptEdits",
      "plan",
    ]);
    expect(h.store.getState().sessions.s1?.summary.mode).toBe("plan");
  });

  it("goes past a refused auto mode when the next press comes before the refusal", async () => {
    const engine = new FakeEngine();
    engine.addSession("s1", { mode: "plan" });
    engine.overrides["session.setMode"] = (params) => {
      if (params.mode === "auto") throw new RpcError(ErrorCodes.InvalidState, REFUSAL);
      return { mode: params.mode };
    };
    const h = await started(engine);
    await vi.waitFor(() => expect(h.store.getState().sessions.s1?.summary.mode).toBe("plan"));
    const { cycleMode } = h.store.getState().actions;
    await Promise.all([cycleMode("s1"), cycleMode("s1")]);
    expect(engine.callsOf("session.setMode").map((call) => call.mode)).toEqual(["auto", "default"]);
  });

  it("says why auto mode was refused, keeps the mode, and goes past auto next time", async () => {
    const engine = new FakeEngine();
    engine.addSession("s1", { mode: "plan" });
    engine.overrides["session.setMode"] = (params) => {
      if (params.mode === "auto") throw new RpcError(ErrorCodes.InvalidState, REFUSAL);
      return { mode: params.mode };
    };
    const h = await started(engine);
    await vi.waitFor(() => expect(h.store.getState().sessions.s1?.summary.mode).toBe("plan"));
    await h.store.getState().actions.cycleMode("s1");
    const notice = h.store.getState().notices.at(-1);
    expect(notice?.text).toBe(`Could not change the mode: ${REFUSAL}`);
    expect(notice?.tone).toBe("error");
    expect(h.store.getState().sessions.s1?.summary.mode).toBe("plan");
    // The notice leads to Settings → Permissions, where the sandbox is turned on.
    expect(notice?.action?.label).toBe("Open Permissions");
    notice?.action?.run();
    expect(h.store.getState().layout).toMatchObject({
      view: "settings",
      settingsPage: "permissions",
    });
    // The next press goes on to default rather than asking for auto again.
    await h.store.getState().actions.cycleMode("s1");
    expect(engine.callsOf("session.setMode").at(-1)).toEqual({ sessionId: "s1", mode: "default" });
  });

  it("refuses from the menu too, with the same notice", async () => {
    const engine = new FakeEngine();
    engine.addSession("s1");
    engine.overrides["session.setMode"] = () => {
      throw new RpcError(ErrorCodes.InvalidState, REFUSAL);
    };
    const h = await started(engine);
    await h.store.getState().actions.setMode("s1", "auto");
    expect(h.store.getState().notices.at(-1)?.text).toContain("The sandbox is off.");
    // Other refusals have no settings link.
    await h.store.getState().actions.setMode("s1", "plan");
    expect(h.store.getState().notices.at(-1)?.action).toBeUndefined();
  });
});

describe("a call auto mode's check let run", () => {
  it("keeps the check's reason on the tool item", async () => {
    const engine = new FakeEngine();
    engine.addSession("s1", { mode: "auto" });
    const h = await started(engine);
    h.store.getState().actions.selectSession("s1");
    await vi.waitFor(() => expect(h.store.getState().sessions.s1?.loaded).toBe(true));
    engine.emit("s1", "turn.started", {
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "Run the tests" }], mentions: [] },
      command: null,
    });
    engine.emit("s1", "message.finished", {
      turnId: "t1",
      messageId: "m1",
      text: "",
      reasoning: null,
      toolCalls: [{ toolCallId: "c1", toolName: "Bash" }],
    });
    engine.emit("s1", "tool.started", {
      turnId: "t1",
      messageId: "m1",
      toolCallId: "c1",
      toolName: "Bash",
      input: { command: "npm test" },
    });
    const check = {
      decision: "allow" as const,
      reason: "You asked for the tests.",
      answered: true,
    };
    engine.emit("s1", "tool.finished", {
      turnId: "t1",
      toolCallId: "c1",
      toolName: "Bash",
      outcome: "success",
      content: [{ type: "text", text: "ok" }],
      display: null,
      durationMs: 5,
      autoMode: check,
    });
    await vi.waitFor(() => {
      const tool = h.store.getState().transcripts.s1?.find((item) => item.kind === "tool");
      expect(tool).toMatchObject({ kind: "tool", state: "success", autoMode: check });
    });
  });
});
