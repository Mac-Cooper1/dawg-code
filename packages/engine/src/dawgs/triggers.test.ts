/**
 * Phase 6, milestone 18: triggers, whole, against the scripted model: a dawg asks for a job that
 * starts on an event, only the person's yes makes it, and what happens leaves one run at a time in
 * the inbox, with what happened beside the prompt as data. A folder's changes come from a watcher the
 * test speaks for, on real files; a watch command is a real one in the real sandbox where there is
 * one; a pull request's checks come from a stand-in gh. Time is the engine's clock, moved by hand.
 */
import { chmod, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { hold, text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionRuntime } from "../runtime/session.ts";
import { type ChatHarness, MAIN, NEW, say } from "./__fixtures__/chats.ts";
import { resultIn } from "./__fixtures__/handoffs.ts";
import { activityOf, reportOf, runBecomes, startRuns } from "./__fixtures__/runs.ts";
import {
  fakeWatch,
  granted,
  homeOf,
  inFolder,
  keptTriggers,
  movedGate,
  PROMPT,
  shownTriggers,
  trigger,
  until,
  waitingIn,
  watched,
} from "./__fixtures__/triggers.ts";
import { checkJobAnswer } from "./job-tool.ts";
import { triggerRunId } from "./triggers.ts";
import { JOBS, TRIGGERS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  vi.restoreAllMocks();
  expect(h.problems).toEqual([]);
  await h.close();
});

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

async function requestOf(chat: SessionRuntime): Promise<PermissionRequest> {
  const { payload } = await h.waitFor(
    (e) => e.event === "permission.requested" && e.payload.sessionId === chat.id,
  );
  return payload.request as PermissionRequest;
}

const userTexts = (body: { messages: { role: string; content: unknown }[] } | undefined) =>
  JSON.stringify(body?.messages.filter((m) => m.role === "user") ?? []);

