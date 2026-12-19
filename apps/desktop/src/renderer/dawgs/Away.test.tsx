/**
 * Phase 6, milestone 16, from the approved design, dark and light: the Quit question and its three
 * answers, Settings → Dawgs's "Working while you are away", and the offer made once at the first
 * job. Their words are the design's; a dawg is never a bot or an agent in them.
 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QuitAnswer, QuitAsk } from "../../shared/away.ts";
import { AWAY_WORDS, namesInWords } from "../../shared/away-words.ts";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import { setBridgeForTests } from "../bridge/index.ts";
import { createMemoryBridge } from "../bridge/memory.ts";
import { BackgroundWork } from "../settings/BackgroundWork.tsx";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { BackgroundOfferContainer } from "./BackgroundOffer.tsx";
import { QuitQuestion, QuitQuestionContainer } from "./QuitQuestion.tsx";

const ASK: QuitAsk = {
  completely: false,
  canKeep: true,
  working: ["Rex"],
  waiting: ["Scout", "Moose"],
  messages: 3,
  scheduled: [],
  jobs: 0,
  unsure: false,
};
/** Nothing at work and no message waiting. */
const NOTHING = { ...ASK, working: [], waiting: [], messages: 0 };

describe("the Quit question's words", () => {
  it("name what stops, as the design words it", () => {
    expect(AWAY_WORDS.quitText(ASK)).toBe(
      "Rex is working on a run. If you quit, it stops where it is, and no message waiting in an inbox runs until you open dawg-code again: three messages wait, for Scout and Moose.",
    );
    expect(AWAY_WORDS.quitText({ ...ASK, completely: true, waiting: [], messages: 0 })).toBe(
      "Rex is working on a run. It stops where it is.",
    );
    expect(
      AWAY_WORDS.quitText({ ...ASK, working: ["Rex", "Biscuit"], waiting: [], messages: 0 }),
    ).toBe("Rex and Biscuit are working on runs. If you quit, they stop where they are.");
    expect(AWAY_WORDS.quitText({ ...ASK, working: [], waiting: ["Scout"], messages: 1 })).toBe(
      "No message waiting in an inbox runs until you open dawg-code again: one message waits, for Scout.",
    );
  });

  it("count the jobs set, and say for whom, as the design words it (milestone 15)", () => {
    const set = { scheduled: ["Rex", "Moose"], jobs: 3 };
    expect(AWAY_WORDS.quitText({ ...NOTHING, ...set })).toBe(
      "No job runs until you open dawg-code again: three are set, for Rex and Moose.",
    );
    expect(AWAY_WORDS.quitText({ ...NOTHING, ...set, working: ["Rex"] })).toBe(
      "Rex is working on a run. If you quit, it stops where it is, and no job runs until you open dawg-code again: three are set, for Rex and Moose.",
    );
    expect(AWAY_WORDS.quitText({ ...NOTHING, ...set, working: ["Rex"], completely: true })).toBe(
      "Rex is working on a run. It stops where it is, and no job runs until you open dawg-code again: three are set, for Rex and Moose.",
    );
    expect(AWAY_WORDS.quitText({ ...NOTHING, scheduled: ["Rex"], jobs: 1 })).toBe(
      "No job runs until you open dawg-code again: one is set, for Rex.",
    );
    // With messages waiting too.
    const waits = { waiting: ["Scout"], messages: 1 };
    expect(AWAY_WORDS.quitText({ ...NOTHING, ...set, ...waits, working: ["Rex"] })).toBe(
      "Rex is working on a run. If you quit, it stops where it is, and no job or waiting message runs until you open dawg-code again: three jobs are set, for Rex and Moose, and one message waits, for Scout.",
    );
    expect(AWAY_WORDS.quitText({ ...NOTHING, ...waits, scheduled: ["Rex"], jobs: 1 })).toBe(
      "No job or waiting message runs until you open dawg-code again: one job is set, for Rex, and one message waits, for Scout.",
    );
  });

  it("name no one when the engine host could not say who works", () => {
    const unsure = { ...NOTHING, unsure: true };
    expect(AWAY_WORDS.quitText(unsure)).toBe(
      "Dawgs are working. If you quit, they stop where they are, and no job or waiting message runs until you open dawg-code again.",
    );
    expect(AWAY_WORDS.quitText({ ...unsure, completely: true })).toBe(
      "Dawgs are working. They stop where they are, and no job or waiting message runs until you open dawg-code again.",
    );
  });

  it("write names out, as notifications do", () => {
    expect(namesInWords(["Rex", "Sc‮out", "Moose"])).toBe("Rex, Sc\\u{202e}out and Moose");
  });
});

