/**
 * Phase 6, milestone 8: group chats in the Dawgs tab, in both themes, on the real store and the
 * mock engine (its scripted group chats play by the protocol's own rules of who speaks): the
 * roster's section and New's menu, "New group chat", the page with its messages under each
 * member, the working line, a pass, the pause line with Continue, `@` in the composer, "Show work",
 * the header's menu, read-only, and deleting.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { availability, commandById, dynamicCommands } from "../app/commands/registry.ts";
import { THEMES } from "../test/render.tsx";
import { type DawgsWindow, dawgsWindow } from "./testing.tsx";

// Each test mounts the whole window on the mock engine: more than the default five seconds.
vi.setConfig({ testTimeout: 30_000 });

/** The screens open on the mock engine, which a busy machine slows. */
const SLOW = { timeout: 10_000 };

const REX = "d-rex00000";
const SCOUT = "d-scout000";
const BISCUIT = "d-biscuit0";
const MOOSE = "d-moose000";

const sidebar = () => screen.getByRole("navigation", { name: "Dawgs" });
const main = () => screen.getByRole("main");
const log = () => within(main()).getByRole("log", { name: "Transcript" });
const said = (name: string) => within(log()).getAllByRole("article", { name: `${name} said` });

/** A group chat made as the form makes one, and its page open. */
async function release(
  window: DawgsWindow,
  options: { members?: string[]; rounds?: number; answers?: "lead" | "everyone" } = {},
): Promise<string> {
  const { actions } = window.store.getState();
  act(() => actions.newGroup());
  act(() => actions.changeNewGroup({ name: "Release 0.9" }));
  for (const id of options.members ?? [REX, SCOUT, BISCUIT]) {
    act(() => actions.pickGroupMember(id));
  }
  if (options.rounds !== undefined) act(() => actions.changeNewGroup({ rounds: options.rounds }));
  if (options.answers !== undefined) {
    act(() => actions.changeNewGroup({ answers: options.answers }));
  }
  await act(async () => actions.makeGroup());
  await screen.findByRole("heading", { name: "Release 0.9 is ready" }, SLOW);
  const made = Object.values(window.store.getState().dawgs.groups.groups)[0];
  if (made === undefined) throw new Error("no group chat");
  return made.id;
}

async function send(window: DawgsWindow, text: string): Promise<void> {
  const field = screen.getByRole("textbox", { name: "Message to Release 0.9" });
  await window.user.click(field);
  await window.user.type(field, `${text}{Enter}`);
}

