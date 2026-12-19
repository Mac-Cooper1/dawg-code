/**
 * Phase 6, milestone 18: watch commands. Real ones, in the dawg's real sandbox where this machine has
 * one: each line it prints starts a run told of it as data; it is judged and confined as a monitor is;
 * it starts again when it ends, after a relaunch, and when its dawg goes on; and it stops with the
 * trigger, the dawg, everything, and dawg-code. Where no sandbox can run, it never runs, and says why.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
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
