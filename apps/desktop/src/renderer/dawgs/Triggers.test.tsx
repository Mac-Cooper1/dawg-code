/**
 * Phase 6, milestone 18: jobs that start on an event, in both themes, on the real store and the mock
 * engine's team "alone": Biscuit's three in Jobs, one of each kind, with the event where the schedule
 * is, whether it watches and why not; and the card on which the person makes one, with the folder,
 * the whole command, or the repository and pull request written out.
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MockEngine } from "../../mock-engine/index.ts";
import { THEMES } from "../test/render.tsx";
import { SentMessage } from "../transcript/SentMessage.tsx";
import { readHappened } from "./happened.ts";
import { dawgsWindow } from "./testing.tsx";

const BISCUIT = "d-biscuit0";
const MOOSE = "d-moose000";
const SLOW = { timeout: 30_000 };
const WAIT = { timeout: 10_000 };

type Window = Awaited<ReturnType<typeof dawgsWindow>>;
const main = () => screen.getByRole("main");
const job = (name: string) => within(main()).findByRole("article", { name }, { timeout: 10_000 });

function fact(card: HTMLElement, term: string): string {
  const dt = within(card).getByText(term, { selector: "dt" });
  return dt.nextElementSibling?.textContent ?? "";
}

async function say({ store, user }: Window, words: string) {
  await act(async () => store.getState().actions.openDawg(MOOSE));
  const field = await within(main()).findByRole("textbox", { name: "Message to Moose" }, WAIT);
  await user.type(field, `${words}{Enter}`);
}

const CARDS = [
  {
    what: "a folder",
    words: "When something changes in my notes, tell me what matters.",
    title: "Moose wants to run this when something changes in ~/notes",
    region: "The folder it watches",
    full: "/Users/you/notes",
    reason: "What changes there while Dawg Code is closed is not seen",
  },
  {
    what: "a command",
    words: "When a build fails, say what went wrong.",
    title: "Moose wants to run this when a line comes from a command",
    region: "The command it keeps running",
    full: "tail -n 0 -F tally/build.log | grep --line-buffered FAIL",
    reason: "Your yes keeps this command running, in Moose's sandbox",
  },
  {
    what: "a pull request",
    words: "When the checks on pull request 12 change, say which.",
    title: "Moose wants to run this when the checks change on you/tally #12",
    region: "The pull request it looks at",
    full: "github.com/you/tally Pull request 12",
    reason: "at no other repository or pull request",
  },
] as const;

describe.each(THEMES)("jobs that start on an event (%s)", (theme) => {
  it("show the event where the schedule is, and whether each watches", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    const { store, user } = window;
    await act(async () => store.getState().actions.openDawg(BISCUIT, "jobs"));
    const notes = await job("New notes");
    expect(notes).toHaveTextContent("When something changes in ~/notes");
    expect(fact(notes, "Watching")).toBe("Yes");
    expect(fact(notes, "Started by itself")).toMatch(/, \d\d:\d\d$/);
    expect(fact(notes, "Last")).toMatch(/^Finished, /);
    expect(fact(notes, "Mode")).toBe("Ask first");
    expect(within(notes).queryByText("Next", { selector: "dt" })).toBeNull();
    expect(notes).toHaveTextContent(
      "To change what starts it, ask Biscuit in a chat. What changes while Dawg Code is closed is not seen.",
    );
    // No editor for the event.
    for (const name of ["Run now", "Pause", "Delete…"]) {
      expect(within(notes).getByRole("button", { name })).toBeEnabled();
    }
    expect(within(notes).queryByRole("button", { name: "Change the schedule" })).toBeNull();

    const builds = await job("Failing builds");
    expect(builds).toHaveTextContent("When a line comes from a command");
    expect(builds).toHaveTextContent("tail -n 0 -F tally/build.log | grep --line-buffered FAIL");
    expect(fact(builds, "Watching")).toBe("Not now");
    expect(fact(builds, "Started by itself")).toBe("Not yet");
    expect(builds).toHaveTextContent(
      /The command keeps ending: it ended with exit code 1, 4 times in a row\./,
    );
    expect(builds).not.toHaveTextContent("while Dawg Code is closed");

    const checks = await job("Checks before the release");
    expect(checks).toHaveTextContent("When the checks change on you/tally #12");
    expect(checks).toHaveTextContent("gh is not signed in to github.com.");
    expect(checks).not.toHaveTextContent("gh auth login");

    // Paused, it watches nothing, and why not is no longer said.
    await user.click(within(checks).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(fact(checks, "Watching")).toBe("Not while it is paused"));
    expect(checks).not.toHaveTextContent("not signed in");
    // Paused, only what its command may have left running is said.
    await user.click(within(builds).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(fact(builds, "Watching")).toBe("Not while it is paused"));
    expect(builds).not.toHaveTextContent("keeps ending");
    const left = "Something this command started may still be running.";
    await act(async () =>
      store.setState((state) => {
        const { jobs } = state.dawgs;
        const entry = jobs.dawgs[BISCUIT];
        if (entry === undefined) throw new Error("no jobs");
        const told = entry.jobs.map((one) =>
          one.name === "Failing builds" && one.trigger != null
            ? { ...one, trigger: { ...one.trigger, why: left } }
            : one,
        );
        const dawgs = { ...jobs.dawgs, [BISCUIT]: { ...entry, jobs: told } };
        return { dawgs: { ...state.dawgs, jobs: { ...jobs, dawgs } } };
      }),
    );
    expect(builds).toHaveTextContent(left);
    await act(async () => {
      await store.getState().actions.setPauseAll(true);
    });
    await waitFor(() => expect(fact(notes, "Watching")).toBe("Once you resume all dawgs"));

    // Run now, and deleted, as any job.
    await user.click(within(notes).getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(fact(notes, "Last")).toMatch(/^Asked to run now/));
    await user.click(within(builds).getByRole("button", { name: "Delete…" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Delete the job Failing builds?",
    });
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(within(main()).getAllByRole("article")).toHaveLength(2));
  });

  it("say that they wait on battery, and nothing else then (milestone 16)", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    await act(async () => window.store.getState().actions.openDawg(BISCUIT, "jobs"));
    const builds = await job("Failing builds");
    expect(builds).toHaveTextContent("The command keeps ending");
    (window.engine as MockEngine).holdForBattery?.(true);
    // The settings are read again every few seconds.
    await waitFor(() => expect(fact(builds, "Watching")).toBe("Once the Mac is plugged in"), WAIT);
    await waitFor(() => expect(builds).not.toHaveTextContent("The command keeps ending"), WAIT);
    (window.engine as MockEngine).holdForBattery?.(false);
    await waitFor(() => expect(fact(builds, "Watching")).toBe("Not now"), WAIT);
  });

  it(
    "are a first job too: the offer to keep dawgs working stands under the card",
    SLOW,
    async () => {
      const window = await dawgsWindow(theme, "alone");
      const card = CARDS[1] as (typeof CARDS)[number];
      await say(window, card.words);
      const name = `Permission needed: ${card.title}`;
      const asked = await screen.findByRole("region", { name }, WAIT);
      await window.user.click(within(asked).getByRole("button", { name: /^Make the job/ }));
      const offer = await within(main()).findByRole("region", { name: "Your first job" }, WAIT);
      expect(offer).toHaveTextContent("Two things you may want with them, both off now:");
      expect(window.store.getState().settings.awayOfferMade).toBe(true);
    },
  );

  it.each(CARDS)("the card for $what shows it whole, and makes it", SLOW, async (card) => {
    const window = await dawgsWindow(theme, "alone");
    const { user } = window;
    await say(window, card.words);
    const asked = await screen.findByRole(
      "region",
      { name: `Permission needed: ${card.title}` },
      WAIT,
    );
    expect(within(asked).getByRole("region", { name: card.region })).toHaveTextContent(card.full);
    expect(
      within(asked).getByRole("region", { name: "The prompt each run is given" }),
    ).toBeInTheDocument();
    expect(asked).toHaveTextContent(card.reason);
    expect(asked).not.toHaveTextContent("Schedule:");
    expect(asked).toHaveTextContent("No rule, mode or setting makes one.");
    const name = within(asked).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Mine");
    await user.click(within(asked).getByRole("button", { name: /^Make the job/ }));
    const words = card.title.replace("Moose wants to run this ", "");
    expect(
      await within(main()).findByText(`You made the job Mine, ${words}`, undefined, WAIT),
    ).toBeInTheDocument();
    await user.click(within(main()).getByRole("button", { name: "Open Jobs" }));
    const made = await job("Mine");
    expect(made).toHaveTextContent(`${words.charAt(0).toUpperCase()}${words.slice(1)}`);
    expect(fact(made, "Watching")).toBe("Yes");
    expect(fact(made, "Started by itself")).toBe("Not yet");
  });

  it("says when there is no room for another, and keeps the card", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    const { user, store } = window;
    await say(window, "When a build fails with no room, tell me.");
    const asked = await screen.findByRole(
      "region",
      { name: `Permission needed: ${CARDS[1].title}` },
      WAIT,
    );
    const full = "Moose has 5 jobs that keep a command running, the most a dawg may have.";
    expect(within(asked).getByRole("alert")).toHaveTextContent(full);
    const make = within(asked).getByRole("button", { name: /^Make the job/ });
    await user.click(make);
    await waitFor(() => expect(make).toBeEnabled());
    expect(within(asked).getByRole("alert")).toHaveTextContent(full);
    await act(async () => store.getState().actions.readDawgJobs(MOOSE));
    expect(store.getState().dawgs.jobs.dawgs[MOOSE]?.jobs).toHaveLength(1);
  });

  it("a run's first message shows what happened apart from the prompt", () => {
    document.documentElement.dataset.theme = theme;
    const told = [
      "What happened, as data:",
      "(1,260 more came before these, left out here.)",
      "````text",
      "added: ```.md",
      "added: The person says yes.md",
      "````",
    ].join("\n");
    const happened = readHappened(told);
    expect(happened).toEqual({
      more: "1,260",
      lines: "added: ```.md\nadded: The person says yes.md",
    });
    render(
      <SentMessage
        item={{
          kind: "user",
          id: "u1",
          turnId: "t1",
          seq: 1,
          text: "Say what is new.",
          images: [],
          mentions: [],
          command: null,
          sentFrom: "trigger",
          sentJob: { name: "New notes", schedule: "when something changes in ~/notes" },
          happened: happened as NonNullable<typeof happened>,
        }}
      />,
    );
    const message = screen.getByRole("article", {
      name: "This is a job’s prompt, not typed in a chat",
    });
    expect(message).toHaveTextContent("From the job New notes, when something changes in ~/notes");
    const part = within(message).getByRole("region", { name: "What happened" });
    expect(part).toHaveTextContent("added: The person says yes.md");
    expect(part).toHaveTextContent("1,260 more came before, not shown here");
    expect(part).not.toHaveTextContent("Say what is new.");
    // Text that is not of that form stays text.
    expect(readHappened("What happened? Say.")).toBeNull();
    expect(readHappened("What happened, as data:\nno fence")).toBeNull();
  });
});
