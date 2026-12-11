/**
 * Settings → Shortcuts changing bindings (round 8): recording a key or a chord in the dialog
 * from the keyboard, Esc and Tab while recording, conflicts shown before saving, remove and reset
 * from a row's menu, a refused save, a file the page cannot change, and a slash command's key.
 * Saves go to the fake bridge, which plays them on the state as main would.
 */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import type { ResolvedTheme } from "../../shared/bridge.ts";
import type { AppKeybinding, KeybindingsState } from "../../shared/keybindings.ts";
import { type PlatformOs, PlatformProvider } from "../app/platform.tsx";
import { createFakeKeybindings, type FakeKeybindings } from "../bridge/fake-keybindings.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { ShortcutsPage } from "./ShortcutsPage.tsx";

const DAWG_FILE = "/Users/you/.dawg/keybindings.json";

function bound(keys: string, action: string, target: AppKeybinding["target"]): AppKeybinding {
  return {
    context: "Global",
    keys,
    chord: keys.split(" ").map((text) => {
      const parts = text.split("+");
      return {
        key: parts.pop() ?? "",
        ctrl: parts.includes("ctrl"),
        alt: false,
        shift: false,
        cmd: parts.includes("cmd"),
      };
    }),
    action,
    origin: "dawg",
    path: DAWG_FILE,
    target,
    reason: null,
  };
}

const EMPTY: KeybindingsState = {
  files: [{ path: DAWG_FILE, origin: "dawg", status: "missing", writeProblem: null }],
  bindings: [],
  overridden: [],
  problems: [],
};

/** The page as Settings shows it: saves go through the bridge, and the state comes back. */
function Harness(props: {
  fake: FakeKeybindings;
  initial: KeybindingsState;
  os: PlatformOs;
  chordWaitMs: number;
  onOpen(): void;
}) {
  const [state, setState] = useState(props.initial);
  return (
    <PlatformProvider os={props.os}>
      <ShortcutsPage
        keybindings={state}
        homeDir="/Users/you"
        onOpenKeybindings={props.onOpen}
        slashCommands={["compact", "review"]}
        chordWaitMs={props.chordWaitMs}
        onSaveKeybindings={async (edits) => {
          const result = await props.fake.api.write({ edits });
          setState(result.state);
          return result;
        }}
      />
    </PlatformProvider>
  );
}

function setup(
  theme: ResolvedTheme,
  options: { state?: KeybindingsState; chordWaitMs?: number; os?: PlatformOs } = {},
) {
  const initial = options.state ?? EMPTY;
  const fake = createFakeKeybindings({ state: initial });
  let opened = 0;
  renderInTheme(
    <Harness
      fake={fake}
      initial={initial}
      os={options.os ?? "darwin"}
      chordWaitMs={options.chordWaitMs ?? 40}
      onOpen={() => {
        opened += 1;
      }}
    />,
    theme,
  );
  return { user: userEvent.setup(), fake, opened: () => opened };
}

function row(action: string): HTMLTableRowElement {
  const found = screen.getAllByText(action, { exact: true })[0]?.closest("tr");
  if (!found) throw new Error(`no row for ${action}`);
  return found;
}

function caps(action: string): string[] {
  return [...row(action).querySelectorAll("kbd")].map((cap) => cap.textContent ?? "");
}

const menuButton = (title: string) =>
  screen.getByRole("button", { name: `Edit the shortcut for ${title}` });