describe.each(THEMES)("group chats in the Dawgs tab (%s)", (theme) => {
  it("offers a group chat from New, and makes one from the form", async () => {
    const window = await dawgsWindow(theme, "five");
    const { user, store } = window;
    await user.click(within(sidebar()).getByRole("button", { name: "New" }));
    expect(screen.getByRole("menuitem", { name: /^New dawg/ })).toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: /^New group chat/ }));
    const form = await screen.findByRole("form", { name: "New group chat" });
    // The menu gives focus to the form's first field, not back to New.
    await waitFor(() => expect(within(form).getByRole("textbox", { name: "Name" })).toHaveFocus());
    const start = within(form).getByRole("button", { name: "Start the group chat" });
    expect(start).toBeDisabled();
    await user.type(within(form).getByRole("textbox", { name: "Name" }), "Help pages");
    const who = within(form).getByRole("group", { name: "Who is in it" });
    await user.click(within(who).getByRole("button", { name: /^Biscuit/ }));
    await user.click(within(who).getByRole("button", { name: /^Scout/ }));
    // The first picked leads; another can be made the lead.
    expect(within(who).getByRole("button", { name: /^Biscuit/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(form).getByRole("radio", { name: /^Biscuit answers/ })).toBeChecked();
    await user.click(within(who).getByRole("button", { name: "Make Scout the lead" }));
    expect(within(form).getByRole("radio", { name: /^Scout answers/ })).toBeChecked();
    await user.click(within(form).getByRole("button", { name: "More rounds" }));
    expect(within(form).getByRole("status", { name: "Rounds" })).toHaveTextContent("4");
    await user.click(within(form).getByRole("button", { name: "Start Help pages" }));

    await screen.findByRole("heading", { name: "Help pages is ready" }, SLOW);
    const made = Object.values(store.getState().dawgs.groups.groups)[0];
    expect(made).toMatchObject({
      name: "Help pages",
      members: [SCOUT, BISCUIT],
      lead: SCOUT,
      answers: "lead",
      limits: { rounds: 4 },
    });
    // On the roster, above the dawgs, with who is in it.
    const row = within(sidebar()).getByRole("button", { name: /^Help pages, group chat/ });
    expect(row).toHaveAttribute("aria-current", "page");
    expect(row).toHaveAccessibleName("Help pages, group chat, Scout, Biscuit");
    expect(within(main()).getByText("Scout answers when you name nobody")).toBeInTheDocument();
    expect(
      within(main()).getByText(
        "Say what it is about. Scout answers first, or name someone with @.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the lead, a named teammate and the lead closing, each under its name", async () => {
    const window = await dawgsWindow(theme, "five");
    await release(window);
    await send(window, "What could trip people up when they move to 0.9?");
    await waitFor(() => expect(said("Rex")).toHaveLength(2), SLOW);
    const [asked, closed] = said("Rex");
    expect(asked).toHaveTextContent("@scout, could you look at this?");
    expect(within(asked as HTMLElement).getByText("Lead")).toBeInTheDocument();
    expect(said("Scout")[0]).toHaveTextContent("Scout here: I looked at it, and it is right.");
    expect(within(said("Scout")[0] as HTMLElement).getByText("Researcher")).toBeInTheDocument();
    expect(closed).toHaveTextContent("Bringing it together");
    // The person's message is as in any chat; no turn summary under rounds that called no model.
    expect(within(log()).getByRole("article", { name: "Your message" })).toBeInTheDocument();
    expect(within(log()).queryByText(/model request/)).toBeNull();
  });

  it("draws a pass as a small line, not a message", async () => {
    const window = await dawgsWindow(theme, "five");
    await release(window);
    await send(window, "@scout @biscuit pass if you have nothing");
    await waitFor(
      () => expect(within(log()).getByText("Biscuit passed")).toBeInTheDocument(),
      SLOW,
    );
    expect(within(log()).queryByRole("article", { name: "Biscuit said" })).toBeNull();
  });

  it("pauses at a limit, and goes on only after Continue", async () => {
    const window = await dawgsWindow(theme, "five");
    const groupId = await release(window, { rounds: 1 });
    await send(window, "What should the headline be?");
    const pause = await screen.findByRole("group", { name: "Paused after 1 round" }, SLOW);
    expect(said("Rex")).toHaveLength(1);
    expect(within(log()).queryByRole("article", { name: "Scout said" })).toBeNull();
    await waitFor(() =>
      expect(window.store.getState().dawgs.groups.groups[groupId]?.state).toBe("paused"),
    );
    // On the roster, and in the page's head.
    expect(
      within(sidebar()).getByRole("button", {
        name: "Release 0.9, group chat, Paused after 1 round",
      }),
    ).toBeInTheDocument();
    // Review: pressed twice in a hurry, it goes on once, and nothing is refused.
    await window.user.dblClick(within(pause).getByRole("button", { name: "Continue" }));
    // Scout speaks in the next round; the lead's closing turn is past the limit again.
    await waitFor(() => expect(said("Scout")).toHaveLength(1), SLOW);
    expect(within(log()).getByText("You chose Continue")).toBeInTheDocument();
    await waitFor(() =>
      expect(within(log()).getAllByRole("group", { name: "Paused after 1 round" })).toHaveLength(2),
    );
    // Only the pause it waits at now has Continue.
    const [before, now] = within(log()).getAllByRole("group", { name: "Paused after 1 round" });
    expect(within(before as HTMLElement).queryByRole("button")).toBeNull();
    expect(
      within(now as HTMLElement).getByRole("button", { name: "Continue" }),
    ).toBeInTheDocument();
    expect(window.store.getState().notices.filter((one) => one.tone === "error")).toEqual([]);
  });

  it("completes @ with the members' handles and @all, and says what @you means", async () => {
    const window = await dawgsWindow(theme, "five");
    await release(window);
    const field = screen.getByRole("textbox", { name: "Message to Release 0.9" });
    await window.user.click(field);
    await window.user.type(field, "@");
    const list = screen.getByRole("listbox", { name: "Who should answer" });
    const options = within(list).getAllByRole("option");
    expect(options.map((one) => one.getAttribute("aria-label"))).toEqual([
      "Everyone, @all",
      "Rex, @rex, Leads here",
      "Scout, @scout, Researcher",
      "Biscuit, @biscuit, Writer",
    ]);
    expect(screen.getByText("A dawg writes @you to hand the decision to you.")).toBeInTheDocument();
    await window.user.type(field, "sc");
    expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(1);
    await window.user.keyboard("{Enter}");
    expect(field).toHaveValue("@scout ");
    expect(screen.queryByRole("listbox", { name: "Who should answer" })).toBeNull();
    // No files are searched, and nothing that is a model's is offered.
    expect(within(main()).queryByRole("button", { name: /Attach/ })).toBeNull();
    expect(within(main()).queryByRole("button", { name: /^Model/ })).toBeNull();
  });

  // Review: what the engine always refuses on a group chat is not offered there.
  it("offers none of a session's own commands, keys included, on a group chat", async () => {
    const window = await dawgsWindow(theme, "five");
    await release(window);
    const state = window.store.getState();
    const ids = [
      "session.rename",
      "session.delete",
      "session.rewind",
      "session.compact",
      "mode.cycle",
      "mode.plan",
      "mode.acceptEdits",
    ];
    for (const id of ids) {
      const command = commandById(id);
      expect(command, id).toBeDefined();
      expect(availability(command as NonNullable<typeof command>, state), id).toBe(false);
    }
    expect(dynamicCommands(state).filter(({ id }) => /^(model|effort):/.test(id))).toEqual([]);
    // Shift+Tab leaves the field, and Esc twice opens no rewind.
    const field = screen.getByRole("textbox", { name: "Message to Release 0.9" });
    await window.user.click(field);
    await window.user.keyboard("{Escape}{Escape}");
    await window.user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(field).not.toHaveFocus();
    expect(window.store.getState().rewind).toBeNull();
    expect(window.store.getState().notices.filter((one) => one.tone === "error")).toEqual([]);
  });

  it("opens a member's work read-only from its message, and comes back", async () => {
    const window = await dawgsWindow(theme, "five");
    await release(window);
    await send(window, "What could trip people up?");
    await waitFor(() => expect(said("Scout")).toHaveLength(1), SLOW);
    const scout = said("Scout")[0] as HTMLElement;
    await window.user.click(within(scout).getByRole("button", { name: "Show Scout’s work" }));
    expect(
      await within(main()).findByRole("heading", { name: "Scout’s work in Release 0.9" }, SLOW),
    ).toBeInTheDocument();
    expect(within(main()).getByText(/read-only/)).toBeInTheDocument();
    expect(
      await within(main()).findByRole("region", { name: "What was said in Release 0.9" }, SLOW),
    ).toBeInTheDocument();
    // No message field: a member takes no message from here.
    expect(within(main()).queryByRole("textbox", { name: /Message to/ })).toBeNull();
    await window.user.click(within(main()).getByRole("button", { name: /Back to the group chat/ }));
    expect(within(log()).getAllByRole("article", { name: "Scout said" })).toHaveLength(1);
  });

  it("changes the lead, adds a member and who answers from the head's menu", async () => {
    const window = await dawgsWindow(theme, "five");
    const groupId = await release(window);
    const group = () => window.store.getState().dawgs.groups.groups[groupId];
    await window.user.click(
      within(main()).getByRole("button", {
        name: "Release 0.9: 3 dawgs, who leads, and when it pauses",
      }),
    );
    const menu = await screen.findByRole("dialog", { name: "In this group" });
    await window.user.click(within(menu).getByRole("button", { name: "Make Scout the lead" }));
    await waitFor(() => expect(group()?.lead).toBe(SCOUT));
    await window.user.click(within(menu).getByRole("button", { name: "Add Moose" }));
    await waitFor(() => expect(group()?.members).toEqual([REX, SCOUT, BISCUIT, MOOSE]));
    await window.user.click(within(menu).getByRole("button", { name: "Everyone" }));
    await waitFor(() => expect(group()?.answers).toBe("everyone"));
    await window.user.click(within(menu).getByRole("button", { name: "Fewer rounds" }));
    await waitFor(() => expect(group()?.limits.rounds).toBe(2));
    await window.user.keyboard("{Escape}");
    expect(within(main()).getByText("Everyone answers when you name nobody")).toBeInTheDocument();
  });

  it("can be read, not written to, with one member left, and says so", async () => {
    const window = await dawgsWindow(theme, "five");
    const groupId = await release(window, { members: [REX, SCOUT] });
    // Scout is deleted elsewhere: Rex is left alone in it.
    await act(async () => window.store.getState().actions.deleteDawg(SCOUT));
    await waitFor(() =>
      expect(window.store.getState().dawgs.groups.groups[groupId]?.readOnly).toBe(true),
    );
    expect(
      await within(main()).findByText(
        "Release 0.9 has one member left, so it can be read but not written to. Add a member from its menu to talk in it again.",
      ),
    ).toBeInTheDocument();
    expect(within(main()).queryByRole("textbox", { name: "Message to Release 0.9" })).toBeNull();
  });

  it("deletes a group chat after asking, and goes back to everyone", async () => {
    const window = await dawgsWindow(theme, "five");
    await release(window);
    await window.user.click(within(main()).getByRole("button", { name: /^Release 0\.9: 3 dawgs/ }));
    const menu = await screen.findByRole("dialog", { name: "In this group" });
    await window.user.click(within(menu).getByRole("button", { name: "Delete…" }));
    const ask = await screen.findByRole("alertdialog", { name: "Delete Release 0.9?" });
    await window.user.click(within(ask).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(window.store.getState().dawgs.groups.made).toEqual([]));
    expect(within(sidebar()).queryByText("Group chats")).toBeNull();
    expect(window.store.getState().layout.dawgs.place).toEqual({ kind: "all" });
  });
});
