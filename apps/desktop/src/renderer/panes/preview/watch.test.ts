import type { BackgroundTask } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreviewCandidate, PreviewTaskEnded } from "../../../shared/preview.ts";
import { createTestStore } from "../../app/testing.tsx";
import { makeSummary, openSession } from "../../state/__fixtures__/streams.ts";
import { startBackgroundWatch } from "./watch.ts";

function task(patch: Partial<BackgroundTask>): BackgroundTask {
  return {
    taskId: "t1",
    command: "npm run dev",
    description: null,
    cwd: "/Users/you/code/tally",
    status: "running",
    exitCode: null,
    signal: null,
    stopReason: null,
    startedAt: 0,
    endedAt: null,
    outputBytes: 0,
    ...patch,
  } as BackgroundTask;
}

let stop: (() => void) | null = null;
afterEach(() => {
  stop?.();
  stop = null;
});

function setup(outputs: Record<string, string[]>) {
  const test = createTestStore(() => openSession(makeSummary("s1")));
  const setTasks = (tasks: BackgroundTask[]) => {
    const sessions = test.store.getState().sessions;
    const session = sessions.s1;
    if (!session) throw new Error("no session");
    test.store.setState({ sessions: { ...sessions, s1: { ...session, background: tasks } } });
  };
  // Each read answers the task's next chunk.
  const reads: [string, number][] = [];
  const read = vi.fn(async (_sessionId: string, taskId: string, offset: number) => {
    reads.push([taskId, offset]);
    const chunks = outputs[taskId] ?? [];
    let at = 0;
    for (const chunk of chunks) {
      if (offset <= at) {
        return {
          text: chunk,
          nextOffset: at + chunk.length,
          totalBytes: at + chunk.length,
          done: false,
        };
      }
      at += chunk.length;
    }
    return { text: "", nextOffset: offset, totalBytes: offset, done: false };
  });
  const reported: PreviewCandidate[] = [];
  const ended: PreviewTaskEnded[] = [];
  const preview = {
    report: (candidate: PreviewCandidate) => reported.push(candidate),
    taskEnded: (input: PreviewTaskEnded) => ended.push(input),
  };
  return { store: test.store, setTasks, read, reads, reported, ended, preview };
}

describe("startBackgroundWatch", () => {
  it("reports a loopback address a running command prints, once", async () => {
    const harness = setup({
      t1: ["> vite\n", "  Local: http://localhost:5173/\n  Network: http://10.0.0.2:5173/\n"],
    });
    harness.setTasks([task({})]);
    stop = startBackgroundWatch({
      store: harness.store,
      read: harness.read,
      preview: harness.preview,
      pollMs: 5,
    });
    await vi.waitFor(() => expect(harness.reported).toHaveLength(1));
    expect(harness.reported[0]).toEqual({
      sessionId: "s1",
      taskId: "t1",
      label: "npm run dev",
      url: "http://localhost:5173/",
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(harness.reported).toHaveLength(1);
  });

  it("stops reading after the limit, and says when a command ends", async () => {
    const big = `${"x".repeat(100)}\n`;
    const harness = setup({ t1: [big, big, "http://localhost:3000/\n"] });
    harness.setTasks([task({})]);
    stop = startBackgroundWatch({
      store: harness.store,
      read: harness.read,
      preview: harness.preview,
      pollMs: 5,
      maxBytes: 150,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    // The address came after the limit: not read.
    expect(harness.reported).toEqual([]);
    expect(Math.max(...harness.reads.map(([, offset]) => offset))).toBe(101);

    harness.setTasks([task({ status: "completed", exitCode: 0 })]);
    await vi.waitFor(() => expect(harness.ended).toEqual([{ sessionId: "s1", taskId: "t1" }]));
  });

  it("never reads a command that has already ended", async () => {
    const harness = setup({ t1: ["http://localhost:5173/\n"] });
    harness.setTasks([task({ status: "failed", exitCode: 1 })]);
    stop = startBackgroundWatch({
      store: harness.store,
      read: harness.read,
      preview: harness.preview,
      pollMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(harness.read).not.toHaveBeenCalled();
    expect(harness.reported).toEqual([]);
  });
});
