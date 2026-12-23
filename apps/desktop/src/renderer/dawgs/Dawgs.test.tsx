/**
 * Phase 6, milestone 4: the Dawgs tab, in both themes, on the real store and the mock engine. Each
 * screen and state: the switch, the roster and its menu, All dawgs (five, twenty, one that cannot be
 * read), the first visit, New dawg with a refusal, a dawg's page with its chat and About, deleting.
 */
import { ErrorCodes, RpcError } from "@dawg/protocol";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FakeEngine } from "../state/__fixtures__/fake-engine.ts";
import { THEMES } from "../test/render.tsx";
import { dawgsWindow } from "./testing.tsx";

// Each test mounts the whole window on the mock engine: more than the default five seconds.
vi.setConfig({ testTimeout: 30_000 });

const REX = "d-rex00000";
const SCOUT = "d-scout000";

const sidebar = () => screen.getByRole("navigation", { name: "Dawgs" });
const main = () => screen.getByRole("main");
const row = (name: string) =>
  within(sidebar()).getByRole("button", { name: new RegExp(`^${name}, `) });
const order = () =>
  within(sidebar())
    .getAllByRole("button", { name: /, / })
    .filter((one) => one.hasAttribute("data-dawg-row"))
    .map((one) => one.getAttribute("aria-label")?.split(",")[0]);

