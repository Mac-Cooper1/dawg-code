/**
 * Phase 6, milestone 19: `dawg dawgs send --wait`: the report of the run it waits for, in each output
 * format, with each way a run ends and its exit code, with a dawg-code running the dawgs' work (a
 * process of its own) and without one.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DawgDesk, type DawgRecord } from "@dawg/engine";
import { hold, httpError, type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { DawgRunInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { runInProcess, startInProcess } from "./__fixtures__/in-process.ts";
import { parseArgs } from "./args.ts";
import { type Here, sendAndWait, type WaitInput } from "./dawgs-wait.ts";
import { EXIT } from "./exit-codes.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const HOST = fileURLToPath(new URL("./__fixtures__/dawg-host.ts", import.meta.url));

/** The app's "Pause on battery", as its settings file has it. */
const pauseOnBattery = (on: boolean) =>
  writeFile(path.join(h.dawgHome, "settings.json"), `{"desktop":{"pauseOnBattery":${on}}}`);

/** Waits with what a test gives it in place of the real thing, in this process. */
function startWait(more: Pick<WaitInput, "start" | "options" | "onBattery" | "hostGoneMs">) {
  return startInProcess(h, [], "", (io) =>
    sendAndWait({ desk, record: rex, message: "Work.", format: "text", ...more }, io),
  );
}

function parsedOptions() {
  const parsed = parseArgs([]);
  if (parsed.kind !== "options") throw new Error("no options");
  return parsed.options;
}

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
  // "Pause on battery" off, so no test reads the Mac's own power.
  await mkdir(h.dawgHome, { recursive: true });
  await pauseOnBattery(false);
  const input = { name: "Rex", role: "Researcher", description: "Finds." };
  rex = (await desk.store.create(input)).record;
}