async function choose(user: ReturnType<typeof userEvent.setup>, title: string, item: string) {
  await user.click(menuButton(title));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

const dialogStatus = (dialog: HTMLElement) => within(dialog).getByRole("status");

describe.each(THEMES)("ShortcutsPage editing (%s)", (theme) => {
  it("changes a shortcut from the keyboard: recorded, announced, saved, and focus back", async () => {
    const { user, fake } = setup(theme);
    expect(caps("Show the command palette")).toEqual(["⌘", "K"]);
    await choose(user, "Show the command palette", "Change shortcut…");
    const dialog = await screen.findByRole("dialog", {
      name: "Change the shortcut for Show the command palette",
    });
    expect(within(dialog).getByText("Now: Command K.")).toBeInTheDocument();
    const recorder = within(dialog).getByRole("button", {
      name: "New shortcut: recording, press the keys",
    });
    expect(recorder).toHaveFocus();
    expect(dialogStatus(dialog)).toHaveTextContent("Recording. Press the new shortcut.");

    await user.keyboard("{Meta>}j{/Meta}");
    await waitFor(() => expect(dialogStatus(dialog)).toHaveTextContent("Recorded Command J."));
    expect(recorder).toHaveAccessibleName("New shortcut: Command J");
    expect(within(dialog).queryByRole("heading", { name: "Before you save" })).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fake.writes).toEqual([
      {
        edits: [
          { context: "Global", keys: "cmd+j", action: "dawg:palette.toggle" },
          { context: "Global", keys: "cmd+k", action: null },
        ],
      },
    ]);
    expect(caps("Show the command palette")).toEqual(["⌘", "J"]);
    expect(
      screen.getByText("Saved: Command J for Show the command palette.", { selector: "p" }),
    ).toBeInTheDocument();
    expect(menuButton("Show the command palette")).toHaveFocus();
  });

  it("records a chord when the second key comes within the wait, and shows its conflicts", async () => {
    const { user, fake } = setup(theme, { chordWaitMs: 2000 });
    await choose(user, "Open Settings", "Change shortcut…");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/a second key within 2 seconds for a chord/)).toBeTruthy();
    await user.keyboard("{Control>}k{/Control}");
    expect(dialogStatus(dialog)).toHaveTextContent(
      "Control K. Press a second key within 2 seconds for a chord.",
    );
    await user.keyboard("{Control>}s{/Control}");
    expect(dialogStatus(dialog)).toHaveTextContent("Recorded Control K then Control S.");
    // ⌃K in text fields, before anything is saved.
    expect(within(dialog).getByRole("heading", { name: "Before you save" })).toBeInTheDocument();
    expect(within(dialog).getByText(/⌃K deletes to the end of the line/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Save anyway" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fake.writes[0]?.edits[0]).toEqual({
      context: "Global",
      keys: "ctrl+k ctrl+s",
      action: "dawg:settings.open",
    });
    expect(caps("Open Settings")).toEqual(["⌃", "K", "⌃", "S"]);
  });

  it("cancels the recording with Esc, keeps the dialog, and never takes Tab", async () => {
    const { user, fake } = setup(theme);
    await choose(user, "Show the command palette", "Change shortcut…");
    const dialog = await screen.findByRole("dialog");
    const recorder = within(dialog).getByRole("button", { name: /^New shortcut/ });
    await user.keyboard("{Escape}");
    expect(dialogStatus(dialog)).toHaveTextContent("Recording cancelled.");
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(recorder).toHaveAccessibleName("New shortcut: none. Press Return to record");

    // Return records again; Tab moves on and records nothing.
    await user.keyboard("{Enter}");
    expect(recorder).toHaveAccessibleName("New shortcut: recording, press the keys");
    await user.tab();
    expect(recorder).not.toHaveFocus();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(recorder).toHaveAccessibleName("New shortcut: none. Press Return to record");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();

    // Esc when not recording closes the dialog; nothing was written.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fake.writes).toEqual([]);
    expect(menuButton("Show the command palette")).toHaveFocus();
  });

  it("refuses a reserved key, and says what another action would lose", async () => {
    const { user } = setup(theme);
    await choose(user, "Show the command palette", "Change shortcut…");
    const dialog = await screen.findByRole("dialog");
    await user.keyboard("{Control>}c{/Control}");
    await waitFor(() =>
      expect(
        within(dialog).getByRole("heading", { name: "This key cannot be bound" }),
      ).toBeInTheDocument(),
    );
    expect(within(dialog).getByText(/Ctrl\+C always interrupts/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();

    await user.click(within(dialog).getByRole("button", { name: /^New shortcut/ }));
    await user.keyboard("{Meta>}n{/Meta}");
    await waitFor(() =>
      expect(within(dialog).getByRole("heading", { name: "Before you save" })).toBeInTheDocument(),
    );
    expect(within(dialog).getByText(/saving takes it from “New session…”/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save anyway" })).toBeEnabled();
  });

  it("removes and resets from the row's menu", async () => {
    const state: KeybindingsState = {
      ...EMPTY,
      files: [{ path: DAWG_FILE, origin: "dawg", status: "loaded", writeProblem: null }],
      bindings: [bound("cmd+j", "dawg:palette.toggle", { kind: "action", id: "palette.toggle" })],
    };
    const { user, fake } = setup(theme, { state });
    expect(caps("Show the command palette")).toEqual(["⌘", "J", "⌘", "K"]);
    await choose(user, "Show the command palette", "Remove shortcuts");
    // Round 8 (review): it would leave no keys, so it asks first; Cancel has focus.
    const question = await screen.findByRole("alertdialog", {
      name: "Remove the shortcuts for Show the command palette?",
    });
    expect(question).toHaveTextContent("will have no shortcut. It stays in the command palette.");
    expect(within(question).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(fake.writes).toEqual([]);
    await user.click(within(question).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(row("Show the command palette")).toHaveTextContent("No keys"));
    await waitFor(() => expect(menuButton("Show the command palette")).toHaveFocus());
    expect(fake.writes[0]?.edits).toEqual([
      { context: "Global", keys: "cmd+j", remove: true },
      { context: "Global", keys: "cmd+k", action: null },
    ]);
    expect(
      screen.getByText("Removed the shortcuts for Show the command palette.", { selector: "p" }),
    ).toBeInTheDocument();

    await choose(user, "Show the command palette", "Reset to default");
    await waitFor(() => expect(caps("Show the command palette")).toEqual(["⌘", "K"]));
    expect(fake.writes[1]?.edits).toEqual([{ context: "Global", keys: "cmd+k", remove: true }]);
    expect(
      screen.getByText("Show the command palette has its default shortcuts again.", {
        selector: "p",
      }),
    ).toBeInTheDocument();
    // Nothing of dawg's file is about it now, so there is nothing to reset.
    await user.click(menuButton("Show the command palette"));
    expect(await screen.findByRole("menuitem", { name: "Change shortcut…" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Reset to default" })).toBeNull();
  });

  // Round 8 (review): Stop's Esc went with no warning, and with it Esc across the window.
  it("says Esc will no longer stop a turn before Stop loses it, and keeps it on Cancel", async () => {
    const { user, fake } = setup(theme);
    const stop = "Stop the running turn";
    const before = caps(stop);
    expect(before.length).toBeGreaterThan(0);
    await choose(user, stop, "Remove shortcut");
    const question = await screen.findByRole("alertdialog", {
      name: "Remove the shortcut for Stop the running turn?",
    });
    expect(question).toHaveTextContent("Esc will no longer stop a running turn");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(fake.writes).toEqual([]);
    expect(caps(stop)).toEqual(before);
    await waitFor(() => expect(menuButton(stop)).toHaveFocus());

    await choose(user, stop, "Change shortcut…");
    const dialog = await screen.findByRole("dialog");
    await user.keyboard("{Meta>}.{/Meta}");
    await waitFor(() =>
      expect(
        within(dialog).getByText(/Esc will no longer stop a running turn/),
      ).toBeInTheDocument(),
    );
    expect(within(dialog).getByRole("button", { name: "Save anyway" })).toBeEnabled();
  });

  it("says why nothing was saved, and offers to open the file", async () => {
    const { user, fake, opened } = setup(theme);
    fake.refuseNextWrite("~/.dawg/keybindings.json is not valid JSON; fix it by hand first.");
    await choose(user, "Show the command palette", "Change shortcut…");
    const dialog = await screen.findByRole("dialog");
    await user.keyboard("{Meta>}j{/Meta}");
    await waitFor(() => expect(dialogStatus(dialog)).toHaveTextContent("Recorded Command J."));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("is not valid JSON; fix it by hand first.");
    await user.click(within(alert).getByRole("button", { name: "Open keybindings file" }));
    expect(opened()).toBe(1);
    expect(caps("Show the command palette")).toEqual(["⌘", "K"]);
  });

  it("says when dawg's file cannot be changed here, and offers no edits", async () => {
    const state: KeybindingsState = {
      ...EMPTY,
      files: [
        {
          path: DAWG_FILE,
          origin: "dawg",
          status: "invalid",
          writeProblem: "~/.dawg/keybindings.json is not valid JSON; fix it by hand first.",
        },
      ],
    };
    const { user, opened } = setup(theme, { state });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "dawg’s keybindings file cannot be changed here: ~/.dawg/keybindings.json is not valid JSON",
    );
    expect(screen.queryAllByRole("button", { name: /^Edit the shortcut for/ })).toEqual([]);
    await user.click(within(alert).getByRole("button", { name: "Open keybindings file" }));
    expect(opened()).toBe(1);
  });

  // Every action listed is a long page for jsdom: these two get more time under load.
  it("gives an action without keys one", { timeout: 20_000 }, async () => {
    const { user } = setup(theme);
    expect(screen.queryByText("Fork the session", { exact: true })).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Show actions without shortcuts" }));
    expect(row("Fork the session")).toHaveTextContent("No keys");
    await choose(user, "Fork the session", "Add a shortcut…");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("It has no shortcut now.")).toBeInTheDocument();
    await user.keyboard("{Alt>}{Meta>}y{/Meta}{/Alt}");
    await waitFor(() =>
      expect(dialogStatus(dialog)).toHaveTextContent("Recorded Option Command Y."),
    );
    await user.click(within(dialog).getByRole("button", { name: /^Save/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(caps("Fork the session")).toEqual(["⌥", "⌘", "Y"]);
  });

  it("gives a slash command a key of its own", { timeout: 20_000 }, async () => {
    const { user, fake } = setup(theme);
    await user.click(screen.getByRole("button", { name: "Add a shortcut for a slash command…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Add a shortcut for a slash command",
    });
    const name = within(dialog).getByRole("combobox", { name: "Slash command" });
    expect(name).toHaveFocus();
    await user.type(name, "/compact");
    await user.click(within(dialog).getByRole("radio", { name: "In the message field" }));
    await user.click(within(dialog).getByRole("button", { name: /^New shortcut/ }));
    await user.keyboard("{Control>}g{/Control}");
    await waitFor(() => expect(dialogStatus(dialog)).toHaveTextContent("Recorded Control G."));
    await user.click(within(dialog).getByRole("button", { name: /^Save/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fake.writes.at(-1)?.edits).toEqual([
      { context: "Chat", keys: "ctrl+g", action: "command:compact" },
    ]);
    const slash = screen.getByRole("table", { name: "Slash commands" });
    expect(within(slash).getByText("/compact")).toBeInTheDocument();
    expect(within(slash).getByText("in the message field")).toBeInTheDocument();
  });
});
