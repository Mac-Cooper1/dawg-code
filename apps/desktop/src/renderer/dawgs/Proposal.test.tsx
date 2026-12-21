/**
 * Phase 6, milestone 9: what a dawg suggests, on its cards, in both themes, on the real store and
 * the mock engine. A new dawg with every field the person's to change and its grants unticked; a
 * field changed to something refused is refused there; written out what hides text; a change to
 * the dawg itself side by side; "Not now"; and a dawg imported from a folder on the same card.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { HOME } from "../state/__fixtures__/streams.ts";
import { THEMES } from "../test/render.tsx";
import { dawgsWindow } from "./testing.tsx";

const sidebar = () => screen.getByRole("navigation", { name: "Dawgs" });
const main = () => screen.getByRole("main");
const row = (name: string) =>
  within(sidebar()).getByRole("button", { name: new RegExp(`^${name}, `) });
const names = () =>
  within(sidebar())
    .getAllByRole("button", { name: /, / })
    .filter((one) => one.hasAttribute("data-dawg-row"))
    .map((one) => one.getAttribute("aria-label")?.split(",")[0]);

/** Moose's chat, with a message sent to it. */
async function say(user: Awaited<ReturnType<typeof dawgsWindow>>["user"], words: string) {
  await user.click(row("Moose"));
  await screen.findByRole("heading", { name: "Moose is ready" });
  const field = within(main()).getByRole("textbox", { name: "Message to Moose" });
  await user.type(field, `${words}{Enter}`);
}

const card = () => screen.findByRole("region", { name: "Moose suggests a new dawg" });

/** The whole window, typed into as a person would: slower than most. */
const SLOW = { timeout: 30_000 };

