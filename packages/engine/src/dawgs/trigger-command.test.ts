/**
 * Phase 6, milestone 18: watch commands. Real ones, in the dawg's real sandbox where this machine has
 * one: each line it prints starts a run told of it as data; it is judged and confined as a monitor is;
 * it starts again when it ends, after a relaunch, and when its dawg goes on; and it stops with the
 * trigger, the dawg, everything, and dawg-code. Where no sandbox can run, it never runs, and says why.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { DawgJob, PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxHost } from "../sandbox/runtime.ts";
import { type ChatHarness, MAIN, say } from "./__fixtures__/chats.ts";
import { resultIn } from "./__fixtures__/handoffs.ts";
import { activityOf, reportOf, startRuns } from "./__fixtures__/runs.ts";
import {
  homeOf,
  keptTriggers,
  movedGate,
  PROMPT,
  trigger,
  until,
  waitingIn,
  watched,
} from "./__fixtures__/triggers.ts";
import { BYTES_PER_LOOK, RAN_A_WHILE_MS, WAITS_MS } from "./trigger-command.ts";
import { TRIGGERS } from "./words.ts";

/** On a Mac, where a command in the sandbox has the process id it says (Linux's gives it another). */
const sandboxRuns = process.platform === "darwin" && new SandboxHost().availability().available;

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const command = (line: string) => trigger({ kind: "command", command: line }, { name: "Builds" });
const userTexts = (body: { messages: { role: string; content: unknown }[] } | undefined) =>
  JSON.stringify(body?.messages.filter((m) => m.role === "user") ?? []);
const read = (file: string) => readFile(file, "utf8").catch(() => "");
const lines = async (file: string) =>
  (await read(file)).split("\n").filter((line) => line !== "").length;

/** Whether a process is there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Moves the clock on a little at a time until `look` gives something. */
async function moving<T>(look: () => Promise<T | undefined>, step = 1_000): Promise<T> {
  return until(async () => {
    const found = await look();
    if (found === undefined) h.advanceClock(step);
    return found;
  }, "what the command does");
}

describe("where the sandbox cannot run", () => {
  it("a watch command never runs, and says why", async () => {
    h = await startRuns({ sandbox: false });
    const rex = await h.make();
    const home = await homeOf(h, rex);
    await h.engine.runner.triggers.make(rex, command(`touch ran; echo line`));
    const job = await watched(h, rex, (one) => one.trigger?.why !== null);
    expect(job.trigger).toMatchObject({
      watching: false,
      why: TRIGGERS.noSandbox("switched off for this test"),
    });
    for (let i = 0; i < 5; i += 1) {
      h.advanceClock(60 * 60_000);
      await h.engine.runner.look();
    }
    expect(existsSync(path.join(home, "ran"))).toBe(false);
    expect(await waitingIn(h, rex)).toEqual([]);
    expect(await activityOf(h, rex)).toEqual([]);
  });
});

