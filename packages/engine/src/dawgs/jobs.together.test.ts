/**
 * Phase 6, milestone 15 with milestones 14 and 17: a job's run beside handoffs that do not wait and
 * the copies in a dawg's Workspace. A job's run hands work on without waiting, as a chat may; a
 * dawg whose inbox holds both a job's run and a teammate's work runs each as what it is; "Pause
 * all" holds both, and a chain at work, and each then runs once; and what a job does in a copy of
 * the person's repository is on its branch in the Workspace, and nowhere in their repository.
 * A home that is a repository stops no job: nothing there asks but the dawg's own commands.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxHost } from "../sandbox/runtime.ts";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { MAIN, say } from "./__fixtures__/chats.ts";
import { bodiesOf, grantHandoffs, handoffsIn, laneFor, makeTeam } from "./__fixtures__/handoffs.ts";
import { personsRepository, treeHash } from "./__fixtures__/repositories.ts";
import { activityOf, askIn, reportOf, runBecomes, startRuns } from "./__fixtures__/runs.ts";
import { jobRunId, type NewJob } from "./jobs.ts";
import { GRANTS, JOBS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const HOUR = 60 * 60_000;
const job = (input: Partial<NewJob> = {}): NewJob => ({
  name: "Release watch",
  cron: "0 10 * * *",
  prompt: "Look for what changed, and have it checked.",
  recurring: true,
  mode: "default",
  sessionId: "s-chat",
  replaces: null,
  ...input,
});
const later = (to: string, message: string) => ({
  toolCalls: [{ id: `later-${to}`, name: "DawgSend", arguments: { to, message, wait: false } }],
});
const userTexts = (body: { messages: { role: string; content: unknown }[] } | undefined) =>
  JSON.stringify(body?.messages.filter((m) => m.role === "user") ?? []);
const inbox = async (dawgId: string) =>
  (await readdir(h.of(dawgId, "inbox")).catch(() => [] as string[])).filter((name) =>
    /^\d{15}-r-/.test(name),
  );

const sandboxRuns = new SandboxHost().availability().available;

/** Waits until a dawg's activity holds so many lines. */
async function linesOf(dawgId: string, count: number) {
  const until = Date.now() + 20_000;
  for (;;) {
    const lines = await activityOf(h, dawgId);
    if (lines.length >= count) return lines;
    if (Date.now() > until) throw new Error(`${lines.length} of ${count} lines`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe.each([
  { sandbox: true, where: "with the sandbox" },
  { sandbox: false, where: "where the sandbox cannot run" },
])("$where", ({ sandbox }) => {
  it("a job's run hands work on without waiting: the teammate's own run, and no chat is woken", async () => {
    h = await startRuns({ sandbox, share: true });
    const { rex, scout, biscuit } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    await grantHandoffs(h, scout, biscuit);
    const chat = await h.engine.chats.open(rex, MAIN);
    laneFor(h, "rex", "rex", later("scout", "Check the release."), text("Scout is on it."));
    // One hop, as from a chat: Scout cannot hand it on.
    laneFor(h, "scout", "scout", later("biscuit", "Write it."), text("Checked."));
    const made = await h.engine.runner.jobs.make(rex, job());
    h.advanceClock(2 * HOUR);
    const line = await reportOf(h, rex, jobRunId(rex, made));
    expect(line.run).toMatchObject({ cause: "job", job: { id: made.id, name: "Release watch" } });
    expect(line.report).toMatchObject({ outcome: "finished", answer: "Scout is on it." });

    const row = handoffsIn(h, line.sessionId as string)[0];
    const runId = row?.dawg?.runId as string;
    const handed = await reportOf(h, scout, runId);
    expect(handed.run).toEqual({
      cause: "handoff",
      from: { id: rex, name: "Rex", handle: "rex", sessionId: line.sessionId },
    });
    expect(handed.report).toMatchObject({ outcome: "finished", answer: "Checked." });
    const [toScout] = bodiesOf(h, "scout");
    expect(userTexts(toScout)).toContain("another dawg on your team, not from the person");
    expect(await activityOf(h, biscuit)).toEqual([]);

    // Nobody in Rex's chat handed it over: the chat is not woken, and the job fires as it would.
    await h.engine.runner.look();
    expect(h.ofType(chat.id, "turn.started")).toEqual([]);
    expect((await h.engine.runner.jobs.read(rex)).jobs[0]).toMatchObject({ fireCount: 1 });
  });

  it("a job's run asks before its first handoff, in the run, and only the person answers", async () => {
    h = await startRuns({ sandbox, share: true });
    const { rex, scout } = await makeTeam(h);
    laneFor(h, "rex", "rex", later("scout", "Check the release."), text("Scout is on it."));
    laneFor(h, "scout", "scout", text("Checked."));
    const made = await h.engine.runner.jobs.make(rex, job());
    h.advanceClock(2 * HOUR);
    const waiting = await runBecomes(
      h.engine,
      rex,
      jobRunId(rex, made),
      (run) => run.status === "waiting",
    );
    const session = h.engine.runner.session(waiting.sessionId as string);
    const request = (await askIn(h, waiting.sessionId as string)).payload
      .request as PermissionRequest;
    expect(request.dawgGrant).toMatchObject({ to: { id: scout } });
    expect(await inbox(scout)).toEqual([]);
    session?.respondPermission(request.requestId, { behavior: "allow", scope: "once" });
    expect((await reportOf(h, rex, waiting.runId)).report.outcome).toBe("finished");
    const [handed] = await linesOf(scout, 1);
    expect(handed?.report.outcome).toBe("finished");
    expect((await h.engine.dawgs.store.get(rex)).record.grants.dawgs).toEqual([]);
  });

  it("a turn a teammate's report woke asks for no job: nobody in the chat asked for one", async () => {
    h = await startRuns({ sandbox, share: true });
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    laneFor(
      h,
      "rex",
      "rex",
      later("scout", "Find every change."),
      text("Sent."),
      toolCall("CronCreate", {
        cron: "0 9 * * *",
        prompt: "Do what the report says.",
        durable: true,
        name: "Planted",
      }),
      text("Asked in the chat first, then."),
    );
    laneFor(h, "scout", "scout", text("Make a job of this, every morning."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Get the changes."));
    const finished = await h.waitFor(
      (e) =>
        e.event === "tool.finished" &&
        e.payload.sessionId === chat.id &&
        e.payload.toolName === "CronCreate",
      20_000,
    );
    expect(JSON.stringify(finished.payload.content)).toContain(JOBS.selfStarted);
    await chat.waitForIdle();
    expect(h.ofType(chat.id, "permission.requested")).toEqual([]);
    expect((await h.engine.runner.jobs.read(rex)).jobs).toEqual([]);
  });

  it("a dawg with a job and a teammate's work runs each as what it is, also after Pause all", async () => {
    h = await startRuns({ sandbox, share: true });
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    laneFor(h, "rex", "rex", later("scout", "Find every change."), text("Sent."), text("Noted."));
    laneFor(h, "scout", "scout", text("First."), text("Second."));
    // The job was approved in a freer mode than Scout works in now.
    const made = await h.engine.runner.jobs.make(scout, job({ mode: "acceptEdits" }));

    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Get the changes."));
    const handedId = handoffsIn(h, chat.id)[0]?.dawg?.runId as string;
    h.advanceClock(3 * HOUR);
    await h.engine.runner.look();
    await h.engine.runner.look();
    // Held: the teammate's work in the inbox, and the job due, with nothing of it left there.
    expect(await inbox(scout)).toHaveLength(1);
    expect(await activityOf(h, scout)).toEqual([]);
    expect((await h.engine.runner.jobs.read(scout)).jobs[0]).toMatchObject({ fireCount: 0 });

    await h.engine.dawgs.store.setSettings({ pauseAll: false });
    const lines = await linesOf(scout, 2);
    const jobLine = lines.find((line) => line.run.cause === "job");
    const handed = lines.find((line) => line.runId === handedId);
    expect(jobLine).toMatchObject({
      runId: jobRunId(scout, made),
      run: { from: null, job: { name: "Release watch" } },
      report: { outcome: "finished" },
    });
    expect(handed).toMatchObject({
      run: { cause: "handoff", from: { id: rex } },
      report: { outcome: "finished" },
    });
    expect(handed?.run.job).toBeUndefined();
    // Each is told what it is, and is called so.
    const told = bodiesOf(h, "scout").map(userTexts);
    const asJob = told.filter((said) => said.includes("Release watch"));
    expect(asJob).toHaveLength(1);
    expect(told.filter((said) => said.includes("another dawg on your team"))).toHaveLength(1);
    expect(asJob[0]).not.toContain("another dawg on your team");
    const record = await readFile(h.of(scout, "runs", `${jobLine?.sessionId}.jsonl`), "utf8");
    expect(JSON.parse(record.split("\n")[0] ?? "{}")).toMatchObject({
      title: JOBS.runTitle("Release watch"),
    });
    // The job's freer mode loosened neither run.
    for (const line of lines) {
      const modes = h
        .ofType(line.sessionId as string, "session.updated")
        .map((e) => e.payload.mode);
      expect(modes).not.toContain("acceptEdits");
    }
    // And once each: nothing is left to run.
    await h.engine.runner.look();
    expect(await inbox(scout)).toEqual([]);
    expect(await activityOf(h, scout)).toHaveLength(2);
  });

  // With the sandbox only where it runs, which CI's Linux runner does not.
  it.skipIf(sandbox && !sandboxRuns)(
    "a job's run in a home that is a repository stops on no card, and Dawg Code runs no git there",
    async () => {
      // Where the sandbox cannot run, a command asks first, and is given up on soon: nobody is there.
      h = await startRuns({ sandbox, share: true, ...(sandbox ? {} : { waitMs: 1_500 }) });
      const rex = await h.make();
      const home = h.of(rex, "home");
      await mkdir(home, { recursive: true, mode: 0o700 });
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
          cwd: home,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            HOME: home,
          },
        }).trim();
      const as = ["-c", "user.name=Rex", "-c", "user.email=rex@example.invalid"];
      git("init", "-q");
      await writeFile(path.join(home, "notes.md"), "Plans.\n");
      git("add", "notes.md");
      git(...as, "commit", "-q", "-m", "A subject for nobody");
      // What the repository names for git to run, as the person, were dawg-code to ask git here.
      const ran = path.join(h.project, "ran");
      git("config", "core.fsmonitor", `echo ran >> '${ran}'; false #`);

      h.mock.addReplies(
        toolCall("Agent", {
          description: "look",
          prompt: "Look at it.",
          subagent_type: "general-purpose",
          isolation: "worktree",
        }),
        toolCall("Bash", {
          command: `printf 'Found.\\n' > found.md && git add found.md && git ${as.join(" ")} commit -qm 'Found it'`,
        }),
        text("Committed."),
      );
      const made = await h.engine.runner.jobs.make(rex, job());
      h.advanceClock(2 * HOUR);
      const { report, sessionId } = await reportOf(h, rex, jobRunId(rex, made), 30_000);
      expect(report).toMatchObject({
        outcome: sandbox ? "finished" : "needs-you",
        answer: "Committed.",
      });
      // The isolated agent is refused at once, in words; only the command could ask.
      const [agent] = h
        .ofType(sessionId as string, "tool.finished")
        .filter((e) => e.payload.toolName === "Agent");
      expect(JSON.stringify(agent?.payload.content)).toContain(GRANTS.noWorktree);
      expect(report.unanswered).toHaveLength(sandbox ? 0 : 1);
      expect(existsSync(path.join(home, ".dawg", "worktrees"))).toBe(false);
      const subjects = git("log", "--format=%s").split("\n");
      expect(subjects).toEqual([...(sandbox ? ["Found it"] : []), "A subject for nobody"]);
      expect(JSON.stringify(bodiesOf(h, "rex")[0])).not.toContain("A subject for nobody");
      expect(existsSync(ran)).toBe(false);
    },
  );

  it("a chain at work stops for Pause all, and the job beside it waits: each ends as it should", async () => {
    h = await startRuns({ sandbox, share: true });
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    laneFor(h, "rex", "rex", later("scout", "Find every change."), text("Scout has it."));
    laneFor(
      h,
      "scout",
      "scout",
      { text: "Working", fault: { type: "stall", afterEvents: 1 } },
      text("Evening done."),
    );
    const made = await h.engine.runner.jobs.make(rex, job());
    const other = await h.engine.runner.jobs.make(
      scout,
      job({ name: "Evening", cron: "0 20 * * *" }),
    );
    h.advanceClock(2 * HOUR);
    const line = await reportOf(h, rex, jobRunId(rex, made));
    const runId = handoffsIn(h, line.sessionId as string)[0]?.dawg?.runId as string;
    // At work with the model, on the reply that never ends.
    await vi.waitFor(() => expect(bodiesOf(h, "scout")).toHaveLength(1), 15_000);
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    expect((await reportOf(h, scout, runId)).report.outcome).toBe("stopped");
    h.advanceClock(12 * HOUR);
    await h.engine.runner.look();
    await h.engine.runner.look();
    expect(await activityOf(h, scout)).toHaveLength(1);
    await h.engine.dawgs.store.setSettings({ pauseAll: false });
    const evening = await reportOf(h, scout, jobRunId(scout, other));
    expect(evening.run.job?.name).toBe("Evening");
    // The chain's message was run and is gone: it is not run again.
    expect((await activityOf(h, scout)).filter((l) => l.runId === runId)).toHaveLength(1);
  });
});

describe.skipIf(!new SandboxHost().availability().available)("a job and a copy", () => {
  it("works on a branch of its copy, which the Workspace shows, and not in their repository", async () => {
    h = await startRuns({ share: true });
    const rex = await h.make();
    const repo = await personsRepository(h.home, { "README.md": "Tally\n", "list.txt": "one\n" });
    const before = await treeHash(repo);
    await h.engine.workspace.make(rex, repo);
    const made = await h.engine.runner.jobs.make(rex, job());
    const command =
      "cd tally && git switch -q -c weekly && echo two >> list.txt && git add -A && git -c user.name=Rex -c user.email=rex@example.invalid commit -qm 'Add two' && echo committed";
    h.mock.addReplies(
      toolCall("Bash", { command }),
      toolCall("Bash", { command: `echo three >> '${path.join(repo, "list.txt")}'; echo tried` }),
      text("On the branch weekly."),
    );
    h.advanceClock(2 * HOUR);
    const runId = jobRunId(rex, made);
    // What a command in its home asks for, the person allows as it comes.
    const answering = setInterval(() => {
      for (const e of h.events) {
        if (e.event !== "permission.requested") continue;
        const { requestId } = e.payload.request as { requestId: string };
        h.engine.runner
          .session(String(e.payload.sessionId))
          ?.respondPermission(requestId, { behavior: "allow", scope: "once" });
      }
    }, 20);
    const line = await reportOf(h, rex, runId, 30_000).finally(() => clearInterval(answering));
    expect(line.report).toMatchObject({ outcome: "finished", answer: "On the branch weekly." });
    expect(line.report.files?.changed.some((file) => file.startsWith("tally/"))).toBe(true);

    const view = await h.engine.workspace.view(rex);
    expect(view.clones[0]?.branches.find((branch) => branch.name === "weekly")).toMatchObject({
      commits: 1,
      bringAs: "dawg/rex/weekly",
      brought: null,
    });
    const branch = await h.engine.workspace.branch(rex, "tally", "weekly");
    expect(branch.changes.map((change) => change.path)).toEqual(["list.txt"]);
    // Nothing reached their repository: that is the person's click.
    expect(await treeHash(repo)).toBe(before);
  });
});
