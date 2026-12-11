import type { BackgroundTask, ScheduledTask, SchedulesState, TaskItem } from "@dawg/protocol";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestStore, renderWithStore } from "../../app/testing.tsx";
import {
  makeBackgroundTask,
  makeSummary,
  openSession,
  T0,
} from "../../state/__fixtures__/streams.ts";
import { THEMES } from "../../test/render.tsx";
import { TasksPane } from "./index.tsx";
import { TAIL_BYTES } from "./useBackgroundOutput.ts";

afterEach(() => {
  vi.useRealTimers();
});

function setup(
  theme: "dark" | "light",
  options: { tasks?: TaskItem[]; background?: BackgroundTask[] },
) {
  const slice = openSession(makeSummary("s1"), {
    tasks: options.tasks ?? [],
    background: options.background ?? [],
  });
  const test = createTestStore(() => slice);
  renderWithStore(<TasksPane sessionId="s1" />, { theme, store: test.store });
  return test;
}

const SERVER = makeBackgroundTask("bg1", { startedAt: T0 });
const SYNC = makeBackgroundTask("bg2", {
  command: "uv sync",
  description: null,
  status: "completed",
  exitCode: 0,
  startedAt: T0,
  endedAt: T0 + 3_200,
});
const TESTS = makeBackgroundTask("bg3", {
  command: "pytest -q",
  description: "Run the tests",
  status: "failed",
  exitCode: 1,
  endedAt: T0 + 48_000,
});
const STOPPED = makeBackgroundTask("bg4", {
  command: "tail -f log.txt",
  description: null,
  status: "stopped",
  signal: "SIGTERM",
  stopReason: "time_limit",
  endedAt: T0 + 600_000,
});

