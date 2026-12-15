/** Phase 6, milestone 6: work a dawg handed to teammates, in the Tasks pane of its chat. */
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createTestStore, renderWithStore } from "../../app/testing.tsx";
import {
  applyLive,
  createStream,
  makeSubagent,
  makeSummary,
  openSession,
  T0,
} from "../../state/__fixtures__/streams.ts";
import { THEMES } from "../../test/render.tsx";
import { TasksPane } from "./index.tsx";

const from = { id: "d-rex00001", name: "Rex" };
const SCOUT = makeSubagent("handoff-1", {
  agentType: "dawg",
  description: "Find every change since 0.8",
  activity: "Read CHANGES.md",
  dawg: { id: "d-scout001", name: "Scout", handle: "scout", from, asked: "Find every change." },
});
const BISCUIT = makeSubagent("handoff-2", {
  agentType: "dawg",
  description: "Write the notes",
  status: "completed",
  endedAt: T0 + 60_000,
  result: "One page.",
  dawg: { id: "d-biscuit1", name: "Biscuit", handle: "biscuit", from, asked: "Write the notes." },
});

function setup(theme: "dark" | "light") {
  const stream = createStream("s1");
  for (const agent of [SCOUT, BISCUIT]) stream.emit("subagent.updated", { agent });
  const slice = applyLive(openSession(makeSummary("s1")), stream.events);
  const test = createTestStore(() => slice);
  renderWithStore(<TasksPane sessionId="s1" />, { theme, store: test.store });
  return test;
}

describe.each(THEMES)("TasksPane, handoffs (%s)", (theme) => {
  it("lists what was handed to teammates, opens a run and stops one at work", () => {
    const { actions } = setup(theme);
    const list = screen.getByRole("list", { name: "Handed to teammates" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Scout: Working · Read CHANGES.md",
      "Biscuit: Done in 1 min",
    ]);
    // A handoff is no background agent.
    expect(screen.queryByRole("list", { name: "Background agents" })).toBeNull();
    fireEvent.click(
      within(rows[1] as HTMLElement).getByRole("button", { name: "Show Biscuit’s work" }),
    );
    expect(actions.openSubagent).toHaveBeenCalledWith("s1", "handoff-2");
    // Only the one at work can be stopped, after a question.
    expect(within(rows[1] as HTMLElement).queryByRole("button", { name: /^Stop/ })).toBeNull();
    fireEvent.click(
      within(rows[0] as HTMLElement).getByRole("button", { name: "Stop Scout’s work?" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop it" }));
    expect(actions.stopSubagent).toHaveBeenCalledWith("s1", "handoff-1");
  });
});
