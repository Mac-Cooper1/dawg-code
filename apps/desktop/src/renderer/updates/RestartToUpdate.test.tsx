import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { DawgBridge } from "../../shared/bridge.ts";
import type { UpdateState } from "../../shared/updates.ts";
import { createFakeUpdates } from "../bridge/fake-updates.ts";
import { setBridgeForTests } from "../bridge/index.ts";
import { type AppStoreApi, AppStoreProvider } from "../state/store.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { RestartToUpdate } from "./RestartToUpdate.tsx";

const READY: Partial<UpdateState> = {
  unsupported: null,
  status: "ready",
  availableVersion: "1.3.0",
};

/** A store with `working` sessions under way, as far as the button reads it. */
function storeWith(working: number): AppStoreApi {
  const sessions = Object.fromEntries(
    Array.from({ length: working }, (_, index) => [
      `s${index}`,
      { status: "working", activeTurnId: `t${index}` },
    ]),
  );
  return {
    getState: () => ({ sessions: { idle: { status: "idle", activeTurnId: null }, ...sessions } }),
  } as unknown as AppStoreApi;
}

function setup(theme: "dark" | "light", state: Partial<UpdateState>, working?: number) {
  const fake = createFakeUpdates({ currentVersion: "1.2.0", state });
  setBridgeForTests({ updates: fake.api } as unknown as DawgBridge);
  const button = <RestartToUpdate place="titlebar" />;
  renderInTheme(
    working === undefined ? (
      button
    ) : (
      <AppStoreProvider store={storeWith(working)}>{button}</AppStoreProvider>
    ),
    theme,
  );
  return fake;
}

const BUTTON = { name: "Restart to update to version 1.3.0" };

afterEach(() => {
  setBridgeForTests(null);
});

describe.each(THEMES)("Restart to update (%s)", (theme) => {
  it("shows nothing until an update is ready", async () => {
    const fake = setup(theme, {
      unsupported: null,
      status: "downloading",
      availableVersion: "1.3.0",
    });
    await fake.api.state();
    expect(screen.queryByRole("button", { name: /Restart to update/ })).not.toBeInTheDocument();
  });

  it("restarts at once when no session is working", async () => {
    const fake = setup(theme, READY, 0);
    await userEvent.click(await screen.findByRole("button", BUTTON));
    expect(fake.restarts).toBe(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("asks first when sessions are working, and Cancel leaves them be", async () => {
    const fake = setup(theme, READY, 2);
    await userEvent.click(await screen.findByRole("button", BUTTON));
    const dialog = screen.getByRole("alertdialog", { name: "Restart to update now?" });
    expect(dialog).toHaveTextContent("2 sessions are working. Restarting stops them now.");
    expect(dialog).toHaveTextContent("The update also installs by itself when you quit dawg-code.");
    // Cancel has focus: Enter leaves things as they are.
    await userEvent.keyboard("{Enter}");
    expect(fake.restarts).toBe(0);
    await userEvent.click(screen.getByRole("button", BUTTON));
    await userEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(fake.restarts).toBe(1);
  });

  it("names one working session in the singular", async () => {
    setup(theme, READY, 1);
    await userEvent.click(await screen.findByRole("button", BUTTON));
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "A session is working. Restarting stops it now.",
    );
  });
});
