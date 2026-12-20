/**
 * Phase 6, milestone 4: the words of the Dawgs tab. A dawg is a dawg, or is called by its name;
 * never a bot or an agent, and never "the dawg" where the app could be meant. Checked on the words
 * module and on the text of every screen as it is drawn (Dawgs.test.tsx renders them; this reads
 * what they hold), labels and placeholders included.
 */
import { DAWG_FOLDER_CODE } from "@dawg/protocol";
import { act, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AWAY_WORDS } from "../../shared/away-words.ts";
import { DAWG_NOTICE_WORDS } from "../../shared/dawg-notices.ts";
import { GROUP_WORDS } from "./group-words.ts";
import { HANDOFF_WORDS } from "./handoff-words.ts";
import { JOB_WORDS } from "./job-words.ts";
import { LIMIT_WORDS, OUTCOME_WORDS, REPORT_WORDS, STATUS_WORDS } from "./report-words.ts";
import { dawgsWindow } from "./testing.tsx";
import {
  COLOR_NAMES,
  DRAWING_NAMES,
  MODE_WORDS,
  STATE_NAMES,
  TOOL_GROUP_NAMES,
  WORDS,
} from "./words.ts";

// Each test mounts the whole window on the mock engine: more than the default five seconds.
vi.setConfig({ testTimeout: 30_000 });

/** The screens open on the mock engine, which a busy machine slows: more than the default second. */
const SLOW = { timeout: 10_000 };

const FORBIDDEN = /\b(bots?|agents?|the dawg)\b/i;

/** Every string the module can give, its functions called with sample arguments. */
function allWords(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") {
    const sample = (value as (...args: unknown[]) => unknown)("Rex", 2, 5);
    return allWords(sample);
  }
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(allWords);
  return [];
}

/** What a person can read or hear on the page: text, names, descriptions, placeholders. */
function pageWords(): string {
  const attributes = ["aria-label", "aria-description", "title", "placeholder", "alt"];
  const said = [...document.querySelectorAll("*")].flatMap((element) =>
    attributes.map((name) => element.getAttribute(name) ?? ""),
  );
  return [document.body.textContent ?? "", ...said].join("\n");
}

