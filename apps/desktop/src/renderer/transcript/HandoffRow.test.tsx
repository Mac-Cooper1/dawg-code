/**
 * Phase 6, milestone 6: a handoff in a chat, as the mockup draws it: one line over the block, a row
 * per teammate with what it was asked, what it is doing, then its answer and "Show work"; and the
 * run's first message drawn as the sender's words.
 */
import type { Dawg, SubagentColor, SubagentInfo } from "@dawg/protocol";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import type { PermissionItem, ToolCallItem, TranscriptItem } from "../state/types.ts";
import { THEMES } from "../test/render.tsx";
import { handoffPlaces } from "./handoffInfo.ts";
import { Transcript } from "./Transcript.tsx";
import {
  assistantItem,
  makeProps,
  makeView,
  permissionItem,
  permissionRequest,
  toolItem,
  userItem,
} from "./testing.ts";

const T0 = 1_763_800_000_000;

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

function handoff(to: Dawg, number: number, overrides: Partial<SubagentInfo> = {}): SubagentInfo {
  return {
    agentId: `handoff-${number}`,
    sessionId: `run-${number}`,
    agentType: "dawg",
    description: "Find every change",
    toolCallId: `call-${number}`,
    turnId: "turn-1",
    fork: false,
    background: false,
    status: "running",
    queuePosition: null,
    worktree: null,
    startedAt: T0,
    endedAt: null,
    toolUses: 2,
    activity: "Write found.md",
    result: null,
    error: null,
    dawg: {
      id: to.id,
      name: to.name,
      handle: to.handle,
      from: { id: REX.id, name: REX.name },
      asked: `${to.name}, find every change since 0.8.`,
    },
    ...overrides,
  };
}

function send(
  agent: SubagentInfo | undefined,
  number: number,
  overrides: Partial<ToolCallItem> = {},
) {
  return toolItem({
    id: `tool:call-${number}`,
    toolCallId: `call-${number}`,
    toolName: "DawgSend",
    input: { to: agent?.dawg?.handle ?? "moose", message: "Find every change." },
    state: "running",
    content: null,
    display: null,
    ...(agent === undefined ? {} : { agent }),
    ...overrides,
  });
}

function show(theme: "dark" | "light", items: TranscriptItem[], openSubagent = vi.fn()) {
  const { store } = createTestStore((base) => ({
    dawgs: {
      ...base.dawgs,
      phase: "ready",
      dawgs: { [REX.id]: REX, [SCOUT.id]: SCOUT, [BISCUIT.id]: BISCUIT },
    },
  }));
  const props = makeProps({ view: makeView({ items }), onOpenSubagent: openSubagent });
  renderWithStore(<Transcript {...props} />, { theme, store });
  return props;
}

const LONG = Array.from(
  { length: 9 },
  (_, i) => `- Change ${i + 1}: something people notice.`,
).join("\n");

