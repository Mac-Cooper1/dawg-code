import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { ResolvedTheme } from "../../shared/bridge.ts";
import type { AppKeybinding, KeybindingsState } from "../../shared/keybindings.ts";
import { COMMANDS } from "../app/commands/registry.ts";
import { COMMAND_GROUPS } from "../app/commands/types.ts";
import { type PlatformOs, PlatformProvider } from "../app/platform.tsx";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { keymap, ShortcutsPage, type ShortcutsPageProps } from "./ShortcutsPage.tsx";

function setup(theme: ResolvedTheme, os: PlatformOs = "darwin", props: ShortcutsPageProps = {}) {
  renderInTheme(
    <PlatformProvider os={os}>
      <ShortcutsPage {...props} />
    </PlatformProvider>,
    theme,
  );
  return { user: userEvent.setup() };
}

const DAWG_FILE = "/Users/you/.dawg/keybindings.json";
const CLAUDE_FILE = "/Users/you/.claude/keybindings.json";

function bound(
  context: string,
  keys: string,
  target: AppKeybinding["target"],
  extra: Partial<AppKeybinding> = {},
): AppKeybinding {
  return {
    context,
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
    action: null,
    origin: "dawg",
    path: DAWG_FILE,
    target,
    reason: null,
    ...extra,
  };
}

const FILES: KeybindingsState = {
  files: [
    { path: DAWG_FILE, origin: "dawg", status: "partly-supported" },
    { path: CLAUDE_FILE, origin: "claude", status: "loaded" },
  ],
  bindings: [
    bound("Global", "cmd+j", { kind: "action", id: "palette.toggle" }),
    bound("Global", "cmd+n", { kind: "unbind" }),
    bound("Global", "ctrl+k ctrl+s", { kind: "action", id: "settings.open" }),
    bound(
      "Chat",
      "ctrl+g",
      { kind: "command", name: "compact" },
      { origin: "claude", path: CLAUDE_FILE },
    ),
    bound("Chat", "ctrl+e", null, {
      action: "chat:externalEditor",
      reason: "The app has no chat:externalEditor.",
      origin: "claude",
      path: CLAUDE_FILE,
    }),
  ],
  overridden: [
    bound(
      "Global",
      "cmd+n",
      { kind: "action", id: "session.new" },
      {
        action: "dawg:session.new",
        origin: "claude",
        path: CLAUDE_FILE,
      },
    ),
  ],
  problems: [
    {
      path: DAWG_FILE,
      origin: "dawg",
      context: "Chat",
      keys: "ctl+k",
      message: "“ctl” in “ctl+k” is not a modifier. The binding is skipped.",
    },
  ],
};

/**
 * An action's row. Found by its title's text: the keymap is long, and working out every row's
 * accessible name for a role query is slow in jsdom.
 */
function row(action: string): HTMLTableRowElement {
  // The registry's tables come first; the keybindings files' table may name the action again.
  const found = screen.getAllByText(action, { exact: true })[0]?.closest("tr");
  if (!found) throw new Error(`no row for ${action}`);
  return found;
}

/** The keycaps of an action's row, as shown. */
function caps(action: string): string[] {
  return [...row(action).querySelectorAll("kbd")].map((cap) => cap.textContent ?? "");
}

/** The actions listed, by their titles. */
function actions(): string[] {
  return [...document.querySelectorAll("tbody th[scope='row']")].map(
    (header) => header.firstElementChild?.textContent ?? "",
  );
}

