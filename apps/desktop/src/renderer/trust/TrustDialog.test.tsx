import type { CompatItem } from "@dawg/protocol";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { createTestStore, HOME, renderWithStore } from "../app/testing.tsx";
import type { TrustReview } from "../state/types.ts";
import { THEMES } from "../test/render.tsx";
import { TrustDialogContainer } from "./TrustDialog.tsx";

const PROJECT = `${HOME}/code/tally`;

const HOOK: CompatItem = {
  kind: "hook",
  name: "PreToolUse on Bash: ./scripts/check-command.sh",
  source: { path: `${PROJECT}/.claude/settings.json`, origin: "claude", scope: "project" },
  status: "needs-approval",
  notes: ["Runs a command from the project's files."],
};

const USER_HOOK: CompatItem = {
  kind: "hook",
  name: "PostToolUse on Edit|Write: npm run lint",
  source: { path: `${HOME}/.claude/settings.json`, origin: "claude", scope: "user" },
  status: "needs-approval",
  notes: ["Runs a command from Claude Code's settings."],
};

const SERVER: CompatItem = {
  kind: "mcp-server",
  name: "github",
  source: { path: `${PROJECT}/.mcp.json`, origin: "claude", scope: "project" },
  status: "needs-approval",
  notes: ["Starts npx @modelcontextprotocol/server-github."],
};

function review(overrides: Partial<TrustReview> = {}): TrustReview {
  return {
    projectDir: PROJECT,
    projectName: "tally",
    phase: "ready",
    approval: { hash: "sha256:9f2c", approved: false, items: [HOOK, USER_HOOK] },
    message: null,
    ...overrides,
  };
}

function setup(theme: "dark" | "light", trustReview: TrustReview | null) {
  const test = createTestStore(() => ({ trustReview }));
  renderWithStore(<TrustDialogContainer />, { theme, store: test.store });
  return test;
}

describe.each(THEMES)("TrustDialog for a dawg's own folder (%s)", (theme) => {
  const home = `${HOME}/.dawg/dawgs/d-rex00000/home`;
  const inHome = (item: CompatItem): CompatItem => ({
    ...item,
    source: { ...item.source, path: `${home}/.claude/settings.json` },
  });
  const ofRex = (items: CompatItem[] | null, approved = false): TrustReview =>
    review({
      projectDir: home,
      projectName: "Rex’s folder",
      ofDawg: true,
      approval: items === null ? null : { hash: "sha256:9f2c", approved, items },
    });

  it("names the dawg, and says that the code runs in its sandbox", () => {
    setup(theme, ofRex([inHome(HOOK)]));
    const dialog = screen.getByRole("dialog", { name: "Approve the hooks in Rex’s folder?" });
    expect(dialog).toHaveTextContent(
      "The hooks in Rex’s folder run in the same sandbox as its commands. dawg-code keeps them off until you approve them.",
    );
    // Not a project, nor the person's own permissions, as for a project's hooks.
    expect(dialog).toHaveTextContent("Runs a command from the files in Rex’s folder.");
    expect(dialog).toHaveTextContent("Claude Code’s file, in Rex’s folder");
    expect(dialog).not.toHaveTextContent(/your permissions|project/i);
  });

  it("says what a dawg never uses from its folder, whatever is approved", () => {
    setup(theme, ofRex([inHome(HOOK), inHome(SERVER)]));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("The hooks in Rex’s folder run in");
    const row = (name: RegExp) => within(dialog).getByText(name).closest("li") as HTMLElement;
    const never = "A dawg never uses this from its own folder, so approving it changes nothing.";
    expect(row(/^github$/)).toHaveTextContent(never);
    expect(row(/^github$/)).not.toHaveTextContent("Starts npx");
    expect(row(/^PreToolUse/)).not.toHaveTextContent(never);
    cleanup();
    setup(theme, ofRex([inHome(SERVER)]));
    expect(screen.getByRole("dialog")).toHaveTextContent("Nothing listed here runs for a dawg.");
  });

  it("says which are the person's own, and marks a hook that never runs", () => {
    const post = { ...HOOK, name: "Stop: https://example.com/hook", neverForDawg: true as const };
    setup(theme, ofRex([inHome(HOOK), inHome(post), USER_HOOK]));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("The hooks in Rex’s folder run in the same sandbox");
    expect(dialog).toHaveTextContent("Some of these are from your own files in your home folder.");
    const row = (name: RegExp) => within(dialog).getByText(name).closest("li") as HTMLElement;
    expect(row(/^Stop: https/)).toHaveTextContent("A dawg never uses this from its own folder");
    cleanup();
    setup(theme, ofRex([inHome(post)]));
    expect(screen.getByRole("dialog")).toHaveTextContent("Nothing listed here runs for a dawg.");
  });

  it("is the dawg's from the start, and says nothing of what it could not read", () => {
    setup(theme, { ...ofRex(null), phase: "loading" });
    expect(screen.getByRole("dialog", { name: "Checking Rex’s folder" })).toHaveTextContent(
      "Reading what is set up in Rex’s folder…",
    );
    cleanup();
    const message = "Could not read what is set up in Rex’s folder: it timed out.";
    setup(theme, { ...ofRex(null), notRead: true, message });
    const dialog = screen.getByRole("dialog", { name: "Nothing to review yet" });
    expect(dialog).toHaveTextContent(message);
    expect(dialog).toHaveTextContent("Nothing was approved.");
    expect(dialog).not.toHaveTextContent(/project|needs your consent|needs approval/i);
  });

  it("says so when all of it may run, and when there is none", () => {
    setup(theme, ofRex([inHome(HOOK)], true));
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "These hooks may run. dawg-code asks again if any of them changes.",
    );
    cleanup();
    setup(theme, ofRex(null));
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Nothing in Rex’s folder needs your consent.",
    );
  });
});

