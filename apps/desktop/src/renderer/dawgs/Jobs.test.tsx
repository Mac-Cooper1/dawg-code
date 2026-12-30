/**
 * Phase 6, milestone 15: a dawg's jobs, in both themes, on the real store and the mock engine's team
 * "alone" (the approved design's afternoon): the Jobs view as the design draws it; "Run now", in
 * line while it waits and then reported in Activity; pausing, and what Next says under "Pause all"
 * and a paused dawg; changing the schedule, with what the editor or the engine refused under its
 * field; deleting after a question; the roster's "Next". And the card on which the person makes a
 * job a dawg asks for in a chat: the whole job, the name theirs to change, a refusal under it, no
 * with a note, and what hides text written out. Milestone 16: the first yes brings the offer to keep
 * dawgs working and to open at login, once; and on battery Next says what the job waits for.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MockEngine } from "../../mock-engine/index.ts";
import { AWAY_WORDS } from "../../shared/away-words.ts";
import { THEMES } from "../test/render.tsx";
import { dawgsWindow } from "./testing.tsx";

const REX = "d-rex00000";
const SCOUT = "d-scout000";
const MOOSE = "d-moose000";

/** The whole window on the mock engine, clicked through as a person would: slower than most. */
const SLOW = { timeout: 30_000 };
const WAIT = { timeout: 10_000 };

type Window = Awaited<ReturnType<typeof dawgsWindow>>;

const main = () => screen.getByRole("main");
const roster = () => screen.getByRole("navigation", { name: "Dawgs" });
const job = (name: string) => within(main()).getByRole("article", { name });

/** What a job's card says beside one of Next, Last and Mode. */
function fact(card: HTMLElement, term: "Next" | "Last" | "Mode"): string {
  const dt = within(card).getByText(term, { selector: "dt" });
  return dt.nextElementSibling?.textContent ?? "";
}

async function openJobs({ store }: Window, dawgId: string, name: string): Promise<void> {
  await act(async () => store.getState().actions.openDawg(dawgId, "jobs"));
  await screen.findByRole("heading", { name: `${name}’s jobs` });
}

/** A dawg's chat, with a message sent to it. */
async function say({ store, user }: Window, dawgId: string, name: string, words: string) {
  await act(async () => store.getState().actions.openDawg(dawgId));
  const field = await within(main()).findByRole("textbox", { name: `Message to ${name}` }, WAIT);
  await user.type(field, `${words}{Enter}`);
}