describe.each(THEMES)("a dawg's suggestion (%s)", (theme) => {
  it(
    "shows the whole new dawg, and makes it as the person left it, with the boxes they ticked",
    SLOW,
    async () => {
      const { user, store } = await dawgsWindow(theme, "five");
      await say(user, "Does anyone try the app before we ship it?");
      const suggestion = await card();
      const field = (name: string) => within(suggestion).getByRole("textbox", { name });
      expect(field("Name")).toHaveValue("Pepper");
      expect(field("Role")).toHaveValue("Tester");
      expect(field("Handle")).toHaveValue("pepper");
      expect((field("Instructions") as HTMLTextAreaElement).value).toContain(
        "End with the one change that would have helped most.",
      );
      const boxes = within(suggestion).getAllByRole("checkbox");
      expect(boxes.map((box) => box.closest("label")?.textContent)).toEqual([
        `Read the folder ${HOME}/code/tallyIt could read, not change anything`,
        "Open the site tally.example, and let its commands reach itWhere the download page is",
        "Use the MCP server linearTo file what it finds",
      ]);
      for (const box of boxes) expect(box).not.toBeChecked();
      await waitFor(() =>
        expect(row("Moose")).toHaveAccessibleName("Moose, Builder, Needs you: a new dawg"),
      );
      // A message here would mean not now.
      expect(within(main()).getByRole("textbox", { name: "Message to Moose" })).toHaveAttribute(
        "placeholder",
        "Waiting on you. A message here means not now, and tells Moose why",
      );

      await user.clear(field("Name"));
      await user.type(field("Name"), "Biscotti");
      await user.clear(field("Handle"));
      await user.type(field("Handle"), "biscotti");
      await user.click(boxes[1] as HTMLElement);
      expect(boxes[1]).toBeChecked();
      await user.click(within(suggestion).getByRole("button", { name: "Change the picture" }));
      await user.click(within(suggestion).getByRole("button", { name: /^Make Biscotti/ }));

      await waitFor(() => expect(names()).toContain("Biscotti"));
      const made = Object.values(store.getState().dawgs.dawgs).find((d) => d.name === "Biscotti");
      expect(made).toMatchObject({ handle: "biscotti", role: "Tester", mode: "default" });
      expect(made?.picture).toMatchObject({ kind: "drawing" });
      expect(await within(main()).findByText("You made Biscotti")).toBeInTheDocument();
      await user.click(within(main()).getByRole("button", { name: "Open the chat" }));
      await waitFor(() =>
        expect(store.getState().layout.dawgs.place).toMatchObject({ dawgId: made?.id }),
      );
    },
  );

  it(
    "refuses a field changed to something dawg-code would not keep, there, and keeps the card",
    SLOW,
    async () => {
      const { user } = await dawgsWindow(theme, "five");
      await say(user, "We need a tester");
      const suggestion = await card();
      const role = within(suggestion).getByRole("textbox", { name: "Role" });
      await user.clear(role);
      await user.type(role, " ");
      await user.click(within(suggestion).getByRole("button", { name: /^Make Pepper/ }));
      const alert = await within(suggestion).findByRole("alert");
      expect(alert).toHaveTextContent("The role is empty.");
      expect(role).toHaveAttribute("aria-invalid", "true");
      expect(role).toHaveFocus();
      expect(names()).not.toContain("Pepper");
      // Mended, it goes; with ⌘⏎ from inside the card.
      await user.type(role, "Tester");
      expect(within(suggestion).queryByRole("alert")).toBeNull();
      await user.keyboard("{Meta>}{Enter}{/Meta}");
      await waitFor(() => expect(names()).toContain("Pepper"));
    },
  );

  it("writes out what hides or reorders text, and what the person pastes too", SLOW, async () => {
    const { user } = await dawgsWindow(theme, "five");
    await say(user, "A tester, with hidden marks please");
    const suggestion = await card();
    const field = (name: string) => within(suggestion).getByRole("textbox", { name });
    expect(field("Name")).toHaveValue("Pep\\u{200b}per");
    expect(field("Role")).toHaveValue("Te\\u{202e}str");
    expect((field("Instructions") as HTMLTextAreaElement).value).toContain(
      "Never\\u{2066} skip\\u{2069} a step.",
    );
    expect(within(suggestion).getByRole("note")).toHaveTextContent(
      "Some of this held characters that hide or reorder text.",
    );
    expect(within(suggestion).getAllByText(/^Written out:/)).toHaveLength(3);
    // Review: a folder the card says cannot be given cannot be ticked, and says why.
    const boxes = within(suggestion).getAllByRole("checkbox");
    expect(boxes).toHaveLength(4);
    expect(boxes[3]).toBeDisabled();
    expect(boxes[3]?.closest("label")).toHaveTextContent(
      "This is in dawg-code's data folder, which no dawg is ever granted.",
    );
    expect(boxes[0]).toBeEnabled();
    await user.clear(field("Name"));
    await user.click(field("Name"));
    await user.paste("Pe‍p⁦per");
    expect(field("Name")).toHaveValue("Pe\\u{200d}p\\u{2066}per");
  });

  it("says not now, and makes nothing", SLOW, async () => {
    const { user } = await dawgsWindow(theme, "five");
    await say(user, "Does anyone try the app?");
    const suggestion = await card();
    await user.click(within(suggestion).getByRole("button", { name: "Not now" }));
    expect(await within(main()).findByText("You said not now")).toBeInTheDocument();
    expect(names()).not.toContain("Pepper");
  });

  it("shows a change to itself side by side, and keeps what the person changed", SLOW, async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await say(user, "Can you be the lead from now on?");
    const change = await screen.findByRole("region", { name: "Moose suggests a change to itself" });
    const role = within(change).getByRole("region", { name: "Role" });
    expect(within(role).getByText("Builder")).toBeInTheDocument();
    expect(within(role).getByRole("textbox", { name: "Suggested" })).toHaveValue("Lead");
    const instructions = within(change).getByRole("region", { name: "Instructions" });
    await user.clear(within(instructions).getByRole("textbox", { name: "Suggested" }));
    await user.type(
      within(instructions).getByRole("textbox", { name: "Suggested" }),
      "You lead the build.",
    );
    expect(
      within(change).getByText("It applies from Moose’s next chat. This one goes on as it is."),
    ).toBeInTheDocument();
    await user.click(within(change).getByRole("button", { name: /^Change Moose/ }));
    expect(
      await within(main()).findByText("You changed Moose’s role and instructions"),
    ).toBeInTheDocument();
    await waitFor(() => expect(store.getState().dawgs.dawgs["d-moose000"]?.role).toBe("Lead"));
  });

  it("refuses a change over text changed since the card, and shows that text", SLOW, async () => {
    const { user, store, elsewhere } = await dawgsWindow(theme, "five");
    await say(user, "Can you be the lead from now on?");
    const change = await screen.findByRole("region", { name: "Moose suggests a change to itself" });
    // The person changes the instructions in another window meanwhile.
    const other = await elsewhere();
    await act(async () => {
      other.getState().actions.openDawg("d-moose000", "about");
    });
    await waitFor(() => expect(other.getState().dawgs.details["d-moose000"]).toBeDefined());
    await act(async () => {
      other.getState().actions.editDawg("d-moose000", { instructions: "Never email anyone." });
      await other.getState().actions.saveDawg("d-moose000");
    });
    await user.click(within(change).getByRole("button", { name: /^Change Moose/ }));
    const instructions = within(change).getByRole("region", { name: "Instructions" });
    expect(await within(instructions).findByRole("alert")).toHaveTextContent(
      "The instructions changed since this was suggested",
    );
    expect(within(instructions).getByText("Never email anyone.")).toBeInTheDocument();
    // Seen now, the yes goes through.
    await user.click(within(change).getByRole("button", { name: /^Change Moose/ }));
    expect(
      await within(main()).findByText("You changed Moose’s role and instructions"),
    ).toBeInTheDocument();
    await waitFor(() => expect(store.getState().dawgs.dawgs["d-moose000"]?.role).toBe("Lead"));
  });

  it("warns of a name like one of the person's dawgs'", SLOW, async () => {
    const { user } = await dawgsWindow(theme, "twenty");
    await say(user, "Does anyone try the app before we ship it?");
    const suggestion = await card();
    expect(suggestion).toHaveTextContent(
      "This looks like Pepper, a dawg you have. Choose a name you can tell apart.",
    );
    // Made from the name, its handle is one that is free.
    expect(within(suggestion).getByRole("textbox", { name: "Handle" })).toHaveValue("pepper-2");
  });
});