describe.each(THEMES)("TrustDialog (%s)", (theme) => {
  it("shows nothing without a review", () => {
    setup(theme, null);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("lists each hook with what it runs and its file, and approves on request", async () => {
    const user = userEvent.setup();
    const test = setup(theme, review());
    const dialog = screen.getByRole("dialog", { name: "Approve the hooks in tally?" });
    const list = within(dialog).getByRole("list", { name: "The hooks" });
    const rows = within(list)
      .getAllByRole("listitem")
      .filter((li) => li.parentElement === list);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("PreToolUse on Bash: ./scripts/check-command.sh");
    expect(rows[0]).toHaveTextContent("Runs a command from the project's files.");
    expect(rows[0]).toHaveTextContent("~/code/tally/.claude/settings.json");
    expect(rows[0]).toHaveTextContent("Claude Code’s file, shared with the project");
    expect(rows[1]).toHaveTextContent("~/.claude/settings.json");
    expect(rows[1]).toHaveTextContent("Claude Code’s file, yours everywhere");
    expect(dialog).toHaveTextContent(/keeps them off until you approve them/);

    // Not now has focus first: approving has to be chosen.
    expect(within(dialog).getByRole("button", { name: "Not now" })).toHaveFocus();
    await user.click(within(dialog).getByRole("button", { name: "Approve" }));
    expect(test.actions.answerTrustReview).toHaveBeenCalledWith(true);
  });

  it("keeps the code off with Not now, and with Esc", async () => {
    const user = userEvent.setup();
    const test = setup(theme, review());
    await user.click(screen.getByRole("button", { name: "Not now" }));
    expect(test.actions.answerTrustReview).toHaveBeenCalledWith(false);
    act(() => test.store.setState({ trustReview: review() }));
    await user.keyboard("{Escape}");
    expect(test.actions.answerTrustReview).toHaveBeenCalledTimes(2);
    expect(test.actions.answerTrustReview).toHaveBeenLastCalledWith(false);
  });

  it("names servers too, and says when the list changed", () => {
    setup(
      theme,
      review({
        approval: { hash: "sha256:a1", approved: false, items: [HOOK, SERVER] },
        message: "The project’s code changed since this list was shown. This is what it holds now.",
      }),
    );
    expect(
      screen.getByRole("dialog", { name: "Approve the hooks and MCP servers in tally?" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("changed since this list was shown");
    expect(screen.getByText("MCP server")).toBeInTheDocument();
  });

  it("marks what is new since the last approval, only when some was approved before", () => {
    // Round 6 review: one language server approved before, another found since.
    const approved: CompatItem = { ...SERVER, status: "loaded" };
    const test = setup(
      theme,
      review({ approval: { hash: "sha256:b2", approved: false, items: [approved, HOOK] } }),
    );
    const dialog = screen.getByRole("dialog");
    const rows = within(within(dialog).getByRole("list", { name: /^The / }))
      .getAllByRole("listitem")
      .filter((li) => li.className.includes("item"));
    const row = (name: string) => rows.find((li) => li.textContent?.includes(name));
    expect(row("check-command.sh")).toHaveTextContent("New");
    expect(row("github")).not.toHaveTextContent("New");
    expect(dialog).toHaveTextContent("those marked New were added or changed since");
    // Nothing approved before: nothing is marked.
    act(() => test.store.setState({ trustReview: review() }));
    expect(screen.queryByText("New")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog")).not.toHaveTextContent("marked New");
  });

  it("waits while approving, then while reading", () => {
    const test = setup(theme, review({ phase: "saving" }));
    expect(screen.getByRole("button", { name: /Approving/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Not now" })).toBeDisabled();
    act(() => test.store.setState({ trustReview: review({ phase: "loading", approval: null }) }));
    expect(screen.getByRole("dialog", { name: "Checking tally" })).toHaveTextContent(
      "Reading the project’s setup…",
    );
  });

  it("says when nothing needs approval, or it is approved already, with only Close", async () => {
    const user = userEvent.setup();
    const test = setup(theme, review({ approval: null }));
    expect(screen.getByRole("dialog", { name: "Nothing in tally needs approval" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    act(() =>
      test.store.setState({
        trustReview: review({
          approval: { hash: "sha256:9f2c", approved: true, items: [HOOK] },
        }),
      }),
    );
    expect(screen.getByRole("dialog", { name: "The hooks in tally are approved" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(test.actions.answerTrustReview).toHaveBeenCalledWith(false);
  });
});
