/**
 * Phase 6, milestone 14: work handed over without waiting, as the approved mockup draws it, in
 * both themes: the rows of a dawg that did not wait ("…, without waiting"), one still in the
 * teammate's inbox and one whose report came; the line a report wakes in the sender's chat; and
 * the line a coding session shows once it sent its words to a dawg.
 */
import type { Dawg, SubagentColor, SubagentInfo } from "@dawg/protocol";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SpeakerContext } from "../app/speaker.tsx";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import type { SentItem, TranscriptItem, UserMessageItem } from "../state/types.ts";
import { THEMES } from "../test/render.tsx";
import { handoffPlaces } from "./handoffInfo.ts";
import { Transcript } from "./Transcript.tsx";
import { makeProps, makeView, toolItem } from "./testing.ts";

const T0 = new Date(2026, 11, 16, 14, 2).getTime();
const T20 = new Date(2026, 11, 16, 14, 20).getTime();

function dawg(id: string, name: string, role: string, drawing: string, color: SubagentColor): Dawg {
  return {
    id,
    handle: name.toLowerCase(),
    name,
    role,
    description: `${name} helps.`,
    picture: { kind: "drawing", drawing, color },
    state: "resting",
    stateDetail: null,
    mode: "default",
    tools: "all",
    skills: "all",
    model: null,
    effort: null,
    paused: false,
    createdAt: T0,
    updatedAt: T0,
  };
}

const REX = dawg("d-rex00001", "Rex", "Lead", "shepherd", "orange");
const SCOUT = dawg("d-scout001", "Scout", "Researcher", "hound", "blue");
const BISCUIT = dawg("d-biscuit1", "Biscuit", "Writer", "spaniel", "yellow");

/** A handoff that did not wait, as the engine lists it. */
function left(to: Dawg, number: number, overrides: Partial<SubagentInfo> = {}): SubagentInfo {
  const runId = `r-${String(number).padStart(12, "0")}`;
  return {
    agentId: `handoff-${number}`,
    sessionId: runId,
    agentType: "dawg",
    description: "Rewrite the front page",
    toolCallId: `call-${number}`,
    turnId: "turn-1",
    fork: false,
    background: true,
    status: "queued",
    queuePosition: null,
    worktree: null,
    startedAt: T0,
    endedAt: null,
    toolUses: 0,
    activity: null,
    result: null,
    error: null,
    dawg: {
      id: to.id,
      name: to.name,
      handle: to.handle,
      from: { id: REX.id, name: REX.name },
      asked: `${to.name}, do your part.`,
      runId,
    },
    ...overrides,
  };
}

function send(agent: SubagentInfo, number: number) {
  return toolItem({
    id: `tool:call-${number}`,
    toolCallId: `call-${number}`,
    toolName: "DawgSend",
    input: { to: agent.dawg?.handle ?? "", message: "Do it.", wait: false },
    state: "success",
    content: null,
    display: null,
    agent,
  });
}

function show(
  theme: "dark" | "light",
  items: TranscriptItem[],
  more: { openSubagent?: () => void; openDawg?: (id: string) => void } = {},
) {
  const { store } = createTestStore((base) => ({
    dawgs: {
      ...base.dawgs,
      phase: "ready",
      dawgs: { [REX.id]: REX, [SCOUT.id]: SCOUT, [BISCUIT.id]: BISCUIT },
    },
  }));
  const props = makeProps({
    view: makeView({ items }),
    onOpenSubagent: more.openSubagent ?? vi.fn(),
    ...(more.openDawg === undefined ? {} : { onOpenDawg: more.openDawg }),
  });
  renderWithStore(
    <SpeakerContext.Provider value={{ name: "Rex", app: "dawg-code" }}>
      <Transcript {...props} />
    </SpeakerContext.Provider>,
    { theme, store },
  );
}

describe.each(THEMES)("work handed over without waiting (%s)", (theme) => {
  it("says so over the block, and draws a row in the inbox and one whose report came", () => {
    const openSubagent = vi.fn();
    const biscuit = left(BISCUIT, 7, {
      status: "completed",
      sessionId: "run-biscuit",
      endedAt: T20,
      result: "The front page is half as long.",
    });
    const plain = left(SCOUT, 8);
    const scout = {
      ...plain,
      dawg: { ...(plain.dawg as NonNullable<SubagentInfo["dawg"]>), ahead: 1 },
    };
    show(theme, [send(biscuit, 7), send(scout, 8)], { openSubagent });

    expect(screen.getByText(/, without waiting/)).toBeTruthy();
    const head = screen.getByText(/handed work to/).closest("p") as HTMLElement;
    expect(head.textContent).toBe("Rex handed work to Biscuit and Scout, without waiting");

    // Biscuit's report came: its answer, when, and its work to open.
    const done = screen.getByRole("article", { name: /^Biscuit: Report at 14:20/ });
    expect(within(done).getByText("The front page is half as long.")).toBeTruthy();
    fireEvent.click(within(done).getByRole("button", { name: "Show Biscuit’s work" }));
    expect(openSubagent).toHaveBeenCalledWith("handoff-7");

    // Scout's is still in its inbox, behind a message: sent at, where it is, nothing to open.
    const waiting = screen.getByRole("article", { name: "Scout: In its inbox" });
    expect(within(waiting).getByText("Sent 14:02")).toBeTruthy();
    expect(
      within(waiting).getByText(
        "In Scout’s inbox, behind one message. It starts when Scout is free.",
      ),
    ).toBeTruthy();
    expect(within(waiting).queryByRole("button", { name: /work/ })).toBeNull();
  });

  it("draws the turn a report woke as a quiet line, never as the person's message", () => {
    const woke: UserMessageItem = {
      kind: "user",
      id: "user:turn-2",
      turnId: "turn-2",
      seq: 9,
      text: "Biscuit (@biscuit) ended the work you handed it.",
      images: [],
      mentions: [],
      command: null,
      dawgWake: { id: BISCUIT.id, name: "Biscuit", handle: "biscuit" },
      time: T20,
    };
    show(theme, [woke]);
    expect(screen.getByText("Biscuit’s report came at 14:20, and Rex was told.")).toBeTruthy();
    expect(screen.queryByRole("article", { name: "Your message" })).toBeNull();
  });

  it("draws what a coding session sent to a dawg, with the dawg to open", () => {
    const openDawg = vi.fn();
    const sent: SentItem = {
      kind: "sent",
      id: "sent-1",
      turnId: null,
      seq: 4,
      dawgId: SCOUT.id,
      name: "Scout",
      text: "Find out how other apps read a date like 03/04 in a CSV file, and whether they let people choose.",
    };
    show(theme, [sent], { openDawg });
    expect(
      screen.getByText(
        "You sent this to Scout: “Find out how other apps read a date like 03/04 in a CSV file, and…” It works on it alone; the report comes to its Activity.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Scout" }));
    expect(openDawg).toHaveBeenCalledWith(SCOUT.id);
  });
});

describe("a block of handoffs", () => {
  it("says it did not wait only when none of its rows waits", () => {
    const later = send(left(SCOUT, 1), 1);
    const waiting = send(left(BISCUIT, 2, { background: false }), 2);
    expect(handoffPlaces([later], new Map()).get(later.id)?.noWait).toBe(true);
    const mixed = handoffPlaces([later, waiting], new Map());
    expect(mixed.get(later.id)?.noWait).toBeUndefined();
  });
});
