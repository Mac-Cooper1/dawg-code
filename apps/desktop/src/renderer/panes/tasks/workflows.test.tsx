/** Round 7: the Tasks pane's workflow runs: phases, agents, Stop and opening an agent. */
import type { WorkflowRun } from "@dawg/protocol";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createTestStore, renderWithStore } from "../../app/testing.tsx";
import {
  applyLive,
  makeEvent,
  makeSubagent,
  makeSummary,
  openSession,
} from "../../state/__fixtures__/streams.ts";
import {
  makePhase,
  makeWorkflowAgent,
  makeWorkflowRun,
} from "../../state/__fixtures__/workflows.ts";
import { THEMES } from "../../test/render.tsx";
import { TasksPane } from "./index.tsx";

function setup(theme: "dark" | "light", workflows: WorkflowRun[]) {
  let slice = openSession(makeSummary("s1"), { workflows });
  // One of the run's agents, and one background agent of the session's own.
  slice = applyLive(slice, [
    makeEvent("subagent.updated", {
      sessionId: "s1",
      seq: 2,
      time: 0,
      agent: makeSubagent("agent-3", { background: true, workflowRunId: "wf-1a2b3c4d" }),
    }),
    makeEvent("subagent.updated", {
      sessionId: "s1",
      seq: 3,
      time: 0,
      agent: makeSubagent("agent-9", { background: true, description: "Check the docs" }),
    }),
  ]);
  const test = createTestStore(() => slice);
  renderWithStore(<TasksPane sessionId="s1" />, { theme, store: test.store });
  return test;
}

describe.each(THEMES)("TasksPane, workflows (%s)", (theme) => {
  it("shows a run with its phases, their counts and their agents", () => {
    setup(theme, [makeWorkflowRun()]);
    expect(screen.getByRole("heading", { name: "Workflows" })).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Workflows" });
    const row = within(list).getByRole("listitem", { name: "Workflow audit-routes" });
    expect(row).toHaveTextContent(
      "audit-routes · Audit every route handler for missing auth checks",
    );
    expect(row).toHaveTextContent("Running · 3 agents");
    expect(within(row).getByRole("list", { name: "Messages from audit-routes" })).toHaveTextContent(
      "Found 2 route files.",
    );

    const find = within(row).getByRole("button", { name: /^Find/ });
    expect(find).toHaveTextContent("Find1 done");
    expect(find).toHaveAttribute("aria-expanded", "true");
    const audit = within(row).getByRole("button", { name: /^Audit/ });
    expect(audit).toHaveTextContent("Audit1 running · 1 failed");

    const agents = within(row).getByRole("list", { name: "Agents in Audit" });
    const items = within(agents).getAllByRole("listitem");
    expect(items.map((item) => item.getAttribute("aria-label"))).toEqual([
      "src/routes/users.ts",
      "src/routes/admin.ts",
    ]);
    expect(items[0]).toHaveTextContent("Failed · The model's server stopped answering.");
    expect(items[1]).toHaveTextContent("Running · Read src/routes/admin.ts");
    expect(within(row).getByRole("list", { name: "Agents in Find" })).toHaveTextContent(
      "Done · src/routes/users.ts, src/routes/admin.ts",
    );

    // Folding a phase hides its agents.
    fireEvent.click(find);
    expect(find).toHaveAttribute("aria-expanded", "false");
    expect(within(row).queryByRole("list", { name: "Agents in Find" })).toBeNull();

    // The run's agents are not listed again among the background agents.
    const background = screen.getByRole("list", { name: "Background agents" });
    expect(within(background).getAllByRole("listitem")).toHaveLength(1);
    expect(background).toHaveTextContent("Check the docs");
  });

  it("words every state: waiting to start, waiting for the model, from the last run, stopped", () => {
    const run = makeWorkflowRun("wf-2", {
      phases: [
        makePhase(null, [
          makeWorkflowAgent(0, {
            label: "Earlier",
            state: "completed",
            replayed: true,
            agentId: null,
            sessionId: null,
            result: "42",
          }),
        ]),
        makePhase(
          "Fan out",
          [
            makeWorkflowAgent(1, { label: "Queued", state: "queued", queuePosition: 2 }),
            makeWorkflowAgent(2, { label: "Pending", state: "pending", agentId: null }),
            makeWorkflowAgent(3, { label: "Stopped", state: "stopped" }),
          ],
          { hidden: 4 },
        ),
        makePhase("Report", [], { declared: true }),
      ],
    });
    setup(theme, [run]);
    const row = screen.getByRole("listitem", { name: "Workflow audit-routes" });
    const first = within(row).getByRole("list", { name: "Agents in Agents" });
    expect(first).toHaveTextContent("Done · from the last run · 42");
    // A replayed agent has no transcript to open.
    expect(within(first).queryByRole("button", { name: /Open/ })).toBeNull();

    const fan = within(row).getByRole("list", { name: "Agents in Fan out" });
    const items = within(fan).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Waiting for the model (2nd in line)");
    expect(items[1]).toHaveTextContent("Waiting to start");
    expect(items[2]).toHaveTextContent("Stopped");
    expect(row).toHaveTextContent("4 more finished agents are not shown.");

    // A listed phase no agent has reached yet shows, with nothing to unfold.
    const report = within(row).getByRole("button", { name: /^Report/ });
    expect(report).toHaveTextContent("ReportNot started");
    expect(report).toBeDisabled();
  });

  it("stops a running run once confirmed", async () => {
    const test = setup(theme, [makeWorkflowRun()]);
    const stop = screen.getByRole("button", { name: "Stop the workflow audit-routes" });
    fireEvent.click(stop);
    const dialog = await screen.findByRole("alertdialog", {
      name: "Stop the workflow “audit-routes”?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(test.actions.cancelWorkflow).not.toHaveBeenCalled();

    fireEvent.click(stop);
    const again = await screen.findByRole("alertdialog");
    fireEvent.click(within(again).getByRole("button", { name: "Stop the workflow" }));
    expect(test.actions.cancelWorkflow).toHaveBeenCalledWith("s1", "wf-1a2b3c4d");
  });

  it("opens an agent's transcript", () => {
    const test = setup(theme, [makeWorkflowRun()]);
    fireEvent.click(
      screen.getByRole("button", { name: "Open the transcript of src/routes/admin.ts" }),
    );
    expect(test.actions.openSubagent).toHaveBeenCalledWith("s1", "agent-3");
  });

  it("shows a finished run's result and a failed one's error, without Stop", () => {
    setup(theme, [
      makeWorkflowRun("wf-done", {
        name: "summarise",
        status: "completed",
        result: "Two handlers lack auth checks.",
        endedAt: 1,
      }),
      makeWorkflowRun("wf-failed", {
        name: "migrate",
        status: "failed",
        error: "The script used more memory than its limit (64 MB).",
        endedAt: 1,
        notes: ["stallMs is accepted but not used: dawg does not restart stalled agents."],
      }),
    ]);
    const done = screen.getByRole("listitem", { name: "Workflow summarise" });
    expect(done).toHaveTextContent("Done · 3 agents");
    expect(done).toHaveTextContent("Result: Two handlers lack auth checks.");
    expect(within(done).queryByRole("button", { name: /Stop/ })).toBeNull();
    const failed = screen.getByRole("listitem", { name: "Workflow migrate" });
    expect(failed).toHaveTextContent("Failed · 3 agents");
    expect(failed).toHaveTextContent("The script used more memory than its limit (64 MB).");
    expect(within(failed).getByRole("list", { name: "Notes on migrate" })).toHaveTextContent(
      "stallMs is accepted but not used",
    );
  });
});