describe.each(THEMES)("TasksPane (%s)", (theme) => {
  it("says what shows here when there is nothing yet", () => {
    setup(theme, {});
    expect(screen.getByRole("heading", { name: "No tasks yet" })).toBeInTheDocument();
  });

  it("lists the tasks and every background command with how it went", () => {
    vi.useFakeTimers({ now: T0 + 12_000, toFake: ["Date", "setInterval", "clearInterval"] });
    setup(theme, {
      tasks: [
        { content: "Add tests", status: "completed" },
        { content: "Fix the split", status: "in_progress", activeForm: "Fixing the split" },
        { content: "Run the suite", status: "pending" },
      ],
      background: [SERVER, SYNC, TESTS, STOPPED],
    });
    expect(screen.getByRole("heading", { name: "Task list · 1 of 3 done" })).toBeInTheDocument();
    expect(screen.getByText("Fixing the split")).toBeInTheDocument();

    const list = screen.getByRole("list", { name: "Background commands" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "npm run dev",
      "uv sync",
      "pytest -q",
      "tail -f log.txt",
    ]);
    expect(rows[0]).toHaveTextContent("Start the dev server · Running for 12 s");
    expect(rows[1]).toHaveTextContent("Done · exit code 0 · ran 3.2 s");
    expect(rows[2]).toHaveTextContent("Run the tests · Failed · exit code 1 · ran 48 s");
    expect(rows[3]).toHaveTextContent("Stopped: it ran past its time limit · ran 10 min");
    // Only the running command can be stopped.
    expect(screen.getAllByRole("button", { name: /^Stop / })).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(rows[0]).toHaveTextContent("Running for 14 s");
  });

  it("shows a command's output and follows it while it runs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const test = setup(theme, { background: [SERVER] });
    test.actions.readBackgroundOutput
      .mockResolvedValueOnce({ text: "listening\n", nextOffset: 10, totalBytes: 10, done: false })
      .mockResolvedValueOnce({ text: "GET /\n", nextOffset: 16, totalBytes: 16, done: false })
      .mockResolvedValue({ text: "", nextOffset: 16, totalBytes: 16, done: true });

    const show = screen.getByRole("button", { name: "Show the output of npm run dev" });
    fireEvent.click(show);
    expect(show).toHaveAttribute("aria-expanded", "true");
    const log = screen.getByRole("log", { name: "Output of npm run dev" });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(log.textContent).toBe("listening\n");
    expect(test.actions.readBackgroundOutput).toHaveBeenLastCalledWith("s1", "bg1", 0);

    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(log.textContent).toBe("listening\nGET /\n");
    expect(test.actions.readBackgroundOutput).toHaveBeenLastCalledWith("s1", "bg1", 10);

    // Everything read and the command ended: no more reads.
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    const calls = test.actions.readBackgroundOutput.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(test.actions.readBackgroundOutput.mock.calls.length).toBe(calls);

    fireEvent.click(screen.getByRole("button", { name: "Hide the output of npm run dev" }));
    expect(screen.queryByRole("log")).not.toBeInTheDocument();
  });

  it("starts long output at its end", async () => {
    const test = setup(theme, { background: [SYNC] });
    const total = TAIL_BYTES * 3;
    test.actions.readBackgroundOutput
      .mockResolvedValueOnce({ text: "start", nextOffset: 5, totalBytes: total, done: false })
      .mockResolvedValueOnce({
        text: "the end\n",
        nextOffset: total,
        totalBytes: total,
        done: true,
      });
    fireEvent.click(screen.getByRole("button", { name: "Show the output of uv sync" }));
    const log = await screen.findByRole("log");
    await vi.waitFor(() => expect(log).toHaveTextContent("the end"));
    expect(log).not.toHaveTextContent("start");
    expect(screen.getByText("Showing the end of the output.")).toBeInTheDocument();
    expect(test.actions.readBackgroundOutput).toHaveBeenLastCalledWith(
      "s1",
      "bg2",
      total - TAIL_BYTES,
    );
  });

  it("says when the output cannot be read", async () => {
    const test = setup(theme, { background: [SYNC] });
    test.actions.readBackgroundOutput.mockResolvedValue({ error: "The engine restarted." });
    fireEvent.click(screen.getByRole("button", { name: "Show the output of uv sync" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not read the output. The engine restarted.",
    );
  });

  it("stops a running command once confirmed", async () => {
    const test = setup(theme, { background: [SERVER] });
    fireEvent.click(screen.getByRole("button", { name: "Stop npm run dev" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Stop “npm run dev”?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(test.actions.stopBackground).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Stop npm run dev" }));
    const again = await screen.findByRole("alertdialog");
    fireEvent.click(within(again).getByRole("button", { name: "Stop the command" }));
    expect(test.actions.stopBackground).toHaveBeenCalledWith("s1", "bg1");
  });
});

// --- Round 6: scheduled prompts, loops and monitors ------------------------------------------

const LOOP: ScheduledTask = {
  id: "a1b2c3d4",
  cron: "*/5 * * * *",
  humanSchedule: "every 5 minutes",
  prompt: "check the deploy",
  recurring: true,
  loop: "fixed",
  createdAt: T0,
  nextFireAt: T0 + 5 * 60_000,
  lastFiredAt: T0,
  fireCount: 2,
  expiresAt: T0 + 30 * 86_400_000,
  reason: null,
};
const WAKEUP: ScheduledTask = {
  ...LOOP,
  id: "e5f6a7b8",
  cron: null,
  humanSchedule: "in 10 minutes (self-paced)",
  prompt: "check whether CI passed",
  recurring: false,
  loop: "self-paced",
  nextFireAt: T0 + 10 * 60_000,
  fireCount: 1,
  reason: "CI is still running",
};

function setupSchedules(
  theme: "dark" | "light",
  schedules: SchedulesState,
  background: BackgroundTask[] = [],
) {
  const slice = openSession(makeSummary("s1"), { schedules, background });
  const test = createTestStore(() => slice);
  renderWithStore(<TasksPane sessionId="s1" />, { theme, store: test.store });
  return test;
}

const two = (n: number) => String(n).padStart(2, "0");
const clock = (t: number) => `${two(new Date(t).getHours())}:${two(new Date(t).getMinutes())}`;

describe.each(THEMES)("TasksPane, scheduled prompts (%s)", (theme) => {
  it("lists loops with their next run, and says they run only while dawg is open", () => {
    vi.useFakeTimers({ now: T0 + 1_000, toFake: ["Date", "setInterval", "clearInterval"] });
    setupSchedules(theme, { tasks: [LOOP, WAKEUP], active: true, inactiveReason: null });
    expect(
      screen.getByRole("heading", { name: "Scheduled prompts and loops" }),
    ).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Scheduled prompts and loops" });
    expect(list).toHaveAccessibleDescription(/only while dawg is open/);
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Loop: check the deploy",
      "Self-paced loop: check whether CI passed",
    ]);
    expect(rows[0]).toHaveTextContent(
      `every 5 minutes · next run ${clock(T0 + 5 * 60_000)} · ran 2 times · ends`,
    );
    expect(rows[1]).toHaveTextContent(
      `in 10 minutes (self-paced) · next run ${clock(T0 + 10 * 60_000)} · ran once · CI is still running`,
    );
  });

  it("cancels one once confirmed", async () => {
    const test = setupSchedules(theme, { tasks: [LOOP], active: true, inactiveReason: null });
    const cancel = screen.getByRole("button", { name: "Cancel loop a1b2c3d4: check the deploy" });
    fireEvent.click(cancel);
    const dialog = await screen.findByRole("alertdialog", { name: "Cancel “check the deploy”?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    expect(test.actions.cancelSchedule).not.toHaveBeenCalled();

    fireEvent.click(cancel);
    const again = await screen.findByRole("alertdialog");
    fireEvent.click(within(again).getByRole("button", { name: "Cancel the loop" }));
    expect(test.actions.cancelSchedule).toHaveBeenCalledWith("s1", "a1b2c3d4");
  });

  it("says why they do not fire when they are off", () => {
    setupSchedules(theme, {
      tasks: [LOOP],
      active: false,
      inactiveReason: "Scheduled prompts are turned off: CLAUDE_CODE_DISABLE_CRON is set.",
    });
    expect(screen.getByText(/CLAUDE_CODE_DISABLE_CRON is set/)).toBeInTheDocument();
  });

  it("marks a durable prompt, says it is kept for the folder, and says cancelling reaches every session", async () => {
    vi.useFakeTimers({ now: T0 + 1_000, toFake: ["Date", "setInterval", "clearInterval"] });
    const durable: ScheduledTask = {
      ...LOOP,
      id: "c9d0e1f2",
      cron: "3 9 * * 1-5",
      humanSchedule: "at 09:03 on weekdays",
      prompt: "summarise yesterday's commits",
      loop: null,
      fireCount: 0,
      durable: true,
    };
    const test = setupSchedules(theme, {
      tasks: [LOOP, durable],
      active: true,
      inactiveReason: null,
    });
    const list = screen.getByRole("list", { name: "Scheduled prompts and loops" });
    expect(list).toHaveAccessibleDescription(/kept for this folder across restarts/);
    expect(list).toHaveAccessibleDescription(
      /only while dawg is open with a session of this folder/,
    );
    // Review (round 8): the mode rule, in the list's note and on the row.
    expect(list).toHaveAccessibleDescription(
      /in the permission mode each was made in or a stricter one/,
    );
    const row = within(list).getByRole("listitem", {
      name: "Durable recurring prompt: summarise yesterday's commits",
    });
    expect(row).toHaveTextContent(`at 09:03 on weekdays · next run ${clock(LOOP.nextFireAt)}`);
    expect(row).toHaveTextContent("· runs in Ask first mode or stricter");
    fireEvent.click(
      within(row).getByRole("button", {
        name: "Cancel durable recurring prompt c9d0e1f2: summarise yesterday's commits",
      }),
    );
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("any other session of this folder");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel the scheduled prompt" }));
    expect(test.actions.cancelSchedule).toHaveBeenCalledWith("s1", "c9d0e1f2");
  });

  // Review (round 8).
  it("says which mode a durable prompt runs in, and when another folder now stands at its path", () => {
    const base: ScheduledTask = { ...LOOP, loop: null, durable: true };
    setupSchedules(theme, {
      tasks: [
        { ...base, id: "a0000001", prompt: "edits", madeInMode: "acceptEdits" },
        { ...base, id: "a0000002", prompt: "plans", madeInMode: "plan" },
        { ...base, id: "a0000003", prompt: "moved", madeInMode: "default", otherFolder: true },
      ],
      active: true,
      inactiveReason: null,
    });
    const list = screen.getByRole("list", { name: "Scheduled prompts and loops" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("runs in Accept edits mode or stricter");
    expect(rows[1]).toHaveTextContent("runs in Plan mode only");
    expect(rows[2]).toHaveTextContent(
      "made for another folder that was at this path, so it does not run: cancel it",
    );
    expect(rows[2]).not.toHaveTextContent("runs in");
  });

  it("keeps the session-only note when no task is durable", () => {
    setupSchedules(theme, { tasks: [LOOP], active: true, inactiveReason: null });
    const list = screen.getByRole("list", { name: "Scheduled prompts and loops" });
    expect(list).not.toHaveAccessibleDescription(/Durable/);
  });

  it("marks a monitor and says when it stops", () => {
    vi.useFakeTimers({ now: T0 + 1_000, toFake: ["Date", "setInterval", "clearInterval"] });
    const monitor = makeBackgroundTask("bash-7", {
      command: "tail -F build.log",
      description: "build log",
      startedAt: T0,
      monitor: { deadlineAt: T0 + 5 * 60_000 },
    });
    setupSchedules(theme, { tasks: [], active: true, inactiveReason: null }, [monitor]);
    const row = screen.getByRole("listitem", { name: "tail -F build.log" });
    expect(row).toHaveTextContent(`Monitor · stops at ${clock(T0 + 5 * 60_000)} · build log`);
    // No scheduled prompts: no section for them.
    expect(screen.queryByRole("heading", { name: "Scheduled prompts and loops" })).toBeNull();
  });
});
