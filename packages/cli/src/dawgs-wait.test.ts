/**
 * Phase 6, milestone 19: `dawg dawgs send --wait`: the report of the run it waits for, in each output
 * format, with each way a run ends and its exit code, with a dawg-code running the dawgs' work (a
 * process of its own) and without one.
 */
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DawgDesk, type DawgRecord } from "@dawg/engine";
import { httpError, type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { DawgRunInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { runInProcess, startInProcess } from "./__fixtures__/in-process.ts";
import { EXIT } from "./exit-codes.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const HOST = fileURLToPath(new URL("./__fixtures__/dawg-host.ts", import.meta.url));

/** What moves the cursor, changes a colour, reorders text or hides in it. */
const HIDDEN = /(?!\n)[\p{Cc}\p{Cf}]/u;

let h: Harness;
let desk: DawgDesk;
let rex: DawgRecord;
let host: ChildProcess | null = null;

afterEach(async () => {
  await closeHost();
  await h?.close();
});

async function start(): Promise<void> {
  h = await startHarness();
  h.env.DAWG_ENDPOINT = h.mock.baseUrl;
  desk = new DawgDesk({ dataRoot: h.dawgHome });
  const input = { name: "Rex", role: "Researcher", description: "Finds." };
  rex = (await desk.store.create(input)).record;
}

/** Starts a dawg-code that runs the dawgs' work, an ask in a run waiting a few seconds. */
async function openHost(): Promise<void> {
  const child = spawn(process.execPath, [HOST, h.mock.baseUrl, "4000"], {
    cwd: h.project,
    env: h.env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  host = child;
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("hosting")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`the host ended with ${code}`)));
  });
}

async function closeHost(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  const child = host;
  host = null;
  if (child === null || child.exitCode !== null) return;
  const gone = new Promise((resolve) => child.once("exit", resolve));
  child.kill(signal);
  await gone;
}

const lines = (stdout: string) =>
  stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
const LONG = { pacing: { firstEventDelayMs: 120_000 } };

interface Ending {
  outcome: string;
  code: number;
  replies: () => ScriptReply[];
  /** What standard output has as text, and the result in JSON. */
  answer: string;
  subtype: string;
  stopReason: string;
  isError: boolean;
  before?: () => Promise<unknown>;
  /** What ends it, once it works. */
  during?: (signal: (s: "SIGINT") => void) => Promise<void>;
}

const ENDINGS: Ending[] = [
  {
    outcome: "finished",
    code: EXIT.ok,
    replies: () => [text("Two packages have updates.")],
    answer: "Two packages have updates.",
    subtype: "success",
    stopReason: "completed",
    isError: false,
  },
  {
    outcome: "needs-you",
    code: EXIT.needsYou,
    replies: () => [
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x" }),
      text("I could not write it."),
    ],
    answer: "I could not write it.",
    subtype: "success",
    stopReason: "completed",
    isError: false,
  },
  {
    outcome: "failed",
    code: EXIT.error,
    replies: () => [httpError(400, "The model said no.")],
    answer: "",
    subtype: "error_during_execution",
    stopReason: "error",
    isError: true,
  },
  {
    outcome: "limit",
    code: EXIT.turnLimit,
    // It is over its limit after one request, before a second.
    replies: () => [toolCall("Glob", { pattern: "*" })],
    before: () => desk.store.update(rex.id, { budgets: { tokensPerRun: 1 } }),
    answer: "",
    subtype: "error_during_execution",
    stopReason: "interrupted",
    isError: true,
  },
  {
    outcome: "stopped",
    code: EXIT.interrupted,
    replies: () => [text("Never said.", LONG)],
    during: async (signal) => {
      // The host's run ends as quitting the app ends it; one here, with Ctrl-C.
      if (host !== null) await closeHost();
      else signal("SIGINT");
    },
    answer: "",
    subtype: "error_during_execution",
    stopReason: "interrupted",
    isError: true,
  },
];