describe.each(THEMES)("the Quit question (%s)", (theme) => {
  it("names what stops, and offers Quit, Keep them working in the menu bar, and Cancel", () => {
    const onAnswer = vi.fn();
    renderWithStore(<QuitQuestion ask={ASK} onAnswer={onAnswer} />, {
      theme,
      store: createTestStore().store,
    });
    const dialog = screen.getByRole("alertdialog", { name: "Quit dawg-code?" });
    expect(dialog).toHaveAccessibleDescription(AWAY_WORDS.quitText(ASK));
    expect(screen.getByText(AWAY_WORDS.keepHint)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep them working in the menu bar" }));
    expect(onAnswer).toHaveBeenLastCalledWith("keep");
    fireEvent.click(screen.getByRole("button", { name: "Quit" }));
    expect(onAnswer).toHaveBeenLastCalledWith("quit");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onAnswer).toHaveBeenLastCalledWith("cancel");
  });

  it("is Cancel at Escape", async () => {
    const onAnswer = vi.fn();
    const user = userEvent.setup();
    renderWithStore(<QuitQuestion ask={ASK} onAnswer={onAnswer} />, {
      theme,
      store: createTestStore().store,
    });
    await user.keyboard("{Escape}");
    expect(onAnswer).toHaveBeenCalledWith("cancel");
  });

  it("asks to quit completely without the third answer, from the menu bar item", () => {
    renderWithStore(
      <QuitQuestion ask={{ ...ASK, completely: true, canKeep: false }} onAnswer={vi.fn()} />,
      { theme, store: createTestStore().store },
    );
    expect(
      screen.getByRole("alertdialog", { name: "Quit dawg-code completely?" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Keep them working/ })).toBeNull();
    expect(screen.queryByText(AWAY_WORDS.keepHint)).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Quit",
      "Cancel",
    ]);
  });
});

