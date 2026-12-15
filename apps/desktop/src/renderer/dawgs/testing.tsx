/**
 * The Dawgs tab's tests run the whole window on the real store, against the mock engine and one
 * of its teams (mock-engine/dawg-team.ts), over the fake bridge's message ports. Imported by tests
 * only.
 */
import { act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach } from "vitest";
import type { MockTeamName } from "../../mock-engine/dawg-team.ts";
import { createMockEngine, type MockEngine } from "../../mock-engine/index.ts";
import type { ResolvedTheme, WindowState } from "../../shared/bridge.ts";
import { App } from "../app/App.tsx";
import { PlatformProvider } from "../app/platform.tsx";
import { setBridgeForTests } from "../bridge/index.ts";
import { connectedStore, type EngineLike, stopConnected } from "../state/__fixtures__/connected.ts";
import type { FakeBridge } from "../state/__fixtures__/fake-bridge.ts";
import { HOME } from "../state/__fixtures__/streams.ts";
import { type AppStoreApi, AppStoreProvider } from "../state/store.ts";
import { renderInTheme } from "../test/render.tsx";

const engines: MockEngine[] = [];

afterEach(() => {
  stopConnected();
  for (const engine of engines.splice(0)) engine.dispose();
  setBridgeForTests(null);
});

export interface DawgsWindow {
  store: AppStoreApi;
  bridge: FakeBridge;
  engine: EngineLike;
  user: ReturnType<typeof userEvent.setup>;
  /** Runs `change` on the engine as another window would: a second connection of its own. */
  elsewhere(): Promise<AppStoreApi>;
}

/** The window on the Dawgs side, in a theme, with a team or nobody. */
export async function dawgsWindow(
  theme: ResolvedTheme,
  team: MockTeamName | null,
  windowState: Partial<WindowState> = {},
  /** Another engine in place of the mock one, as the fake engine with a team. */
  given?: EngineLike,
): Promise<DawgsWindow> {
  const mock = createMockEngine({ homeDir: HOME, speed: Number.POSITIVE_INFINITY, dawgs: team });
  engines.push(mock);
  const engine = given ?? mock;
  const { store, bridge } = await connectedStore(
    engine,
    {
      dawgs: {
        shown: true,
        dawgId: null,
        page: "chat",
        chatId: null,
        chatOwners: {},
      },
      ...windowState,
    },
    theme,
  );
  setBridgeForTests(bridge);
  await act(async () => {
    renderInTheme(
      <PlatformProvider os="darwin">
        <AppStoreProvider store={store}>
          <App />
        </AppStoreProvider>
      </PlatformProvider>,
      theme,
    );
  });
  return {
    store,
    bridge,
    engine,
    user: userEvent.setup({ pointerEventsCheck: 0 }),
    elsewhere: async () => (await connectedStore(engine)).store,
  };
}