describe.each(THEMES)("the Dawgs tab (%s)", (theme) => {
  it("switches sides from the sidebar, and counts who needs the person from either", async () => {
    const { user, store } = await dawgsWindow(theme, "five", {
      dawgs: { shown: false, dawgId: null, page: "chat", chatId: null, chatOwners: {} },
    });
    expect(document.documentElement.dataset.theme).toBe(theme);
    const dawgs = screen.getByRole("button", { name: "Dawgs, 1 needs you" });
    expect(screen.getByRole("button", { name: "Code" })).toHaveAttribute("aria-pressed", "true");
    expect(dawgs).toHaveAttribute("aria-keyshortcuts", "Meta+2");
    await user.click(dawgs);
    expect(store.getState().layout.view).toBe("dawgs");
    expect(screen.getByRole("button", { name: "Dawgs, 1 needs you" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Code" }));
    expect(screen.getByRole("navigation", { name: "Sessions" })).toBeInTheDocument();
  });

  it("lists the team with what each is doing, and says it in the headline", async () => {
    await dawgsWindow(theme, "five");
    expect(order()).toEqual(["Rex", "Scout", "Biscuit", "Moose", "Juniper"]);
    expect(row("Scout")).toHaveAccessibleName("Scout, Researcher, Needs you: open a new site");
    expect(row("Rex")).toHaveAccessibleName("Rex, Lead, Working: Reading what Scout found");
    expect(row("Moose")).toHaveAccessibleName("Moose, Builder, Resting");
    expect(row("Juniper")).toHaveAccessibleName("Juniper, Reviewer, Paused");
    // Its mark is a shape of its own, as well as a colour.
    expect(row("Juniper").querySelector("[data-mark='paused']")).not.toBeNull();
    expect(row("Moose").querySelector("[data-mark]")).toBeNull();
    const headline = within(main()).getByRole("heading", { level: 2 });
    expect(headline).toHaveTextContent("Scout needs you. Rex and Biscuit are working.");
    expect(within(headline).getByRole("button", { name: "Scout" })).toBeInTheDocument();
    expect(within(main()).getAllByRole("article")).toHaveLength(5);
    expect(within(main()).getByRole("button", { name: "Answer, Scout" })).toBeInTheDocument();
    expect(within(main()).getByRole("button", { name: "Resume, Juniper" })).toBeInTheDocument();
  });

  it("finds by name or role, and says when nobody fits", async () => {
    const { user } = await dawgsWindow(theme, "five");
    const search = within(sidebar()).getByRole("searchbox", { name: "Search dawgs" });
    await user.type(search, "lead");
    expect(order()).toEqual(["Rex"]);
    await user.clear(search);
    await user.type(search, "nobody");
    expect(within(sidebar()).getByText("Nobody by that name or role.")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(order()).toHaveLength(5);
  });

  it("moves a dawg from its menu, and keeps the order", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await user.click(within(sidebar()).getByRole("button", { name: "More for Moose" }));
    await user.click(screen.getByRole("menuitem", { name: "Move up" }));
    await waitFor(() => expect(order()).toEqual(["Rex", "Scout", "Moose", "Biscuit", "Juniper"]));
    expect(within(sidebar()).getByRole("status")).toHaveTextContent("Moose is now 3 of 5");
    await waitFor(() =>
      expect(store.getState().dawgs.order).toEqual([
        REX,
        SCOUT,
        "d-moose000",
        "d-biscuit0",
        "d-juniper0",
      ]),
    );
    // The first cannot go further up.
    await user.click(within(sidebar()).getByRole("button", { name: "More for Rex" }));
    expect(screen.getByRole("menuitem", { name: "Move up" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("moves a dawg by dragging it", async () => {
    await dawgsWindow(theme, "five");
    const data = { setData: () => {}, dropEffect: "", effectAllowed: "" };
    fireEvent.dragStart(row("Juniper"), { dataTransfer: data });
    const target = row("Scout").parentElement as HTMLElement;
    target.getBoundingClientRect = () => ({ top: 0, height: 40 }) as DOMRect;
    // Over the lower half of Scout's row: Juniper lands after it.
    fireEvent.dragOver(target, { dataTransfer: data, clientY: 35 });
    fireEvent.drop(target, { dataTransfer: data });
    await waitFor(() => expect(order()).toEqual(["Rex", "Scout", "Juniper", "Biscuit", "Moose"]));
  });

  it("moves along the rows with the arrows, with one of them in the tab order", async () => {
    const { user } = await dawgsWindow(theme, "five");
    const rows = within(sidebar())
      .getAllByRole("button")
      .filter((one) => one.hasAttribute("data-dawg-row"));
    expect(rows.filter((one) => one.tabIndex === 0)).toHaveLength(1);
    act(() => row("Rex").focus());
    await user.keyboard("{ArrowDown}");
    expect(row("Scout")).toHaveFocus();
    await user.keyboard("{End}");
    expect(row("Juniper")).toHaveFocus();
    await user.keyboard("{Enter}");
    // The page's own heading; the chat's empty state may be there too.
    expect(within(main()).getByRole("heading", { level: 2, name: /^Juniper/ })).toBeInTheDocument();
  });

  it("opens a dawg on its chat, and sends a message there", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await user.click(row("Moose"));
    expect(await screen.findByRole("heading", { name: "Moose is ready" })).toBeInTheDocument();
    const page = main();
    expect(within(page).getByRole("tab", { name: "Chat" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(within(page).getByRole("tab", { name: "About" })).toBeInTheDocument();
    expect(within(page).getByRole("button", { name: "Mode: Ask first" })).toBeInTheDocument();
    // The mode is in the head, not in the composer.
    expect(within(page).queryByRole("button", { name: /^Permission mode/ })).toBeNull();
    const field = within(page).getByRole("textbox", { name: "Message to Moose" });
    expect(field).toHaveAttribute(
      "placeholder",
      "Message Moose. / for commands, @ to mention a file",
    );
    await user.type(field, "Build it{Enter}");
    await waitFor(() => expect(within(page).getAllByText("Build it").length).toBeGreaterThan(0));
    // A chat is never one of the sessions, on either side.
    const chat = store.getState().layout.dawgs.place;
    expect(chat).toMatchObject({ kind: "dawg", dawgId: "d-moose000" });
    await user.click(screen.getByRole("button", { name: "Code" }));
    expect(screen.queryByText("Build it")).toBeNull();
  });

  it("lists a dawg's chats, main first, opens a new one, and pauses from the head", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await user.click(row("Moose"));
    await screen.findByRole("heading", { name: "Moose is ready" });
    await user.click(screen.getByRole("button", { name: "Moose’s chats" }));
    expect(screen.getByRole("menuitemradio", { name: "Main chat" })).toBeChecked();
    await user.click(screen.getByRole("menuitem", { name: "New chat" }));
    expect(
      await screen.findByRole("heading", { name: "A new chat with Moose" }),
    ).toBeInTheDocument();
    const { layout, dawgs } = store.getState();
    const main = dawgs.mainChats["d-moose000"];
    expect(main).toBeDefined();
    expect(layout.dawgs.place).toMatchObject({ kind: "dawg", dawgId: "d-moose000" });
    expect(layout.dawgs.place.kind === "dawg" && layout.dawgs.place.chatId).not.toBe(main);
    await user.click(screen.getByRole("button", { name: "Pause Moose" }));
    await waitFor(() => expect(row("Moose")).toHaveAccessibleName("Moose, Builder, Paused"));
    expect(screen.getByRole("button", { name: "Resume Moose" })).toBeInTheDocument();
  });

  it("changes a dawg in About, saving only what changed here", async () => {
    const { user, store, elsewhere } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(REX, "about"));
    const name = await screen.findByRole("textbox", { name: "Name" });
    expect(name).toHaveValue("Rex");
    expect(screen.getByRole("button", { name: "Read files" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    const role = screen.getByRole("textbox", { name: "Role" });
    await user.clear(role);
    await user.type(role, "Organiser");
    expect(screen.getByRole("region", { name: "Save changes" })).toHaveTextContent(
      "You changed Rex.",
    );
    // Meanwhile another window gives Rex another description.
    const other = await elsewhere();
    other.getState().actions.openDawg(REX, "about");
    await waitFor(() => expect(other.getState().dawgs.details[REX]).toBeDefined());
    await act(async () => {
      other.getState().actions.editDawg(REX, { description: "Keeps the team in step." });
      await other.getState().actions.saveDawg(REX);
    });
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "What it does" })).toHaveValue(
        "Keeps the team in step.",
      ),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(store.getState().dawgs.dawgs[REX]).toMatchObject({
        role: "Organiser",
        description: "Keeps the team in step.",
      }),
    );
    expect(screen.queryByRole("region", { name: "Save changes" })).toBeNull();
  });

  it("shows its grants, and saving one taken back says its running commands stop", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(REX, "about"));
    const servers = await screen.findByRole("group", { name: "MCP servers" });
    // The person's own server, which Rex was granted.
    expect(within(servers).getByRole("button", { name: "github" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(servers.parentElement).toHaveTextContent("granting one grants all it can do");
    const folders = screen.getByRole("list", { name: "Folders besides its own" });
    expect(within(folders).getByText("~/code/tally")).toBeInTheDocument();
    expect(
      within(folders).getByRole("button", { name: "What it may do in ~/code/tally: Read only" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Sites it opens without asking" })).toHaveTextContent(
      "None. It asks before it opens a new one, and its commands reach no site.",
    );

    // Take back the folder and the server; give a site. Nothing is sent until Save.
    await user.click(within(folders).getByRole("button", { name: "Take back ~/code/tally" }));
    expect(folders).toHaveTextContent("None. It works in its own folder.");
    await user.click(screen.getByRole("button", { name: "Add a site for Rex" }));
    await user.type(screen.getByRole("textbox", { name: "Site" }), "docs.example.com{Enter}");
    await user.click(within(servers).getByRole("button", { name: "github" }));
    const bar = screen.getByRole("region", { name: "Save changes" });
    expect(bar).toHaveTextContent("You changed Rex.");
    expect(bar).toHaveTextContent("Taking a grant back stops Rex’s running commands at once.");
    await user.click(within(bar).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Save changes" })).toBeNull());
    const saved = store.getState().dawgs.details[REX]?.grants;
    // Milestone 6: with whom it may hand work to, which no Save changes touches.
    expect(saved).toEqual({ folders: [], hosts: ["docs.example.com"], mcp: [], dawgs: [] });
  });

  it("says a grant the engine refused at its section, with the rest as it was", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(SCOUT, "about"));
    await user.click(await screen.findByRole("button", { name: "Add a site for Scout" }));
    await user.type(screen.getByRole("textbox", { name: "Site" }), "printer.local{Enter}");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const sites = screen.getByRole("list", { name: "Sites it opens without asking" });
    await waitFor(() =>
      expect(sites.parentElement).toHaveTextContent(/a name on a private network/),
    );
    expect(sites).toHaveTextContent("printer.local");
    expect(store.getState().dawgs.details[SCOUT]?.grants?.hosts).toEqual([
      "docs.python.org",
      "*.wikipedia.org",
    ]);
  });

  it("keeps what was typed when the engine refuses it, and says why at the field", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(REX, "about"));
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Re​x");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(name).toHaveAccessibleDescription(/hides or reorders text/));
    expect(name).toHaveValue("Re​x");
    expect(name).toHaveAttribute("aria-invalid", "true");
    await user.click(screen.getByRole("button", { name: "Put it back" }));
    expect(name).toHaveValue("Rex");
  });

  it("asks before deleting, says what goes, and goes to All dawgs", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(REX, "about"));
    await user.click(await screen.findByRole("button", { name: "Delete Rex…" }));
    const dialog = screen.getByRole("alertdialog", { name: "Delete Rex?" });
    expect(dialog).toHaveTextContent("Its chats, its memory and its folder go to the Trash.");
    expect(dialog).toHaveTextContent("Rex is working. That stops first.");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(order()).not.toContain("Rex"));
    expect(store.getState().layout.dawgs.place).toEqual({ kind: "all" });
    // Deleted here: no note about it.
    expect(store.getState().notices.map(({ text }) => text)).not.toContain("Rex was deleted.");
  });

  it("offers to delete for good when the Trash cannot take a dawg, behind its own question", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    engine.overrides["dawg.delete"] = (params) => {
      if (params.forGood === true) return engine.dawgs.delete(params.dawgId);
      throw new RpcError(ErrorCodes.InvalidState, "The Trash could not take Moose.", {
        notTrashed: true,
      });
    };
    const { user } = await dawgsWindow(theme, "five", {}, engine);
    await user.click(within(sidebar()).getByRole("button", { name: "More for Moose" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete…" }));
    await user.click(
      within(screen.getByRole("alertdialog", { name: "Delete Moose?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    const again = await screen.findByRole("alertdialog", { name: "Delete Moose for good?" });
    expect(again).toHaveTextContent("The Trash could not take Moose, so nothing was deleted yet.");
    expect(again).toHaveTextContent("cannot be put back");
    // Cancel has focus: Enter and Esc keep the dawg.
    expect(within(again).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(row("Moose")).toBeInTheDocument();

    await user.click(within(sidebar()).getByRole("button", { name: "More for Moose" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete…" }));
    await user.click(
      within(screen.getByRole("alertdialog", { name: "Delete Moose?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    const question = await screen.findByRole("alertdialog", { name: "Delete Moose for good?" });
    await user.click(within(question).getByRole("button", { name: "Delete for good" }));
    await waitFor(() => expect(order()).not.toContain("Moose"));
    expect(engine.callsOf("dawg.delete").at(-1)).toEqual({ dawgId: "d-moose000", forGood: true });
  });

  it("goes to All dawgs with a note when the open dawg is deleted elsewhere", async () => {
    const { store, elsewhere } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(SCOUT));
    const other = await elsewhere();
    await act(async () => {
      await other.getState().actions.deleteDawg(SCOUT);
    });
    await waitFor(() => expect(store.getState().layout.dawgs.place).toEqual({ kind: "all" }));
    expect(store.getState().notices.map(({ text }) => text)).toContain("Scout was deleted.");
  });

  it("starts with the roles to choose from, and makes one from a role", async () => {
    const { user, store } = await dawgsWindow(theme, null);
    expect(
      within(main()).getByRole("heading", { name: "Who do you need first?" }),
    ).toBeInTheDocument();
    expect(within(sidebar()).getByText("No dawgs yet")).toBeInTheDocument();
    await user.click(within(main()).getByRole("button", { name: /^Planner/ }));
    const name = await screen.findByRole("textbox", { name: "Name" });
    expect(name).toHaveValue("Hazel");
    expect(screen.getByRole("radio", { name: "Planner" })).toBeChecked();
    expect(screen.getByRole("textbox", { name: "Role" })).toHaveValue("Planner");
    // A name typed stays when another role is picked; a suggestion does not.
    await user.click(screen.getByRole("radio", { name: "Researcher" }));
    expect(name).toHaveValue("Scout");
    await user.clear(name);
    await user.type(name, "Pip");
    await user.click(screen.getByRole("radio", { name: "Writer" }));
    expect(name).toHaveValue("Pip");
    await user.click(screen.getByRole("button", { name: "More options" }));
    expect(screen.getByRole("textbox", { name: "Handle" })).toHaveValue("pip");
    expect(screen.getByRole("radio", { name: "Spaniel" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Yellow" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Make Pip" }));
    await waitFor(() => expect(order()).toEqual(["Pip"]));
    expect(await screen.findByRole("heading", { name: "Pip is ready" })).toBeInTheDocument();
    const [made] = Object.values(store.getState().dawgs.dawgs);
    expect(made).toMatchObject({
      name: "Pip",
      role: "Writer",
      picture: { kind: "drawing", drawing: "spaniel", color: "yellow" },
    });
  });

  it("refuses a handle that is taken at the handle, with the form as it was", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.newDawg());
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Otis");
    await user.type(screen.getByRole("textbox", { name: "Role" }), "Archivist");
    await user.type(screen.getByRole("textbox", { name: "What it does" }), "Files notes.");
    await user.click(screen.getByRole("button", { name: "More options" }));
    const handle = screen.getByRole("textbox", { name: "Handle" });
    await user.clear(handle);
    await user.type(handle, "rex");
    await user.click(screen.getByRole("button", { name: "Make Otis" }));
    await waitFor(() =>
      expect(handle).toHaveAccessibleDescription("@rex is taken. Choose another handle."),
    );
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Otis");
    expect(handle).toHaveFocus();
  });

  it("shows twenty as smaller cards", async () => {
    await dawgsWindow(theme, "twenty");
    expect(within(main()).getAllByRole("article")).toHaveLength(20);
    expect(within(main()).getByRole("list").className).toMatch(/many/);
    expect(within(main()).getByRole("heading", { level: 2 })).toHaveTextContent(
      "Scout and Olive need you. Four more are working.",
    );
  });

  it("shows one that cannot be read with what is wrong, and offers only to delete it", async () => {
    const { user } = await dawgsWindow(theme, "unreadable");
    const card = within(main()).getByRole("article", { name: "Pepper" });
    expect(card).toHaveTextContent(
      "Pepper was made by a newer Dawg Code. Update Dawg Code to use it.",
    );
    await user.click(within(sidebar()).getByRole("button", { name: "More for Pepper" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Delete…"]);
  });
});