describe("the Quit question as main asks it", () => {
  const bridgeWith = (waiting: QuitAsk | null, refusal: string | null = null) => {
    const bridge = createMemoryBridge({ storage: null });
    const heard: { ask?: (ask: QuitAsk) => void } = {};
    const away = {
      onQuitAsk: (listener: (ask: QuitAsk) => void) => {
        heard.ask = listener;
        return () => {};
      },
      answerQuit: vi.fn(async (_answer: QuitAnswer): Promise<string | null> => refusal),
      quitShown: vi.fn(async () => {}),
      pendingQuit: async () => waiting,
    };
    setBridgeForTests({ ...bridge, away });
    return { heard, away };
  };
  afterEach(() => setBridgeForTests(null));

  it("shows when main sends it, says so, and goes once answered", async () => {
    const { heard, away } = bridgeWith(null);
    renderWithStore(<QuitQuestionContainer />, { theme: "dark", store: createTestStore().store });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(away.quitShown).not.toHaveBeenCalled();
    act(() => heard.ask?.(ASK));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(away.quitShown).toHaveBeenCalled();
    expect(away.answerQuit).toHaveBeenCalledWith("cancel");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it.each(THEMES)("stays, saying why, when an answer could not be taken (%s)", async (theme) => {
    const { away } = bridgeWith(ASK, "That could not be saved, so nothing changed: no room.");
    renderWithStore(<QuitQuestionContainer />, { theme, store: createTestStore().store });
    const keep = await screen.findByRole("button", { name: "Keep them working in the menu bar" });
    fireEvent.click(keep);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That could not be saved, so nothing changed: no room.",
    );
    expect(screen.getByRole("alertdialog", { name: "Quit dawg-code?" })).toBeInTheDocument();
    // Another answer, taken this time, closes it.
    away.answerQuit.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("shows in a window opened to ask it, which was not listening yet", async () => {
    const { away } = bridgeWith({ ...ASK, completely: true, canKeep: false });
    renderWithStore(<QuitQuestionContainer />, { theme: "dark", store: createTestStore().store });
    expect(
      await screen.findByRole("alertdialog", { name: "Quit dawg-code completely?" }),
    ).toBeInTheDocument();
    expect(away.quitShown).toHaveBeenCalled();
  });
});

describe.each(THEMES)("Settings → Dawgs, working while you are away (%s)", (theme) => {
  const props = {
    keepDawgsWorking: false,
    openAtLogin: false,
    keepAwakeForRuns: false,
    pauseOnBattery: true,
    host: { here: true, holder: null, problem: null, onBattery: false },
  };

  it("has the design's four switches, three off and Pause on battery on", () => {
    const onChange = vi.fn();
    renderInTheme(<BackgroundWork {...props} onChange={onChange} />, theme);
    expect(screen.getByRole("heading", { name: "Working while you are away" })).toBeInTheDocument();
    const keep = screen.getByRole("switch", { name: "Keep dawgs working after dawg-code quits" });
    expect(keep).not.toBeChecked();
    expect(keep).toHaveAccessibleDescription(AWAY_WORDS.keepText);
    expect(
      screen.getByRole("switch", { name: "Open dawg-code when you log in" }),
    ).not.toBeChecked();
    expect(
      screen.getByRole("switch", { name: "Keep the Mac awake while a run works" }),
    ).toHaveAccessibleDescription(
      "Only from idle sleep, and the display still sleeps. Closing the lid still sleeps it.",
    );
    expect(screen.getByRole("switch", { name: "Pause on battery" })).toBeChecked();
    fireEvent.click(keep);
    expect(onChange).toHaveBeenCalledWith({ keepDawgsWorking: true });
    fireEvent.click(screen.getByRole("switch", { name: "Pause on battery" }));
    expect(onChange).toHaveBeenCalledWith({ pauseOnBattery: false });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says why nothing starts: the battery, or another process that runs the work", () => {
    renderInTheme(
      <BackgroundWork
        {...props}
        host={{
          here: false,
          holder: {
            pid: 4242,
            host: "studio‮.local",
            since: "2026-12-16T09:00:00.000Z",
            by: "terminal",
            lock: "/Users/me/.dawg/dawgs/host.lock",
          },
          problem: null,
          onBattery: true,
        }}
        onChange={vi.fn()}
      />,
      theme,
    );
    const said = screen.getAllByRole("status").map((line) => line.textContent ?? "");
    expect(said[0]).toBe(AWAY_WORDS.onBattery);
    expect(said[1]).toMatch(
      /^dawg dawgs host in a terminal runs your dawgs’ work now \(process 4242 on studio\\u\{202e\}\.local, since /,
    );
    expect(said[1]).toContain("If no such process runs, delete /Users/me/.dawg/dawgs/host.lock");
    expect(said[1]).not.toContain("‮");
  });

  it("says when nothing can hold the host lock, so no dawg works by itself", () => {
    const problem = "/d/dawgs/host.lock is not a regular file, so no process runs the dawgs' work.";
    renderInTheme(
      <BackgroundWork
        {...props}
        host={{ here: false, holder: null, problem, onBattery: false }}
        onChange={vi.fn()}
      />,
      theme,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(problem);
  });
});

describe.each(THEMES)("the offer at the first job (%s)", (theme) => {
  it("is made once, with both switches off, and goes at Done", async () => {
    const { store, actions } = createTestStore();
    renderWithStore(<BackgroundOfferContainer requestId="p-1" />, { theme, store });
    expect(screen.queryByRole("region", { name: "Your first job" })).toBeNull();

    expect(store.getState().actions.offerBackgroundWork("p-1")).toBe(true);
    const offer = await screen.findByRole("region", { name: "Your first job" });
    expect(offer).toHaveTextContent("Two things you may want with them, both off now:");
    expect(store.getState().settings.awayOfferMade).toBe(true);
    const keep = screen.getByRole("switch", { name: "Keep dawgs working after dawg-code quits" });
    const login = screen.getByRole("switch", { name: "Open dawg-code when you log in" });
    expect(keep).not.toBeChecked();
    expect(login).not.toBeChecked();
    fireEvent.click(login);
    expect(actions.setAwaySettings).toHaveBeenCalledWith({ openAtLogin: true });
    await waitFor(() => expect(login).toBeChecked());
    expect(offer).toHaveTextContent("both off now:");
    expect(screen.getByText(AWAY_WORDS.offerHint)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("region", { name: "Your first job" })).toBeNull();

    // Asked once: never again.
    expect(store.getState().actions.offerBackgroundWork("p-1")).toBe(false);
    expect(screen.queryByRole("region", { name: "Your first job" })).toBeNull();
  });
});