/** Several whole looks of the runner, with what they start in the background done. */
async function looked(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await h.engine.runner.look();
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** The first run of a trigger, once it has its report. */
async function firstRun(rex: string) {
  const runId = await until(
    async () => (await keptTriggers(h, rex))[0]?.job.lastRunId ?? undefined,
    "a run",
  );
  return reportOf(h, rex, runId);
}

/** Every test runs with the sandbox as this machine has it, and with none, as on a Linux CI runner. */
describe.each([
  { sandbox: true, where: "with the sandbox" },
  { sandbox: false, where: "where the sandbox cannot run" },
])("$where", ({ sandbox }) => {
  describe("a job that starts when a folder changes", () => {
    it("is made by asking, and a file added there starts a run told of it as data", async () => {
      const watch = fakeWatch();
      const { gateClock, move } = movedGate();
      h = await startRuns({ sandbox, watchFolder: watch, gateClock });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await writeFile(path.join(folder, "old.md"), "old\n");
      h.mock.addReplies(
        toolCall("CronCreate", { folder: "~/notes", prompt: PROMPT, name: "New notes" }),
        text("It is in my Jobs."),
      );
      const chat = await h.engine.chats.open(rex, MAIN);
      const turn = chat.run(say("When something new lands in ~/notes, tell me what matters."));
      const request = await requestOf(chat);
      expect(request).toMatchObject({
        toolName: "CronCreate",
        title: "Rex wants to run this when something changes in ~/notes",
        reason: TRIGGERS.reason.folder("Rex"),
        suggestions: [],
        onceOnly: true,
      });
      expect(request.reason).toContain("while Dawg Code is closed is not seen");
      expect(request.dawgJob).toMatchObject({
        name: "New notes",
        cron: "",
        schedule: "when something changes in ~/notes",
        recurring: true,
        firstAt: 0,
        prompt: PROMPT,
        mode: "default",
        // The folder is written out whole.
        trigger: { kind: "folder", path: folder, own: false },
        replaces: null,
        problems: {},
      });
      expect(await keptTriggers(h, rex)).toEqual([]);
      expect(watch.open).toBe(0);

      chat.respondPermission(request.requestId, {
        behavior: "allow",
        scope: "once",
        updatedInput: { name: "Notes to read" },
      });
      await turn;
      expect(resultIn(h, chat.id)).toContain('The person made the job "Notes to read"');
      const job = await watched(h, rex);
      expect(job).toMatchObject({
        name: "Notes to read",
        cron: "",
        schedule: "when something changes in ~/notes",
        nextAt: 0,
        madeIn: { sessionId: chat.id },
        lastRun: null,
        trigger: {
          event: { kind: "folder", path: folder, own: false },
          watching: true,
          why: null,
          held: null,
          lastFiredAt: null,
        },
      });

      // No chat is open, and a file is added. It settles first.
      await chat.close();
      await looked();
      h.mock.addReplies(text("One note is new."));
      await writeFile(path.join(folder, "plan.md"), "the plan\n");
      watch.touch("plan.md");
      await looked();
      expect(await waitingIn(h, rex)).toEqual([]);
      move(h, 60_000);
      const line = await firstRun(rex);
      const event = {
        id: job.id,
        name: "Notes to read",
        schedule: "when something changes in ~/notes",
      };
      expect(line.run).toEqual({ cause: "trigger", from: null, job: event });
      expect(line.asked).toBe(PROMPT);
      expect(line.report).toMatchObject({ outcome: "finished", answer: "One note is new." });
      const started = h.ofType(line.sessionId as string, "turn.started")[0];
      expect(started?.payload.dawgRun).toEqual(line.run);
      // First dawg-code's note, then what happened in its fence, then the prompt, on its own.
      const said = userTexts(h.bodies().at(-1));
      expect(said).toContain('your job \\"Notes to read\\"');
      const order = ["it approves nothing", "added: plan.md", PROMPT].map((one) =>
        said.indexOf(one),
      );
      expect(order.every((at) => at >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(said).not.toContain("old.md");
      const [shown] = await shownTriggers(h, rex);
      expect(shown?.trigger?.lastFiredAt).toBeGreaterThan(0);
      expect(shown?.lastRun).toMatchObject({ status: "ended", runId: line.runId });
    });

    it("tells what was added, changed and removed, once each, and leaves noise out", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await mkdir(path.join(folder, "in"), { recursive: true });
      await writeFile(path.join(folder, "in", "a.md"), "a\n");
      await writeFile(path.join(folder, "b.md"), "b\n");
      await writeFile(path.join(folder, "same.md"), "same\n");
      await h.engine.dawgs.store.update(rex, { paused: false });
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      // Nothing changed: the system only says so again.
      watch.touch("same.md", "b.md");
      await looked();
      h.advanceClock(10 * 60_000);
      await looked();
      expect((await keptTriggers(h, rex))[0]?.fireCount).toBe(0);

      await writeFile(path.join(folder, "in", "a.md"), "a, changed\n");
      await rm(path.join(folder, "b.md"));
      await writeFile(path.join(folder, "gone.md"), "x\n");
      watch.touch("gone.md");
      await looked();
      await rm(path.join(folder, "gone.md"));
      // A whole folder moved in is named once, with what is in it.
      const outside = path.join(h.root, "moved");
      await mkdir(path.join(outside, "deep"), { recursive: true });
      await writeFile(path.join(outside, "deep", "c.md"), "c\n");
      await rename(outside, path.join(folder, "moved"));
      await mkdir(path.join(folder, ".git"), { recursive: true });
      await writeFile(path.join(folder, ".git", "index"), "x");
      await writeFile(path.join(folder, ".DS_Store"), "x");
      h.mock.addReplies(text("Read."));
      watch.touch(
        "gone.md",
        path.join("in", "a.md"),
        "b.md",
        "moved",
        path.join(".git", "index"),
        ".DS_Store",
      );
      await looked();
      h.advanceClock(10_000);
      const line = await firstRun(rex);
      expect(line.report.outcome).toBe("finished");
      const said = userTexts(h.bodies().at(-1));
      for (const told of ["changed: in/a.md", "removed: b.md", "added: moved/deep/c.md"]) {
        expect(said).toContain(told);
      }
      for (const quiet of ["gone.md", "same.md", ".git", ".DS_Store"]) {
        expect(said).not.toContain(quiet);
      }
    });

    it("makes one run of many changes close together, the newest named and the rest counted", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      h.mock.addReplies(text("Read them."));
      for (let i = 0; i < 300; i += 1) {
        const name = `n-${String(i).padStart(3, "0")}.md`;
        await writeFile(path.join(folder, name), "x");
        watch.touch(name);
      }
      await looked();
      h.advanceClock(10_000);
      const line = await firstRun(rex);
      expect(line.report.outcome).toBe("finished");
      const said = userTexts(h.bodies().at(-1));
      expect(said.match(/added: n-/g)).toHaveLength(40);
      expect(said).toMatch(/\(260 more came before these, left out here\.\)/);
      await looked();
      expect((await activityOf(h, rex)).filter((l) => l.run.cause === "trigger")).toHaveLength(1);
    });

    it("gathers what happens while a run of it waits or works into the next one", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      const add = async (name: string) => {
        await writeFile(path.join(folder, name), "x");
        watch.touch(name);
        await looked();
        h.advanceClock(10_000);
        await looked();
      };
      // All dawgs are at their limit of the day, so the first run stays in the inbox.
      await h.engine.dawgs.store.setSettings({ budgets: { runsPerDay: 1 } });
      h.mock.addReplies(text("First."));
      await add("one.md");
      await firstRun(rex);
      await add("two.md");
      await add("three.md");
      await add("four.md");
      const waiting = await waitingIn(h, rex);
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.happened?.lines).toEqual(["added: two.md"]);
      // The Jobs view says what holds it.
      const held = await watched(h, rex, (job) => job.trigger?.held != null);
      expect(held.trigger?.held).toBe(
        "At today's limit of 1 run: its messages wait until tomorrow",
      );
      expect(held.trigger?.watching).toBe(true);
      expect(held.lastRun?.status).toBe("queued");

      h.mock.addReplies(text("Second."), text("Third."));
      await h.engine.dawgs.store.setSettings({ budgets: { runsPerDay: 10 } });
      await until(
        async () =>
          (await activityOf(h, rex)).filter((l) => l.report.outcome === "finished").length === 3
            ? true
            : undefined,
        "three runs",
      );
      const last = userTexts(h.bodies().at(-1));
      expect(last).toContain("added: three.md");
      expect(last).toContain("added: four.md");
      expect(last).not.toContain("two.md");
    });

    it("is not started by what the dawg's own runs change there, so it never loops", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex, "shared", "write");
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      // Its run is at work as long as the test needs.
      const { pacing, release } = hold();
      h.mock.addReplies({ text: "Filed.", pacing });
      await writeFile(path.join(folder, "drop.md"), "x");
      watch.touch("drop.md");
      await looked();
      h.advanceClock(10_000);
      const runId = await until(
        async () => (await keptTriggers(h, rex))[0]?.job.lastRunId ?? undefined,
      );
      await runBecomes(h.engine, rex, runId, (run) => run.status === "working");
      // What the run itself writes there, while it works.
      await writeFile(path.join(folder, "filed.md"), "x");
      watch.touch("filed.md");
      await looked();
      release();
      await runBecomes(h.engine, rex, runId, (run) => run.status === "ended");
      // The system may name it late, too.
      watch.touch("filed.md");
      await looked();
      h.advanceClock(60_000);
      await looked();
      watch.touch("filed.md");
      await looked();
      h.advanceClock(60_000);
      await looked();
      expect((await keptTriggers(h, rex))[0]?.fireCount).toBe(1);
      expect(await waitingIn(h, rex)).toEqual([]);

      // What the person changes after that counts again.
      h.mock.addReplies(text("Read."));
      await writeFile(path.join(folder, "new.md"), "x");
      watch.touch("new.md");
      await looked();
      h.advanceClock(10_000);
      await until(async () =>
        (await keptTriggers(h, rex))[0]?.fireCount === 2 ? true : undefined,
      );
      const next = (await keptTriggers(h, rex))[0]?.job.lastRunId as string;
      await reportOf(h, rex, next);
      const said = userTexts(h.bodies().at(-1));
      expect(said).toContain("added: new.md");
      expect(said).not.toContain("filed.md");
    });

    it("counts every change in a folder the dawg only reads, a run at work or not", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      const { pacing, release } = hold();
      h.mock.addReplies({ text: "First.", pacing }, text("Second."));
      await writeFile(path.join(folder, "one.md"), "x");
      watch.touch("one.md");
      await looked();
      h.advanceClock(10_000);
      const runId = await until(
        async () => (await keptTriggers(h, rex))[0]?.job.lastRunId ?? undefined,
      );
      await runBecomes(h.engine, rex, runId, (run) => run.status === "working");
      await writeFile(path.join(folder, "meanwhile.md"), "x");
      watch.touch("meanwhile.md");
      await looked();
      release();
      h.advanceClock(10_000);
      await until(async () =>
        (await keptTriggers(h, rex))[0]?.fireCount === 2 ? true : undefined,
      );
      await reportOf(h, rex, (await keptTriggers(h, rex))[0]?.job.lastRunId as string);
      expect(userTexts(h.bodies().at(-1))).toContain("added: meanwhile.md");
    });

    it("stops when the folder is taken back, says why, and starts again when it is given", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      await writeFile(path.join(folder, "secret.md"), "x");
      watch.touch("secret.md");
      await looked();
      await h.engine.chats.revoke(rex, { kind: "folder", path: folder });
      const stopped = await watched(h, rex, (job) => job.trigger?.watching === false);
      expect(stopped.trigger?.why).toBe(TRIGGERS.folderTaken("Rex", "~/notes"));
      await until(() => (watch.open === 0 ? true : undefined));
      h.advanceClock(HOUR);
      await looked();
      // What was gathered before is not told either.
      expect(await waitingIn(h, rex)).toEqual([]);
      expect((await keptTriggers(h, rex))[0]).toMatchObject({ fireCount: 0, pending: null });

      await granted(h, rex);
      await watched(h, rex);
      await looked();
      h.mock.addReplies(text("Read."));
      await writeFile(path.join(folder, "later.md"), "x");
      watch.touch("later.md");
      await looked();
      h.advanceClock(10_000);
      await firstRun(rex);
      const said = userTexts(h.bodies().at(-1));
      expect(said).toContain("later.md");
      expect(said).not.toContain("secret.md");
    });

    it("waits for a folder that is gone while its grant stands, and loses nothing of before", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      await writeFile(path.join(folder, "before.md"), "x");
      watch.touch("before.md");
      await looked();
      // As when the disk it is on is unplugged.
      const away = path.join(h.root, "away");
      await rename(folder, away);
      const gone = await watched(h, rex, (job) => job.trigger?.watching === false);
      expect(gone.trigger?.why).toBe(TRIGGERS.folderGone("~/notes"));
      await until(async () =>
        (await keptTriggers(h, rex))[0]?.pending === null ? undefined : true,
      );
      h.mock.addReplies(text("Read."));
      await rename(away, folder);
      await watched(h, rex);
      await firstRun(rex);
      expect(userTexts(h.bodies().at(-1))).toContain("added: before.md");
    });

    it("never names a file the dawg may not read", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await mkdir(path.join(h.home, ".dawg"), { recursive: true });
      await writeFile(
        path.join(h.home, ".dawg", "settings.json"),
        JSON.stringify({ permissions: { deny: ["Read(~/notes/private/**)"] } }),
      );
      await mkdir(path.join(folder, "private"), { recursive: true });
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      await writeFile(path.join(folder, "private", "diary.md"), "x");
      watch.touch(path.join("private", "diary.md"));
      await looked();
      h.advanceClock(60_000);
      await looked();
      expect((await keptTriggers(h, rex))[0]?.fireCount).toBe(0);
      h.mock.addReplies(text("Read."));
      await writeFile(path.join(folder, "open.md"), "x");
      watch.touch("open.md");
      await looked();
      h.advanceClock(10_000);
      await firstRun(rex);
      expect(userTexts(h.bodies().at(-1))).not.toContain("diary");
    });

    it("keeps what happened while it could start nothing, over a pause of the dawg and a restart", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      await writeFile(path.join(folder, "one.md"), "x");
      watch.touch("one.md");
      await looked();
      // Paused before it settled: the watching stops, and nothing starts.
      await h.engine.dawgs.store.update(rex, { paused: true });
      await until(async () =>
        (await keptTriggers(h, rex))[0]?.pending === null ? undefined : true,
      );
      expect(watch.open).toBe(0);
      h.advanceClock(HOUR);
      await looked();
      expect(await waitingIn(h, rex)).toEqual([]);
      // Changes nobody watched for are not seen.
      await writeFile(path.join(folder, "unseen.md"), "x");
      await h.engine.close();

      const again = h.newEngine({
        dawgRuns: { lookMs: 20, tickMs: 20, triggers: { watchFolder: watch } },
        ...(sandbox ? {} : { sandboxAvailability: noSandbox }),
      });
      again.runner.start();
      h.mock.addReplies(text("Read."));
      await again.dawgs.store.update(rex, { paused: false });
      const line = await firstRun(rex);
      expect(line.report.outcome).toBe("finished");
      const said = userTexts(h.bodies().at(-1));
      expect(said).toContain("added: one.md");
      expect(said).not.toContain("unseen.md");
    });

    it("starts nothing while it is paused, and afresh when it is resumed", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      const { triggers } = h.engine.runner;
      const made = await triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      await writeFile(path.join(folder, "one.md"), "x");
      watch.touch("one.md");
      await looked();
      await triggers.update(rex, made.id, { paused: true });
      expect((await shownTriggers(h, rex))[0]).toMatchObject({
        paused: true,
        trigger: { watching: false, why: null },
      });
      h.advanceClock(HOUR);
      await looked();
      await triggers.update(rex, made.id, { paused: false });
      await watched(h, rex);
      h.advanceClock(HOUR);
      await looked();
      expect((await keptTriggers(h, rex))[0]).toMatchObject({ fireCount: 0, pending: null });
      await expect(triggers.update(rex, made.id, { cron: "0 9 * * *" })).rejects.toThrow(
        TRIGGERS.noSchedule("New notes"),
      );
      expect(await triggers.remove(rex, made.id)).toBe(true);
      expect(await keptTriggers(h, rex)).toEqual([]);
      await until(() => (watch.open === 0 ? true : undefined));
    });

    it("says so when the folder is gone or has become a link, and does not follow it", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const home = await homeOf(h, rex);
      await mkdir(path.join(home, "drop"), { recursive: true });
      const outside = path.join(h.root, "outside");
      await mkdir(outside, { recursive: true });
      await h.engine.runner.triggers.make(
        rex,
        trigger({ kind: "folder", own: true, path: "drop" }),
      );
      const job = await watched(h, rex);
      expect(job.schedule).toBe("when something changes in drop, in its own folder");
      await rm(path.join(home, "drop"), { recursive: true });
      await symlink(outside, path.join(home, "drop"));
      const gone = await watched(h, rex, (one) => one.trigger?.watching === false);
      expect(gone.trigger?.why).toBe(TRIGGERS.folderGone(TRIGGERS.ownFolder("drop")));
      await until(() => (watch.open === 0 ? true : undefined));
    });

    it("says so when the system stops watching it, and watches again a while later", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      watch.fail();
      const failed = await watched(h, rex, (job) => job.trigger?.watching === false);
      expect(failed.trigger?.why).toBe(TRIGGERS.folderNotWatched);
      expect(watch.open).toBe(0);
      h.advanceClock(60_000);
      const again = await watched(h, rex);
      expect(again.trigger?.why).toBeNull();
      expect(watch.open).toBe(1);
    });

    it("leaves one run, not two, when Dawg Code dies between leaving it and claiming it", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: fakeWatch() });
      await h.engine.runner.close();
      const rex = await h.make();
      const folder = await granted(h, rex);
      // An engine whose looks the test makes itself, so that one can stop half-way for good.
      const { triggers, inbox } = h.newEngine({
        dawgRuns: { triggers: { watchFolder: watch } },
      }).runner;
      const made = await triggers.make(rex, trigger(inFolder(folder)));
      await triggers.tick();
      await sleep(50);
      const leave = inbox.leave.bind(inbox);
      const died = new Promise<void>((resolve) => {
        vi.spyOn(inbox, "leave").mockImplementation(async (...args) => {
          await leave(...args);
          resolve();
          return new Promise(() => {});
        });
      });
      await writeFile(path.join(folder, "one.md"), "x");
      watch.touch("one.md");
      await triggers.tick();
      await sleep(50);
      h.advanceClock(10_000);
      void triggers.tick();
      await died;
      await rm(h.of(rex, "jobs.json.lock"), { force: true });
      const again = h.newEngine({
        dawgRuns: { lookMs: 20, tickMs: 20, triggers: { watchFolder: fakeWatch() } },
        ...(sandbox ? {} : { sandboxAvailability: noSandbox }),
      });
      h.mock.addReplies(text("Read once."));
      again.runner.start();
      const line = await reportOf(h, rex, triggerRunId(rex, made));
      expect(line.report.outcome).toBe("finished");
      await sleep(200);
      expect((await activityOf(h, rex)).filter((l) => l.run.cause === "trigger")).toHaveLength(1);
    });

    /** An engine whose looks the test makes itself, with one trigger on one folder. */
    async function byHand() {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: fakeWatch() });
      await h.engine.runner.close();
      const rex = await h.make();
      const folder = await granted(h, rex);
      const engine = h.newEngine({
        dawgRuns: { triggers: { watchFolder: watch } },
        ...(sandbox ? {} : { sandboxAvailability: noSandbox }),
      });
      // Its looks are not started, so each is the test's; it is asked how it watches all the same.
      vi.spyOn(engine.runner, "started", "get").mockReturnValue(true);
      const { triggers, inbox } = engine.runner;
      const made = await triggers.make(rex, trigger(inFolder(folder)));
      const look = async (ms = 0) => {
        h.advanceClock(ms);
        await triggers.tick();
        await sleep(40);
      };
      const add = async (name: string) => {
        await writeFile(path.join(folder, name), "x");
        watch.touch(name);
        await look();
      };
      await look();
      const why = async () => (await shownTriggers(h, rex, engine))[0]?.trigger?.why ?? null;
      return { rex, made, engine, inbox, look, add, why, folder: h.of(rex) };
    }

    it("keeps what happened until the file takes it, and says it is tried again only until then", async () => {
      const { rex, look, add, why, folder } = await byHand();
      await add("one.md");
      await chmod(folder, 0o500);
      try {
        await look(10_000);
        expect(await why()).toContain("It is tried again in a minute.");
        // Not at every look; and what happens meanwhile is not lost either.
        await add("two.md");
        await look(60_000);
        expect(await why()).toContain("It is tried again in a minute.");
      } finally {
        await chmod(folder, 0o700);
      }
      await look(10_000);
      expect(await waitingIn(h, rex)).toEqual([]);
      await look(50_000);
      const [message, ...more] = await waitingIn(h, rex);
      expect(more).toEqual([]);
      expect(message?.happened?.lines).toEqual(["added: one.md", "added: two.md"]);
      expect(await why()).toBeNull();
      expect((await keptTriggers(h, rex))[0]).toMatchObject({ fireCount: 1, pending: null });
    });

    it("keeps it over a pause of the dawg that the file could not be told of", async () => {
      const { rex, engine, look, add, folder } = await byHand();
      await add("one.md");
      await engine.dawgs.store.update(rex, { paused: true });
      await chmod(folder, 0o500);
      try {
        await look();
        await look();
      } finally {
        await chmod(folder, 0o700);
      }
      expect((await keptTriggers(h, rex))[0]?.pending).toBeNull();
      await look(60_000);
      expect((await keptTriggers(h, rex))[0]?.pending?.lines).toEqual(["added: one.md"]);
      expect(await waitingIn(h, rex)).toEqual([]);
    });

    it("says nothing twice when a run was left and only its claim could not be written", async () => {
      const { rex, inbox, look, add, why, folder } = await byHand();
      await add("one.md");
      const leave = inbox.leave.bind(inbox);
      vi.spyOn(inbox, "leave").mockImplementationOnce(async (...args) => {
        const message = await leave(...args);
        await chmod(folder, 0o500);
        return message;
      });
      await look(10_000);
      await chmod(folder, 0o700);
      // The folder took no change, so the lock's file is still there as well.
      await rm(h.of(rex, "jobs.json.lock"), { force: true });
      expect(await why()).toContain("It is tried again in a minute.");
      expect((await keptTriggers(h, rex))[0]?.fireCount).toBe(0);
      await look(60_000);
      expect((await keptTriggers(h, rex))[0]).toMatchObject({ fireCount: 1, pending: null });
      expect(await why()).toBeNull();
      expect((await waitingIn(h, rex)).map((m) => m.happened?.lines)).toEqual([["added: one.md"]]);
    });

    it("drops with a late claim only what that run was told of, not what happened since", async () => {
      const { rex, made, engine, inbox } = await byHand();
      // Left by a process that died before its claim was written.
      const id = triggerRunId(rex, made);
      const run = { cause: "trigger" as const, from: null };
      const job = { id: made.id, name: made.job.name, schedule: "x" };
      const happened = { lines: ["added: one.md"], more: 0, at: 1 };
      await engine.runner.triggers.close();
      const jobs = await readFile(h.of(rex, "jobs.json"), "utf8");
      const held = JSON.parse(jobs) as { triggers: { pending: unknown }[] };
      for (const one of held.triggers) one.pending = happened;
      await writeFile(h.of(rex, "jobs.json"), JSON.stringify(held), { mode: 0o600 });
      await inbox.leave(rex, made.prompt, { ...run, job }, { id, mode: "default", happened });

      const watch = fakeWatch();
      const next = h.newEngine({
        dawgRuns: { triggers: { watchFolder: watch } },
        ...(sandbox ? {} : { sandboxAvailability: noSandbox }),
      }).runner.triggers;
      await next.tick();
      await sleep(40);
      const folder = path.join(await realpath(h.home), "notes");
      await writeFile(path.join(folder, "two.md"), "x");
      watch.touch("two.md");
      await next.tick();
      await sleep(40);
      await next.close();
      expect((await keptTriggers(h, rex))[0]).toMatchObject({
        fireCount: 1,
        job: { lastRunId: id },
        pending: { lines: ["added: two.md"], more: 0 },
      });

      const last = h.newEngine({
        dawgRuns: { lookMs: 20, tickMs: 20, triggers: { watchFolder: fakeWatch() } },
        ...(sandbox ? {} : { sandboxAvailability: noSandbox }),
      });
      h.mock.addReplies(text("One."), text("Two."));
      last.runner.start();
      await reportOf(h, rex, id);
      const second = await until(async () => {
        const runId = (await keptTriggers(h, rex))[0]?.job.lastRunId;
        return runId === id || runId == null ? undefined : runId;
      }, "the next run");
      expect((await reportOf(h, rex, second)).report.outcome).toBe("finished");
      const said = userTexts(h.bodies().at(-1));
      expect(said).toContain("added: two.md");
      expect(said).not.toContain("added: one.md");
    });
  });

  describe("run now", () => {
    it("starts a run told that nothing happened, and gives one still waiting again", async () => {
      h = await startRuns({ sandbox, watchFolder: fakeWatch() });
      const rex = await h.make();
      const folder = await granted(h, rex);
      const { triggers } = h.engine.runner;
      const made = await triggers.make(rex, trigger(inFolder(folder)));
      await h.engine.dawgs.store.setSettings({ pauseAll: true });
      await looked();
      const run = await triggers.runNow(rex, made.id);
      expect((await triggers.runNow(rex, made.id)).runId).toBe(run.runId);
      expect(run.run).toMatchObject({ cause: "trigger", job: { name: "New notes" } });
      expect((await shownTriggers(h, rex))[0]?.trigger?.lastFiredAt).toBeNull();
      h.mock.addReplies(text("Nothing to say."));
      await h.engine.dawgs.store.setSettings({ pauseAll: false });
      await reportOf(h, rex, run.runId);
      const said = userTexts(h.bodies().at(-1));
      expect(said).toContain("This time nothing happened");
      expect(said).not.toContain(TRIGGERS.happenedHead);
    });
  });

  describe("changing one", () => {
    it("leaves what happened to its old event behind", async () => {
      const watch = fakeWatch();
      h = await startRuns({ sandbox, watchFolder: watch });
      const rex = await h.make();
      const folder = await granted(h, rex);
      const other = await granted(h, rex, "letters");
      const { triggers } = h.engine.runner;
      const made = await triggers.make(rex, trigger(inFolder(folder)));
      await watched(h, rex);
      await looked();
      await writeFile(path.join(folder, "one.md"), "x");
      watch.touch("one.md");
      await looked();
      const replaces = triggers.shown(rex, made);
      await triggers.make(rex, trigger(inFolder(other), { replaces }));
      await looked();
      await watched(h, rex);
      h.advanceClock(HOUR);
      await looked();
      expect(await waitingIn(h, rex)).toEqual([]);
      expect((await keptTriggers(h, rex))[0]).toMatchObject({ fireCount: 0, pending: null });
    });

    it("asks on the card, keeps its event when none is given, and never undoes a newer change", async () => {
      h = await startRuns({ sandbox, watchFolder: fakeWatch() });
      const rex = await h.make();
      const folder = await granted(h, rex);
      const other = await granted(h, rex, "papers");
      const { triggers } = h.engine.runner;
      const made = await triggers.make(rex, trigger(inFolder(folder), { mode: "default" }));
      const ask = async (chat: SessionRuntime, args: Record<string, unknown>) => {
        h.mock.addReplies(toolCall("CronCreate", { job: made.id, name: "New notes", ...args }));
        const turn = chat.run(say("Change it."));
        return { turn, request: await requestOf(chat) };
      };
      const first = await h.engine.chats.open(rex, MAIN);
      const second = await h.engine.chats.open(rex, NEW);
      const a = await ask(first, { prompt: "List them.", folder: other });
      expect(a.request.title).toBe("Rex wants to change the job New notes");
      expect(a.request.dawgJob).toMatchObject({
        trigger: { kind: "folder", path: other },
        replaces: { jobId: made.id, prompt: PROMPT, trigger: { kind: "folder", path: folder } },
      });
      // No event given: the job's own.
      const b = await ask(second, { prompt: "Count them." });
      expect(b.request.dawgJob?.trigger).toEqual({ kind: "folder", path: folder, own: false });
      h.mock.addReplies(text("Changed."));
      second.respondPermission(b.request.requestId, { behavior: "allow", scope: "once" });
      await b.turn;
      const [newer] = await keptTriggers(h, rex);
      expect(newer).toMatchObject({ id: made.id, prompt: "Count them.", event: inFolder(folder) });
      h.mock.addReplies(text("I will ask again."));
      first.respondPermission(a.request.requestId, { behavior: "allow", scope: "once" });
      await a.turn;
      expect(resultIn(h, first.id)).toContain("has changed since this card was shown");
      expect(await keptTriggers(h, rex)).toEqual([newer]);
    });

    it("leaves jobs by time exactly as they were, and neither kind turns into the other", async () => {
      h = await startRuns({ sandbox, watchFolder: fakeWatch() });
      const rex = await h.make();
      const { jobs, triggers } = h.engine.runner;
      await homeOf(h, rex);
      await h.engine.dawgs.store.setSettings({ pauseAll: true });
      const timed = await jobs.make(rex, {
        name: "Morning",
        cron: "0 10 * * *",
        prompt: "Look.",
        recurring: true,
        mode: "default",
        sessionId: "s-chat",
        replaces: null,
      });
      const before = await readFile(h.of(rex, "jobs.json"), "utf8");
      const made = await triggers.make(rex, trigger({ kind: "folder", own: true, path: "" }));
      const both = JSON.parse(await readFile(h.of(rex, "jobs.json"), "utf8"));
      expect(both.tasks).toEqual(JSON.parse(before).tasks);
      expect(both.triggers).toHaveLength(1);
      await triggers.remove(rex, made.id);
      // With no trigger left, the file holds what it held before there was one.
      const after = JSON.parse(await readFile(h.of(rex, "jobs.json"), "utf8"));
      expect(after).toEqual(JSON.parse(before));
      expect(Object.keys(after)).toEqual(["version", "folder", "tasks"]);

      const again = await triggers.make(rex, trigger({ kind: "folder", own: true, path: "" }));
      const chat = await h.engine.chats.open(rex, MAIN);
      h.mock.addReplies(
        toolCall("CronCreate", { job: timed.id, prompt: "x", folder: "." }, { id: "a" }),
        toolCall(
          "CronCreate",
          { job: again.id, prompt: "x", cron: "0 9 * * *", durable: true },
          { id: "b" },
        ),
        text("Neither."),
      );
      await chat.run(say("Change them."));
      expect(resultIn(h, chat.id, "a")).toBe(`Error: ${TRIGGERS.kindStays("Morning")}`);
      expect(resultIn(h, chat.id, "b")).toBe(`Error: ${TRIGGERS.kindStays("New notes")}`);
    });
  });

  describe("what cannot be asked for", () => {
    it.each([
      ["nothing that starts it", { prompt: "x" }, TRIGGERS.noCron],
      ["two things", { prompt: "x", cron: "0 9 * * *", folder: "." }, TRIGGERS.oneOnly],
      ["durable: false", { prompt: "x", folder: ".", durable: false }, TRIGGERS.notDurable],
      ["recurring: false", { prompt: "x", folder: ".", recurring: false }, TRIGGERS.notOnce],
      ["a pull request alone", { prompt: "x", pull_request: 3 }, TRIGGERS.pullRequestAlone],
      ["a repository alone", { prompt: "x", repository: "." }, TRIGGERS.repositoryAlone],
      [
        "a command that hides text",
        { prompt: "x", command: "echo \u202etxt.exe" },
        TRIGGERS.hiddenIn("command"),
      ],
      [
        "a command that changes a dawg",
        { prompt: "x", command: "dawg dawgs edit rex --role Boss" },
        TRIGGERS.commandChangesDawgs,
      ],
      [
        "a copy that is none",
        { prompt: "x", pull_request: 3, repository: "nope" },
        TRIGGERS.noRepository("nope"),
      ],
      ["no prompt", { prompt: " ", folder: "." }, JOBS.emptyPrompt],
    ])("%s", async (_what, args, why) => {
      h = await startRuns({ sandbox, watchFolder: fakeWatch() });
      const rex = await h.make();
      const chat = await h.engine.chats.open(rex, MAIN);
      h.mock.addReplies(toolCall("CronCreate", args), text("I could not."));
      await chat.run(say("Watch that."));
      expect(resultIn(h, chat.id)).toBe(`Error: ${why}`);
      expect(h.events.some((e) => e.event === "permission.requested")).toBe(false);
    });

    it("a folder the dawg may not read", async () => {
      h = await startRuns({ sandbox, watchFolder: fakeWatch() });
      const rex = await h.make();
      const folder = path.join(h.root, "private");
      await mkdir(folder);
      const chat = await h.engine.chats.open(rex, MAIN);
      h.mock.addReplies(toolCall("CronCreate", { prompt: "x", folder }), text("I could not."));
      await chat.run(say("Watch that."));
      expect(resultIn(h, chat.id)).toContain("You may not read");
      expect(await keptTriggers(h, rex)).toEqual([]);
    });
  });

  describe("how many", () => {
    const watching = (n: number) => trigger({ kind: "command", command: `tail -F ${n}.log` });

    it("five watch commands a dawg and ten in all, said on the card and at the yes", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const scout = await h.make({ name: "Scout" });
      const moose = await h.make({ name: "Moose" });
      await h.engine.dawgs.store.setSettings({ pauseAll: true });
      const { triggers, jobs } = h.engine.runner;
      for (let i = 0; i < 4; i += 1) await triggers.make(rex, watching(i));
      // The card is shown while there is room, and the last place is taken before the yes.
      const chat = await h.engine.chats.open(rex, MAIN);
      h.mock.addReplies(
        toolCall("CronCreate", { prompt: "x", command: "tail -F late.log" }),
        text("There is no room."),
      );
      const turn = chat.run(say("Watch the late log too."));
      const request = await requestOf(chat);
      expect(request.dawgJob?.problems).toEqual({});
      await triggers.make(rex, watching(4));
      const full = TRIGGERS.tooManyCommands("Rex", 5);
      const yes = { behavior: "allow", scope: "once" } as const;
      await expect(checkJobAnswer(chat, request.requestId, yes, jobs, triggers)).rejects.toThrow(
        full,
      );
      // The card stays. A yes that reaches the tool all the same makes nothing.
      expect(chat.pending()).toHaveLength(1);
      chat.respondPermission(request.requestId, yes);
      await turn;
      expect(resultIn(h, chat.id)).toBe(`Error: The job was not made: ${full}`);

      h.mock.addReplies(toolCall("CronCreate", { prompt: "x", command: "tail -F b.log" }));
      const next = await h.engine.chats.open(rex, NEW);
      void next.run(say("Another.")).catch(() => {});
      expect((await requestOf(next)).dawgJob?.problems).toEqual({ trigger: full });

      for (let i = 0; i < 5; i += 1) await triggers.make(scout, watching(i));
      await expect(triggers.make(moose, watching(0))).rejects.toThrow(
        TRIGGERS.tooManyCommandsInAll(10),
      );
      // A folder takes no place of theirs.
      await homeOf(h, moose);
      await triggers.make(moose, trigger({ kind: "folder", own: true, path: "" }));
    });

    it("two yeses at once take one last place", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const scout = await h.make({ name: "Scout" });
      const moose = await h.make({ name: "Moose" });
      await h.engine.dawgs.store.setSettings({ pauseAll: true });
      const { triggers } = h.engine.runner;
      for (let i = 0; i < 5; i += 1) await triggers.make(rex, watching(i));
      for (let i = 0; i < 4; i += 1) await triggers.make(scout, watching(i));
      const both = await Promise.allSettled([
        triggers.make(scout, watching(9)),
        triggers.make(moose, watching(9)),
      ]);
      expect(both.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
    });
  });

  it("a storm makes one waiting run at a time, and never passes the day's limit", async () => {
    const watch = fakeWatch();
    h = await startRuns({ sandbox, watchFolder: watch });
    const rex = await h.make();
    const folder = await granted(h, rex);
    await h.engine.dawgs.store.setSettings({ budgets: { runsPerDay: 3 } });
    await h.engine.runner.triggers.make(rex, trigger(inFolder(folder)));
    await watched(h, rex);
    await looked();
    h.mock.addReplies(...Array.from({ length: 10 }, () => text("Read.")));
    // The day is full when its three runs have ended and another waits behind them. A run's line is
    // in the activity a moment before its message leaves the inbox, so the one that waits must be
    // another run than those.
    const full = async () => {
      const ended = new Set((await activityOf(h, rex)).map((line) => line.runId));
      const waiting = await waitingIn(h, rex);
      return ended.size >= 3 && waiting.length === 1 && !waiting.some(({ id }) => ended.has(id));
    };
    let most = 0;
    const round = async (i: number) => {
      const names = Array.from({ length: 5 }, (_, n) => `s-${i}-${n}.md`);
      for (const name of names) await writeFile(path.join(folder, name), "x");
      watch.touch(...names);
      h.advanceClock(20_000);
      await h.engine.runner.look();
      most = Math.max(most, (await waitingIn(h, rex)).length);
    };
    for (let i = 0; i < 60; i += 1) await round(i);
    // Then the storm goes on until the day is full. It used to end after those sixty rounds whatever
    // had come of it. A fast machine fills the day by about the fortieth. But where the first two
    // runs outlasted the sixty rounds (one write that is slow to reach the disk does it), the third
    // run was made after the last round, of all that was left: nothing came after it to make a
    // fourth of, so the day was never full, however long the test waited.
    // Never so many rounds that the engine's clock, moved 20 seconds in each, leaves the day.
    const giveUp = Date.now() + 20_000;
    for (let i = 60; !(await full()); i += 1) {
      if (i >= 1_000 || Date.now() > giveUp) {
        throw new Error("timed out waiting for the day to be full");
      }
      await round(i);
    }
    await looked();
    expect(most).toBeLessThanOrEqual(1);
    const ended = await activityOf(h, rex);
    expect(ended.filter((l) => l.report.outcome === "finished")).toHaveLength(3);
    expect(await waitingIn(h, rex)).toHaveLength(1);
    const held = await watched(h, rex, (job) => job.trigger?.held != null);
    expect(held.trigger?.held).toContain("today's limit of 3 runs");
    // Tomorrow there is room again, and everything gathered since is one run more, then the next.
    h.advanceClock(DAY);
    await until(async () => ((await activityOf(h, rex)).length > 3 ? true : undefined));
  });
});

const noSandbox = () => ({
  available: false,
  reason: "switched off for this test",
  warnings: [],
});
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
