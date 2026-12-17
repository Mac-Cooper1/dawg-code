/**
 * A store on the real runtime, connected to an engine-like object over the fake bridge's ports
 * (Phase 6: the Dawgs tab's tests, on the mock engine). `stopConnected` ends every one made.
 */
import { createMessagePortTransport, type MessagePortLike } from "@dawg/protocol";
import { vi } from "vitest";
import type { MockEngine } from "../../../mock-engine/index.ts";
import type { ResolvedTheme, WindowState } from "../../../shared/bridge.ts";
import { type AppStoreApi, createAppStore } from "../store.ts";
import { createFakeBridge, type FakeBridge } from "./fake-bridge.ts";

const open: { stop(): void }[] = [];

/** The mock engine, or the fake one (which serves the mock engine's dawgs and records calls). */
export type EngineLike = MockEngine | { serve(port: MessagePort): void };

/** A store connected to `engine`, started, with the roster read. */
export async function connectedStore(
  engine: EngineLike,
  windowState: Partial<WindowState> = {},
  theme: ResolvedTheme = "dark",
): Promise<{ store: AppStoreApi; bridge: FakeBridge }> {
  const bridge = createFakeBridge({
    settings: { appearance: theme },
    engine: {
      serve: (port) => {
        if ("serve" in engine) engine.serve(port);
        else engine.connect(createMessagePortTransport(port as unknown as MessagePortLike));
      },
    },
    windowState,
  });
  const store = createAppStore({ bridge });
  open.push({
    stop: () => {
      store.getState().actions.stop();
      bridge.close();
    },
  });
  await store.getState().actions.start();
  await vi.waitFor(() => {
    if (store.getState().dawgs.phase !== "ready") throw new Error("The roster is not in yet.");
  });
  return { store, bridge };
}


export function stopConnected(): void {
  for (const one of open.splice(0)) one.stop();
}