describe("the words of the Dawgs tab", () => {
  it("never call a dawg a bot or an agent", () => {
    const words = [
      ...allWords(WORDS),
      ...allWords(STATE_NAMES),
      ...allWords(MODE_WORDS),
      ...allWords(TOOL_GROUP_NAMES),
      ...allWords(DRAWING_NAMES),
      ...allWords(COLOR_NAMES),
      // Milestone 6: the words of handoffs.
      ...allWords(HANDOFF_WORDS),
      // Milestone 13: reports, Pause all, limits, mute, and what notifications say.
      ...allWords(REPORT_WORDS),
      ...allWords(OUTCOME_WORDS),
      ...allWords(STATUS_WORDS),
      ...allWords(LIMIT_WORDS),
      ...allWords(DAWG_NOTICE_WORDS),
      // Milestone 8: the words of group chats.
      ...allWords(GROUP_WORDS),
      // Milestone 16: the menu bar item, the Quit question, Background work and the offer.
      ...allWords({
        ...AWAY_WORDS,
        quitText: AWAY_WORDS.quitText({
          completely: false,
          working: ["Rex"],
          waiting: ["Scout", "Moose"],
          messages: 2,
          scheduled: ["Rex"],
          jobs: 2,
          unsure: false,
        }),
      }),
      // Milestone 20: code in a dawg's folder, said alike in the app and in a terminal.
      ...allWords({ ...DAWG_FOLDER_CODE, where: "" }),
      // Milestone 15: jobs, and the card that makes one.
      ...allWords(JOB_WORDS),
    ];
    expect(words.length).toBeGreaterThan(100);
    expect(words.filter((text) => FORBIDDEN.test(text))).toEqual([]);
    // Plain sentences: no exclamation marks.
    expect(words.filter((text) => text.includes("!"))).toEqual([]);
  });

  // It walks through eight screens: more than the default time on a busy machine.
  it("say neither on any screen", { timeout: 30_000 }, async () => {
    const { store, user } = await dawgsWindow("dark", "five");
    const { actions } = store.getState();
    const seen: string[] = [pageWords()];
    await user.click(screen.getByRole("button", { name: "More for Rex" }));
    seen.push(pageWords());
    await user.keyboard("{Escape}");
    await act(async () => actions.openDawg("d-moose000"));
    await screen.findByRole("heading", { name: "Moose is ready" }, SLOW);
    seen.push(pageWords());
    await user.click(screen.getByRole("button", { name: "Mode: Ask first" }));
    seen.push(pageWords());
    await user.keyboard("{Escape}");
    await act(async () => actions.openDawg("d-moose000", "about"));
    await screen.findByRole("textbox", { name: "Name" }, SLOW);
    seen.push(pageWords());
    await user.click(screen.getByRole("button", { name: "Delete Moose…" }));
    seen.push(pageWords());
    await user.keyboard("{Escape}");
    await act(async () => actions.newDawg({ kind: "startingRole", id: "builder" }));
    await user.click(await screen.findByRole("button", { name: "More options" }, SLOW));
    seen.push(pageWords());
    await act(async () => actions.showAllDawgs());
    seen.push(pageWords());
    for (const text of seen) expect(text.match(FORBIDDEN)?.[0] ?? null).toBeNull();
  });

  // Milestone 13: the screens of dawgs at work alone, each with its words.
  it("say neither while dawgs work alone", { timeout: 30_000 }, async () => {
    const { store, user } = await dawgsWindow("dark", "alone");
    const { actions } = store.getState();
    const seen: string[] = [pageWords()];
    await act(async () => actions.openDawg("d-moose000", "activity"));
    await screen.findByRole("region", { name: "Report: Stopped at a limit" }, SLOW);
    seen.push(pageWords());
    await act(async () => actions.openDawg("d-scout000", "activity"));
    await screen.findByRole("button", { name: /Allow once/ }, SLOW);
    seen.push(pageWords());
    await act(async () => actions.openDawg("d-scout000", "chat"));
    seen.push(pageWords());
    await act(async () => actions.openDawg("d-biscuit0", "about"));
    await screen.findByRole("textbox", { name: "Runs a day" }, SLOW);
    seen.push(pageWords());
    await user.click(screen.getByRole("button", { name: "More for Biscuit" }));
    seen.push(pageWords());
    await user.keyboard("{Escape}");
    await act(async () => actions.showAllDawgs());
    seen.push(pageWords());
    await act(async () => actions.setPauseAll(true));
    await screen.findByRole("heading", { name: "All dawgs are paused" }, SLOW);
    seen.push(pageWords());
    for (const [index, text] of seen.entries()) {
      const at = text.search(FORBIDDEN);
      expect(
        at === -1 ? null : `${index}: ${text.slice(Math.max(0, at - 80), at + 40)}`,
      ).toBeNull();
    }
  });

  // Milestone 8: New's menu, "New group chat", a group chat talking, its menu and `@`.
  it("say neither in a group chat", { timeout: 30_000 }, async () => {
    const { store, user } = await dawgsWindow("light", "five");
    const { actions } = store.getState();
    const seen: string[] = [];
    await user.click(screen.getByRole("button", { name: "New" }));
    seen.push(pageWords());
    await user.keyboard("{Escape}");
    act(() => actions.newGroup());
    act(() => actions.changeNewGroup({ name: "Release 0.9" }));
    for (const id of ["d-rex00000", "d-scout000", "d-biscuit0"]) {
      act(() => actions.pickGroupMember(id));
    }
    seen.push(pageWords());
    await act(async () => actions.makeGroup());
    await screen.findByRole("heading", { name: "Release 0.9 is ready" }, SLOW);
    seen.push(pageWords());
    const field = screen.getByRole("textbox", { name: "Message to Release 0.9" });
    await user.type(field, "What could trip people up?{Enter}");
    await screen.findByText("Bringing it together: we looked at it, and it is ready.", {}, SLOW);
    seen.push(pageWords());
    await user.type(field, "@");
    seen.push(pageWords());
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /^Release 0\.9: 3 dawgs/ }));
    seen.push(pageWords());
    await user.keyboard("{Escape}");
    await user.click(
      screen.getAllByRole("button", { name: "Show Scout’s work" })[0] as HTMLElement,
    );
    await screen.findByRole("heading", { name: "Scout’s work in Release 0.9" }, SLOW);
    seen.push(pageWords());
    for (const text of seen) expect(text.match(FORBIDDEN)?.[0] ?? null).toBeNull();
  });

  // Milestone 15: a dawg's jobs, changing one's schedule, deleting one, and the card in a chat.
  it("say neither about jobs", { timeout: 30_000 }, async () => {
    const { store, user } = await dawgsWindow("light", "alone");
    const { actions } = store.getState();
    const seen: string[] = [];
    await act(async () => actions.openDawg("d-rex00000", "jobs"));
    await screen.findByRole("article", { name: "Morning summary" }, SLOW);
    seen.push(pageWords());
    await user.click(
      screen.getAllByRole("button", { name: "Change the schedule" })[0] as HTMLElement,
    );
    seen.push(pageWords());
    await user.click(screen.getAllByRole("button", { name: "Delete…" })[0] as HTMLElement);
    seen.push(pageWords());
    await user.keyboard("{Escape}");
    await act(async () => actions.openDawg("d-scout000", "jobs"));
    await screen.findByText(/^No jobs yet/, undefined, SLOW);
    seen.push(pageWords());
    await act(async () => actions.openDawg("d-moose000"));
    const field = await screen.findByRole("textbox", { name: "Message to Moose" }, SLOW);
    await user.type(field, "Every Monday morning, check the dependencies.{Enter}");
    await screen.findByRole("button", { name: /^Make the job/ }, SLOW);
    seen.push(pageWords());
    await user.click(screen.getByRole("button", { name: /^No…/ }));
    seen.push(pageWords());
    for (const [index, text] of seen.entries()) {
      const at = text.search(FORBIDDEN);
      expect(
        at === -1 ? null : `${index}: ${text.slice(Math.max(0, at - 80), at + 40)}`,
      ).toBeNull();
    }
  });

  it("say neither on the first visit", async () => {
    await dawgsWindow("light", null);
    expect(pageWords().match(FORBIDDEN)?.[0] ?? null).toBeNull();
  });
});