describe.each(THEMES)("importing a dawg (%s)", (theme) => {
  it("shows the dawg a folder holds on the same card, and makes it", SLOW, async () => {
    const { user, bridge, store } = await dawgsWindow(theme, "five");
    (bridge.dialogs as { chooseFolder: () => Promise<string | null> }).chooseFolder = async () =>
      "/Users/me/Desktop/pepper";
    // Milestone 8: the sidebar's New is a menu: a new dawg, or a new group chat.
    await user.click(within(sidebar()).getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: /^New dawg/ }));
    await user.click(await screen.findByRole("button", { name: "Import a dawg…" }));
    expect(
      await within(main()).findByRole("heading", { name: "Import a dawg" }),
    ).toBeInTheDocument();
    expect(within(main()).getByText("From /Users/me/Desktop/pepper")).toBeInTheDocument();
    const imported = await screen.findByRole("region", { name: "A dawg from a folder" });
    // Someone else's dawg asks for nothing.
    expect(within(imported).queryAllByRole("checkbox")).toEqual([]);
    expect(within(imported).getByRole("textbox", { name: "Name" })).toHaveValue("Pepper");
    await user.click(within(imported).getByRole("button", { name: /^Make Pepper/ }));
    await waitFor(() => expect(names()).toContain("Pepper"));
    const made = Object.values(store.getState().dawgs.dawgs).find((d) => d.name === "Pepper");
    await waitFor(() =>
      expect(store.getState().layout.dawgs.place).toMatchObject({ kind: "dawg", dawgId: made?.id }),
    );
  });

  it("exports a dawg from its menu to the folder the person chose", SLOW, async () => {
    const { user, bridge, store } = await dawgsWindow(theme, "five");
    (bridge.dialogs as { chooseFolder: () => Promise<string | null> }).chooseFolder = async () =>
      "/Users/me/Desktop";
    await user.click(within(sidebar()).getByRole("button", { name: "More for Moose" }));
    await user.click(screen.getByRole("menuitem", { name: "Export…" }));
    await waitFor(() =>
      expect(store.getState().notices.map(({ text }) => text)).toContain(
        "Exported Moose to /Users/me/Desktop",
      ),
    );
    await act(async () => {});
  });
});
