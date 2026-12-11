/**
 * Round 7: the Tasks pane's workflow runs: phases, agents, Stop and opening an agent.
 * Round 8: Pause and Resume, an agent's Restart and attempts, the warning, and saving the script.
 */
import type { WorkflowRun } from "@dawg/protocol";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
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

describe.each(THEMES)("TasksPane, a run's text as written (round 8 review) (%s)", (theme) => {
  it("writes out what could hide or reorder a run's name, messages, result, error, warning and agents", async () => {
    const user = userEvent.setup();
    const tags = (text: string) =>
      [...text].map((c) => String.fromCodePoint(0xe0000 + (c.codePointAt(0) ?? 0))).join("");
    setup(theme, [
      makeWorkflowRun("wf-1a2b3c4d", {
        name: `tidy${tags("+push")}`,
        description: "Tidy \u202eniam ot hsup\u202c imports.",
        status: "failed",
        endedAt: 1,
        logs: ["done\u2028and pushed"],
        result: "ok\u200b",
        error: "stopped\u2029here",
        warning: "Large\u3164.",
        phases: [
          makePhase("Tidy\ufe0f", [
            makeWorkflowAgent(0, { label: "one\u00ad", state: "failed", error: "no\u061c" }),
          ]),
        ],
      }),
    ]);
    const row = screen.getByRole("listitem", {
      name: "Workflow tidy\\u{e002b}\\u{e0070}\\u{e0075}\\u{e0073}\\u{e0068}",
    });
    expect(row).toHaveTextContent("Tidy \\u{202e}niam ot hsup\\u{202c} imports.");
    expect(row).toHaveTextContent("done\\u{2028}and pushed");
    expect(row).toHaveTextContent("stopped\\u{2029}here");
    expect(row).toHaveTextContent("Large\\u{3164}.");
    expect(row).toHaveTextContent("Tidy\\u{fe0f}");
    expect(row).toHaveTextContent("one\\u{ad}");
    expect(row).toHaveTextContent("no\\u{61c}");
    const hidden = /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
    expect(hidden.test(row.textContent ?? "")).toBe(false);
    // The save dialog names the run as the row does.
    await user.click(screen.getByRole("button", { name: /^Save the workflow tidy/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading")).toHaveTextContent(
      "Save the workflow “tidy\\u{e002b}\\u{e0070}\\u{e0075}\\u{e0073}\\u{e0068}”",
    );
    expect(hidden.test(dialog.textContent ?? "")).toBe(false);
  });
});

describe.each(THEMES)("TasksPane, workflow controls (%s)", (theme) => {
  it("pauses a running run, and resumes a paused one", () => {
    const test = setup(theme, [
      makeWorkflowRun(),
      makeWorkflowRun("wf-paused", { name: "migrate", paused: true }),
    ]);
    const running = screen.getByRole("listitem", { name: "Workflow audit-routes" });
    expect(running).toHaveTextContent("Running · 3 agents");
    fireEvent.click(
      within(running).getByRole("button", { name: "Pause the workflow audit-routes" }),
    );
    expect(test.actions.pauseWorkflow).toHaveBeenCalledWith("s1", "wf-1a2b3c4d");

    const paused = screen.getByRole("listitem", { name: "Workflow migrate" });
    expect(paused).toHaveTextContent("Paused · 3 agents");
    expect(within(paused).queryByRole("button", { name: /^Pause/ })).toBeNull();
    fireEvent.click(within(paused).getByRole("button", { name: "Resume the workflow migrate" }));
    expect(test.actions.resumeWorkflow).toHaveBeenCalledWith("s1", "wf-paused");
    // Stop still works on a paused run.
    expect(within(paused).getByRole("button", { name: "Stop the workflow migrate" })).toBeVisible();
  });

  it("restarts a running agent, and says which attempt an agent is on and why", () => {
    const run = makeWorkflowRun("wf-1a2b3c4d", {
      phases: [
        makePhase("Audit", [
          makeWorkflowAgent(1, { label: "Stalled once", attempt: 2, retryReason: "stalled" }),
          makeWorkflowAgent(2, {
            label: "Lost its reply",
            attempt: 3,
            retryReason: "lost_reply",
            activity: "Read src/app.ts",
          }),
          makeWorkflowAgent(3, { label: "Restarted", attempt: 2, retryReason: "restarted" }),
          makeWorkflowAgent(4, { label: "Finished", state: "completed", result: "ok" }),
        ]),
      ],
    });
    const test = setup(theme, [run]);
    const agents = screen.getByRole("list", { name: "Agents in Audit" });
    const items = within(agents).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Running · attempt 2, restarted after it stalled");
    expect(items[1]).toHaveTextContent(
      "Running · attempt 3, restarted after its reply broke off · Read src/app.ts",
    );
    expect(items[2]).toHaveTextContent("Running · attempt 2, restarted by you");
    expect(items[3]).toHaveTextContent("Done · ok");
    // Only an agent at work can be restarted.
    expect(within(items[3] as HTMLElement).queryByRole("button", { name: /Restart/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restart Lost its reply" }));
    expect(test.actions.restartWorkflowAgent).toHaveBeenCalledWith("s1", "wf-1a2b3c4d", 2);
  });

  it("offers neither Pause nor Restart once a run has ended, but still Save", () => {
    setup(theme, [makeWorkflowRun("wf-done", { status: "completed", endedAt: 1, result: "ok" })]);
    const row = screen.getByRole("listitem", { name: "Workflow audit-routes" });
    expect(within(row).queryByRole("button", { name: /^(Pause|Resume|Restart|Stop)/ })).toBeNull();
    expect(
      within(row).getByRole("button", { name: "Save the workflow audit-routes…" }),
    ).toBeVisible();
  });

  it("offers no Save for a run whose script was not kept", () => {
    setup(theme, [makeWorkflowRun("wf-1a2b3c4d", { scriptPath: "" })]);
    expect(screen.queryByRole("button", { name: /^Save/ })).toBeNull();
  });

  it("shows the large-workflow warning and the tokens used", () => {
    setup(theme, [
      makeWorkflowRun("wf-1a2b3c4d", {
        warning: "This workflow has started 30 agents, more than the 25 the guideline suggests.",
        tokens: 48_210,
      }),
    ]);
    const row = screen.getByRole("listitem", { name: "Workflow audit-routes" });
    expect(row).toHaveTextContent("Running · 3 agents · 48k tokens");
    expect(within(row).getByRole("note")).toHaveTextContent(
      "This workflow has started 30 agents, more than the 25 the guideline suggests.",
    );
  });

  it("saves the script under a name and a place the person picks, from the keyboard", async () => {
    const user = userEvent.setup();
    const test = setup(theme, [makeWorkflowRun()]);
    await user.click(screen.getByRole("button", { name: "Save the workflow audit-routes…" }));
    const dialog = await screen.findByRole("dialog", { name: "Save the workflow “audit-routes”" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    expect(name).toHaveValue("audit-routes");
    await waitFor(() => expect(name).toHaveFocus());
    expect(dialog).toHaveTextContent("Runs as /audit-routes");
    expect(within(dialog).getByRole("radio", { name: /This project/ })).toBeChecked();

    // A name that cannot be typed as a command is refused here.
    await user.clear(name);
    await user.type(name, "9 lives{Enter}");
    expect(within(dialog).getByText(/Start with a letter/)).toBeVisible();
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(test.actions.saveWorkflow).not.toHaveBeenCalled();

    await user.clear(name);
    await user.type(name, "Audit");
    await user.click(within(dialog).getByRole("radio", { name: /All your projects/ }));
    await user.click(name);
    await user.keyboard("{Enter}");
    expect(test.actions.saveWorkflow).toHaveBeenCalledWith("s1", "wf-1a2b3c4d", {
      name: "Audit",
      location: "user",
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Focus goes back to Save.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save the workflow audit-routes…" })).toHaveFocus(),
    );
  });

  it("asks before replacing a saved workflow, with Back as the safe answer", async () => {
    const user = userEvent.setup();
    const test = setup(theme, [makeWorkflowRun()]);
    const path = "/Users/you/code/tally/.dawg/workflows/audit-routes.js";
    vi.mocked(test.actions.saveWorkflow).mockResolvedValueOnce({
      saved: false,
      path,
      name: "audit-routes",
      exists: true,
      reason: "A saved workflow called audit-routes is already there.",
    });
    await user.click(screen.getByRole("button", { name: "Save the workflow audit-routes…" }));
    await user.keyboard("{Enter}");
    const ask = await screen.findByRole("dialog", {
      name: "Replace the saved workflow “audit-routes”?",
    });
    expect(ask).toHaveTextContent(".dawg/workflows/audit-routes.js");
    const back = within(ask).getByRole("button", { name: "Back" });
    await waitFor(() => expect(back).toHaveFocus());
    // Back returns to the name, and nothing was replaced.
    await user.keyboard("{Enter}");
    const form = await screen.findByRole("dialog", { name: "Save the workflow “audit-routes”" });
    await waitFor(() => expect(within(form).getByRole("textbox", { name: "Name" })).toHaveFocus());
    expect(test.actions.saveWorkflow).toHaveBeenCalledTimes(1);

    vi.mocked(test.actions.saveWorkflow).mockResolvedValueOnce({
      saved: false,
      path,
      name: "audit-routes",
      exists: true,
      reason: null,
    });
    await user.keyboard("{Enter}");
    const again = await screen.findByRole("dialog", {
      name: "Replace the saved workflow “audit-routes”?",
    });
    await user.click(within(again).getByRole("button", { name: "Replace" }));
    expect(test.actions.saveWorkflow).toHaveBeenLastCalledWith("s1", "wf-1a2b3c4d", {
      name: "audit-routes",
      location: "project",
      overwrite: true,
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows why a save was refused, and keeps the dialog open", async () => {
    const user = userEvent.setup();
    const test = setup(theme, [makeWorkflowRun()]);
    vi.mocked(test.actions.saveWorkflow).mockResolvedValueOnce({
      saved: false,
      path: null,
      name: "audit-routes",
      exists: false,
      reason: "The project's .dawg folder is a link, so dawg does not write there.",
    });
    await user.click(screen.getByRole("button", { name: "Save the workflow audit-routes…" }));
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Save the workflow “audit-routes”" });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The project's .dawg folder is a link, so dawg does not write there.",
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
