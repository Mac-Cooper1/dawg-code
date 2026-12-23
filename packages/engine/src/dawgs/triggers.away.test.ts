/**
 * Phase 6, milestones 16 and 18 together: jobs that start on an event while the person is away. Only
 * the process that holds the dawgs' host lock watches for them and keeps their commands running, so
 * two copies of dawg-code on one data root never run one twice, nor stop each other's. One that loses
 * the lock stops its own; the one that takes it starts them. On battery nothing is watched, and what
 * had happened is kept. On the way out everything that is watched stops, and nothing starts again.
 *
 * The other process is this test's parent, by a lock written in its name, or a second engine here.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import type { Engine } from "../runtime/engine.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { reportOf, startRuns } from "./__fixtures__/runs.ts";
import {
  fakeWatch,
  granted,
  homeOf,
  inFolder,
  keptTriggers,
  shownTriggers,
  trigger,
  until,
  waitingIn,
  watched,
} from "./__fixtures__/triggers.ts";
import { TRIGGERS } from "./words.ts";

/** On a Mac, where a command in the sandbox has the process id it says. */
const sandboxRuns = process.platform === "darwin" && new SandboxHost().availability().available;

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const read = (file: string) => readFile(file, "utf8").catch(() => "");
const says = (why: string | null) => (job: { trigger?: { why: string | null } }) =>
  job.trigger?.why === why;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const gone = (pid: number) => until(() => (alive(pid) ? undefined : true), "a command to stop");

