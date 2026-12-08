/**
 * When its terminal closes (SIGHUP), dawg closes what it runs and exits 129, in each mode. A
 * monitor's `tail -f` runs in a process group and session of its own, which the terminal's
 * hangup never reaches: it must not outlive dawg. The harness's `close()` lets a dawg it spawned
 * stop its monitor the same way, rather than killing dawg and leaving the monitor behind.
 */
import { execFile } from "node:child_process";
import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type ScriptReply, stalled, text, toolCall } from "@dawg/mock-model";
import { createClient, createNdjsonTransport, type EngineEvent } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Child, type Harness, startHarness, until } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";

const execFileAsync = promisify(execFile);

/** The monitor every test starts. */
const MONITOR = toolCall("Monitor", {
  description: "app log",
  command: "tail -n +1 -f some.log",
});

let h: Harness | null = null;
/** The monitors' `tail` processes the tests found, to kill any a failed test left running. */
const tails: number[] = [];
afterEach(async () => {
  await h?.close();
  h = null;
  const left = tails.splice(0);
  for (const row of await processTable()) {
    if (left.includes(row.pid) && isTail(row.command)) process.kill(row.pid, "SIGKILL");
  }
});

/** Interactive sessions name themselves after the first turn; titles get their own lane. */
function withTitles(replies: ScriptReply[]) {
  return {
    replies,
    lanes: { title: { match: { hasTools: false }, replies: [text("A title"), text("A title")] } },
  };
}

async function processTable(): Promise<{ pid: number; ppid: number; command: string }[]> {
  const { stdout } = await execFileAsync("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="]);
  return stdout.split("\n").flatMap((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return row === null
      ? []
      : [{ pid: Number(row[1]), ppid: Number(row[2]), command: row[3] as string }];
  });
}

const isTail = (command: string) => command.startsWith("tail -n +1 -f some.log");

/** The monitor's `tail` processes under `child`, once there is one. */
async function tailsOf(child: Child): Promise<number[]> {
  const root = child.process.pid;
  if (root === undefined) throw new Error("dawg did not start");
  const end = Date.now() + 15_000;
  for (;;) {
    const rows = await processTable();
    const under = new Set([root]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const row of rows) {
        if (!under.has(row.pid) && under.has(row.ppid)) {
          under.add(row.pid);
          grew = true;
        }
      }
    }
    const found = rows.filter((r) => under.has(r.pid) && isTail(r.command)).map((r) => r.pid);
    if (found.length > 0) {
      tails.push(...found);
      return found;
    }
    if (Date.now() > end) throw new Error("the monitor's tail never started");
    await new Promise((r) => setTimeout(r, 100));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolves once none of `pids` is running; fails the test if one still is after 5 s. */
async function gone(pids: number[]): Promise<void> {
  await until(() => !pids.some(alive), `the monitor's tail (${pids.join(", ")}) to stop`, 5_000);
}

/** The empty log the monitor follows. */
async function createLog(harness: Harness): Promise<void> {
  await writeFile(path.join(harness.project, "some.log"), "");
}

describe("the terminal closes (SIGHUP)", () => {
  it("interactive dawg stops its monitor and exits 129", async () => {
    h = await startHarness({
      script: withTitles([MONITOR, text("Watching the log."), text("The app has started.")]),
    });
    await createLog(h);
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    child.process.stdin?.write("watch the log\n");
    await child.waitForStdout("Watching the log.");
    // A line the monitor reads starts a turn of its own: once it ends, dawg waits at the prompt.
    await appendFile(path.join(h.project, "some.log"), "app started\n");
    await child.waitForStdout("The app has started.", 20_000);
    const pids = await tailsOf(child);
    child.process.kill("SIGHUP");
    const result = await child.exited;
    expect(result.code).toBe(EXIT.hangup);
    await gone(pids);
  });

  it("dawg -p stops its turn and its monitor and exits 129", async () => {
    h = await startHarness({ script: [MONITOR, stalled(text("never ends"))] });
    await createLog(h);
    const child = h.spawn(["-p", "watch the log", "--endpoint", h.mock.baseUrl]);
    child.process.stdin?.end();
    const pids = await tailsOf(child);
    // The turn goes on: its next request to the model never gets an answer.
    const harness = h;
    await until(() => harness.mock.chatRequests.length >= 2, "the turn's second request");
    child.process.kill("SIGHUP");
    const result = await child.exited;
    expect(result.code).toBe(EXIT.hangup);
    // Nobody is left to read a result.
    expect(result.stdout).toBe("");
    await gone(pids);
  });

  it("dawg serve closes its sessions, stops their monitor and exits 129", async () => {
    h = await startHarness({ script: withTitles([MONITOR, text("Watching the log.")]) });
    await createLog(h);
    const child = h.spawn(["serve", "--endpoint", h.mock.baseUrl]);
    const { stdin, stdout } = child.process;
    if (stdin === null || stdout === null) throw new Error("no pipes");
    // Closing the client after dawg has gone writes to a pipe nobody reads.
    stdin.on("error", () => {});
    const client = createClient(createNdjsonTransport({ input: stdout, output: stdin }), {
      timeoutMs: 15_000,
    });
    try {
      const events: EngineEvent[] = [];
      client.onEvent((e) => events.push(e));
      await client.initialize({ client: { name: "test", version: "1" }, capabilities: {} });
      const snap = await client.request("session.create", { cwd: h.project });
      await client.request("session.prompt", {
        sessionId: snap.session.id,
        prompt: { content: [{ type: "text", text: "watch the log" }] },
      });
      await until(() => events.some((e) => e.event === "turn.finished"), "the turn's end");
      const pids = await tailsOf(child);
      child.process.kill("SIGHUP");
      const result = await child.exited;
      expect(result.code).toBe(EXIT.hangup);
      await gone(pids);
    } finally {
      client.close();
    }
  });
});

describe("the test harness", () => {
  it("close() lets a running dawg stop its monitor", async () => {
    h = await startHarness({ script: withTitles([MONITOR, text("Watching the log.")]) });
    await createLog(h);
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    child.process.stdin?.write("watch the log\n");
    await child.waitForStdout("Watching the log.");
    const pids = await tailsOf(child);
    const harness = h;
    h = null;
    await harness.close();
    // Asked to quit, not killed: dawg's own way out stopped the monitor.
    expect(child.process.signalCode).toBeNull();
    await gone(pids);
  });
});