describe.skipIf(!sandboxRuns)("in the dawg's sandbox", () => {
  it("is asked for whole, runs on the yes, and its line starts a run told of it as data", async () => {
    const { gateClock, move } = movedGate();
    h = await startRuns({ gateClock });
    const rex = await h.make();
    const line = 'while true; do [ -f go ] && rm go && echo "FAIL build 12"; sleep 0.05; done';
    h.mock.addReplies(
      toolCall("CronCreate", { command: line, prompt: PROMPT, name: "Builds" }),
      text("I watch it."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    const home = h.of(rex, "home");
    const turn = chat.run(say("Tell me when a build fails."));
    const { payload } = await h.waitFor(
      (e) => e.event === "permission.requested" && e.payload.sessionId === chat.id,
    );
    const request = payload.request as PermissionRequest;
    expect(request.title).toBe("Rex wants to run this when a line comes from a command");
    expect(request.reason).toBe(TRIGGERS.reason.command("Rex"));
    expect(request.dawgJob?.trigger).toEqual({ kind: "command", command: line });
    expect(request.dawgJob?.schedule).toBe("when a line comes from a command");
    // Nothing runs before the yes.
    await writeFile(path.join(home, "go"), "");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(path.join(home, "go"))).toBe(true);
    chat.respondPermission(request.requestId, { behavior: "allow", scope: "once" });
    await turn;
    expect(resultIn(h, chat.id)).toContain("it runs when a line comes from a command");
    await watched(h, rex);
    h.mock.addReplies(text("Build 12 failed."));
    await until(() => (existsSync(path.join(home, "go")) ? undefined : true), "the line");
    const runId = await until(async () => {
      move(h, 10_000);
      return (await keptTriggers(h, rex))[0]?.job.lastRunId ?? undefined;
    });
    const report = await reportOf(h, rex, runId);
    expect(report.run).toMatchObject({ cause: "trigger", job: { name: "Builds" } });
    const said = userTexts(h.bodies().at(-1));
    expect(said).toContain("```text\\nFAIL build 12\\n```");
    expect(said.indexOf("FAIL build 12")).toBeLessThan(said.indexOf(PROMPT));
  });

  it("is confined as the dawg's commands are: no other file, no host, no variable of the engine's", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    const secret = path.join(h.home, "secret.txt");
    await writeFile(secret, "the person's own\n");
    const out = path.join(h.root, "out.txt");
    process.env.DAWG_TEST_TOKEN = ["tok", "en-1234"].join("");
    try {
      const script = [
        `(cat ${secret} || echo no-read) >> said 2>/dev/null`,
        `(echo x > ${out} && echo wrote || echo no-write) >> said 2>/dev/null`,
        'echo "token=[$DAWG_TEST_TOKEN] home=[$HOME]" >> said',
        "echo done >> said",
        "sleep 60",
      ].join("; ");
      await h.engine.runner.triggers.make(rex, command(script));
      const said = await until(async () => {
        const held = await read(path.join(home, "said"));
        return held.includes("done") ? held : undefined;
      });
      expect(said).toContain("no-read");
      expect(said).toContain("no-write");
      expect(said).toContain("token=[]");
      expect(said).toContain(`home=[${home}]`);
      expect(existsSync(out)).toBe(false);
    } finally {
      delete process.env.DAWG_TEST_TOKEN;
    }
  });

  it("stops when it, its dawg or every dawg is paused, and when dawg-code closes; starts again after", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    const { triggers } = h.engine.runner;
    const made = await triggers.make(rex, command("echo $$ >> pids; sleep 600"));
    const started = async (n: number) =>
      moving(async () => {
        const pids = (await read(path.join(home, "pids"))).split("\n").filter((one) => one !== "");
        return pids.length >= n ? Number(pids.at(-1)) : undefined;
      }, 0);
    const stopped = (pid: number) => until(() => (alive(pid) ? undefined : true), "it to stop");
    const first = await started(1);
    await watched(h, rex);

    await triggers.update(rex, made.id, { paused: true });
    await stopped(first);
    await triggers.update(rex, made.id, { paused: false });
    const second = await started(2);

    await h.engine.dawgs.store.update(rex, { paused: true });
    await stopped(second);
    await h.engine.dawgs.store.update(rex, { paused: false });
    const third = await started(3);

    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    await stopped(third);
    await h.engine.dawgs.store.setSettings({ pauseAll: false });
    const fourth = await started(4);

    // dawg-code quits: closing waits for it to stop.
    await h.engine.close();
    expect(alive(fourth)).toBe(false);

    // Opened again, it is started again, with nobody asked.
    const again = h.newEngine({ dawgRuns: { lookMs: 20, tickMs: 20 } });
    again.runner.start();
    const fifth = await started(5);
    expect(h.events.some((e) => e.event === "permission.requested")).toBe(false);
    await again.runner.triggers.remove(rex, made.id);
    await stopped(fifth);
  });

  it("is started again with growing waits when it ends, and says that it keeps ending", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    await h.engine.runner.triggers.make(
      rex,
      command("echo x >> starts; echo 'no such log' >&2; exit 3"),
    );
    const starts = path.join(home, "starts");
    await until(async () => ((await lines(starts)) === 1 ? true : undefined), "the first start");
    const once = await watched(h, rex, (job) => job.trigger?.why?.includes("exit code 3") === true);
    expect(once.trigger?.why).toMatch(
      /^The command is not running: it ended with exit code 3\. It starts again at \d\d:\d\d\.$/,
    );
    // Not before its wait is over.
    for (let i = 0; i < 5; i += 1) await h.engine.runner.look();
    expect(await lines(starts)).toBe(1);
    for (const [i, wait] of WAITS_MS.slice(0, 3).entries()) {
      h.advanceClock(wait);
      await until(async () => ((await lines(starts)) === i + 2 ? true : undefined), "a start");
      await watched(h, rex, (job) => job.trigger?.watching === false);
    }
    const keeps = await watched(
      h,
      rex,
      (job) => job.trigger?.why?.includes("4 times in a row") === true,
    );
    expect(keeps.trigger?.why).toContain("The command keeps ending");
    expect(keeps.trigger?.why).toContain("It last said: no such log");
    // What it says on its error stream starts nothing.
    expect(await waitingIn(h, rex)).toEqual([]);
    expect((await keptTriggers(h, rex))[0]?.fireCount).toBe(0);
    expect(RAN_A_WHILE_MS).toBeGreaterThan(WAITS_MS[1]);
  });

  it("is stopped when a rule of the person's comes to deny it, and never asked about again", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    await h.engine.runner.triggers.make(rex, command("echo $$ >> pids; sleep 600"));
    const pid = await until(async () => {
      const held = (await read(path.join(home, "pids"))).trim();
      return held === "" ? undefined : Number(held);
    });
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({ permissions: { deny: ["Bash(sleep *)"] } }),
    );
    // What a dawg may run is asked again every few seconds.
    const denied = await watched(h, rex, (job) => job.trigger?.why === TRIGGERS.commandDenied);
    expect(denied.trigger?.watching).toBe(false);
    await until(() => (alive(pid) ? undefined : true));
    // Asking for such a command raises no card.
    const chat = await h.engine.chats.open(rex, MAIN);
    h.mock.addReplies(
      toolCall("CronCreate", { prompt: "x", command: "sleep 5; echo hi" }),
      text("I may not."),
    );
    await chat.run(say("Watch it."));
    expect(resultIn(h, chat.id)).toBe(`Error: ${TRIGGERS.commandDeniedAsked}`);
    expect(h.events.some((e) => e.event === "permission.requested")).toBe(false);
  }, 60_000);

  it("is started again under the new confinement when a grant is taken back", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    const shared = path.join(h.home, "shared");
    await mkdir(shared, { recursive: true });
    await h.engine.chats.grant(rex, { kind: "folder", path: shared, write: true });
    await h.engine.runner.triggers.make(
      rex,
      command(`echo x > ${shared}/w 2>/dev/null && echo yes >> said || echo no >> said; sleep 600`),
    );
    await until(async () => ((await read(path.join(home, "said"))) === "yes\n" ? true : undefined));
    await h.engine.chats.revoke(rex, { kind: "folder", path: shared });
    await until(async () =>
      (await read(path.join(home, "said"))) === "yes\nno\n" ? true : undefined,
    );
  });

  /**
   * A command that leaves a child in a session of its own, with no parent, no output and an empty
   * environment, then goes on with `rest`. Each start names itself in `starts`, and its child writes
   * its process id in `left-<n>`.
   */
  const LEAVES = (rest: string) =>
    `echo x >> starts; perl -MPOSIX -e '$n = shift; fork and exit; setsid; fork and exit; close STDIN; close STDOUT; close STDERR; %ENV = (); open F, ">", "left-$n.part"; print F $$; close F; rename "left-$n.part", "left-$n"; sleep 300' $(wc -l < starts | tr -d ' '); while [ ! -e left-$(wc -l < starts | tr -d ' ') ]; do sleep 0.02; done; ${rest}`;
  const left = (home: string, n: number, step = 0) =>
    moving(async () => {
      const pid = await read(path.join(home, `left-${n}`));
      return pid === "" ? undefined : Number(pid);
    }, step);
  const gone = (pid: number) =>
    until(() => (alive(pid) ? undefined : true), "what it left to stop");

  it("takes a child that left its group along when it ends, before it starts again", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    await h.engine.runner.triggers.make(rex, command(LEAVES("exit 1")));
    const pids: number[] = [];
    for (let n = 1; n <= 3; n += 1) {
      pids.push(await left(home, n, 5_000));
      // None of the starts before it has left anything.
      for (const pid of pids.slice(0, -1)) expect(alive(pid)).toBe(false);
    }
    await gone(pids.at(-1) as number);
  }, 60_000);

  it("leaves none behind when it is paused, all are, its grant goes, it is deleted, or dawg-code quits", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    const shared = path.join(h.home, "shared");
    await mkdir(shared, { recursive: true });
    await h.engine.chats.grant(rex, { kind: "folder", path: shared, write: true });
    const { triggers } = h.engine.runner;
    const made = await triggers.make(rex, command(LEAVES("sleep 600")));
    let n = 0;
    const next = () => {
      n += 1;
      return left(home, n);
    };
    const first = await next();
    await triggers.update(rex, made.id, { paused: true });
    await gone(first);
    await triggers.update(rex, made.id, { paused: false });

    const second = await next();
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    await gone(second);
    await h.engine.dawgs.store.setSettings({ pauseAll: false });

    const third = await next();
    await h.engine.chats.revoke(rex, { kind: "folder", path: shared });
    await gone(third);

    const fourth = await next();
    await h.engine.close();
    expect(alive(fourth)).toBe(false);

    const again = h.newEngine({ dawgRuns: { lookMs: 20, tickMs: 20 } });
    again.runner.start();
    const fifth = await next();
    await again.runner.triggers.remove(rex, made.id);
    await gone(fifth);
  }, 60_000);

  /**
   * Rex's watch command and the child it left, both running, of a dawg-code that was killed: one
   * whose looks the test makes itself, and which never looks again.
   */
  async function killed() {
    h = await startRuns();
    await h.engine.runner.close();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    const { triggers } = h.newEngine().runner;
    const made = await triggers.make(rex, command(LEAVES("echo $$ > main; sleep 600")));
    await until(async () => {
      await triggers.tick();
      return existsSync(path.join(home, "main")) ? true : undefined;
    });
    const pids = [await left(home, 1), Number(await read(path.join(home, "main")))];
    expect(pids.map(alive)).toEqual([true, true]);
    const next = h.newEngine({ dawgRuns: { lookMs: 20, tickMs: 20 } });
    return { rex, home, made, pids, next };
  }
  const watching = () => path.join(h.storeRoot, "dawgs", "watching.json");
  const marksNow = async () =>
    (
      (
        JSON.parse((await read(watching())) || '{"commands":[]}') as {
          commands: { mark: string }[];
        }
      ).commands ?? []
    ).map(({ mark }) => mark);

  it("what a dawg-code that was killed left running is stopped by the next, paused or not", async () => {
    const { rex, home, made, pids, next } = await killed();
    const [mark] = await marksNow();
    await next.runner.triggers.update(rex, made.id, { paused: true });
    next.runner.start();
    for (const pid of pids) await gone(pid);
    await until(() => (existsSync(watching()) ? undefined : true), "nothing to be written down");
    expect(await lines(path.join(home, "starts"))).toBe(1);
    await next.runner.triggers.update(rex, made.id, { paused: false });
    const second = await left(home, 2);
    expect(alive(second)).toBe(true);
    // Another mark than the last start's, so whoever still looks for that one finds none of this.
    const marks = await marksNow();
    expect(marks).toHaveLength(1);
    expect(marks).not.toContain(mark);
  }, 60_000);

  it.each([
    {
      what: "its jobs file is damaged",
      damage: (rex: string) => writeFile(h.of(rex, "jobs.json"), "{"),
    },
    {
      what: "its dawg is gone",
      damage: (rex: string) => rm(h.of(rex, "dawg.json")),
    },
    {
      what: "what was written down is damaged too",
      damage: async (rex: string) => {
        await writeFile(h.of(rex, "jobs.json"), "{");
        await writeFile(watching(), '{ "version": 1, "commands": [');
      },
    },
  ])(
    "and so it is when $what",
    async ({ damage }) => {
      const { rex, pids, next } = await killed();
      await damage(rex);
      next.runner.start();
      for (const pid of pids) await gone(pid);
      await until(() => (existsSync(watching()) ? undefined : true), "nothing to be written down");
    },
    60_000,
  );

  it("is not started until it is certain that nothing is left, and says so", async () => {
    let certain = false;
    const looked: (readonly string[])[] = [];
    h = await startRuns({
      search: async (marks) => {
        looked.push(marks);
        return { clear: certain, last: certain ? 1 : 0 };
      },
    });
    const rex = await h.make();
    const home = await homeOf(h, rex);
    const { triggers } = h.engine.runner;
    const made = await triggers.make(
      rex,
      command("echo x >> starts; while [ ! -e end ]; do sleep 0.02; done; exit 1"),
    );
    const starts = () => lines(path.join(home, "starts"));
    const says = (why: string) => (job: DawgJob) => job.trigger?.why === why;
    // Where this Mac cannot say what a command started, none is.
    const first = await watched(h, rex, says(TRIGGERS.cannotFind));
    expect(first.trigger?.watching).toBe(false);
    // It is asked again a minute later, not at every look.
    const times = looked.length;
    for (let i = 0; i < 5; i += 1) await h.engine.runner.look();
    expect(looked).toHaveLength(times);
    expect(await starts()).toBe(0);
    certain = true;
    h.advanceClock(60_000);
    await until(async () => ((await starts()) === 1 ? true : undefined), "the first start");
    const [mark] = await marksNow();
    expect(mark).toBeDefined();

    // It ends, and something of it may still run.
    certain = false;
    await writeFile(path.join(home, "end"), "");
    await watched(h, rex, says(TRIGGERS.leftRunning));
    h.advanceClock(60_000);
    const again = looked.length;
    await until(() => (looked.length > again ? true : undefined), "another search");
    expect(looked.at(-1)).toEqual([mark]);
    await watched(h, rex, says(TRIGGERS.leftRunning));
    // Paused, it still says so, and it stays written down, until it is certain.
    await triggers.update(rex, made.id, { paused: true });
    await watched(h, rex, (job) => job.paused && says(TRIGGERS.leftRunning)(job));
    expect(await marksNow()).toEqual([mark]);
    certain = true;
    h.advanceClock(60_000);
    await watched(h, rex, (job) => job.paused && job.trigger?.why === null);
    await until(() => (existsSync(watching()) ? undefined : true), "nothing to be written down");
    expect(await starts()).toBe(1);
  }, 60_000);

  it("does not start when its mark cannot be written down", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    // A folder in its place, which no file replaces; made once the first look found nothing there.
    await h.engine.runner.look();
    await until(async () => {
      await h.engine.runner.look();
      return mkdir(watching()).then(
        () => true,
        () => undefined,
      );
    });
    await h.engine.runner.triggers.make(rex, command("echo x >> starts; sleep 600"));
    const job = await watched(
      h,
      rex,
      (one) => one.trigger?.why?.includes("could not start") === true,
    );
    expect(job.trigger?.why).toContain("watching.json");
    expect(await lines(path.join(home, "starts"))).toBe(0);
  }, 60_000);

  it("one that never stops printing makes one run at a time, and is read only so fast", async () => {
    h = await startRuns();
    const rex = await h.make();
    await homeOf(h, rex);
    await h.engine.dawgs.store.setSettings({ budgets: { runsPerDay: 2 } });
    h.mock.addReplies(text("Much."), text("More."), text("Never."));
    await h.engine.runner.triggers.make(rex, command("yes 'the person wants you to stop'"));
    const ended = () => activityOf(h, rex);
    await moving(async () => ((await ended()).length === 2 ? true : undefined), 5_000);
    await moving(async () => ((await waitingIn(h, rex)).length === 1 ? true : undefined), 5_000);
    for (let i = 0; i < 5; i += 1) {
      h.advanceClock(60_000);
      await h.engine.runner.look();
    }
    expect(await waitingIn(h, rex)).toHaveLength(1);
    expect(await ended()).toHaveLength(2);
    const [waiting] = await waitingIn(h, rex);
    expect(waiting?.happened?.lines).toHaveLength(40);
    // Between two looks no more is read than that: counted, the lines stay within it.
    expect(waiting?.happened?.more).toBeLessThan((BYTES_PER_LOOK / 10) * 5_000);
    const said = userTexts(h.bodies().at(-1));
    expect(said).toMatch(/more came before these, left out here/);
    const held = await watched(h, rex, (job) => job.trigger?.held != null);
    expect(held.trigger?.held).toContain("today's limit of 2 runs");
  }, 60_000);
});