/** Starts a dawg-code that runs the dawgs' work, an ask in a run waiting a few seconds. */
async function openHost(...more: string[]): Promise<void> {
  const child = spawn(process.execPath, [HOST, h.mock.baseUrl, "4000", ...more], {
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
    const { pacing, release: answer } = hold();
    h.mock.addReplies(text("Done all the same.", { pacing }));
    const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
    run.signal("SIGINT");
    expect(await run.done).toBe(EXIT.interrupted);
    expect(run.stdout()).toBe("");
    expect(run.stderr()).toContain("Stopped waiting. The run goes on");
    answer();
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
    // In JSON there is one value all the same.
    const asJson = await runInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait", "--json"]);
    expect(asJson.code).toBe(EXIT.error);
    expect(JSON.parse(asJson.stdout)).toMatchObject({
      type: "result",
      isError: true,
      outcome: null,
      run: null,
      wait: "not-sent",
      why: expect.stringContaining("Rex is paused"),
    });
    await desk.store.update(rex.id, { paused: false });
    await desk.store.setSettings({ pauseAll: true });
    expect((await send()).stderr).toContain("Nothing was sent. All dawgs are paused");
    await desk.store.setSettings({ pauseAll: false });
    // No model to run it with: bad usage, as `dawg -p` says it.
    h.env.DAWG_ENDPOINT = "";
    expect((await send()).code).toBe(EXIT.usage);
    const none = ["dawgs", "send", "rex", "Work.", "--wait", "--output-format", "stream-json"];
    const noModel = await runInProcess(h, none);
    expect(noModel.code).toBe(EXIT.usage);
    expect(lines(noModel.stdout)).toMatchObject([
      { type: "result", is_error: true, run: null, wait: "not-sent" },
    ]);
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

/** A terminal at work for Rex, in a process of its own, until `answer` has its model answer. */
async function atWork() {
  const { pacing, release: answer } = hold();
  h.mock.addReplies(text("First.", { pacing }));
  const first = h.spawn(["dawgs", "send", "rex", "First.", "--wait"]);
  await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 60_000);
  return { first, answer };
}

describe("a second terminal (review)", () => {
  it("says it waits for the first, and works on its message once that ends", async () => {
    await start();
    const { first, answer } = await atWork();
    const second = startInProcess(h, ["dawgs", "send", "rex", "Second.", "--wait"]);
    await vi.waitFor(() => expect(second.stderr()).toContain("in another terminal"), 30_000);
    expect(second.stderr()).not.toContain("works on it here");
    h.mock.addReplies(text("Second, done."));
    answer();
    expect((await first.exited).code).toBe(EXIT.ok);
    expect(await second.done, second.stderr()).toBe(EXIT.ok);
    expect(second.stdout()).toBe("Second, done.\n");
    expect(second.stderr()).toContain("Rex works on it here. Ctrl-C stops it.");
    expect(h.mock.chatRequests).toHaveLength(2);
  });

  it("takes its message back at Ctrl-C, and says so", async () => {
    await start();
    const { first, answer } = await atWork();
    const args = ["dawgs", "send", "rex", "Second.", "--wait", "--json"];
    const second = startInProcess(h, args);
    await vi.waitFor(() => expect(second.stderr()).toContain("in another terminal"), 30_000);
    expect(await desk.inbox.waiting(rex.id)).toHaveLength(2);
    second.signal("SIGINT");
    expect(await second.done).toBe(EXIT.interrupted);
    expect(second.stderr()).toContain("took the message back: Rex had not started on it");
    expect(second.stderr()).not.toContain("The run goes on");
    expect(JSON.parse(second.stdout())).toMatchObject({
      stopReason: "interrupted",
      outcome: null,
      wait: "taken-back",
      run: { asked: "Second.", status: "queued" },
    });
    // The first goes on, and nothing of the second is left for anybody.
    expect((await desk.inbox.waiting(rex.id)).map(({ message }) => message)).toEqual(["First."]);
    answer();
    expect(await first.exited).toMatchObject({ code: EXIT.ok, stdout: "First.\n" });
    expect((await desk.runs(rex.id)).map(({ asked }) => asked)).toEqual(["First."]);
    expect(h.mock.chatRequests).toHaveLength(1);
  });
});

describe("Ctrl-C before anything has begun (review)", () => {
  /** An engine whose one run never takes the inbox: what `runOne` answers is the test's. */
  const pretend = (runOne: () => Promise<unknown>) => async () =>
    ({
      engine: { runner: { runOne, stop: async () => false } },
      close: async () => {},
    }) as unknown as Here;
  const options = parsedOptions();

  it("takes the message back while the dawg's home is still being measured", async () => {
    await start();
    const run = startWait({ start: pretend(() => new Promise(() => {})), options });
    await vi.waitFor(async () => expect(await desk.inbox.waiting(rex.id)).toHaveLength(1));
    run.signal("SIGINT");
    expect(await run.done).toBe(EXIT.interrupted);
    expect(run.stderr()).toContain("took the message back");
    expect(await desk.inbox.waiting(rex.id)).toEqual([]);
    expect(await desk.runs(rex.id)).toEqual([]);
  });

  it("looks no more often for it, and ends, while another process may be starting it", async () => {
    await start();
    let answer = (_: unknown) => {};
    const tried = new Promise((resolve) => {
      answer = resolve;
    });
    const looks = vi.spyOn(desk, "runEnded");
    const run = startWait({ start: pretend(() => tried), options });
    await vi.waitFor(async () => expect(await desk.inbox.waiting(rex.id)).toHaveLength(1));
    // Somebody has the inbox, and which message they are at cannot be told.
    const held = await desk.inbox.hold(rex.id);
    run.signal("SIGINT");
    // The try that was under way ends just after: it once made every pause end at once.
    answer({ kind: "elsewhere" });
    const before = looks.mock.calls.length;
    const began = Date.now();
    expect(await run.done).toBe(EXIT.interrupted);
    const perSecond = (looks.mock.calls.length - before) / ((Date.now() - began) / 1000);
    expect(perSecond).toBeLessThan(12);
    expect(run.stderr()).toContain("where another process is at work");
    await held?.release();
  });
});

describe("a dawg-code that has gone (review)", () => {
  it("leaves a message nobody started to be taken back at Ctrl-C", async () => {
    await start();
    await openHost();
    const scout = await desk.store.create({ name: "Scout", role: "R", description: "Finds." });
    h.mock.addReplies(text("Never said.", LONG));
    await desk.inbox.leave(scout.record.id, "Work for long.", { cause: "send", from: null });
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
    const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
    await vi.waitFor(async () => expect(await desk.inbox.waiting(rex.id)).toHaveLength(1), 30_000);
    await closeHost("SIGKILL");
    run.signal("SIGINT");
    expect(await run.done).toBe(EXIT.interrupted);
    expect(run.stderr()).toContain("took the message back");
    expect(await desk.inbox.waiting(rex.id)).toEqual([]);
  });

  it("takes the message back at once at Ctrl-C while the model here still loads (second look)", async () => {
    await start();
    // Whoever hosts, as its lock shows it: this test's own parent lives.
    const lock = path.join(h.dawgHome, "dawgs", "host.lock");
    const since = new Date().toISOString();
    const held = { pid: process.ppid, hostname: hostname(), since, token: "host", by: "terminal" };
    await writeFile(lock, JSON.stringify(held));
    let loaded = (_: Here) => {};
    const model = vi.fn(
      () =>
        new Promise<Here>((resolve) => {
          loaded = resolve;
        }),
    );
    const run = startWait({ start: model, options: parsedOptions(), hostGoneMs: 0 });
    await vi.waitFor(async () => expect(await desk.inbox.waiting(rex.id)).toHaveLength(1));
    await rm(lock);
    await vi.waitFor(() => expect(model).toHaveBeenCalled(), 10_000);
    run.signal("SIGINT");
    await vi.waitFor(() => expect(run.stderr()).toContain("Stopping it"));
    expect(await run.done).toBe(EXIT.interrupted);
    expect(run.stderr()).toContain("took the message back");
    expect(await desk.inbox.waiting(rex.id)).toEqual([]);
    // A model that comes up after all is stopped, and runs nothing.
    const runOne = vi.fn();
    const close = vi.fn(async () => {});
    loaded({ engine: { runner: { runOne } }, close } as unknown as Here);
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(runOne).not.toHaveBeenCalled();
    expect(model).toHaveBeenCalledTimes(1);
  });

  it("is said to have started on it, when it had", async () => {
    await start();
    await openHost();
    h.mock.addReplies(text("Never said.", LONG));
    const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait", "--json"]);
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
    await closeHost("SIGKILL");
    run.signal("SIGINT");
    expect(await run.done).toBe(EXIT.interrupted);
    expect(run.stderr()).toContain("Rex had started on it, and nothing runs it now");
    expect(JSON.parse(run.stdout())).toMatchObject({ wait: "left", outcome: null });
    expect(await desk.inbox.waiting(rex.id)).toHaveLength(1);
  });
});

it("says when a run here left work for a teammate that nobody runs (review)", async () => {
  await start();
  const scout = await desk.store.create({ name: "Scout", role: "R", description: "Finds." });
  const id = scout.record.id;
  await desk.store.confine(rex.id, ({ grants }) => ({ grants: { ...grants, dawgs: [id] } }));
  const hand = () =>
    h.mock.addReplies(
      toolCall("DawgSend", { to: "scout", message: "Look.", wait: false }),
      text("Handed over."),
    );
  hand();
  const out = await runInProcess(h, ["dawgs", "send", "rex", "Have Scout look.", "--wait"]);
  expect(out).toMatchObject({ code: EXIT.ok, stdout: "Handed over.\n" });
  expect(out.stderr).toContain(
    "Scout has work from Rex waiting in its inbox. It runs when dawg-code or dawg dawgs host next",
  );
  expect(await desk.inbox.waiting(id)).toHaveLength(1);
  // Where somebody runs their work, there is nothing to say.
  await desk.inbox.takeBack(id, (await desk.inbox.waiting(id))[0]?.id ?? "");
  await openHost();
  h.mock.addLane("scout", {
    match: { system: "(@scout). Your role" },
    replies: [text("Looked.")],
  });
  hand();
  const hosted = await runInProcess(h, ["dawgs", "send", "rex", "Have Scout look.", "--wait"]);
  expect(hosted.code, hosted.stderr).toBe(EXIT.ok);
  expect(hosted.stderr).not.toContain("waiting in its inbox");
});

it("prints a value for a message that is gone, or may not run here after all (review)", async () => {
  await start();
  const args = ["dawgs", "send", "rex", "Work.", "--wait", "--json"];
  await openHost();
  h.mock.addReplies(text("Never said.", LONG));
  const scout = await desk.store.create({ name: "Scout", role: "R", description: "Finds." });
  await desk.inbox.leave(scout.record.id, "Work for long.", { cause: "send", from: null });
  await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
  const gone = startInProcess(h, args);
  await vi.waitFor(async () => expect(await desk.inbox.waiting(rex.id)).toHaveLength(1), 30_000);
  const [message] = await desk.inbox.waiting(rex.id);
  await desk.inbox.takeBack(rex.id, message?.id ?? "");
  expect(await gone.done).toBe(EXIT.error);
  expect(JSON.parse(gone.stdout())).toMatchObject({ wait: "gone", run: { runId: message?.id } });

  const held = startInProcess(h, args);
  await vi.waitFor(async () => expect(await desk.inbox.waiting(rex.id)).toHaveLength(1), 30_000);
  await desk.store.update(rex.id, { paused: true });
  await closeHost("SIGKILL");
  expect(await held.done).toBe(EXIT.error);
  expect(JSON.parse(held.stdout())).toMatchObject({ wait: "not-run", isError: true });
  expect(held.stderr()).toContain("It did not run: Rex is paused");
  expect(await desk.inbox.waiting(rex.id)).toHaveLength(1);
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
  expect(run.stderr()).toContain("dawg-code has closed.");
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

describe("with dawg dawgs host in another terminal (milestone 16)", () => {
  /** The real command, at work for the dawgs. */
  async function realHost() {
    const child = h.spawn(["dawgs", "host", "--endpoint", h.mock.baseUrl]);
    await child.waitForStdout("Running the dawgs' work", 60_000);
    return child;
  }

  it("waits for its run, and names who runs it", async () => {
    await start();
    const other = await realHost();
    h.mock.addReplies(text("Done there."));
    const out = await runInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
    expect(out).toMatchObject({ code: EXIT.ok, stdout: "Done there.\n" });
    expect(out.stderr).toMatch(/dawg dawgs host runs it \(process \d+\)/);
    expect(out.stderr).not.toContain("works on it here");
    await other.waitForStdout("Rex: finished, a message sent from elsewhere");
  });

  it("has the report of a run that Ctrl-C there stopped", async () => {
    await start();
    const other = await realHost();
    h.mock.addReplies(text("Never said.", LONG));
    const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait", "--json"]);
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
    other.process.kill("SIGINT");
    expect(await run.done, run.stderr()).toBe(EXIT.interrupted);
    expect(JSON.parse(run.stdout())).toMatchObject({
      outcome: "stopped",
      wait: "report",
      why: "dawg-code closed while it worked, so it stopped.",
    });
    expect((await other.exited).code).toBe(EXIT.interrupted);
    expect(h.mock.chatRequests).toHaveLength(1);
  });

  it("takes on what it left waiting on the person, and says where to answer meanwhile", async () => {
    await start();
    const other = await realHost();
    h.mock.addReplies(
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x" }),
      text("Not written."),
    );
    const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
    await vi.waitFor(
      () => expect(run.stderr()).toContain("dawg dawgs host cannot take your answer"),
      30_000,
    );
    other.process.kill("SIGINT");
    await other.exited;
    expect(await run.done, run.stderr()).toBe(EXIT.needsYou);
    expect(run.stderr()).toContain("dawg dawgs host has stopped.");
    expect(run.stdout()).toBe("Not written.\n");
  });
});

describe("beside jobs that start on an event (milestone 18)", () => {
  /** Rex's jobs on folders, as the person's yes to each card would have kept them. */
  async function watches(...folders: { id: string; name: string; own: boolean; path: string }[]) {
    const jobs = {
      version: 1,
      folder: rex.id,
      tasks: [],
      triggers: folders.map(({ id, name, own, path: folder }) => ({
        id,
        event: { kind: "folder", own, path: folder },
        prompt: `Say what is new (${name}).`,
        createdAt: Date.now(),
        sessionId: "s-approved",
        mode: "default",
        job: { name, paused: false, lastRunId: null },
        lastFiredAt: null,
        fireCount: 0,
        seen: null,
        pending: null,
      })),
    };
    const file = path.join(h.dawgHome, "dawgs", rex.id, "jobs.json");
    await writeFile(file, JSON.stringify(jobs), { mode: 0o600 });
  }
  /** A folder of the person's that Rex may read, by its real path, as a grant keeps it. */
  async function readable(name: string): Promise<string> {
    await mkdir(path.join(h.home, name), { recursive: true });
    const folder = await realpath(path.join(h.home, name));
    await desk.store.confine(rex.id, ({ grants }) => ({
      grants: { ...grants, folders: [{ path: folder, access: "read" }] },
    }));
    return folder;
  }
  /** Does something, up to five times, until it is seen: each time the folder is left quiet. */
  async function happens(work: (n: number) => Promise<void>, seen: () => Promise<boolean>) {
    for (let n = 1; n <= 5 && !(await seen()); n += 1) {
      await work(n);
      await vi
        .waitFor(async () => expect(await seen()).toBe(true), { timeout: 15_000, interval: 100 })
        .catch(() => {});
    }
  }
  const caused = async () =>
    (await desk.runs(rex.id)).map(({ run, status, elsewhere }) => [
      run.job?.name ?? run.cause,
      status,
      elsewhere === true,
    ]);

  it("works on its own message only: what an event brings waits for the host", async () => {
    await start();
    const home = path.join(h.dawgHome, "dawgs", rex.id, "home");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const notes = await readable("notes");
    await watches(
      { id: "0a0a0a0a", name: "Own files", own: true, path: "" },
      { id: "0b0b0b0b", name: "New notes", own: false, path: notes },
    );
    // It writes in the folder its first job watches, which is its own work though it is done in
    // another process than the one that watches.
    const writes = hold();
    const answers = hold();
    const own = path.join(home, "own.md");
    h.mock.addReplies(
      { ...toolCall("Write", { file_path: own, content: "x" }), pacing: writes.pacing },
      text("Done here.", { pacing: answers.pacing }),
      text("The plan is new."),
    );
    // A terminal of its own: one in this process would not be another to it.
    const run = h.spawn(["dawgs", "send", "rex", "Work.", "--wait"]);
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
    await openHost();
    // Something happens for the other job meanwhile: its run is left, and not touched here. And so
    // the host is known to watch before the terminal's run writes.
    await happens(
      (n) => writeFile(path.join(notes, `plan-${n}.md`), "The plan."),
      async () => (await caused()).length === 2,
    );
    const both = [
      ["New notes", "queued", false],
      ["send", "working", true],
    ];
    expect(await caused()).toEqual(both);
    writes.release();
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(2), 30_000);
    expect(await caused()).toEqual(both);
    answers.release();
    const ended = await run.exited;
    expect(ended.code, ended.stderr).toBe(EXIT.ok);
    expect(ended.stdout).toBe("Done here.\n");
    // The host goes on with it; nothing ran for what the terminal's own run wrote.
    await vi.waitFor(
      async () =>
        expect(await caused()).toEqual([
          ["New notes", "ended", false],
          ["send", "ended", false],
        ]),
      { timeout: 60_000, interval: 100 },
    );
    // Rex's own folder is watched again a few seconds after its own run there: a file before then
    // counts as that run's, so one more is added.
    h.mock.addReplies(text("One file is new."));
    await happens(
      (n) => writeFile(path.join(home, `theirs-${n}.md`), "By the person."),
      async () => (await caused()).length === 3,
    );
    await vi.waitFor(
      async () => expect((await caused())[0]).toEqual(["Own files", "ended", false]),
      { timeout: 30_000, interval: 100 },
    );
    const told = JSON.stringify(h.mock.chatRequests.at(-1)?.body);
    expect(told).toContain("added: theirs-");
    expect(told).not.toContain("own.md");
  });

  it("sees a run an event started in the host as that one's, at work there", async () => {
    await start();
    const notes = await readable("notes");
    await watches({ id: "0b0b0b0b", name: "New notes", own: false, path: notes });
    h.mock.addReplies(text("Never said.", LONG));
    await openHost();
    // It watches a moment after it hosts, and a file before then is not seen: one more is added.
    await happens(
      (n) => writeFile(path.join(notes, `${n}.md`), "x"),
      async () => (await caused()).length > 0,
    );
    await vi.waitFor(async () => expect(await caused()).toEqual([["New notes", "working", true]]), {
      timeout: 30_000,
      interval: 50,
    });
    // A message sent now is its host's too, behind it.
    const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
    await vi.waitFor(async () => expect(await desk.inbox.waiting(rex.id)).toHaveLength(2), 30_000);
    run.signal("SIGINT");
    expect(await run.done).toBe(EXIT.interrupted);
    // Told so, the message stays for the host, and what the event brought goes on.
    expect(await caused()).toEqual([
      ["send", "queued", false],
      ["New notes", "working", true],
    ]);
  });

  it("makes no job on an event for a message, with nobody there to say yes", async () => {
    await start();
    h.mock.addReplies(
      toolCall("CronCreate", { command: "tail -F build.log", prompt: "Say what broke." }),
      text("I could not."),
    );
    const out = await runInProcess(h, ["dawgs", "send", "rex", "Watch the build.", "--wait"]);
    expect(out.stdout).toBe("I could not.\n");
    const { jobs } = await desk.jobList(rex.id);
    expect(jobs).toEqual([]);
    expect(JSON.stringify(h.mock.chatRequests.at(-1)?.body)).toContain(
      "A job is asked for only in a chat with the person, in a turn they typed.",
    );
  });
});

describe("with the app open too (milestone 16)", () => {
  it("goes on with a run here when the app opens and closes meanwhile, and nothing runs twice", async () => {
    await start();
    const { pacing, release: answer } = hold();
    h.mock.addReplies(text("Done here.", { pacing }));
    const run = startInProcess(h, ["dawgs", "send", "rex", "Work.", "--wait"]);
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), 30_000);
    await openHost();
    // The app sees it as another process's, which is how its question about quitting leaves it out.
    const [seen] = await new DawgDesk({ dataRoot: h.dawgHome }).runs(rex.id);
    expect(seen?.status).not.toBe("ended");
    await closeHost();
    answer();
    expect(await run.done, run.stderr()).toBe(EXIT.ok);
    expect(run.stdout()).toBe("Done here.\n");
    expect(h.mock.chatRequests).toHaveLength(1);
    expect(await desk.runs(rex.id)).toHaveLength(1);
  });

  it("says that the battery holds it back, and leaves it in the inbox at Ctrl-C", async () => {
    await start();
    await pauseOnBattery(true);
    await openHost("battery");
    const run = startWait({ options: parsedOptions(), onBattery: async () => true });
    const held = "it starts once the Mac is plugged in";
    await vi.waitFor(() => expect(run.stderr()).toContain(held), 30_000);
    // Once, however long it waits.
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(0));
    expect(run.stderr().split(held)).toHaveLength(2);
    run.signal("SIGINT");
    expect(await run.done).toBe(EXIT.interrupted);
    expect(run.stderr()).toContain("still in Rex's inbox, and dawg-code runs it when it can");
    expect(run.stderr()).not.toContain("The run goes on");
    expect(await desk.inbox.waiting(rex.id)).toHaveLength(1);
  });

  it("works here on battery all the same: that run is the person's own doing", async () => {
    await start();
    await pauseOnBattery(true);
    h.mock.addReplies(text("Done."));
    const run = startWait({ options: parsedOptions(), onBattery: async () => true });
    expect(await run.done, run.stderr()).toBe(EXIT.ok);
    expect(run.stdout()).toBe("Done.\n");
  });
});
