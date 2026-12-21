/**
 * Phase 6, milestone 16: `dawg dawgs host`, the dawgs' work from a terminal. Through the real
 * command against the scripted model: a message left in an inbox becomes a run, with a line as it
 * starts and ends that never holds its words; Ctrl-C stops it and lets go of the host lock. It
 * refuses while another process holds the lock, naming it, and so does a chat with a model file of
 * its own. A job that was due runs too, named by its name (milestone 15). In this process, with the
 * power given: "Pause on battery" holds new runs until the Mac is plugged in.
 *
 * The spawned hosts are told "Pause on battery" is off, so the Mac's own power is never read.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { DawgInbox, DawgStore, HOSTING, SandboxHost } from "@dawg/engine";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { pauseOnBattery, powerSource, runDawgsHost } from "./dawgs-host.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

const LOCK_MODULE = fileURLToPath(new URL("../../engine/src/session/lock.ts", import.meta.url));
const MESSAGE = "Look at the open issues and say which matter (kw-secret-words).";

// Each test starts several whole `dawg` processes, one after another: a busy machine takes longer
// than the default over each.
vi.setConfig({ testTimeout: 120_000 });
const SLOW = 60_000;

let h: Harness;
const holders: ChildProcess[] = [];
afterEach(async () => {
  for (const child of holders.splice(0)) child.kill("SIGKILL");
  await h?.close();
});

async function start(...replies: ReturnType<typeof text>[]): Promise<string> {
  h = await startHarness({ script: replies, mock: { contextWindow: 100_000 } });
  await mkdir(h.dawgHome, { recursive: true });
  // "Pause on battery" off: the host never reads the Mac's power.
  await writeFile(
    path.join(h.dawgHome, "settings.json"),
    JSON.stringify({ desktop: { pauseOnBattery: false } }),
  );
  const { record } = await new DawgStore({ dataRoot: h.dawgHome }).create({
    name: "Rex",
    role: "Researcher",
    description: "Finds and reads sources.",
  });
  return record.id;
}

/** Another process that holds the host lock, as the app does. */
async function appHolds(): Promise<ChildProcess> {
  const dir = path.join(h.dawgHome, "dawgs");
  const source = [
    `import { acquireLock } from ${JSON.stringify(LOCK_MODULE)};`,
    `const lock = await acquireLock(process.argv[1] + "/host.lock", "Host", "app");`,
    `console.log("held");`,
    "setInterval(() => {}, 1 << 30);",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, dir], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  holders.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout?.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`the holder exited (${code})`)));
  });
  return child;
}

