/**
 * Round 4: `/memory import` typed in the composer opens Settings → Project setup on the import of
 * Claude Code's memory for the session's project (the engine's command lists it as text, for
 * clients without Settings), and the page's requests reach the engine.
 */
import type { CommandInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeBridge, type FakeBridge } from "./__fixtures__/fake-bridge.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import { PROJECT } from "./__fixtures__/streams.ts";
import { type AppStoreApi, createAppStore } from "./store.ts";

const ID = "s1";

const COMMANDS: CommandInfo[] = [
  { name: "help", description: "Show help", argumentHint: null },
  { name: "memory", description: "Show the memory folder", argumentHint: null },
];

const harnesses: { store: AppStoreApi; bridge: FakeBridge }[] = [];

afterEach(() => {
  for (const { store, bridge } of harnesses.splice(0)) {
    store.getState().actions.stop();
    bridge.close();
  }
});

async function started() {
  const engine = new FakeEngine();
  engine.addSession(
    ID,
    { title: "Fix the split", projectDir: PROJECT, cwd: PROJECT },
    { commands: COMMANDS },
  );
  const bridge = createFakeBridge({ engine, windowState: { selectedSessionId: ID } });
  const store = createAppStore({ bridge });
  harnesses.push({ store, bridge });
  await store.getState().actions.start();
  await vi.waitFor(() => expect(store.getState().sessions[ID]?.loaded).toBe(true));
  return { engine, bridge, store };
}

describe("/memory import", () => {
  it("opens Settings → Project setup on the import instead of asking the engine", async () => {
    const { store, engine } = await started();
    store.getState().actions.setDraft(ID, "/memory import");
    await store.getState().actions.submit(ID, "/memory import");
    expect(store.getState().layout).toMatchObject({ view: "settings", settingsPage: "setup" });
    expect(store.getState().ui.memoryImport).toBe(PROJECT);
    expect(engine.callsOf("session.command")).toEqual([]);
    expect(engine.callsOf("memory.import")).toEqual([]);
    expect(store.getState().ui.drafts[ID]).toBeUndefined();
    // The page takes it once.
    store.getState().actions.showMemoryImport(null);
    expect(store.getState().ui.memoryImport).toBeNull();
  });

  it("with a code, goes to the engine like any command", async () => {
    const { store, engine } = await started();
    await store.getState().actions.submit(ID, "/memory import mem-1a2b");
    expect(engine.callsOf("session.command")).toEqual([
      { sessionId: ID, name: "memory", args: "import mem-1a2b" },
    ]);
    expect(store.getState().layout.view).toBe("sessions");
  });
});

describe("Settings → Project setup's memory requests", () => {
  it("shows what the import would copy, then copies exactly that", async () => {
    const { store, engine } = await started();
    const plan = await store.getState().actions.previewMemoryImport(PROJECT);
    expect(plan).toMatchObject({ projectDir: PROJECT, hash: "mem-1a2b" });
    const done = await store.getState().actions.importMemory(PROJECT, "mem-1a2b");
    expect(done).toMatchObject({ copied: 1 });
    expect(engine.callsOf("memory.importPreview")).toEqual([{ projectDir: PROJECT }]);
    expect(engine.callsOf("memory.import")).toEqual([{ projectDir: PROJECT, hash: "mem-1a2b" }]);
  });

  it("gives the engine's sentence back when the import is refused", async () => {
    const { store, engine } = await started();
    engine.overrides["memory.import"] = () => {
      throw new Error("Claude Code's memory or dawg's changed since it was shown");
    };
    expect(await store.getState().actions.importMemory(PROJECT, "old")).toEqual({
      error: "Claude Code's memory or dawg's changed since it was shown.",
    });
  });
});
