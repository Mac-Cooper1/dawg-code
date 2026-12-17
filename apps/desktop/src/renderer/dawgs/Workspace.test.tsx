/**
 * Phase 6, milestone 17: a dawg's Workspace view, in both themes, on the real store and the mock
 * engine with the mockup's team (Rex has a copy of Tally with two branches of work): its home
 * against its limit, its files and folders, a copy's branches, commits and changes, what was left
 * out of it, bringing a branch in on the person's yes, and making a copy of a repository.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { THEMES } from "../test/render.tsx";
import { dawgsWindow } from "./testing.tsx";

const REX = "d-rex00000";

const main = () => screen.getByRole("main");
const tally = () => within(main()).getByRole("region", { name: "tally" });

describe.each(THEMES)("the Workspace view (%s)", (theme) => {
  it("shows its home against its limit, its files and folders, and its copy's work", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    expect(document.documentElement.dataset.theme).toBe(theme);
    await act(async () => store.getState().actions.openDawg(REX));
    await user.click(await within(main()).findByRole("tab", { name: "Workspace" }));
    const meter = await within(main()).findByRole("meter", { name: "Room used in its home" });
    expect(meter).toHaveAttribute("aria-valuetext", "2.3 GB of its 10 GB");
    expect(within(main()).getByText(/^Measured at /)).toBeInTheDocument();
    const side = within(main()).getByRole("complementary");
    expect(within(side).getByText("tally/")).toBeInTheDocument();
    expect(within(side).getByText("check-links.py")).toBeInTheDocument();
    expect(within(side).getByText("~/code/tally")).toBeInTheDocument();
    expect(within(side).getByText("Read only")).toBeInTheDocument();

    // The copy shows the branch it has out, which holds work: its commits and changes.
    await within(tally()).findByText("Add a test from a file made by 0.8");
    const branches = within(tally()).getByRole("tablist", { name: "Branches" });
    expect(within(branches).getByRole("tab", { selected: true })).toHaveTextContent(
      "csv-date-order2 commits",
    );
    expect(within(branches).getByRole("tab", { name: /main/ })).toHaveTextContent("As copied");
    expect(
      within(tally()).getByText("Your repository is not touched", { exact: false }),
    ).toBeInTheDocument();
    const file = within(tally()).getByRole("button", { name: /src\/tally\/import\/csv\.py/ });
    expect(file).toHaveAttribute("aria-expanded", "false");
    await user.click(file);
    expect(file).toHaveAttribute("aria-expanded", "true");
    await waitFor(() =>
      expect(tally().querySelector("pre")).toHaveTextContent(
        // Its spaces are kept on screen; the matcher folds them to one.
        "+ if order is None:",
      ),
    );

    // What would run code was left out, and says so.
    expect(within(tally()).getByText("Code in this copy does not run")).toBeInTheDocument();
    expect(
      within(tally()).getByText(
        "MCP servers from a repository do not run in a dawg’s sandbox yet.",
      ),
    ).toBeInTheDocument();
    await user.click(within(tally()).getByRole("button", { name: "Show which" }));
    expect(within(tally()).getByText(".mcp.json")).toBeInTheDocument();

    // Another branch, picked.
    await user.click(within(branches).getByRole("tab", { name: /csv-test-files/ }));
    await within(tally()).findByText("Change nine test files to day-first dates");
    expect(within(tally()).getByText("and 6 more files")).toBeInTheDocument();
    // A file that would run code, changed by a commit, is flagged, and said before bringing it in.
    expect(within(tally()).getByText("Runs code: Editor")).toBeInTheDocument();
    expect(within(tally()).getByRole("note")).toHaveTextContent(
      "This branch changes a file that runs code once you check it out, open or build it: .vscode/settings.json.",
    );
  });

  it("brings a branch in only on the person's yes, and says how to look at it", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(REX, "workspace"));
    await within(main()).findByText("Add a test from a file made by 0.8");
    const bring = within(tally()).getByRole("button", {
      name: "Bring the branch into my repository",
    });
    expect(
      within(tally()).getByText(/It arrives as dawg\/rex\/csv-date-order, beside your branches/),
    ).toBeInTheDocument();
    // Asked first; "Cancel" leaves it where it is.
    await user.click(bring);
    let dialog = await screen.findByRole("alertdialog", {
      name: "Bring csv-date-order into ~/code/tally?",
    });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(within(tally()).queryByRole("status")).toBeNull();

    await user.click(bring);
    dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "Your current branch, your files and your hooks are not touched, and nothing from the copy runs.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Bring the branch" }));
    const done = await within(tally()).findByRole("status");
    expect(done).toHaveTextContent(
      "In your repository as dawg/rex/csv-date-order. Your branch and your files are as they were.",
    );
    expect(done).toHaveTextContent("git log --oneline main..dawg/rex/csv-date-order");
    expect(
      within(tally()).queryByRole("button", { name: "Bring the branch into my repository" }),
    ).toBeNull();
  });

  it("makes a copy of a repository the person chooses, on their yes, or says why not", async () => {
    const { user, store, bridge } = await dawgsWindow(theme, "five");
    (bridge.dialogs as { chooseFolder: () => Promise<string | null> }).chooseFolder = async () =>
      "/Users/you/code/ledger";
    await act(async () => store.getState().actions.openDawg(REX, "workspace"));
    await user.click(
      await within(main()).findByRole("button", { name: "Make a copy of a repository…" }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: "Make a copy of ~/code/ledger?",
    });
    expect(dialog).toHaveTextContent("may read ~/code/ledger from now on");
    await user.click(within(dialog).getByRole("button", { name: "Make the copy" }));
    const ledger = await within(main()).findByRole("region", { name: "ledger" });
    expect(within(ledger).getByRole("tab", { selected: true })).toHaveTextContent("mainAs copied");
    expect(within(main()).getByRole("complementary")).toHaveTextContent("~/code/ledger");

    // A folder the dawg may change is refused, in the engine's words, and nothing is made.
    (bridge.dialogs as { chooseFolder: () => Promise<string | null> }).chooseFolder = async () =>
      "/Users/you/Documents/notes";
    await act(async () => store.getState().actions.openDawg("d-biscuit0", "workspace"));
    await user.click(
      await within(main()).findByRole("button", { name: "Make a copy of a repository…" }),
    );
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Make the copy" }),
    );
    const alert = await within(main()).findByText(/No copy was made: Biscuit may change/);
    expect(alert).toBeInTheDocument();
    expect(within(main()).queryByRole("region", { name: "notes" })).toBeNull();
  });
});