describe.each(THEMES)("a dawg's jobs (%s)", (theme) => {
  it("shows each job as the approved design draws it", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    expect(document.documentElement.dataset.theme).toBe(theme);
    await openJobs(window, REX, "Rex");
    // The count of reports to read comes with the dawg's runs, after the tabs.
    await waitFor(
      () =>
        expect(
          within(main())
            .getAllByRole("tab")
            .map((one) => one.textContent),
        ).toEqual(["Chat", "Activity1", "Jobs", "Workspace", "Memory", "About"]),
      WAIT,
    );
    expect(within(main()).getByRole("tab", { name: "Jobs" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(main()).toHaveTextContent(
      "Each one runs on its schedule, or when what it waits for happens, while Dawg Code is open, even with no window. To make one, ask Rex in a chat: you approve each job, and see all it will do.",
    );
    const cards = await within(main()).findAllByRole("article", undefined, WAIT);
    expect(cards.map((one) => one.querySelector("h3")?.textContent)).toEqual([
      "Weekly dependency check",
      "Morning summary",
      "Release notes, first draftPaused",
    ]);

    const weekly = job("Weekly dependency check");
    expect(weekly).toHaveTextContent("Every Monday at 09:00");
    expect(within(weekly).getByText("0 9 * * 1")).toBeInTheDocument();
    expect(weekly).toHaveTextContent("Have Moose try the one that matters most on a branch");
    // The year is shown when the day is in another year: next Monday's, in the last week of
    // December, and the approval's, in the first weeks of January.
    expect(fact(weekly, "Next")).toMatch(/^(Today|Tomorrow|\w+day \d+ \w+( \d{4})?), 09:00$/);
    expect(fact(weekly, "Last")).toMatch(/^Finished, .+Open the report$/);
    expect(fact(weekly, "Mode")).toBe("Ask first");
    expect(weekly).toHaveTextContent(
      /You approved it on \w+day \d+ \w+( \d{4})?, in the chat “Weekly checks”\./,
    );
    expect(within(weekly).getByRole("button", { name: "Run now" })).toBeEnabled();
    expect(within(weekly).getByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(within(weekly).getByRole("button", { name: "Change the schedule" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    // Missed three times, run once.
    expect(job("Morning summary")).toHaveTextContent(
      /It was due 3 times while Dawg Code was closed, the Mac asleep or on battery, or the dawgs paused; it ran once, (at|on) .*\d\d:\d\d\./,
    );
    const paused = job("Release notes, first draft");
    expect(fact(paused, "Next")).toBe("Not while it is paused");
    expect(within(paused).getByRole("button", { name: "Resume" })).toBeInTheDocument();
  });

  it("opens a job's last report in Activity", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    await openJobs(window, REX, "Rex");
    const weekly = await within(main()).findByRole(
      "article",
      { name: "Weekly dependency check" },
      WAIT,
    );
    await window.user.click(within(weekly).getByRole("button", { name: "Open the report" }));
    const card = await screen.findByRole("region", { name: "Report: Finished" }, WAIT);
    expect(card).toHaveTextContent("Nothing new that Tally uses. Next week again.");
    // Where it came from: the job, by its name and schedule.
    expect(main()).toHaveTextContent("From the job Weekly dependency check, every Monday at 09:00");
    expect(within(main()).getByRole("tab", { name: /^Activity/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const list = screen.getByRole("navigation", { name: "Rex’s runs" });
    expect(within(list).getByRole("button", { current: true })).toHaveTextContent(
      /^Weekly dependency check.*Finished · Job · /,
    );
  });

  it("runs a job now, in line while its dawg is at work", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    await openJobs(window, REX, "Rex");
    const weekly = await within(main()).findByRole(
      "article",
      { name: "Weekly dependency check" },
      WAIT,
    );
    await window.user.click(within(weekly).getByRole("button", { name: "Run now" }));
    // Rex's run at work holds it in the inbox.
    await waitFor(() =>
      expect(within(weekly).getByRole("button", { name: "In line" })).toBeDisabled(),
    );
    expect(fact(weekly, "Last")).toMatch(/^Asked to run now, \d\d:\d\d$/);
  });

  it("runs a job now, and its run reports in Activity", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    await openJobs(window, MOOSE, "Moose");
    const links = await within(main()).findByRole("article", { name: "Docs site links" }, WAIT);
    expect(fact(links, "Last")).toBe("Not run yet");
    await window.user.click(within(links).getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(fact(links, "Last")).toMatch(/^Finished, Today, \d\d:\d\d/), WAIT);
    await window.user.click(within(links).getByRole("button", { name: "Open the report" }));
    const card = await screen.findByRole("region", { name: "Report: Finished" }, WAIT);
    expect(card).toHaveTextContent("Done. The notes are in its folder");
    expect(main()).toHaveTextContent("From the job Docs site links, every day at 07:30");
    // Its first message is the job's prompt, never the person's.
    const prompt = await screen.findByRole("article", {
      name: "This is a job’s prompt, not typed in a chat",
    });
    expect(prompt).toHaveTextContent("Run check-links.py on a copy of the docs folder.");
  });

  it(
    "pauses and resumes a job, and says when it runs while its dawg or all are paused",
    SLOW,
    async () => {
      const window = await dawgsWindow(theme, "alone");
      const { store, user } = window;
      await openJobs(window, MOOSE, "Moose");
      const links = await within(main()).findByRole("article", { name: "Docs site links" }, WAIT);
      await user.click(within(links).getByRole("button", { name: "Pause" }));
      await waitFor(() => expect(fact(links, "Next")).toBe("Not while it is paused"));
      expect(within(links).getByRole("heading", { level: 3 })).toHaveTextContent("Paused");
      await user.click(within(links).getByRole("button", { name: "Resume" }));
      await waitFor(() => expect(fact(links, "Next")).toMatch(/^(Today|Tomorrow), 07:30$/));

      // Moose paused: it runs once Moose is resumed.
      await user.click(within(main()).getByRole("button", { name: "Pause Moose" }));
      await waitFor(() => expect(fact(links, "Next")).toMatch(/, 07:30, once you resume Moose$/));
      await user.click(within(main()).getByRole("button", { name: "Resume Moose" }));
      await waitFor(() => expect(fact(links, "Next")).toMatch(/^(Today|Tomorrow), 07:30$/));
      // All paused: once they are all resumed.
      await act(async () => {
        await store.getState().actions.setPauseAll(true);
      });
      await waitFor(() =>
        expect(fact(links, "Next")).toMatch(/, 07:30, once you resume all dawgs$/),
      );
    },
  );

  it("says that its jobs wait on battery (milestone 16)", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    await openJobs(window, MOOSE, "Moose");
    const links = await within(main()).findByRole("article", { name: "Docs site links" }, WAIT);
    (window.engine as MockEngine).holdForBattery?.(true);
    // The settings are read again every few seconds.
    await waitFor(
      () => expect(fact(links, "Next")).toMatch(/, 07:30, once the Mac is plugged in$/),
      WAIT,
    );
    (window.engine as MockEngine).holdForBattery?.(false);
    await waitFor(() => expect(fact(links, "Next")).toMatch(/^(Today|Tomorrow), 07:30$/), WAIT);
  });

  it(
    "changes a job's schedule to a day and a time, and says what it could not read",
    SLOW,
    async () => {
      const window = await dawgsWindow(theme, "alone");
      const { user } = window;
      await openJobs(window, REX, "Rex");
      const weekly = await within(main()).findByRole(
        "article",
        { name: "Weekly dependency check" },
        WAIT,
      );
      const change = within(weekly).getByRole("button", { name: "Change the schedule" });
      await user.click(change);
      expect(change).toHaveAttribute("aria-expanded", "true");
      const days = within(weekly).getByRole("group", { name: "Day" });
      expect(within(days).getByRole("button", { name: "Monday" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(weekly).toHaveTextContent(
        "Only the time changes. What it does stays as you approved it; to change that, ask Rex in a chat, and it asks you again.",
      );
      const time = within(weekly).getByRole("textbox", { name: "Time" });
      expect(time).toHaveValue("09:00");
      expect(time).toHaveFocus();
      await user.clear(time);
      await user.type(time, "25:00");
      await user.click(within(weekly).getByRole("button", { name: "Save the schedule" }));
      expect(within(weekly).getByRole("alert")).toHaveTextContent(
        "Write the time as hours and minutes, like 09:00.",
      );
      expect(time).toHaveAttribute("aria-invalid", "true");

      await user.click(within(days).getByRole("button", { name: "Tuesday" }));
      await user.clear(time);
      await user.type(time, "10:30{Enter}");
      await waitFor(() => expect(weekly).toHaveTextContent("Every Tuesday at 10:30"));
      expect(within(weekly).getByText("30 10 * * 2")).toBeInTheDocument();
      expect(within(weekly).queryByRole("group", { name: "Day" })).toBeNull();
      await waitFor(() => expect(change).toHaveFocus());
      // What it does is as it was.
      expect(weekly).toHaveTextContent("Check Tally’s dependencies for new versions.");
    },
  );

  it("deletes a job after asking", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    const { user } = window;
    await openJobs(window, REX, "Rex");
    const notes = await within(main()).findByRole(
      "article",
      { name: "Release notes, first draft" },
      WAIT,
    );
    await user.click(within(notes).getByRole("button", { name: "Delete…" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Delete the job Release notes, first draft?",
    });
    expect(dialog).toHaveTextContent(
      "It does not run again, and a run of it still waiting goes too. What it did stays in Activity.",
    );
    // Cancel has the focus: Enter leaves it be.
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(
        within(main()).queryByRole("article", { name: "Release notes, first draft" }),
      ).toBeNull(),
    );
    expect(within(main()).getAllByRole("article")).toHaveLength(2);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Rex’s jobs" })).toHaveFocus());
  });

  it("says when a dawg has none", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    await openJobs(window, SCOUT, "Scout");
    expect(
      await within(main()).findByText(
        "No jobs yet. Ask Scout in a chat for something it should do on a schedule, or when something happens.",
        undefined,
        WAIT,
      ),
    ).toBeInTheDocument();
  });

  it("says on the roster and the header when a resting dawg runs a job next", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    const { store } = window;
    // Moose's report read, it rests, with a job at 07:30.
    await act(async () => store.getState().actions.openDawg(MOOSE, "activity"));
    await screen.findByRole("region", { name: "Report: Stopped at a limit" }, WAIT);
    const row = within(roster()).getByRole("button", { name: /^Moose, / });
    await waitFor(() => expect(row).toHaveTextContent(/Next: (07:30|tomorrow at 07:30)$/), WAIT);
    expect(row).toHaveAccessibleName(/^Moose, Builder, Resting, Next run (at|tomorrow at) 07:30$/);
    expect(main()).toHaveTextContent(/Resting\. Next run (at|tomorrow at) 07:30/);
  });
});

describe.each(THEMES)("the card on which a job is made (%s)", (theme) => {
  const card = () =>
    screen.findByRole(
      "region",
      { name: "Permission needed: Moose wants to run this every Monday at 09:00" },
      WAIT,
    );

  it("shows the whole job, and makes it with the name the person gave it", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    const { user, store } = window;
    await say(
      window,
      MOOSE,
      "Moose",
      "Every Monday morning, check the dependencies and tell me what needs to change.",
    );
    const asked = await card();
    expect(asked).toHaveTextContent("Moose wants to run this every Monday at 09:00");
    const name = within(asked).getByRole("textbox", { name: "Name" });
    expect(name).toHaveValue("Weekly dependency check");
    expect(name).toHaveAccessibleDescription("Notifications use this name, never the prompt.");
    expect(asked).toHaveTextContent("Schedule: every Monday at 09:00");
    expect(within(asked).getByText("0 9 * * 1")).toBeInTheDocument();
    expect(
      within(asked).getByRole("region", { name: "The prompt each run is given" }),
    ).toHaveTextContent(
      "Check Tally’s dependencies for new versions. Say which ones matter before the next release, and why. Write what you found in checks/, one file a week.",
    );
    expect(asked).toHaveTextContent(
      "It runs as Moose, in its own folder and under its own limits, with nobody watching, while Dawg Code is open.",
    );
    expect(asked).toHaveTextContent(
      "Every job is asked for like this, once. No rule, mode or setting makes one.",
    );
    // Review: the mode its runs work in is on the card.
    expect(asked).toHaveTextContent(
      "It runs in Ask first mode, or in its dawg’s mode when that is stricter.",
    );
    // Nothing is made before the yes.
    await act(async () => store.getState().actions.readDawgJobs(MOOSE));
    expect(store.getState().dawgs.jobs.dawgs[MOOSE]?.jobs.map((one) => one.name)).toEqual([
      "Docs site links",
    ]);

    // An empty name is not sent.
    await user.clear(name);
    await user.click(within(asked).getByRole("button", { name: /^Make the job/ }));
    expect(within(asked).getByRole("alert")).toHaveTextContent("Give the job a name.");
    await user.type(name, "Dependencies on Monday");
    expect(within(asked).queryByRole("alert")).toBeNull();
    await user.click(within(asked).getByRole("button", { name: /^Make the job/ }));

    expect(
      await within(main()).findByText(
        "You made the job Dependencies on Monday, every Monday at 09:00",
        undefined,
        WAIT,
      ),
    ).toBeInTheDocument();
    expect(
      await within(main()).findByText(
        /^It is in my Jobs\. The first one runs on /,
        undefined,
        WAIT,
      ),
    ).toBeInTheDocument();
    await user.click(within(main()).getByRole("button", { name: "Open Jobs" }));
    const made = await within(main()).findByRole(
      "article",
      { name: "Dependencies on Monday" },
      WAIT,
    );
    expect(made).toHaveTextContent("Every Monday at 09:00");
    expect(made).toHaveTextContent(/You approved it today, in /);
    expect(within(main()).getAllByRole("article")).toHaveLength(2);
  });

  it("offers to keep dawgs working at the first job made, once (milestone 16)", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    const { user, store } = window;
    const offer = () => within(main()).queryByRole("region", { name: AWAY_WORDS.offerLabel });
    const make = async (words: string, title: string, button: RegExp, record: string) => {
      await say(window, MOOSE, "Moose", words);
      const asked = await screen.findByRole("region", { name: title }, WAIT);
      await user.click(within(asked).getByRole("button", { name: button }));
      return within(main()).findByText(record, undefined, WAIT);
    };
    // A change to a job it has is no first job.
    await make(
      "Please change the job: every Monday morning, check the dependencies.",
      "Permission needed: Moose wants to change the job Docs site links",
      /^Change the job/,
      "You changed the job Weekly dependency check, every Monday at 09:00",
    );
    expect(offer()).toBeNull();
    expect(store.getState().settings.awayOfferMade).toBe(false);

    const asks = "Permission needed: Moose wants to run this every 2 hours";
    const made = "You made the job Inbox check, every 2 hours";
    await make("Every two hours, look at the inbox.", asks, /^Make the job/, made);
    const shown = await within(main()).findByRole("region", { name: "Your first job" }, WAIT);
    expect(shown).toHaveTextContent("Two things you may want with them, both off now:");
    expect(store.getState().settings.awayOfferMade).toBe(true);
    await user.click(
      within(shown).getByRole("switch", { name: "Keep dawgs working after Dawg Code quits" }),
    );
    await waitFor(() => expect(store.getState().settings.keepDawgsWorking).toBe(true));
    await user.click(within(shown).getByRole("button", { name: "Done" }));
    expect(offer()).toBeNull();

    // Asked once: the next job brings none, though one of the two is still off.
    await say(window, MOOSE, "Moose", "Every two hours, look at the inbox again.");
    const again = await screen.findByRole("region", { name: asks }, WAIT);
    await user.click(within(again).getByRole("button", { name: /^Make the job/ }));
    await waitFor(() => expect(within(main()).getAllByText(made)).toHaveLength(2), WAIT);
    expect(offer()).toBeNull();
  });

  it("says no, with a note for the dawg", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    const { user } = window;
    await say(window, MOOSE, "Moose", "Every Monday morning, check the dependencies.");
    const asked = await card();
    await user.click(within(asked).getByRole("button", { name: /^No…/ }));
    const note = within(asked).getByRole("textbox", {
      name: "Tell Moose why, or what to do instead (optional)",
    });
    expect(note).toHaveFocus();
    await user.click(within(asked).getByRole("button", { name: /^Back/ }));
    expect(within(asked).getByRole("button", { name: /^No…/ })).toHaveFocus();
    await user.click(within(asked).getByRole("button", { name: /^No…/ }));
    await user.type(
      within(asked).getByRole("textbox", { name: /^Tell Moose why/ }),
      "Only before a release",
    );
    await user.click(within(asked).getByRole("button", { name: /^Say no/ }));
    expect(
      await within(main()).findByText("You said no: “Only before a release”", undefined, WAIT),
    ).toBeInTheDocument();
    expect(within(main()).queryByRole("button", { name: "Open Jobs" })).toBeNull();
  });

  it("says why no job can be made while the jobs file cannot be read (review)", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    const { user, store } = window;
    await say(window, MOOSE, "Moose", "Every Monday morning, check the unread dependencies.");
    const asked = await card();
    expect(within(asked).getByRole("alert")).toHaveTextContent(
      "No job can be made until you mend the file or remove it.",
    );
    // A yes is refused and the card stays, so it can be answered once the file is mended.
    const make = within(asked).getByRole("button", { name: /^Make the job/ });
    await user.click(make);
    await waitFor(() => expect(make).toBeEnabled());
    expect(within(asked).getByRole("alert")).toHaveTextContent("No job can be made until");
    await act(async () => store.getState().actions.readDawgJobs(MOOSE));
    expect(store.getState().dawgs.jobs.dawgs[MOOSE]?.jobs.map((one) => one.name)).toEqual([
      "Docs site links",
    ]);
  });

  it("keeps the card open with the engine's refusal under the name", SLOW, async () => {
    const window = await dawgsWindow(theme, "alone");
    const { user } = window;
    await say(window, MOOSE, "Moose", "Every Monday morning, check the dependencies.");
    const asked = await card();
    const name = within(asked).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "x".repeat(65));
    await user.click(within(asked).getByRole("button", { name: /^Make the job/ }));
    await waitFor(() =>
      expect(within(asked).getByRole("alert")).toHaveTextContent(
        "The name has 65 characters. The most is 64.",
      ),
    );
    expect(name).toHaveValue("x".repeat(65));
    // The field takes focus just after its refusal shows.
    await waitFor(() => expect(name).toHaveFocus());
    // Changed, the refusal goes, and the card answers.
    await user.type(name, "{Backspace}");
    expect(within(asked).queryByRole("alert")).toBeNull();
    await user.click(within(asked).getByRole("button", { name: /^Make the job/ }));
    expect(
      await within(main()).findByText(
        /^You made the job x{64}, every Monday at 09:00$/,
        undefined,
        WAIT,
      ),
    ).toBeInTheDocument();
  });

  it(
    "writes out what hides text, and offers five fields for a schedule that is no day and time",
    SLOW,
    async () => {
      const window = await dawgsWindow(theme, "alone");
      const { user } = window;
      await say(window, MOOSE, "Moose", "Every two hours, look at the inbox. Make it hidden.");
      const asked = await screen.findByRole(
        "region",
        { name: "Permission needed: Moose wants to run this every 2 hours" },
        WAIT,
      );
      expect(asked).toHaveTextContent("Some of this held characters that hide or reorder text.");
      const name = within(asked).getByRole("textbox", { name: "Name" });
      expect(name).toHaveValue("Inbox\\u{200b} check");
      expect(name).toHaveAccessibleDescription(
        "Written out: it held characters that hide or reorder text. Notifications use this name, never the prompt.",
      );
      await user.clear(name);
      await user.type(name, "Inbox check");
      await user.click(within(asked).getByRole("button", { name: /^Make the job/ }));
      await within(main()).findByText(
        "You made the job Inbox check, every 2 hours",
        undefined,
        WAIT,
      );
      await user.click(within(main()).getByRole("button", { name: "Open Jobs" }));

      const inbox = await within(main()).findByRole("article", { name: "Inbox check" }, WAIT);
      await user.click(within(inbox).getByRole("button", { name: "Change the schedule" }));
      const field = within(inbox).getByRole("textbox", { name: "Schedule" });
      expect(field).toHaveValue("0 */2 * * *");
      expect(field).toHaveAccessibleDescription(
        /^Five fields, in local time: minute, hour, day of the month, month, day of the week\./,
      );
      await user.clear(field);
      await user.type(field, "61 * * * *{Enter}");
      await waitFor(() =>
        expect(within(inbox).getByRole("alert")).toHaveTextContent(
          "This is not a schedule Dawg Code can read.",
        ),
      );
      expect(field).toHaveValue("61 * * * *");
      await user.clear(field);
      await user.type(field, "15 */3 * * *{Enter}");
      await waitFor(() => expect(within(inbox).getByText("15 */3 * * *")).toBeInTheDocument());
      expect(within(inbox).queryByRole("textbox", { name: "Schedule" })).toBeNull();
    },
  );
});