describe.each([
  { where: "while a dawg-code runs the dawgs' work", hosted: true },
  { where: "with no dawg-code to run it", hosted: false },
])("$where", ({ hosted }) => {
  it.each(ENDINGS)(
    "prints a run that ended $outcome in each format, exit $code",
    async (ending) => {
      await start();
      await ending.before?.();
      for (const format of ["text", "json", "stream-json"] as const) {
        if (hosted && host === null) await openHost();
        h.mock.addReplies(...ending.replies());
        const requests = h.mock.chatRequests.length;
        const run = startInProcess(h, [
          ...["dawgs", "send", "@rex", "Check the dependencies."],
          ...["--wait", "--output-format", format],
        ]);
        if (ending.during !== undefined) {
          await vi.waitFor(() => expect(h.mock.chatRequests.length).toBe(requests + 1), 30_000);
          await ending.during(run.signal);
        }
        const code = await run.done;
        const shown = `${format}\n${run.stdout()}\n${run.stderr()}`;
        expect(code, shown).toBe(ending.code);
        const [last] = await desk.runs(rex.id);
        expect(last?.report?.outcome, shown).toBe(ending.outcome);
        // Run here or by the other, and said so.
        expect(run.stderr()).toContain(
          hosted ? "dawg-code runs it (process" : "Rex works on it here. Ctrl-C stops it.",
        );
        if (hosted && ending.outcome === "needs-you") {
          // While it waited, where to answer it. A run here waits for nobody.
          expect(run.stderr()).toContain("Rex needs you: allow something. Answer it in dawg-code");
        } else expect(run.stderr()).not.toContain("Answer it in dawg-code");
        const about = { outcome: ending.outcome, run: { runId: last?.runId } };
        if (format === "text") {
          expect(run.stdout()).toBe(ending.answer === "" ? "" : `${ending.answer}\n`);
          expect(run.stderr()).toContain("Outcome: ");
          if (last?.report?.why != null) expect(run.stderr()).toContain(last.report.why);
          for (const line of last?.report?.unanswered ?? []) expect(run.stderr()).toContain(line);
        } else if (format === "json") {
          expect(lines(run.stdout())).toHaveLength(1);
          expect(JSON.parse(run.stdout())).toMatchObject({
            type: "result",
            subtype: ending.subtype,
            result: ending.answer,
            stopReason: ending.stopReason,
            isError: ending.isError,
            sessionId: last?.sessionId,
            ...about,
          });
        } else {
          const events = lines(run.stdout());
          const result = events.at(-1);
          expect(result).toMatchObject({
            type: "result",
            subtype: ending.subtype,
            session_id: last?.sessionId,
            is_error: ending.isError,
            ...about,
          });
          if (ending.isError) expect(result?.errors).toEqual([last?.report?.why]);
          else expect(result?.result).toBe(ending.answer);
          // Every other line is a protocol event, the run's own session's among them.
          const names = events.slice(0, -1).map(({ event }) => event);
          expect(names).toEqual(expect.arrayContaining(["turn.started", "dawg.run.updated"]));
          expect(names.every((name) => typeof name === "string")).toBe(true);
          const states = events.flatMap((line) =>
            line.event === "dawg.run.updated"
              ? [(line.payload as { run: DawgRunInfo }).run.status]
              : [],
          );
          expect(states.at(-1)).toBe("ended");
        }
        // Nothing is left to run, whoever ran it, and the model was asked once for it.
        expect(await desk.inbox.waiting(rex.id)).toEqual([]);
      }
    },
  );
});