describe.each(THEMES)("a handoff in a chat (%s)", (theme) => {
  it("draws one line from Rex to each teammate, at work and done", () => {
    const openSubagent = vi.fn();
    show(
      theme,
      [
        send(handoff(SCOUT, 1), 1, { steps: ["Read CHANGES.md", "Write found.md"] }),
        send(
          handoff(BISCUIT, 2, {
            status: "completed",
            endedAt: T0 + 120_000,
            activity: null,
            result: "One page, in `notes-0.9.md`.",
          }),
          2,
          { state: "success" },
        ),
      ],
      openSubagent,
    );
    // One heading over the block, naming both.
    expect(screen.getAllByText("handed work to")).toHaveLength(1);
    expect(screen.getByText("Scout and Biscuit")).toBeInTheDocument();
    const scout = screen.getByRole("article", { name: "Scout: Working" });
    expect(within(scout).getByText("Researcher")).toBeInTheDocument();
    expect(within(scout).getByText("Rex asked:")).toBeInTheDocument();
    expect(within(scout).getByText("Scout, find every change since 0.8.")).toBeInTheDocument();
    const steps = within(scout).getByRole("list", { name: "What Scout is doing" });
    expect(
      within(steps)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Read CHANGES.md", "Write found.md"]);
    const biscuit = screen.getByRole("article", { name: "Biscuit: Done in 2 min" });
    expect(within(biscuit).getByText("Done in 2 min")).toBeInTheDocument();
    expect(within(biscuit).getByText("notes-0.9.md")).toBeInTheDocument();
    // The line moves only while a teammate works.
    const rows = document.querySelectorAll("[data-handoff]");
    expect([...rows].map((row) => row.getAttribute("data-phase"))).toEqual(["working", "done"]);
    // "Show work" opens the teammate's run.
    fireEvent.click(within(biscuit).getByRole("button", { name: "Show Biscuit’s work" }));
    expect(openSubagent).toHaveBeenCalledWith("handoff-2");
  });

  it("shows a long answer's first lines until it is asked for whole", () => {
    const props = show(theme, [
      send(handoff(SCOUT, 1, { status: "completed", endedAt: T0 + 5_000, result: LONG }), 1, {
        state: "success",
      }),
    ]);
    const more = screen.getByRole("button", { name: "Show the whole answer" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(props.onSetItemOpen).toHaveBeenCalledWith("tool:call-1", true);
  });

  it("says when a teammate waits for its turn, could not finish, or was stopped", () => {
    show(theme, [
      send(handoff(SCOUT, 1, { status: "queued", activity: null, toolUses: 0 }), 1),
      assistantItem({ id: "between", text: "Meanwhile." }),
      send(
        handoff(BISCUIT, 2, {
          status: "failed",
          endedAt: T0 + 1_000,
          error: { kind: "other", message: "The model stopped.", detail: null, retryable: false },
        }),
        2,
        { state: "error" },
      ),
    ]);
    expect(
      within(screen.getByRole("article", { name: "Scout: Waiting for its turn" })).getByText(
        "Waiting for its turn",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Could not finish: The model stopped")).toBeInTheDocument();
    // Something else between two rows starts a new block, with its own line.
    expect(screen.getAllByText("handed work to")).toHaveLength(2);
  });

  it("leaves a handoff refused before anything was handed over as the call it was", () => {
    show(theme, [
      send(undefined, 1, {
        state: "error",
        content: [{ type: "text", text: "Scout is paused, so it takes no work now." }],
      }),
    ]);
    expect(screen.queryByText("handed work to")).toBeNull();
    expect(document.querySelector("[data-handoff]")).toBeNull();
  });

  it("draws a run's first message as the words of the dawg that sent it", () => {
    show(theme, [
      userItem({
        text: "Find every change since 0.8.",
        fromDawg: { id: REX.id, name: "Rex", sessionId: "chat-1" },
      }),
    ]);
    const message = screen.getByRole("article", { name: "Message from Rex" });
    expect(within(message).getByText("asked")).toBeInTheDocument();
    expect(within(message).getByText("Find every change since 0.8.")).toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "Your message" })).toBeNull();
  });

  // Second look: as on the card and in the row, what hides text is written out.
  it("writes out what hides or reorders text in the sender's words", () => {
    show(theme, [
      userItem({
        text: "Pay\u202e Rex back",
        fromDawg: { id: REX.id, name: "Rex", sessionId: "chat-1" },
      }),
    ]);
    const message = screen.getByRole("article", { name: "Message from Rex" });
    expect(message.textContent).not.toContain("\u202e");
    expect(message.textContent).toContain("\\u{202e}");
  });
});

describe("where a handoff's row stands", () => {
  const scout = send(handoff(SCOUT, 1), 1);
  const biscuit = send(handoff(BISCUIT, 2), 2);
  const none = new Map<string, PermissionItem>();

  it("makes one block of rows side by side in one turn", () => {
    const places = handoffPlaces([scout, biscuit], none);
    expect(places.get(scout.id)).toMatchObject({ first: true, last: false });
    expect(places.get(biscuit.id)).toMatchObject({ first: false, last: true });
    expect(places.get(scout.id)?.names).toEqual(["Scout", "Biscuit"]);
    expect(places.get(scout.id)?.from).toEqual({ id: REX.id, name: "Rex" });
  });

  it("leaves out a row whose card still waits, and starts again after another turn", () => {
    const card = permissionItem({
      request: permissionRequest({ requestId: "perm-9", toolName: "DawgSend" }),
    });
    const waiting = send(undefined, 3, { permissionRequestId: "perm-9" });
    const later = send(handoff(SCOUT, 4), 4, { turnId: "turn-2" });
    const places = handoffPlaces([scout, card, waiting, later], new Map([[card.requestId, card]]));
    expect(places.has(waiting.id)).toBe(false);
    expect(places.get(scout.id)).toMatchObject({ first: true, last: true });
    expect(places.get(later.id)).toMatchObject({ first: true, last: true });
  });
});
