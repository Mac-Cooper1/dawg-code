/**
 * Phase 6, milestone 20: what a grant does beyond its name is said where the person gives it. A
 * folder a dawg may change makes its commands ask; a site it may open its commands reach too; and
 * the Workspace never says that its commands change nothing outside its folder when they may. And
 * the question about code in a dawg's folder names the dawg, not a project.
 */
import { ErrorCodes, RpcError } from "@dawg/protocol";
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FakeEngine } from "../state/__fixtures__/fake-engine.ts";
import { THEMES } from "../test/render.tsx";
import { grantWords } from "./Proposal.tsx";
import { REPORT_WORDS } from "./report-words.ts";
import { dawgsWindow } from "./testing.tsx";

const REX = "d-rex00000";
const BISCUIT = "d-biscuit0";
const ASKS = "commands then ask you first, unless its mode or your rules allow them.";

const main = () => screen.getByRole("main");

describe("a grant on a card", () => {
  it("says what it does to the commands", () => {
    const folder = { kind: "folder", path: "/Users/you/notes", why: "" } as const;
    expect(grantWords({ ...folder, write: true })).toBe(
      `Read and change the folder /Users/you/notes. Its ${ASKS}`,
    );
    expect(grantWords({ ...folder, write: false })).toBe("Read the folder /Users/you/notes");
    expect(grantWords({ kind: "host", host: "tally.example", why: "" })).toBe(
      "Open the site tally.example, and let its commands reach it",
    );
    // And on a run's report, where a fetch nobody answered can be let through.
    expect(REPORT_WORDS.offerHost("Rex", "tally.example")).toBe(
      "Let Rex and its commands open tally.example from now on",
    );
  });
});

describe.each(THEMES)("a grant where it is given (%s)", (theme) => {
  it("in About: Can change, and a site", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(REX, "about"));
    await user.click(
      await screen.findByRole("button", { name: "What it may do in ~/code/tally: Read only" }),
    );
    expect(screen.getByRole("menuitemradio", { name: /^Can change/ })).toHaveTextContent(
      `Rex’s ${ASKS}`,
    );
    expect(screen.getByRole("menuitemradio", { name: "Read only" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Add a site for Rex" }));
    expect(screen.getByRole("textbox", { name: "Site" })).toHaveAccessibleDescription(
      "A name like example.com, or *.example.com for every name under it. Its commands can reach it too.",
    );
  });

  it("in the Workspace: what its commands can change, as it is for each", async () => {
    const { store } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(REX, "workspace"));
    // Rex may read a folder of the person's, and change none.
    await within(main()).findByText(
      "The folder Rex works in. Its commands can change nothing outside it.",
    );
    await act(async () => store.getState().actions.openDawg(BISCUIT, "workspace"));
    await within(main()).findByText(
      "The folder Biscuit works in. Outside it, its commands can change only the folders you let it change.",
    );
    expect(within(main()).queryByText(/can change nothing outside it/)).toBeNull();
  });

  it("the question about code in a dawg's folder names the dawg", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    const { store } = await dawgsWindow(theme, "five", {}, engine);
    const home = `/data/dawgs/${REX}/home`;
    const hook = {
      kind: "hook" as const,
      name: "Stop: ./done.sh",
      source: {
        path: `${home}/.claude/settings.json`,
        origin: "claude",
        scope: "project",
      } as const,
      status: "needs-approval" as const,
      notes: ["Runs a command from the project's files."],
    };
    let dawg: { id: string; name: string; handle: string } | undefined;
    let answer = () => {};
    engine.overrides["project.inspect"] = async (params) => {
      await new Promise<void>((resolve) => (answer = resolve));
      const approval = { hash: "sha256:1", approved: false, items: [hook] };
      const report = { projectDir: params.projectDir, items: [], approval };
      return dawg === undefined ? report : { ...report, dawg };
    };
    // The path alone says nothing, whoever's id is in it: a project's could look the same. It is
    // asked about as a project until the engine says whose it is, and after, when it says nothing.
    await act(async () => store.getState().actions.reviewProjectCode(home));
    expect(store.getState().trustReview?.ofDawg).not.toBe(true);
    await act(async () => answer());
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent(/your permissions/));
    await act(async () => store.getState().actions.answerTrustReview(false));

    dawg = { id: REX, name: "Rex", handle: "rex" };
    await act(async () => store.getState().actions.reviewProjectCode(home));
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/Rex/);
    await act(async () => answer());
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveAccessibleName(/Rex’s folder/));
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/your permissions/);
    await act(async () => store.getState().actions.answerTrustReview(false));
  });

  it("from its chat, the question names the dawg from the start to the end", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    const { store } = await dawgsWindow(theme, "five", {}, engine);
    await act(async () => store.getState().actions.openDawg(REX));
    const chat = await waitFor(() => {
      const found = Object.values(store.getState().sessions).find(
        ({ summary }) => summary.dawg?.id === REX,
      );
      if (found === undefined) throw new Error("not open yet");
      return found.summary;
    });
    const { projectDir } = chat;
    const dialogs: string[] = [];
    const stop = store.subscribe((state) => {
      if (state.trustReview !== null) dialogs.push(JSON.stringify(state.trustReview));
    });
    const dawg = { id: REX, name: "Rex", handle: "rex" };
    const approval = { hash: "sha256:1", approved: false, items: [] };
    engine.overrides["project.inspect"] = () => ({ projectDir, items: [], approval, dawg });
    engine.overrides["project.trust"] = () => {
      throw new RpcError(ErrorCodes.InvalidState, "The definitions changed.");
    };
    await act(async () => store.getState().actions.reviewProjectCode(projectDir, chat.id));
    await waitFor(() => expect(store.getState().trustReview?.phase).toBe("ready"));
    await act(async () => store.getState().actions.answerTrustReview(true));
    expect(store.getState().trustReview?.message).toBe(
      "The code in Rex’s folder changed since this list was shown. This is what it holds now.",
    );
    engine.overrides["project.inspect"] = () => {
      throw new RpcError(ErrorCodes.InternalError, "It is gone");
    };
    await act(async () => store.getState().actions.reviewProjectCode(projectDir, chat.id));
    await waitFor(() => expect(store.getState().trustReview?.notRead).toBe(true));
    expect(store.getState().trustReview?.message).toMatch(
      /^Could not read what is set up in Rex’s folder: /,
    );
    stop();
    for (const shown of dialogs) expect(JSON.parse(shown).projectName).toBe("Rex’s folder");
    expect(dialogs.length).toBeGreaterThan(4);
  });
});