describe("Ctrl-C while waiting", () => {
  it("leaves the run of another dawg-code going", async () => {
    await start();
    await openHost();
    h.mock.addReplies(text("Done all the same.", { pacing: { firstEventDelayMs: 1500 } }));
    const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
    run.signal("SIGINT");
    expect(await run.done).toBe(EXIT.interrupted);
    expect(run.stdout()).toBe("");
    expect(run.stderr()).toContain("Stopped waiting. The run goes on");
    await vi.waitFor(
      async () =>
        expect((await desk.runs(rex.id))[0]?.report).toMatchObject({
          outcome: "finished",
          answer: "Done all the same.",
        }),
      30_000,
    );
  });

  it("stops a run here, in a process of its own, which then ends", async () => {
    await start();
    h.mock.addReplies(text("Never said.", LONG));
    const child = h.spawn(["dawgs", "send", "rex", "Work.", "--wait", "--json"]);
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 60_000);
    child.process.kill("SIGINT");
    const ended = await child.exited;
    expect(ended, ended.stderr).toMatchObject({ code: EXIT.interrupted, signal: null });
    expect(JSON.parse(ended.stdout)).toMatchObject({ outcome: "stopped", isError: true });
    // Nothing of it holds the inbox any more: the next message runs, and that process ends too.
    h.mock.addReplies(text("Done."));
    const next = await h.run(["dawgs", "send", "rex", "Work again.", "--wait"]);
    expect(next).toMatchObject({ code: EXIT.ok, stdout: "Done.\n" });
  });

  it("stops a run here for SIGTERM too, with its own exit code", async () => {
    await start();
    h.mock.addReplies(text("Never said.", LONG));
    const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
    run.signal("SIGTERM");
    expect(await run.done).toBe(EXIT.terminated);
    expect((await desk.runs(rex.id))[0]?.report?.outcome).toBe("stopped");
  });
});

describe("a message that cannot run now", () => {
  it("is not left at all, and says why", async () => {
    await start();
    await desk.store.update(rex.id, { paused: true });
    const send = () => runInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
    const paused = await send();
    expect(paused).toMatchObject({ code: EXIT.error, stdout: "" });
    expect(paused.stderr).toContain("Nothing was sent. Rex is paused");
    await desk.store.update(rex.id, { paused: false });
    await desk.store.setSettings({ pauseAll: true });
    expect((await send()).stderr).toContain("Nothing was sent. All dawgs are paused");
    await desk.store.setSettings({ pauseAll: false });
    // No model to run it with: bad usage, as `dawg -p` says it.
    h.env.DAWG_ENDPOINT = "";
    expect((await send()).code).toBe(EXIT.usage);
    expect(await desk.runs(rex.id)).toEqual([]);
    // Nor with a format that is none, or the format with nothing to wait for.
    for (const more of [
      ["--wait", "--output-format", "xml"],
      ["--output-format", "json"],
    ]) {
      const out = await runInProcess(h, ["dawgs", "send", "rex", "Work.", ...more]);
      expect(out.code, out.stderr).toBe(EXIT.usage);
    }
    expect(await desk.runs(rex.id)).toEqual([]);
  });
});

it("runs the message here when the dawg-code that would have run it closes first", async () => {
  await start();
  await openHost();
  // Its one place on the model is taken by another dawg's work, so this message waits.
  const scout = await desk.store.create({ name: "Scout", role: "R", description: "Finds." });
  h.mock.addReplies(text("Never said.", LONG));
  await desk.inbox.leave(scout.record.id, "Work for long.", { cause: "send", from: null });
  await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
  const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
  await vi.waitFor(async () => expect(await desk.inbox.waiting(rex.id)).toHaveLength(1), 30_000);
  h.mock.addReplies(text("Done here."));
  await closeHost("SIGKILL");
  expect(await run.done, run.stderr()).toBe(EXIT.ok);
  expect(run.stdout()).toBe("Done here.\n");
  expect(run.stderr()).toContain("The dawg-code that ran it has closed.");
});

it("prints what a model wrote as text: no escape code, direction or hidden character", async () => {
  await start();
  const nasty = "\u001b[31mred\u001b[0m \u202Eevil\u202C zero\u200Bwidth \u0007bell";
  for (const format of ["text", "json", "stream-json"]) {
    h.mock.addReplies(text(nasty));
    const out = await runInProcess(h, [
      ...["dawgs", "send", "rex", "Say it.", "--wait", "--output-format", format],
    ]);
    expect(out.code, out.stderr).toBe(EXIT.ok);
    expect(out.stdout + out.stderr).not.toMatch(HIDDEN);
    if (format === "text") expect(out.stdout).toContain("\\u{1b}[31mred");
    else {
      const last = out.stdout.trimEnd().split("\n").at(-1) ?? "";
      expect((JSON.parse(last) as { result: string }).result).toBe(nasty);
    }
  }
});