describe.each(THEMES)("ShortcutsPage (%s)", (theme) => {
  it("lists every shortcut from the registry, grouped as in the palette", () => {
    setup(theme);
    expect(screen.getByRole("heading", { level: 1, name: "Shortcuts" })).toBeInTheDocument();
    const headings = screen
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual(
      COMMAND_GROUPS.filter((group) =>
        COMMANDS.some((command) => command.group === group && command.shortcut),
      ),
    );
    expect(actions()).toHaveLength(COMMANDS.filter((command) => command.shortcut).length);
    expect(screen.getByRole("table", { name: "Composer" })).toBeInTheDocument();
    const header = within(row("Next session")).getByRole("rowheader");
    expect(header).toHaveAccessibleName("Next session");
  });

  it("shows keycaps and reads them out, with where a shortcut works", () => {
    setup(theme);
    expect(caps("Next session")).toEqual(["⇧", "⌘", "]"]);
    expect(caps("Show the command palette")).toEqual(["⌘", "K"]);
    expect(screen.getByText("Shift Command Right Bracket")).toBeInTheDocument();
    expect(row("Cycle the permission mode")).toHaveTextContent("In the message field");
    expect(caps("Cycle the permission mode")).toEqual(["⇧", "Tab"]);
    // Alternatives are both shown.
    expect(caps("Move through the list")).toEqual(["↑", "↓"]);
    expect(row("Move through the list")).toHaveTextContent("or");
  });

  it("filters by action, key or place", async () => {
    const { user } = setup(theme);
    const filter = screen.getByRole("searchbox", { name: "Filter shortcuts" });
    // Pasted: one change each, rather than a keystroke per letter.
    await user.click(filter);
    await user.paste("terminal");
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Panes",
    ]);
    expect(actions()).toContain("Send Esc to the shell, not to dawg");

    await user.clear(filter);
    await user.paste("⌘K");
    expect(actions()).toEqual(["Show the command palette"]);

    await user.clear(filter);
    await user.paste("nothing like this");
    expect(screen.getByRole("status")).toHaveTextContent("No shortcuts match “nothing like this”.");
    await user.keyboard("{Escape}");
    expect(filter).toHaveValue("");
    expect(document.querySelectorAll("table").length).toBeGreaterThan(1);
  });

  it("writes Ctrl shortcuts off macOS", () => {
    setup(theme, "linux");
    expect(caps("Next session")).toEqual(["Ctrl", "Shift", "]"]);
    expect(caps("Stop the running turn")).toEqual(["Esc"]);
  });

  it("says where shortcuts change before the files are read", () => {
    setup(theme);
    expect(
      screen.getByText("Change shortcuts in ~/.dawg/keybindings.json, or with /keybindings."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows each action's keys after the keybindings files, and every binding with its file", async () => {
    let opened = 0;
    const { user } = setup(theme, "darwin", {
      keybindings: FILES,
      homeDir: "/Users/you",
      onOpenKeybindings: () => {
        opened += 1;
      },
    });
    expect(caps("Show the command palette")).toEqual(["⌘", "J", "⌘", "K"]);
    expect(caps("New session…")).toEqual([]);
    expect(row("New session…")).toHaveTextContent("No keys");
    expect(caps("Open Settings")).toEqual(["⌘", ",", "⌃", "K", "⌃", "S"]);
    expect(row("Open Settings")).toHaveTextContent("then");

    const files = screen.getByRole("table", { name: "Bindings from the keybindings files" });
    expect(within(files).getByText("Sends /compact")).toBeInTheDocument();
    expect(within(files).getByText("Nothing: the key is unbound")).toBeInTheDocument();
    expect(
      within(files).getByText(/Not applied: The app has no chat:externalEditor\./),
    ).toBeInTheDocument();
    expect(within(files).getAllByText(/~\/\.claude\/keybindings\.json/).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { level: 3, name: "Problems" })).toBeInTheDocument();
    expect(screen.getByText(/“ctl” in “ctl\+k” is not a modifier/)).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 3, name: "Replaced by dawg’s file" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Open keybindings file" }));
    expect(opened).toBe(1);
  });
});

describe("the keymap", () => {
  it("leaves out actions without a shortcut", () => {
    const titles = keymap("", "darwin").flatMap((group) =>
      group.commands.map((command) => command.title),
    );
    expect(titles).not.toContain("Fork the session");
    expect(titles).toContain("Send the message");
  });
});