/** Several whole looks of a runner, with what they start in the background done. */
async function looked(engine: Engine = h.engine, times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await engine.runner.look();
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** Puts another process's host lock in place of whatever is there: this test's parent's. */
async function otherHosts(): Promise<() => Promise<void>> {
  const { file } = h.engine.runner.hostLock;
  const since = new Date().toISOString();
  const lock = { pid: process.ppid, hostname: hostname(), since, token: "other", by: "terminal" };
  await writeFile(`${file}.new`, JSON.stringify(lock));
  await rename(`${file}.new`, file);
  return () => unlink(file);
}

describe("the one host", () => {
  it("alone watches: another Dawg Code says who does, until it takes the work over", async () => {
    const watch = fakeWatch();
    h = await startRuns({ start: false, sandbox: false, watchFolder: watch });
    const rex = await h.make();
    const folder = await granted(h, rex);
    await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
    const letGo = await otherHosts();
    h.engine.runner.start();
    const there = await watched(h, rex, says(TRIGGERS.elsewhere));
    expect(there.trigger?.watching).toBe(false);
    await looked();
    expect(watch.open).toBe(0);
    await letGo();
    await watched(h, rex);
    expect(watch.open).toBe(1);
  });

  it("that loses the lock watches no more, and keeps what happened for the one that has it", async () => {
    const watch = fakeWatch();
    h = await startRuns({ sandbox: false, watchFolder: watch });
    const rex = await h.make();
    const folder = await granted(h, rex);
    await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
    await watched(h, rex);
    await looked();
    await writeFile(path.join(folder, "one.md"), "x");
    watch.touch("one.md");
    await looked();
    const letGo = await otherHosts();
    await watched(h, rex, says(TRIGGERS.elsewhere));
    expect(watch.open).toBe(0);
    const kept = await until(async () => (await keptTriggers(h, rex))[0]?.pending ?? undefined);
    expect(kept.lines).toEqual(["added: one.md"]);
    h.advanceClock(60 * 60_000);
    await looked();
    expect(await waitingIn(h, rex)).toEqual([]);

    // The host again, here: it goes on from what was kept.
    h.mock.addReplies(text("Read."));
    await letGo();
    const runId = await until(
      async () => (await keptTriggers(h, rex))[0]?.job.lastRunId ?? undefined,
    );
    expect((await reportOf(h, rex, runId)).report.outcome).toBe("finished");
    expect(watch.open).toBe(1);
  });
});

describe("Pause on battery", () => {
  it("watches nothing, keeps what had happened, and goes on once plugged in", async () => {
    const watch = fakeWatch();
    h = await startRuns({ sandbox: false, watchFolder: watch });
    const rex = await h.make();
    const folder = await granted(h, rex);
    await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
    await watched(h, rex);
    await looked();
    await writeFile(path.join(folder, "one.md"), "x");
    watch.touch("one.md");
    await looked();
    h.engine.runner.holdForBattery(true);
    // As a pause: a client says what holds it, and the engine nothing besides.
    const held = await watched(h, rex, (job) => job.trigger?.watching === false);
    expect(held.trigger?.why).toBeNull();
    await until(() => (watch.open === 0 ? true : undefined));
    await until(async () => (await keptTriggers(h, rex))[0]?.pending ?? undefined);
    h.advanceClock(60 * 60_000);
    await looked();
    expect(await waitingIn(h, rex)).toEqual([]);

    h.mock.addReplies(text("Read."));
    h.engine.runner.holdForBattery(false);
    await watched(h, rex);
    const runId = await until(
      async () => (await keptTriggers(h, rex))[0]?.job.lastRunId ?? undefined,
    );
    expect((await reportOf(h, rex, runId)).report.outcome).toBe("finished");
    expect(JSON.stringify(h.mock.chatRequests.at(-1)?.body)).toContain("added: one.md");
  });
});

describe("on the way out", () => {
  it("nothing is watched any more once the runs are told to stop, whatever asks for a look", async () => {
    const watch = fakeWatch();
    h = await startRuns({ sandbox: false, watchFolder: watch });
    const rex = await h.make();
    const folder = await granted(h, rex);
    await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
    await watched(h, rex);
    await h.engine.runner.stopRuns();
    expect(watch.open).toBe(0);
    await h.engine.runner.look();
    await h.engine.runner.triggers.tick();
    expect(watch.open).toBe(0);
  });
});

describe.skipIf(!sandboxRuns)("watch commands", () => {
  const command = (line: string) => trigger({ kind: "command", command: line }, { name: "Builds" });
  /** Says its process id, and that of a child in a session of its own, then goes on for long. */
  const LEAVES =
    'perl -MPOSIX -e \'fork and exit; setsid; fork and exit; close STDOUT; close STDERR; open F, ">>", "pids"; print F "$$\\n"; close F; sleep 300\'; echo $$ >> pids; sleep 300';
  const pidsIn = async (home: string) =>
    (await read(path.join(home, "pids"))).split("\n").filter(Boolean).map(Number);
  /** The two of the `n`th start. */
  const start = (home: string, n: number) =>
    until(async () => {
      const pids = await pidsIn(home);
      return pids.length >= n * 2 ? pids.slice(n * 2 - 2, n * 2) : undefined;
    }, "a command to start");
  const second = () =>
    h.newEngine({
      dawgRuns: { lookMs: 20, tickMs: 20, hostCheckMs: 200, host: "terminal" },
    });

  it("run in the host alone; the other takes them over once it closes, and neither stops them", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    await h.engine.runner.triggers.make(rex, command(LEAVES));
    const first = await start(home, 1);
    await watched(h, rex);

    // Another opens beside it, and closes: nothing of it starts, and the host's goes on.
    const beside = second();
    beside.runner.start();
    await watched(h, rex, says(TRIGGERS.elsewhere), beside);
    await looked(beside);
    await beside.close();
    expect(first.map(alive)).toEqual([true, true]);

    // One more, there as the host closes: it takes the work over and starts its own.
    const next = second();
    next.runner.start();
    await watched(h, rex, says(TRIGGERS.elsewhere), next);
    expect(await pidsIn(home)).toEqual(first);
    await h.engine.close();
    expect(first.map(alive)).toEqual([false, false]);
    const theirs = await start(home, 2);
    expect(theirs.map(alive)).toEqual([true, true]);

    // And back.
    const again = second();
    again.runner.start();
    await watched(h, rex, says(TRIGGERS.elsewhere), again);
    expect(theirs.map(alive)).toEqual([true, true]);
    await next.close();
    expect(theirs.map(alive)).toEqual([false, false]);
    const last = await start(home, 3);
    expect(last.map(alive)).toEqual([true, true]);
    await again.close();
    expect(last.map(alive)).toEqual([false, false]);
    expect(existsSync(path.join(h.storeRoot, "dawgs", "watching.json"))).toBe(false);
  }, 60_000);

  it("stop in a host whose lock another took, on battery, and before the model goes", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    await h.engine.runner.triggers.make(rex, command(LEAVES));
    const first = await start(home, 1);
    const letGo = await otherHosts();
    for (const pid of first) await gone(pid);
    await watched(h, rex, says(TRIGGERS.elsewhere));
    await letGo();

    const then = await start(home, 2);
    h.engine.runner.holdForBattery(true);
    for (const pid of then) await gone(pid);
    h.engine.runner.holdForBattery(false);

    const last = await start(home, 3);
    await h.engine.runner.stopRuns();
    expect(last.map(alive)).toEqual([false, false]);
    await looked();
    expect(await pidsIn(home)).toHaveLength(6);
  }, 60_000);

  it("write no protected name, whatever its case, as the dawg's other commands may not", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    await mkdir(path.join(home, ".claude"), { recursive: true });
    const names = [".claude/settings.json", ".CLAUDE/Settings.json", ".MCP.json", ".Vscode/x.json"];
    const tries = names
      .map(
        (name) =>
          `mkdir -p "$(dirname ${name})" 2>/dev/null; echo x > ${name} && echo "${name}" >> wrote`,
      )
      .join("; ");
    await h.engine.runner.triggers.make(
      rex,
      command(`(${tries}) 2>/dev/null; echo x > plain; echo done > ended; sleep 300`),
    );
    await until(async () => ((await read(path.join(home, "ended"))) === "" ? undefined : true));
    expect(await read(path.join(home, "plain"))).toBe("x\n");
    expect(await read(path.join(home, "wrote"))).toBe("");
    expect((await shownTriggers(h, rex))[0]?.trigger?.watching).toBe(true);
  }, 60_000);
});
