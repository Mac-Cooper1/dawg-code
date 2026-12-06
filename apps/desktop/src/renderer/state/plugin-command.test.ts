/**
 * `/plugin` typed in the composer opens Settings → Plugins (the engine's command only lists, for
 * clients without Settings), and the page's requests reach the engine with what the person chose.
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
  { name: "plugin", description: "Install, update and remove plugins", argumentHint: null },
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

describe("/plugin", () => {
  it("opens Settings → Plugins instead of asking the engine", async () => {
    const { store, engine } = await started();
    store.getState().actions.setDraft(ID, "/plugin");
    await store.getState().actions.submit(ID, "/plugin");
    expect(store.getState().layout).toMatchObject({ view: "settings", settingsPage: "plugins" });
    expect(engine.callsOf("session.command")).toEqual([]);
    expect(engine.callsOf("session.prompt")).toEqual([]);
    expect(store.getState().ui.drafts[ID]).toBeUndefined();
  });

  it("with arguments, goes to the engine like any command", async () => {
    const { store, engine } = await started();
    await store.getState().actions.submit(ID, "/plugin list");
    expect(engine.callsOf("session.command")).toEqual([
      { sessionId: ID, name: "plugin", args: "list" },
    ]);
    expect(store.getState().layout.view).toBe("sessions");
  });
});

describe("Settings → Plugins' requests", () => {
  it("previews, then installs exactly that preview where the person chose", async () => {
    const { store, engine } = await started();
    const listing = await store.getState().actions.listPlugins(PROJECT);
    expect(listing).toMatchObject({ projectDir: PROJECT, storeDir: "/Users/me/.dawg/plugins" });
    const preview = await store.getState().actions.previewPlugin(PROJECT, "e2e-tools");
    expect(preview).toMatchObject({ previewId: "preview-1", name: "e2e-tools" });
    await store.getState().actions.installPlugin(PROJECT, "preview-1", "local");
    expect(engine.callsOf("plugins.preview")).toEqual([
      { projectDir: PROJECT, source: "e2e-tools" },
    ]);
    expect(engine.callsOf("plugins.install")).toEqual([
      { projectDir: PROJECT, previewId: "preview-1", scope: "local" },
    ]);
  });

  it("leaves the scope to the engine unless the person picked one", async () => {
    const { store, engine } = await started();
    await store.getState().actions.setPluginEnabled(PROJECT, "formatter@acme", false);
    await store.getState().actions.setPluginEnabled(PROJECT, "formatter@acme", true, "project");
    await store.getState().actions.updatePlugin(null, "formatter@acme");
    expect(engine.callsOf("plugins.setEnabled")).toEqual([
      { projectDir: PROJECT, id: "formatter@acme", enabled: false },
      { projectDir: PROJECT, id: "formatter@acme", enabled: true, scope: "project" },
    ]);
    expect(engine.callsOf("plugins.update")).toEqual([{ projectDir: null, id: "formatter@acme" }]);
  });

  it("gives the engine's sentence back when a request fails", async () => {
    const { store, engine } = await started();
    engine.overrides["plugins.install"] = () => {
      throw new Error("That preview is gone; preview the plugin again");
    };
    const installed = await store.getState().actions.installPlugin(PROJECT, "old", "user");
    expect(installed).toEqual({ error: "That preview is gone; preview the plugin again." });
  });
});