describe("dawg dawgs host", () => {
  it("runs a message left in an inbox, says when it starts and ends, and stops at Ctrl-C", async () => {
    await start(text("Two of them matter."));
    const host = h.spawn(["dawgs", "host", "--endpoint", h.mock.baseUrl]);
    await host.waitForStdout(HOSTING.started, SLOW);
    const sent = await h.run(["dawgs", "send", "rex", MESSAGE]);
    expect(sent.code).toBe(EXIT.ok);
    await host.waitForStdout(/\d\d:\d\d {2}Rex: started, a message sent from elsewhere/, SLOW);
    await host.waitForStdout(/\d\d:\d\d {2}Rex: finished, a message sent from elsewhere/, SLOW);
    // Never the message, nor the report's words.
    expect(host.stdout()).not.toContain("kw-secret-words");
    expect(host.stdout()).not.toContain("Two of them matter");

    // While it hosts, another one refuses, naming it.
    const second = await h.run(["dawgs", "host", "--endpoint", h.mock.baseUrl]);
    expect(second.code).toBe(EXIT.error);
    expect(second.stderr).toContain(
      `dawg dawgs host in another terminal runs the dawgs' work already (process ${host.process.pid} on`,
    );

    host.process.kill("SIGINT");
    const ended = await host.exited;
    expect(ended.code).toBe(EXIT.interrupted);
    expect(ended.stdout).toContain(HOSTING.stopping);
    expect(existsSync(path.join(h.dawgHome, "dawgs", "host.lock"))).toBe(false);
  });

  it("runs a job that came due, and says which by its name, never its prompt", async () => {
    const rex = await start(text("Two of them matter."));
    // Due an hour ago, with nobody there to run it; daily, so it goes on to tomorrow.
    const due = new Date(Date.now() - 60 * 60_000);
    due.setSeconds(0, 0);
    const file = path.join(h.dawgHome, "dawgs", rex, "jobs.json");
    const job = {
      id: "0a1b2c3d",
      cron: `${due.getMinutes()} ${due.getHours()} * * *`,
      prompt: MESSAGE,
      recurring: true,
      createdAt: due.getTime() - 24 * 60 * 60_000,
      sessionId: "s-approved",
      slot: due.getTime(),
      nextFireAt: due.getTime(),
      lastFiredAt: null,
      fireCount: 0,
      humanSchedule: "every day",
      expiresAt: null,
      mode: "default",
      job: { name: "Issue check", paused: false, lastRunId: null, caughtUp: null },
    };
    await writeFile(file, JSON.stringify({ version: 1, folder: rex, tasks: [job] }));
    const host = h.spawn(["dawgs", "host", "--endpoint", h.mock.baseUrl]);
    await host.waitForStdout(/\d\d:\d\d {2}Rex: started, its job Issue check/, SLOW);
    await host.waitForStdout(/\d\d:\d\d {2}Rex: finished, its job Issue check/, SLOW);
    expect(host.stdout()).not.toContain("kw-secret-words");
    expect(host.stdout()).not.toContain("Two of them matter");
    const [kept] = JSON.parse(await readFile(file, "utf8")).tasks;
    expect(kept.nextFireAt).toBeGreaterThan(Date.now());
    host.process.kill("SIGINT");
    expect((await host.exited).code).toBe(EXIT.interrupted);
  });

  // Milestone 18. On a Mac with its sandbox, where a command has the process id it says.
  describe.skipIf(process.platform !== "darwin" || !new SandboxHost().availability().available)(
    "with a job that keeps a command running",
    () => {
      /** Prints a line, and leaves a child in a session of its own, as a daemon is. */
      const command = `perl -MPOSIX -e 'fork and exit; setsid; fork and exit; close STDOUT; close STDERR; open F, ">>", "pids"; print F "$$\\n"; close F; sleep 600'; echo $$ >> pids; echo 'kw-secret-words broke'; sleep 600`;
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      let home: string;
      const pids = async () =>
        (await readFile(path.join(home, "pids"), "utf8").catch(() => ""))
          .split("\n")
          .filter(Boolean)
          .map(Number);
      /** The command and its child, of the `n`th start. */
      const started = (n: number) =>
        vi.waitFor(
          async () => {
            const all = await pids();
            expect(all).toHaveLength(n * 2);
            return all.slice(-2);
          },
          { timeout: SLOW, interval: 50 },
        );
      const gone = (those: number[]) =>
        vi.waitFor(() => expect(those.filter(alive)).toEqual([]), { timeout: SLOW, interval: 50 });

      /** Rex's one job, as the person's yes to its card would have kept it. */
      async function builds(...replies: ReturnType<typeof text>[]): Promise<string> {
        const rex = await start(...replies);
        home = path.join(h.dawgHome, "dawgs", rex, "home");
        await mkdir(home, { recursive: true, mode: 0o700 });
        const trigger = {
          id: "0a1b2c3d",
          event: { kind: "command", command },
          prompt: MESSAGE,
          createdAt: Date.now(),
          sessionId: "s-approved",
          mode: "default",
          job: { name: "Builds", paused: false, lastRunId: null },
          lastFiredAt: null,
          fireCount: 0,
          seen: null,
          pending: null,
        };
        const file = path.join(h.dawgHome, "dawgs", rex, "jobs.json");
        const jobs = { version: 1, folder: rex, tasks: [], triggers: [trigger] };
        await writeFile(file, JSON.stringify(jobs), { mode: 0o600 });
        return rex;
      }

      it("runs what it prints, and leaves nothing of it at Ctrl-C", async () => {
        await builds(text("One test broke."));
        const host = h.spawn(["dawgs", "host", "--endpoint", h.mock.baseUrl]);
        await host.waitForStdout(/\d\d:\d\d {2}Rex: started, its job Builds/, SLOW);
        await host.waitForStdout(/\d\d:\d\d {2}Rex: finished, its job Builds/, SLOW);
        expect(host.stdout()).not.toContain("kw-secret-words");
        const first = await started(1);
        expect(first.map(alive)).toEqual([true, true]);
        host.process.kill("SIGINT");
        const ended = await host.exited;
        expect(ended.code).toBe(EXIT.interrupted);
        expect(ended.stdout).toContain(HOSTING.stopping);
        expect(first.map(alive)).toEqual([false, false]);
        expect(existsSync(path.join(h.dawgHome, "dawgs", "watching.json"))).toBe(false);
      });

      it("stops and starts it as another terminal pauses, resumes and deletes the job", async () => {
        await builds(text("One test broke."), text("Another."), text("And one more."));
        const host = h.spawn(["dawgs", "host", "--endpoint", h.mock.baseUrl]);
        const first = await started(1);
        const jobs = async (...argv: string[]) => {
          const out = await h.run(["dawgs", "jobs", "rex", ...argv]);
          expect(out.code, out.stderr).toBe(EXIT.ok);
          return out.stdout;
        };
        expect(await jobs()).toContain(
          "It is watched by dawg dawgs host, which runs the dawgs' work now.",
        );
        expect(first.map(alive)).toEqual([true, true]);

        expect(await jobs("pause", "Builds")).toBe("Paused Builds.\n");
        await gone(first);
        expect(await jobs("resume", "Builds")).toBe(
          "Resumed Builds. It is watched by dawg dawgs host, which runs the dawgs' work now.\n",
        );
        const second = await started(2);
        expect(second.map(alive)).toEqual([true, true]);

        expect(await jobs("rm", "Builds", "--yes")).toBe("Deleted Builds.\n");
        await gone(second);
        // Nothing of it is started by the terminal itself, nor again by the host.
        expect(await pids()).toHaveLength(4);
        host.process.kill("SIGINT");
        expect((await host.exited).code).toBe(EXIT.interrupted);
      });
    },
  );

  it("closes whole at a second Ctrl-C, leaving no lock behind and the run's report written", async () => {
    const rex = await start({ ...text("Done."), pacing: { firstEventDelayMs: 60_000 } });
    const host = h.spawn(["dawgs", "host", "--endpoint", h.mock.baseUrl]);
    await host.waitForStdout(HOSTING.started, SLOW);
    expect((await h.run(["dawgs", "send", "rex", MESSAGE])).code).toBe(EXIT.ok);
    await host.waitForStdout(/Rex: started/, SLOW);
    await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), { timeout: SLOW });
    host.process.kill("SIGINT");
    // Heard, so the next one comes while it closes.
    await host.waitForStdout(HOSTING.stopping, SLOW);
    host.process.kill("SIGINT");
    host.process.kill("SIGINT");
    const ended = await host.exited;
    expect(ended.code).toBe(EXIT.interrupted);
    const folder = path.join(h.dawgHome, "dawgs", rex);
    expect(existsSync(path.join(h.dawgHome, "dawgs", "host.lock"))).toBe(false);
    expect(await readdir(path.join(folder, "inbox"))).toEqual([]);
    const reports = (await readFile(path.join(folder, "activity.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((written) => (JSON.parse(written) as { report: { outcome: string } }).report.outcome);
    expect(reports).toEqual(["stopped"]);
  });

  it("refuses while dawg-code holds the host lock, naming it", async () => {
    await start();
    const app = await appHolds();
    const refused = await h.run(["dawgs", "host", "--endpoint", h.mock.baseUrl]);
    expect(refused.code).toBe(EXIT.error);
    expect(refused.stderr).toContain(
      `dawg-code runs the dawgs' work already (process ${app.pid} on`,
    );
    expect(refused.stderr).toContain(path.join(h.dawgHome, "dawgs", "host.lock"));
    // No model was asked for anything.
    expect(h.mock.chatRequests).toEqual([]);
  });

  it("chat refuses a model file of its own while another process hosts, but not a server", async () => {
    await start(text("Hello."));
    const app = await appHolds();
    const file = path.join(h.root, "model.gguf");
    const refused = await h.run(["dawgs", "chat", "rex", "--model-file", file], {
      stdin: "Hello\n",
    });
    expect(refused.code).toBe(EXIT.error);
    expect(refused.stderr).toContain(`dawg-code is running (process ${app.pid} on`);
    expect(refused.stderr).toContain("a second copy of the model would not fit in memory");
    const served = await h.run(["dawgs", "chat", "rex", "--endpoint", h.mock.baseUrl], {
      stdin: "Hello\n",
    });
    expect(served.code).toBe(EXIT.ok);
    expect(served.stdout).toContain("Hello.");
  });

  it("takes the model's options only", async () => {
    await start();
    const given = await h.run(["dawgs", "host", "--endpoint", h.mock.baseUrl, "do", "this"]);
    expect(given.code).toBe(EXIT.usage);
    expect(given.stderr).toContain("takes the model's options only, not a message");
    const help = await h.run(["dawgs", "host", "--help"]);
    expect(help.stdout).toContain("Usage: dawg dawgs host [model options]");
  });
});

/** A terminal for the command in this process, whose Ctrl-C the test presses. */
function pretendIo(env: Record<string, string>): {
  io: Io;
  out: () => string;
  interrupt: () => void;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let written = "";
  stdout.on("data", (chunk) => {
    written += String(chunk);
  });
  stderr.resume();
  const handlers = new Set<(signal: "SIGINT" | "SIGTERM") => void>();
  const io: Io = {
    stdin: new PassThrough(),
    stdout,
    stderr,
    env,
    cwd: process.cwd(),
    onSignal(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    exitNow(code): never {
      throw new Error(`exit ${code}`);
    },
  };
  return {
    io,
    out: () => written,
    interrupt: () => {
      for (const handler of [...handlers]) handler("SIGINT");
    },
  };
}

describe("Pause on battery, in dawg dawgs host", () => {
  it("holds new runs while the Mac runs on battery, and lets them go once plugged in", async () => {
    const rex = await start(text("Done on AC."));
    await writeFile(path.join(h.dawgHome, "settings.json"), JSON.stringify({ desktop: {} }));
    // The message waits before the host starts: its runner's first look finds it.
    const store = new DawgStore({ dataRoot: h.dawgHome });
    const inbox = new DawgInbox({ store, dataRoot: h.dawgHome });
    await inbox.leave(rex, MESSAGE, { cause: "send", from: null });
    let battery = true;
    const { io, out, interrupt } = pretendIo({ ...h.env });
    const ran = runDawgsHost(["--endpoint", h.mock.baseUrl], io, {
      onBattery: async () => battery,
      powerLookMs: 50,
    });
    await vi.waitFor(() => expect(out()).toContain(HOSTING.onBatteryNow), { timeout: SLOW });
    // Nothing starts. A check that something does not happen: it spans two of the runner's looks
    // (one a second), and the run would have started at the first.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(h.mock.chatRequests).toEqual([]);
    expect(out()).not.toContain("Rex: started");
    expect(await inbox.waiting(rex)).toHaveLength(1);

    battery = false;
    await vi.waitFor(() => expect(out()).toContain(HOSTING.pluggedIn), { timeout: SLOW });
    await vi.waitFor(() => expect(out()).toMatch(/Rex: finished, a message sent from elsewhere/), {
      timeout: SLOW,
    });
    interrupt();
    expect(await ran).toBe(EXIT.interrupted);
  });
});

describe("the power and the setting", () => {
  it("reads where pmset says the power comes from", () => {
    expect(powerSource("Now drawing from 'AC Power'\n -InternalBattery-0")).toBe(false);
    expect(powerSource("Now drawing from 'Battery Power'\n")).toBe(true);
    expect(powerSource("Now drawing from 'UPS Power'\n")).toBe(true);
    expect(powerSource("")).toBeNull();
  });

  it("keeps Pause on battery on unless the app's settings say false", async () => {
    await start();
    const file = path.join(h.dawgHome, "settings.json");
    expect(await pauseOnBattery(h.dawgHome)).toBe(false);
    await writeFile(file, JSON.stringify({ desktop: { pauseOnBattery: true } }));
    expect(await pauseOnBattery(h.dawgHome)).toBe(true);
    await writeFile(file, "not json");
    expect(await pauseOnBattery(h.dawgHome)).toBe(true);
    await writeFile(file, JSON.stringify({ desktop: { pauseOnBattery: "no" } }));
    expect(await pauseOnBattery(h.dawgHome)).toBe(true);
  });
});
