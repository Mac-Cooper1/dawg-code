import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { DawgBridge, DesktopSettingsPatch } from "../../shared/bridge.ts";
import type { UpdateState } from "../../shared/updates.ts";
import { createFakeUpdates } from "../bridge/fake-updates.ts";
import { setBridgeForTests } from "../bridge/index.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { requestUpdatesCheck } from "./reveal.ts";
import { UNSUPPORTED_NOTES, UpdatesSectionContainer, updateStatusLine } from "./UpdatesSection.tsx";

const SUPPORTED: Partial<UpdateState> = { unsupported: null, status: "up-to-date" };

function setup(theme: "dark" | "light", state: Partial<UpdateState> = {}) {
  const fake = createFakeUpdates({ currentVersion: "1.2.0", state });
  const patches: DesktopSettingsPatch[] = [];
  setBridgeForTests({
    updates: fake.api,
    settings: {
      update: async (patch: DesktopSettingsPatch) => {
        patches.push(patch);
        if (patch.updateChannel !== undefined) fake.setChannel(patch.updateChannel);
        return {};
      },
    },
  } as unknown as DawgBridge);
  renderInTheme(<UpdatesSectionContainer />, theme);
  return { fake, patches };
}

async function shown() {
  return screen.findByText(/^Version 1\.2\.0/);
}

afterEach(() => {
  setBridgeForTests(null);
});

describe.each(THEMES)("Settings → General → Updates (%s)", (theme) => {
  it("says a development copy never checks, and why", async () => {
    setup(theme);
    await shown();
    expect(screen.getByRole("heading", { name: "Updates" })).toBeInTheDocument();
    const channel = screen.getByRole("radiogroup", { name: "Update channel" });
    expect(within(channel).getByRole("radio", { name: "Stable" })).toBeChecked();
    expect(within(channel).getByRole("radio", { name: "Beta" })).not.toBeChecked();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Version 1.2.0. Updates are off in this copy.",
    );
    expect(screen.getByText(UNSUPPORTED_NOTES.development)).toBeInTheDocument();
    expect(screen.getByText(/^Updates need a signed build\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check now" })).not.toBeInTheDocument();
  });

  it("checks when asked", async () => {
    const { fake } = setup(theme, SUPPORTED);
    await shown();
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(fake.checks).toBe(1);
    act(() => fake.setState({ status: "checking" }));
    expect(screen.getByRole("status")).toHaveTextContent("Checking for updates…");
  });

  it("saves the channel as a desktop setting", async () => {
    const { patches, fake } = setup(theme);
    await shown();
    await userEvent.click(screen.getByRole("radio", { name: "Beta" }));
    expect(patches).toEqual([{ updateChannel: "beta" }]);
    expect(screen.getByRole("radio", { name: "Beta" })).toBeChecked();
    expect((await fake.api.state()).channel).toBe("beta");
  });

  it("offers Restart to update once an update is ready", async () => {
    const { fake } = setup(theme, { ...SUPPORTED, status: "ready", availableVersion: "1.3.0" });
    await screen.findByText(/^Version 1\.3\.0 is ready/);
    expect(screen.queryByRole("button", { name: "Check now" })).not.toBeInTheDocument();
    await userEvent.click(
      await screen.findByRole("button", { name: "Restart to update to version 1.3.0" }),
    );
    expect(fake.restarts).toBe(1);
  });

  it("comes into view with focus and checks for Help → Check for updates…", async () => {
    const { fake } = setup(theme, SUPPORTED);
    await shown();
    act(() => requestUpdatesCheck());
    expect(screen.getByRole("heading", { name: "Updates" })).toHaveFocus();
    expect(fake.checks).toBe(1);
  });
});

describe("the status line", () => {
  const base: UpdateState = {
    currentVersion: "1.2.0",
    channel: "stable",
    unsupported: null,
    status: "idle",
    availableVersion: null,
    checkedAt: null,
    error: null,
  };
  const now = new Date(2026, 11, 6, 15, 0);

  it("says what the updater is doing in one sentence", () => {
    const line = (state: Partial<UpdateState>) => updateStatusLine({ ...base, ...state }, now);
    expect(line({})).toBe("Version 1.2.0. The first check comes a couple of minutes after launch.");
    expect(line({ status: "checking" })).toBe("Version 1.2.0. Checking for updates…");
    expect(
      line({ status: "up-to-date", checkedAt: new Date(2026, 11, 6, 10, 42).getTime() }),
    ).toMatch(/^Version 1\.2\.0 is up to date \(checked at 10:42/);
    expect(
      line({ status: "up-to-date", checkedAt: new Date(2026, 11, 1, 10, 42).getTime() }),
    ).toMatch(/^Version 1\.2\.0 is up to date \(checked on /);
    expect(line({ status: "downloading", availableVersion: "1.3.0" })).toBe(
      "Version 1.2.0. Downloading version 1.3.0 in the background.",
    );
    expect(line({ status: "ready", availableVersion: "1.3.0" })).toBe(
      "Version 1.3.0 is ready. It installs when you quit dawg-code, or now with Restart to update.",
    );
    expect(line({ status: "failed", error: "Could not reach the update server." })).toBe(
      "Version 1.2.0. The last check did not finish: Could not reach the update server.",
    );
    for (const text of [
      line({}),
      line({ status: "failed", error: "x." }),
      ...Object.values(UNSUPPORTED_NOTES),
    ]) {
      expect(text).not.toMatch(/!/);
    }
  });
});
