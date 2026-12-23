/**
 * Phase 6, milestone 15: jobs, whole, against the scripted model. A dawg asks for one in a chat and
 * only the person's yes on the card makes it; it fires on the engine's clock into the dawg's inbox
 * with no chat open, and its run reports under the job's name. A time missed makes one run, and a
 * paused job, a paused dawg and "Pause all" start nothing.
 */
import { readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { DAWG_RUN_LIMITS, type PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type GateClock, realGateClock } from "../model/gate.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { MAIN, NEW, say } from "./__fixtures__/chats.ts";
import { activityOf, reportOf, runBecomes, startRuns } from "./__fixtures__/runs.ts";
import { checkJobAnswer } from "./job-tool.ts";
import { jobRun, jobRunId, type NewJob } from "./jobs.ts";
import { JOBS, RUNS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const HOUR = 60 * 60_000;
const PROMPT = "Check the dependencies for new versions, and say which ones matter.";

/** A job as the person's yes on a card makes it. */
const job = (input: Partial<NewJob> = {}): NewJob => ({
  name: "Dependency check",
  cron: "0 10 * * *",
  prompt: PROMPT,
  recurring: true,
  mode: "default",
  sessionId: "s-weekly",
  replaces: null,
  ...input,
});

/** The next permission request of a chat. */
async function requestOf(chat: SessionRuntime): Promise<PermissionRequest> {
  const { payload } = await h.waitFor(
    (e) => e.event === "permission.requested" && e.payload.sessionId === chat.id,
  );
  return payload.request as PermissionRequest;
}

function resultOf(session: string, toolName: string): string {
  const finished = h
    .ofType(session, "tool.finished")
    .filter((e) => e.payload.toolName === toolName)
    .at(-1)?.payload as { content?: { text?: string }[] } | undefined;
  return (finished?.content ?? []).map((part) => part.text ?? "").join("");
}

/** Two whole looks of the runner, so every job that could fire has. */
async function looked(): Promise<void> {
  await h.engine.runner.look();
  await h.engine.runner.look();
}

/** The messages waiting in a dawg's inbox. */
async function inbox(dawgId: string): Promise<string[]> {
  const names = await readdir(h.of(dawgId, "inbox")).catch(() => [] as string[]);
  return names.filter((name) => /^\d{15}-r-/.test(name));
}

const userTexts = (body: { messages: { role: string; content: unknown }[] } | undefined) =>
  JSON.stringify(body?.messages.filter((m) => m.role === "user") ?? []);

/**
 * Every test runs twice: with the sandbox as this machine has it, and with none, as on a Linux CI
 * runner, where a confined dawg's tools and commands do not run.
 */
describe.each([
  { sandbox: true, where: "with the sandbox" },
  { sandbox: false, where: "where the sandbox cannot run" },
])("$where", ({ sandbox }) => {
  describe("a job made by asking", () => {
    it("fires on the clock with no chat open, and reports under its name", async () => {
      // The chat's turn holds background work back a while: that clock moves on with the engine's.
      let moved = 0;
      const gateClock: GateClock = {
        now: () => performance.now() + moved,
        after: (ms, fn) => realGateClock.after(ms, fn),
      };
      h = await startRuns({ sandbox, gateClock });
      const rex = await h.make();
      h.mock.addReplies(
        toolCall("CronCreate", {
          cron: "0 10 * * *",
          prompt: PROMPT,
          durable: true,
          name: "Dependency check",
        }),
        text("It is in my Jobs."),
      );
      const chat = await h.engine.chats.open(rex, MAIN);
      const turn = chat.run(say("Every morning, check the dependencies for me."));
      const request = await requestOf(chat);
      expect(request).toMatchObject({
        toolName: "CronCreate",
        title: "Rex wants to run this every day at 10:00",
        reason: JOBS.reason("Rex"),
        suggestions: [],
        onceOnly: true,
      });
      expect(request.dawgJob).toMatchObject({
        by: { dawgId: rex, name: "Rex" },
        name: "Dependency check",
        cron: "0 10 * * *",
        schedule: "every day at 10:00",
        recurring: true,
        prompt: PROMPT,
        mode: "default",
        writtenOut: [],
        replaces: null,
        problems: {},
      });
      // Nothing is made before the person's yes; the roster says what Rex waits on.
      expect((await h.engine.runner.jobs.read(rex)).jobs).toEqual([]);
      const { dawgs } = await h.engine.dawgs.list();
      expect(dawgs[0]).toMatchObject({ state: "needs-you", stateDetail: "a new job" });

      // The person names it on the card.
      chat.respondPermission(request.requestId, {
        behavior: "allow",
        scope: "once",
        updatedInput: { name: "Morning check" },
      });
      await turn;
      expect(resultOf(chat.id, "CronCreate")).toContain('The person made the job "Morning check"');
      const [made] = (await h.engine.runner.jobs.read(rex)).jobs;
      expect(made).toMatchObject({
        cron: "0 10 * * *",
        prompt: PROMPT,
        recurring: true,
        expiresAt: null,
        mode: "default",
        sessionId: chat.id,
        job: { name: "Morning check", paused: false, lastRunId: null },
      });
      const raw = JSON.parse(await readFile(h.of(rex, "jobs.json"), "utf8"));
      expect(raw).toMatchObject({ version: 1, folder: rex });

      // No chat is open, and the clock passes its time.
      await chat.close();
      expect(h.engine.openSessions()).toEqual([]);
      h.mock.addReplies(text("Two packages have updates."));
      moved += 2 * HOUR;
      h.advanceClock(2 * HOUR);
      const runId = await until(
        async () => (await h.engine.runner.jobs.read(rex)).jobs[0]?.job.lastRunId ?? undefined,
      );
      const line = await reportOf(h, rex, runId);
      expect(line.run).toEqual({
        cause: "job",
        from: null,
        job: { id: made?.id, name: "Morning check", schedule: "every day at 10:00" },
      });
      expect(line.asked).toBe(PROMPT);
      expect(line.report).toMatchObject({
        outcome: "finished",
        answer: "Two packages have updates.",
      });
      const sessionId = line.sessionId as string;
      const started = h.ofType(sessionId, "turn.started")[0] as LoggedEvent;
      expect(started.payload.dawgRun).toEqual(line.run);
      // The run is told it is the job, by its name, before the prompt, never as the person.
      const said = userTexts(h.bodies().at(-1));
      expect(said).toContain('your job \\"Morning check\\"');
      expect(said.indexOf("not the person talking")).toBeLessThan(said.indexOf(PROMPT));

      // It moved on to tomorrow, and its last run is the one that reported.
      const { jobs } = await h.engine.runner.jobs.list(rex, {
        runs: (id) => h.engine.runner.runs(id),
        chatTitle: async () => null,
      });
      expect(jobs[0]?.lastRun).toMatchObject({ runId, status: "ended" });
      expect(jobs[0]?.nextAt).toBeGreaterThan(h.engine.runner.jobs.now());
      // Its work log names the job.
      const logs = await readdir(h.of(rex, "memory", "log"));
      const log = await readFile(h.of(rex, "memory", "log", logs[0] as string), "utf8");
      expect(log).toContain("Job: Morning check");
    });

    it("is changed on the same card, which never loosens its mode (review)", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const made = await h.engine.runner.jobs.make(rex, job());
      // The person has since made Rex freer; the job was approved asking first.
      await h.engine.dawgs.store.update(rex, { mode: "acceptEdits" });
      h.mock.addReplies(
        toolCall("CronCreate", {
          cron: "30 7 * * *",
          prompt: "Check them, and the lock file too.",
          durable: true,
          name: "Dependency check",
          job: made.id,
        }),
        text("Changed."),
      );
      const chat = await h.engine.chats.open(rex, MAIN);
      expect(chat.mode).toBe("acceptEdits");
      const turn = chat.run(say("Check the lock file too, and earlier."));
      const request = await requestOf(chat);
      expect(request.title).toBe("Rex wants to change the job Dependency check");
      expect(request.dawgJob).toMatchObject({
        mode: "default",
        replaces: { jobId: made.id, prompt: PROMPT, mode: "default" },
      });
      chat.respondPermission(request.requestId, { behavior: "allow", scope: "once" });
      await turn;
      const [changed] = (await h.engine.runner.jobs.read(rex)).jobs;
      expect(changed).toMatchObject({
        id: made.id,
        cron: "30 7 * * *",
        prompt: "Check them, and the lock file too.",
        mode: "default",
      });
    });

    it("is left as a newer card made it, whatever an older card's yes says (second look)", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const { jobs } = h.engine.runner;
      const mode = async (to: "default" | "acceptEdits") => {
        await h.engine.dawgs.store.update(rex, { mode: to });
        h.engine.chats.modeChanged(rex, to);
      };
      await mode("acceptEdits");
      const made = await jobs.make(rex, job({ mode: "acceptEdits" }));
      const change = (prompt: string) =>
        toolCall("CronCreate", {
          cron: "0 10 * * *",
          prompt,
          durable: true,
          name: "Dependency check",
          job: made.id,
        });
      const ask = async (chat: SessionRuntime, prompt: string) => {
        h.mock.addReplies(change(prompt));
        const turn = chat.run(say("Change it."));
        return { turn, request: await requestOf(chat) };
      };
      const yes = { behavior: "allow", scope: "once" } as const;
      // Card A waits, in the freer mode; B, in another chat, makes the job stricter.
      const first = await h.engine.chats.open(rex, MAIN);
      const a = await ask(first, "Check them all.");
      expect(a.request.dawgJob?.mode).toBe("acceptEdits");
      await mode("default");
      const other = await h.engine.chats.open(rex, NEW);
      const b = await ask(other, "Check them, and change nothing.");
      h.mock.addReplies(text("Changed."));
      other.respondPermission(b.request.requestId, yes);
      await b.turn;
      const [stricter] = (await jobs.read(rex)).jobs;
      expect(stricter).toMatchObject({
        mode: "default",
        prompt: "Check them, and change nothing.",
      });
      // A's yes comes last: it changes nothing, and Rex hears why.
      await mode("acceptEdits");
      h.mock.addReplies(text("I will ask again."));
      first.respondPermission(a.request.requestId, yes);
      await a.turn;
      expect(resultOf(first.id, "CronCreate")).toContain("The job was not changed");
      expect(resultOf(first.id, "CronCreate")).toContain("has changed since this card was shown");
      expect((await jobs.read(rex)).jobs).toEqual([stricter]);
    });

    it("is never made when the person says no, and the dawg hears what they said", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      h.mock.addReplies(
        toolCall("CronCreate", { cron: "0 9 * * 1", prompt: PROMPT, durable: true }),
        text("Then I will not."),
      );
      const chat = await h.engine.chats.open(rex, MAIN);
      const turn = chat.run(say("Check them every Monday."));
      const request = await requestOf(chat);
      // No name given: the prompt's first words.
      expect(request.dawgJob?.name).toBe("Check the dependencies for new versions, and say");
      chat.respondPermission(request.requestId, { behavior: "deny", message: "Not weekly." });
      await turn;
      expect(resultOf(chat.id, "CronCreate")).toBe(
        'The person did not make the job. They said: "Not weekly."',
      );
      expect((await h.engine.runner.jobs.read(rex)).jobs).toEqual([]);
    });
  });

  describe("a time missed", () => {
    it("runs once, however many times were missed, and says so", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      // Paused all while the hours go by: dawg-code closed, as far as the job can tell.
      await h.engine.dawgs.store.setSettings({ pauseAll: true });
      const made = await h.engine.runner.jobs.make(rex, job({ cron: "0 * * * *" }));
      h.advanceClock(5 * HOUR);
      await looked();
      expect(await inbox(rex)).toEqual([]);
      h.mock.addReplies(text("Checked once."));
      await h.engine.dawgs.store.setSettings({ pauseAll: false });
      const runId = await until(async () => {
        const kept = (await h.engine.runner.jobs.read(rex)).jobs[0];
        return kept?.job.lastRunId ?? undefined;
      });
      const line = await reportOf(h, rex, runId);
      expect(line.report.outcome).toBe("finished");
      const [kept] = (await h.engine.runner.jobs.read(rex)).jobs;
      expect(kept?.job.caughtUp?.missed).toBeGreaterThanOrEqual(5);
      expect(kept?.nextFireAt).toBeGreaterThan(h.engine.runner.jobs.now());
      // One run, not five.
      await looked();
      expect((await activityOf(h, rex)).filter((l) => l.run.job?.id === made.id)).toHaveLength(1);
    });

    it("a one-off missed for over 7 days ends, with a line saying why", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      await h.engine.dawgs.store.setSettings({ pauseAll: true });
      await h.engine.runner.jobs.make(rex, job({ cron: "30 11 20 11 *", recurring: false }));
      h.advanceClock(9 * 24 * HOUR);
      const line = await until(async () => (await activityOf(h, rex))[0]);
      expect(line.report).toMatchObject({ outcome: "failed", why: JOBS.missedLong(7) });
      expect(line.run.job?.name).toBe("Dependency check");
      expect((await h.engine.runner.jobs.read(rex)).jobs).toEqual([]);
    });
  });

  describe("nothing starts", () => {
    it.each([
      ["a paused job", "job"],
      ["a paused dawg", "dawg"],
      ["Pause all", "all"],
    ] as const)("for %s, and its run comes once it goes on", async (_what, paused) => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const made = await h.engine.runner.jobs.make(rex, job({ cron: "0 * * * *" }));
      if (paused === "job") await h.engine.runner.jobs.update(rex, made.id, { paused: true });
      if (paused === "dawg") await h.engine.dawgs.store.update(rex, { paused: true });
      if (paused === "all") await h.engine.dawgs.store.setSettings({ pauseAll: true });
      h.advanceClock(3 * HOUR);
      await looked();
      expect(await inbox(rex)).toEqual([]);
      expect(await activityOf(h, rex)).toEqual([]);
      h.mock.addReplies(text("Done."));
      if (paused === "job") {
        // A paused job's next time is planned afresh: what it missed while paused is let go.
        const resumed = await h.engine.runner.jobs.update(rex, made.id, { paused: false });
        expect(resumed.nextFireAt).toBeGreaterThan(h.engine.runner.jobs.now());
        await looked();
        expect(await inbox(rex)).toEqual([]);
        return;
      }
      if (paused === "dawg") await h.engine.dawgs.store.update(rex, { paused: false });
      if (paused === "all") await h.engine.dawgs.store.setSettings({ pauseAll: false });
      const runId = await until(
        async () => (await h.engine.runner.jobs.read(rex)).jobs[0]?.job.lastRunId ?? undefined,
      );
      expect((await reportOf(h, rex, runId)).report.outcome).toBe("finished");
    });
  });

  it("does not fire what came due after the person paused, on a look begun before", async () => {
    h = await startRuns({ sandbox });
    await h.engine.runner.close();
    const rex = await h.make();
    const { jobs } = h.engine.runner;
    await jobs.make(rex, job({ cron: "0 * * * *" }));
    // The look reads that nothing is paused; then the person pauses all, and the hour comes.
    const { store } = h.engine.dawgs;
    const read = store.settings.bind(store);
    vi.spyOn(store, "settings").mockImplementationOnce(async () => {
      const settings = await read();
      await store.setSettings({ pauseAll: true });
      h.advanceClock(2 * HOUR);
      return settings;
    });
    await jobs.tick();
    expect(await inbox(rex)).toEqual([]);
  });

  describe("a crash, and two at once (review)", () => {
    it.each(["before", "after"] as const)(
      "loses no run, and makes no second, when Dawg Code dies just %s leaving it",
      async (when) => {
        h = await startRuns({ sandbox });
        await h.engine.runner.close();
        const rex = await h.make();
        const { inbox: box, jobs } = h.engine.runner;
        const made = await jobs.make(rex, job({ cron: "0 * * * *" }));
        h.advanceClock(2 * HOUR);
        // The process stops here for good: this look never goes on.
        const leave = box.leave.bind(box);
        const died = new Promise<void>((resolve) => {
          vi.spyOn(box, "leave").mockImplementation(async (...args) => {
            if (when === "after") await leave(...args);
            resolve();
            return new Promise(() => {});
          });
        });
        void jobs.tick();
        await died;
        // A dead process's lock is taken over; this one still lives, so its lock is taken away.
        await rm(h.of(rex, "jobs.json.lock"), { force: true });

        const again = h.newEngine({ dawgRuns: { lookMs: 20, tickMs: 20 } });
        h.mock.addReplies(text("Done once."));
        again.runner.start();
        const runId = jobRunId(rex, made);
        const line = await reportOf(h, rex, runId);
        expect(line.report.outcome).toBe("finished");
        await until(async () =>
          (await again.runner.jobs.read(rex)).jobs[0]?.fireCount === 1 ? true : undefined,
        );
        await again.runner.look();
        const [kept] = (await again.runner.jobs.read(rex)).jobs;
        expect(kept).toMatchObject({ fireCount: 1, job: { lastRunId: runId } });
        expect(kept?.nextFireAt).toBeGreaterThan(again.runner.jobs.now());
        expect((await activityOf(h, rex)).filter((l) => l.run.job?.id === made.id)).toHaveLength(1);
        await again.close();
      },
    );

    it.each(["Run now", "its time"] as const)(
      "leaves one run when the other comes while %s leaves one",
      async (first) => {
        h = await startRuns({ sandbox });
        await h.engine.runner.close();
        const rex = await h.make();
        const { inbox: box, jobs } = h.engine.runner;
        const made = await jobs.make(rex, job({ cron: "0 * * * *" }));
        h.advanceClock(2 * HOUR);
        const both = {
          "Run now": () => jobs.runNow(rex, made.id),
          "its time": () => jobs.tick(),
        };
        const second = first === "Run now" ? "its time" : "Run now";
        // The second comes just as the first is to leave its run, and has time to finish if
        // nothing holds it back: what holds it is the file's lock.
        const leave = box.leave.bind(box);
        let other: Promise<unknown> = Promise.resolve();
        vi.spyOn(box, "leave").mockImplementationOnce(async (...args) => {
          other = both[second]();
          await Promise.race([other, new Promise((resolve) => setTimeout(resolve, 400))]);
          return leave(...args);
        });
        await both[first]();
        await other;
        expect(await inbox(rex)).toHaveLength(1);
        await jobs.tick();
        expect(await inbox(rex)).toHaveLength(1);
      },
    );

    it("counts a time once, when the clock is set back onto it (second look)", async () => {
      h = await startRuns({ sandbox });
      await h.engine.runner.close();
      const rex = await h.make();
      const { jobs } = h.engine.runner;
      const made = await jobs.make(rex, job());
      h.advanceClock(2 * HOUR);
      await jobs.tick();
      const [fired] = (await jobs.read(rex)).jobs;
      expect(fired).toMatchObject({ fireCount: 1, job: { lastRunId: jobRunId(rex, made) } });
      h.advanceClock(-2 * HOUR);
      await jobs.update(rex, made.id, { paused: true });
      const resumed = await jobs.update(rex, made.id, { paused: false });
      expect(resumed.nextFireAt).toBe(made.nextFireAt);
      h.advanceClock(2 * HOUR);
      await jobs.tick();
      expect(await inbox(rex)).toEqual([]);
      const [kept] = (await jobs.read(rex)).jobs;
      expect(kept).toMatchObject({
        nextFireAt: fired?.nextFireAt,
        fireCount: 1,
        lastFiredAt: fired?.lastFiredAt,
        job: fired?.job,
      });
    });

    it("still runs a one-off whose run was left, then taken out by a pause (second look)", async () => {
      h = await startRuns({ sandbox });
      await h.engine.runner.close();
      const rex = await h.make();
      const { inbox: box, jobs } = h.engine.runner;
      const made = await jobs.make(rex, job({ cron: "30 11 20 11 *", recurring: false }));
      h.advanceClock(4 * HOUR);
      // As far as a process that died before its claim got.
      await box.leave(rex, made.prompt, jobRun(made), { id: jobRunId(rex, made) });
      await jobs.update(rex, made.id, { paused: true });
      expect(await inbox(rex)).toEqual([]);
      await jobs.update(rex, made.id, { paused: false });
      await jobs.tick();
      const [left, ...more] = await inbox(rex);
      expect(left).toContain(jobRunId(rex, made, 1));
      expect(more).toEqual([]);
      expect((await jobs.read(rex)).jobs).toEqual([]);
    });

    it("moves on, counting no firing, when a run of it already waits", async () => {
      h = await startRuns({ sandbox });
      await h.engine.runner.close();
      const rex = await h.make();
      const { jobs } = h.engine.runner;
      const made = await jobs.make(rex, job({ cron: "0 * * * *" }));
      const run = await jobs.runNow(rex, made.id);
      h.advanceClock(2 * HOUR);
      await jobs.tick();
      expect(await inbox(rex)).toHaveLength(1);
      const [kept] = (await jobs.read(rex)).jobs;
      expect(kept?.nextFireAt).toBeGreaterThan(jobs.now());
      expect(kept).toMatchObject({
        fireCount: 0,
        lastFiredAt: null,
        job: { lastRunId: run.runId, caughtUp: null },
      });
    });
  });

  it("counts every time missed in the 7 days, past a thousand (review)", async () => {
    h = await startRuns({ sandbox });
    await h.engine.runner.close();
    const rex = await h.make();
    const { jobs } = h.engine.runner;
    await jobs.make(rex, job({ cron: "* * * * *" }));
    h.advanceClock(2 * 24 * HOUR);
    await jobs.tick();
    const [kept] = (await jobs.read(rex)).jobs;
    expect(kept?.job.caughtUp?.missed).toBeGreaterThan(2 * 24 * 60 - 5);
    expect(await inbox(rex)).toHaveLength(1);
  });

  it("is not changed, deleted or run through a folder swapped for a link (review)", async () => {
    h = await startRuns({ sandbox });
    await h.engine.runner.close();
    const rex = await h.make();
    const { jobs } = h.engine.runner;
    const made = await jobs.make(rex, job());
    // Swapped just after the store looked: the dawg was itself then.
    const { store } = h.engine.dawgs;
    vi.spyOn(store, "get").mockResolvedValue(await store.get(rex));
    const elsewhere = path.join(h.storeRoot, "elsewhere");
    await rename(h.of(rex), elsewhere);
    await symlink(elsewhere, h.of(rex));
    const file = path.join(elsewhere, "jobs.json");
    const before = await readFile(file, "utf8");
    const refusal = { code: "InvalidState", message: JOBS.jobsFolder("Rex") };
    await expect(jobs.update(rex, made.id, { paused: true })).rejects.toMatchObject(refusal);
    await expect(jobs.runNow(rex, made.id)).rejects.toMatchObject(refusal);
    await expect(jobs.remove(rex, made.id)).rejects.toMatchObject(refusal);
    await expect(jobs.make(rex, job())).rejects.toMatchObject(refusal);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("counts no firing for a run the inbox had no room for, and says so (review)", async () => {
    h = await startRuns({ sandbox });
    await h.engine.runner.close();
    const rex = await h.make();
    const made = await h.engine.runner.jobs.make(rex, job({ cron: "0 * * * *" }));
    for (let i = 0; i < DAWG_RUN_LIMITS.inboxMessages; i += 1) {
      await h.engine.runner.inbox.leave(rex, "Wait here.", { cause: "send", from: null });
    }
    h.advanceClock(2 * HOUR);
    await h.engine.runner.jobs.tick();
    const [line] = await activityOf(h, rex);
    expect(line).toMatchObject({
      runId: jobRunId(rex, made),
      report: { outcome: "failed", why: expect.stringContaining("could not be left") },
    });
    const [kept] = (await h.engine.runner.jobs.read(rex)).jobs;
    expect(kept).toMatchObject({
      fireCount: 0,
      lastFiredAt: null,
      job: { lastRunId: line?.runId, caughtUp: null },
    });
    expect(kept?.nextFireAt).toBeGreaterThan(h.engine.runner.jobs.now());
  });

  describe("a jobs file Dawg Code cannot read (review)", () => {
    it("is never set aside for a new job, nor fires, nor empties", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const newer = `${JSON.stringify({ version: 2, folder: rex, tasks: [], more: true })}\n`;
      await writeFile(h.of(rex, "jobs.json"), newer);
      const { problem } = await h.engine.runner.jobs.read(rex);
      expect(problem).toContain("is not used");
      h.mock.addReplies(
        toolCall("CronCreate", { cron: "0 9 * * 1", prompt: PROMPT, durable: true, name: "x" }),
        text("I could not."),
      );
      const chat = await h.engine.chats.open(rex, MAIN);
      const turn = chat.run(say("Check them every Monday."));
      // The card says why to the person; a yes is refused before it reaches the chat, and stays so
      // until the file is mended or removed.
      const request = await requestOf(chat);
      expect(request.dawgJob?.problems.jobs).toContain("No job can be made until you mend");
      const { jobs } = h.engine.runner;
      const yes = { behavior: "allow", scope: "once" } as const;
      await expect(checkJobAnswer(chat, request.requestId, yes, jobs)).rejects.toMatchObject({
        code: "InvalidState",
        message: expect.stringContaining("No job can be made until you mend"),
      });
      expect(chat.status).toBe("waiting");
      // One that comes all the same makes nothing.
      chat.respondPermission(request.requestId, yes);
      await turn;
      expect(resultOf(chat.id, "CronCreate")).toContain("The job was not made");
      await expect(h.engine.runner.jobs.make(rex, job())).rejects.toMatchObject({
        code: "InvalidState",
      });
      // The person's own client is told the reason too, never that Rex has no such job.
      const why = { code: "InvalidState", message: expect.stringContaining("is not used") };
      const id = "0a1b2c3d";
      await expect(jobs.update(rex, id, { paused: true })).rejects.toMatchObject(why);
      await expect(jobs.remove(rex, id)).rejects.toMatchObject(why);
      await expect(jobs.runNow(rex, id)).rejects.toMatchObject(why);
      expect(await readFile(h.of(rex, "jobs.json"), "utf8")).toBe(newer);
      expect((await readdir(h.of(rex))).filter((name) => name.includes("broken"))).toEqual([]);
    });
  });

  describe("Pause all", () => {
    it("stops a job's run at work, and the job starts nothing more until it is off", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const made = await h.engine.runner.jobs.make(rex, job({ cron: "0 * * * *" }));
      // A reply that never ends: the run stays at work until something stops it.
      h.mock.addReplies({ text: "Working", fault: { type: "stall", afterEvents: 1 } });
      const run = await h.engine.runner.jobs.runNow(rex, made.id);
      await runBecomes(h.engine, rex, run.runId, (r) => r.status === "working");
      await h.engine.dawgs.store.setSettings({ pauseAll: true });
      const stopped = await reportOf(h, rex, run.runId);
      expect(stopped.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedPausedAll });
      expect(stopped.run.job?.name).toBe("Dependency check");
      // Its message goes just after its report is written.
      await vi.waitFor(async () => expect(await inbox(rex)).toEqual([]), { timeout: 10_000 });
      // Its hours pass with Pause all on: nothing is left in the inbox.
      h.advanceClock(3 * HOUR);
      await looked();
      expect(await inbox(rex)).toEqual([]);
      expect(await activityOf(h, rex)).toHaveLength(1);
    });
  });

  describe("the person's own client", () => {
    it("runs a job now, once while it waits, and deleting it takes that run out", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const made = await h.engine.runner.jobs.make(rex, job());
      // Paused dawg: the run waits in the inbox.
      await h.engine.dawgs.store.update(rex, { paused: true });
      const first = await h.engine.runner.jobs.runNow(rex, made.id);
      expect(first).toMatchObject({ status: "queued", run: { cause: "job" } });
      expect(first.run.job?.id).toBe(made.id);
      const again = await h.engine.runner.jobs.runNow(rex, made.id);
      expect(again.runId).toBe(first.runId);
      expect(await inbox(rex)).toHaveLength(1);
      expect(await h.engine.runner.jobs.remove(rex, made.id)).toBe(true);
      expect(await inbox(rex)).toEqual([]);
      const [line] = await activityOf(h, rex);
      expect(line).toMatchObject({ runId: first.runId, report: { outcome: "stopped" } });
      expect(await h.engine.runner.jobs.remove(rex, made.id)).toBe(false);
    });

    it("changes the schedule, and refuses one that cannot be read, at its field", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const made = await h.engine.runner.jobs.make(rex, job());
      const moved = await h.engine.runner.jobs.update(rex, made.id, { cron: "30 8 * * 1" });
      expect(moved).toMatchObject({ cron: "30 8 * * 1", humanSchedule: "every Monday at 08:30" });
      expect(moved.prompt).toBe(PROMPT);
      await expect(
        h.engine.runner.jobs.update(rex, made.id, { cron: "every monday" }),
      ).rejects.toMatchObject({ code: "InvalidParams", data: { field: "cron" } });
    });
  });
});

async function until<T>(look: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const ends = Date.now() + timeoutMs;
  for (;;) {
    const found = await look();
    if (found !== undefined) return found;
    if (Date.now() > ends) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
