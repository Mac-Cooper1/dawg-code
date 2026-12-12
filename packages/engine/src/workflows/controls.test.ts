/**
 * Round 8: a run's controls, with a launcher the test drives by hand and a hand-driven stall
 * clock: a stalled agent starts over (and a relaunch afterwards starts it over again), a slow
 * first token is not a stall, a lost reply starts over too, an agent that never comes back makes
 * agent() throw; pausing starts nothing and hands the script nothing; the person's Restart; and
 * the large-workflow warning.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WorkflowRun } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manualClock } from "./__fixtures__/clock.ts";
import { inThreadSandbox } from "./interpreter.ts";
import { type WorkflowHost, WorkflowManager } from "./manager.ts";
import { RunWriter, readRun, runDirectory } from "./records.ts";
import {
  type AgentOutcome,
  abandonedMessage,
  type WorkflowAgentRequest,
  type WorkflowLauncher,
  WorkflowRunner,
  type WorkflowRunOptions,
} from "./run.ts";
import type { SandboxFactory } from "./sandbox.ts";
import { parseScript } from "./script.ts";
import { DEFAULT_STALL_MS } from "./stall.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "dawg-workflow-controls-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Attempt {
  request: WorkflowAgentRequest;
  agentId: string;
  aborted: boolean;
  finish(outcome: AgentOutcome): void;
}

/**
 * Each start is held until the test ends it, unless `auto` answers it at once. Its agent is part
 * way through a reply from the start.
 */
function drivenLauncher(auto?: (request: WorkflowAgentRequest) => AgentOutcome | null) {
  const attempts: Attempt[] = [];
  let next = 1;
  const launcher: WorkflowLauncher = {
    start(request) {
      return new Promise<AgentOutcome>((resolve) => {
        const agentId = `agent-${next}`;
        next += 1;
        const attempt: Attempt = { request, agentId, aborted: false, finish: resolve };
        request.signal.addEventListener(
          "abort",
          () => {
            attempt.aborted = true;
            resolve({ kind: "stopped" });
          },
          { once: true },
        );
        attempts.push(attempt);
        request.progress({ agentId, sessionId: `child-${agentId}`, state: "running" });
        // Its first reply has begun: only time inside a reply counts toward a stall.
        request.progress({ pulse: { kind: "request" } });
        request.progress({ pulse: { kind: "output" } });
        const answer = auto?.(request);
        if (answer !== undefined && answer !== null) resolve(answer);
      });
    },
    async followUp() {
      return { kind: "completed", text: "{}" };
    },
  };
  return { launcher, attempts };
}

function runner(
  script: string,
  launcher: WorkflowLauncher,
  options: Partial<WorkflowRunOptions> & { runId?: string } = {},
) {
  const runId = options.runId ?? "wf-ctrl0001";
  const parsed = parseScript(script);
  const writer = new RunWriter(runDirectory(dir, runId));
  const plan = {
    name: parsed.meta.name,
    description: parsed.meta.description,
    phases: parsed.meta.phases,
    source: "inline" as const,
    path: null,
    script,
    args: null,
    resumeFrom: null,
  };
  const run = new WorkflowRunner({
    args: undefined,
    turnId: "t1",
    previous: null,
    concurrency: 4,
    now: () => Date.now(),
    onUpdate: () => {},
    ...options,
    runId,
    plan,
    parsed,
    writer,
    launcher,
  });
  return {
    run,
    async start() {
      const { script: _s, ...rest } = plan;
      await writer.begin(
        { version: 1, runId, plan: rest, resumedFrom: null, startedAt: Date.now() },
        script,
      );
      const syntax = await run.prepare();
      if (syntax !== null) throw new Error(syntax);
      return run.run();
    },
  };
}

const ONE = `export const meta = { name: 'one', description: 'One agent.' }
try {
  return await agent('Fix the bug', { label: 'Worker' })
} catch (e) {
  return 'threw: ' + e.message
}`;

const SEQ = `export const meta = { name: 'seq', description: 'Two in a row.' }
const a = await agent('one')
const b = await agent('two')
return [a, b]`;

/** Waits for what a test checks; generous, since each run starts its interpreter on a thread. */
const until = <T>(fn: () => T) => expect.poll(fn, { timeout: 20_000, interval: 10 });

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

function agentOf(run: WorkflowRun, index = 0) {
  return run.phases.flatMap((p) => p.agents).find((a) => a.index === index);
}

describe("a script that does not compile", () => {
  it("drops its interpreter, so its worker thread does not outlive the refusal", async () => {
    const stops: string[] = [];
    const sandbox: SandboxFactory = async (input) => {
      const real = await inThreadSandbox(input);
      return {
        limits: real.limits,
        compile: (body) => real.compile(body),
        run: () => real.run(),
        stop: (reason) => {
          stops.push(reason);
          real.stop(reason);
        },
        settled: () => real.settled(),
      };
    };
    const bad = `export const meta = { name: 'bad', description: 'Does not compile.' }
const x = ;`;
    const one = runner(bad, drivenLauncher().launcher, { sandbox });
    const problem = await one.run.prepare();
    expect(problem).not.toBeNull();
    expect(stops).toEqual([problem]);
  });
});

describe("a stalled agent", () => {
  it("is stopped after its window and started again on its own task, recorded so a relaunch starts it over", async () => {
    const clock = manualClock();
    const d = drivenLauncher();
    const one = runner(ONE, d.launcher, { clock, runId: "wf-stall001" });
    const done = one.start();
    await until(() => d.attempts.length).toBe(1);
    const first = d.attempts[0] as Attempt;
    first.request.progress({ pulse: { kind: "request" } });
    first.request.progress({ pulse: { kind: "output" } });
    clock.advance(DEFAULT_STALL_MS - 1);
    expect(first.aborted).toBe(false);
    clock.advance(1);
    expect(first.aborted).toBe(true);

    await until(() => d.attempts.length).toBe(2);
    const second = d.attempts[1] as Attempt;
    expect(second.request.prompt).toBe("Fix the bug");
    expect(second.request.label).toBe("Worker");
    expect(agentOf(one.run.snapshot())).toMatchObject({
      state: "running",
      attempt: 2,
      retryReason: "stalled",
      agentId: second.agentId,
    });
    // The new attempt is on record as started, so a relaunch now would start it over. The record
    // is appended in the background (RunWriter queues it as the attempt starts), so it is waited
    // for: read at once, a busy machine still showed the first attempt's line.
    await until(
      async () => (await readRun(runDirectory(dir, "wf-stall001")))?.calls.get(0),
    ).toMatchObject({ status: "started", attempt: 2 });

    await one.run.stop("Stopped by you.");
    await done;
    const previous = await readRun(runDirectory(dir, "wf-stall001"));
    expect(previous?.calls.get(0)?.status).toBe("stopped");

    const again = drivenLauncher(() => ({ kind: "completed", text: "fixed" }));
    const two = runner(ONE, again.launcher, { clock, runId: "wf-stall002", previous });
    await two.start();
    expect(again.attempts.map((a) => a.request.prompt)).toEqual(["Fix the bug"]);
    expect(JSON.parse(two.run.fullResult ?? "null")).toBe("fixed");
  });

  it("uses the call's stallMs over the run's window", async () => {
    const clock = manualClock();
    const d = drivenLauncher();
    const script = `export const meta = { name: 'own', description: 'Its own window.' }
return await agent('Quick job', { stallMs: 5000 })`;
    const one = runner(script, d.launcher, { clock, stallMs: 60_000 });
    const done = one.start();
    await until(() => d.attempts.length).toBe(1);
    clock.advance(5_000);
    await until(() => d.attempts.length).toBe(2);
    (d.attempts[1] as Attempt).finish({ kind: "completed", text: "ok" });
    await done;
    expect(JSON.parse(one.run.fullResult ?? "null")).toBe("ok");
  });

  it("is not stopped while its Stop hooks run after its last reply (review, round 8)", async () => {
    const clock = manualClock();
    const d = drivenLauncher();
    const one = runner(ONE, d.launcher, { clock, stallMs: 30_000 });
    const done = one.start();
    await until(() => d.attempts.length).toBe(1);
    const first = d.attempts[0] as Attempt;
    first.request.progress({ pulse: { kind: "ended" } });
    // A SubagentStop hook that runs the tests for 45 seconds, then the agent's task ends.
    clock.advance(45_000);
    expect(first.aborted).toBe(false);
    first.finish({ kind: "completed", text: "done after the hook" });
    await done;
    expect(d.attempts).toHaveLength(1);
    expect(JSON.parse(one.run.fullResult ?? "null")).toBe("done after the hook");
  });

  it("is not stopped while it waits for a slow model's first token, a tool or a compaction", async () => {
    const clock = manualClock();
    const d = drivenLauncher();
    const one = runner(ONE, d.launcher, { clock });
    const done = one.start();
    await until(() => d.attempts.length).toBe(1);
    const first = d.attempts[0] as Attempt;
    // A local model reading a long prompt: nothing for half an hour, then its reply.
    first.request.progress({ pulse: { kind: "request" } });
    clock.advance(30 * 60_000);
    first.request.progress({ pulse: { kind: "output" } });
    first.request.progress({ pulse: { kind: "tool", id: "call-1", running: true } });
    clock.advance(30 * 60_000);
    first.request.progress({ pulse: { kind: "tool", id: "call-1", running: false } });
    first.request.progress({ pulse: { kind: "compaction", running: true } });
    clock.advance(30 * 60_000);
    first.request.progress({ pulse: { kind: "compaction", running: false } });
    clock.advance(DEFAULT_STALL_MS - 1);
    first.finish({ kind: "completed", text: "slow but sure" });
    await done;
    expect(d.attempts).toHaveLength(1);
    expect(JSON.parse(one.run.fullResult ?? "null")).toBe("slow but sure");
    expect(agentOf(one.run.snapshot())).not.toHaveProperty("attempt");
  });

  it("makes agent() throw once all six attempts stalled", async () => {
    const clock = manualClock();
    const d = drivenLauncher();
    const one = runner(ONE, d.launcher, { clock, stallMs: 1_000 });
    const done = one.start();
    for (let n = 1; n <= 6; n += 1) {
      await until(() => d.attempts.length).toBe(n);
      clock.advance(1_000);
    }
    await done;
    expect(d.attempts).toHaveLength(6);
    const result = JSON.parse(one.run.fullResult ?? "null") as string;
    expect(result.startsWith("threw: agent stalled on all 6 attempts")).toBe(true);
    expect(agentOf(one.run.snapshot())).toMatchObject({ state: "failed", attempt: 6 });
  });
});

describe("a lost reply", () => {
  it("starts the agent over, and agent() throws once every attempt lost it", async () => {
    const lost = (): AgentOutcome => ({
      kind: "failed",
      message: "The model stopped responding.",
      lostReply: true,
    });
    const once = drivenLauncher();
    const a = runner(ONE, once.launcher, { runId: "wf-lost0001" });
    const doneA = a.start();
    await until(() => once.attempts.length).toBe(1);
    (once.attempts[0] as Attempt).finish(lost());
    await until(() => once.attempts.length).toBe(2);
    expect(agentOf(a.run.snapshot())).toMatchObject({ attempt: 2, retryReason: "lost_reply" });
    (once.attempts[1] as Attempt).finish({ kind: "completed", text: "second time lucky" });
    await doneA;
    expect(JSON.parse(a.run.fullResult ?? "null")).toBe("second time lucky");

    const always = drivenLauncher(lost);
    const b = runner(ONE, always.launcher, { runId: "wf-lost0002" });
    await b.start();
    expect(always.attempts).toHaveLength(6);
    expect(JSON.parse(b.run.fullResult ?? "null")).toMatch(
      /^threw: agent lost its reply on all 6 attempts/,
    );
  });

  it("names each ending when they differ", () => {
    expect(abandonedMessage(["stalled", "restarted", "lost_reply"])).toBe(
      "agent abandoned after 3 attempts: stalled, restarted by the person, lost its reply.",
    );
  });
});

describe("restarting one agent", () => {
  it("starts a running agent over, and refuses what cannot be restarted", async () => {
    const d = drivenLauncher();
    const two = `export const meta = { name: 'two', description: 'Two at once.' }
return await parallel([() => agent('Fast job'), () => agent('Slow job')])`;
    const one = runner(two, d.launcher);
    const done = one.start();
    await until(() => d.attempts.length).toBe(2);
    const fast = d.attempts.find((a) => a.request.prompt === "Fast job") as Attempt;
    fast.finish({ kind: "completed", text: "fast" });
    await until(() => agentOf(one.run.snapshot(), fast.request.index)?.state).toBe("completed");
    expect(one.run.restartAgent(fast.request.index)).toEqual({
      restarted: false,
      reason: 'Only a running agent can be restarted, and "Fast job" is completed.',
    });
    expect(one.run.restartAgent(7)).toEqual({
      restarted: false,
      reason: "That workflow has no agent 8.",
    });

    const slowIndex = (d.attempts.find((a) => a.request.prompt === "Slow job") as Attempt).request
      .index;
    for (let n = 2; n <= 6; n += 1) {
      expect(one.run.restartAgent(slowIndex)).toEqual({ restarted: true, reason: null });
      await until(() => d.attempts.length).toBe(n + 1);
      expect(agentOf(one.run.snapshot(), slowIndex)).toMatchObject({
        attempt: n,
        retryReason: "restarted",
      });
    }
    expect(one.run.restartAgent(slowIndex)).toEqual({
      restarted: false,
      reason: '"Slow job" is on its last attempt (6 of 6), so it cannot start over again.',
    });
    (d.attempts.at(-1) as Attempt).finish({ kind: "completed", text: "slow" });
    await done;
    expect(JSON.parse(one.run.fullResult ?? "null")).toEqual(["fast", "slow"]);
    expect(one.run.restartAgent(slowIndex)).toEqual({
      restarted: false,
      reason: "That workflow has already ended.",
    });
  });
});

describe("pausing", () => {
  it("hands the script nothing until the resume, so nothing after it starts", async () => {
    const d = drivenLauncher();
    const updates: WorkflowRun[] = [];
    const one = runner(SEQ, d.launcher, { onUpdate: (run) => updates.push(run) });
    const done = one.start();
    await until(() => d.attempts.length).toBe(1);
    expect(one.run.pause()).toEqual({ paused: true, reason: null });
    expect(one.run.snapshot()).toMatchObject({ status: "running", paused: true });
    // The running agent carries on and ends; its reply waits.
    (d.attempts[0] as Attempt).finish({ kind: "completed", text: "A" });
    await until(() => agentOf(one.run.snapshot())?.state).toBe("completed");
    await tick();
    expect(d.attempts).toHaveLength(1);
    expect(one.run.status).toBe("running");

    expect(one.run.resume()).toEqual({ resumed: true, reason: null });
    expect(one.run.snapshot()).not.toHaveProperty("paused");
    await until(() => d.attempts.length).toBe(2);
    (d.attempts[1] as Attempt).finish({ kind: "completed", text: "B" });
    await done;
    expect(JSON.parse(one.run.fullResult ?? "null")).toEqual(["A", "B"]);
    expect(updates.some((u) => u.paused === true)).toBe(true);
    expect(one.run.pause()).toEqual({ paused: false, reason: "That workflow has already ended." });
    expect(one.run.resume()).toEqual({
      resumed: false,
      reason: "That workflow has already ended.",
    });
  });

  it("records a reply that came while paused when the run is then stopped, so a relaunch replays it", async () => {
    const d = drivenLauncher();
    const two = `export const meta = { name: 'two', description: 'Two at once.' }
return await parallel([() => agent('one'), () => agent('two')])`;
    const first = runner(two, d.launcher, { runId: "wf-pstop001" });
    const done = first.start();
    await until(() => d.attempts.length).toBe(2);
    first.run.pause();
    (d.attempts[0] as Attempt).finish({ kind: "completed", text: "RESULT-ONE" });
    await until(() => agentOf(first.run.snapshot(), 0)?.state).toBe("completed");
    await first.run.stop("Stopped by you.");
    await done;
    const previous = await readRun(runDirectory(dir, "wf-pstop001"));
    expect(previous?.calls.get(0)).toMatchObject({ status: "completed", text: "RESULT-ONE" });
    expect(previous?.calls.get(1)?.status).toBe("stopped");

    const again = drivenLauncher(() => ({ kind: "completed", text: "two again" }));
    const second = runner(two, again.launcher, { runId: "wf-pstop002", previous });
    await second.start();
    expect(again.attempts.map((a) => a.request.prompt)).toEqual(["two"]);
    expect(JSON.parse(second.run.fullResult ?? "null")).toEqual(["RESULT-ONE", "two again"]);
  });

  it("starts no waiting agent while paused", async () => {
    const d = drivenLauncher();
    const fan = `export const meta = { name: 'fan', description: 'Three, one at a time.' }
return await parallel([() => agent('j1'), () => agent('j2'), () => agent('j3')])`;
    const one = runner(fan, d.launcher, { concurrency: 1 });
    const done = one.start();
    await until(() => d.attempts.length).toBe(1);
    one.run.pause();
    (d.attempts[0] as Attempt).finish({ kind: "completed", text: "1" });
    await tick();
    expect(d.attempts).toHaveLength(1);
    one.run.resume();
    await until(() => d.attempts.length).toBe(2);
    (d.attempts[1] as Attempt).finish({ kind: "completed", text: "2" });
    await until(() => d.attempts.length).toBe(3);
    (d.attempts[2] as Attempt).finish({ kind: "completed", text: "3" });
    await done;
    expect(JSON.parse(one.run.fullResult ?? "null")).toEqual(["1", "2", "3"]);
  });

  it("does not run the compute budget down while paused, and a stop ends a paused run", async () => {
    const d = drivenLauncher();
    const one = runner(SEQ, d.launcher, { limits: { totalComputeMs: 1_000, sliceMs: 1_000 } });
    const done = one.start();
    await until(() => d.attempts.length).toBe(1);
    one.run.pause();
    (d.attempts[0] as Attempt).finish({ kind: "completed", text: "A" });
    // Longer than the whole budget.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    one.run.resume();
    await until(() => d.attempts.length).toBe(2);
    (d.attempts[1] as Attempt).finish({ kind: "completed", text: "B" });
    await done;
    expect(one.run.status).toBe("completed");

    const e = drivenLauncher();
    const two = runner(SEQ, e.launcher, { runId: "wf-ctrl0002" });
    const doneTwo = two.start();
    await until(() => e.attempts.length).toBe(1);
    two.run.pause();
    await two.run.stop("Stopped by you.");
    await doneTwo;
    expect(two.run.status).toBe("stopped");
    expect(two.run.snapshot()).not.toHaveProperty("paused");
  });

  it("is no longer paused once the session that ran it is reopened and the run is stopped (review, round 8)", async () => {
    const before = {
      runId: "wf-0000aaaa",
      name: "one",
      description: "One agent.",
      status: "running",
      paused: true,
      phases: [],
      logs: [],
      agentCount: 1,
      result: null,
      error: null,
      startedAt: 1,
      endedAt: null,
      turnId: "turn-1",
      scriptPath: null,
      resumedFrom: null,
      notes: [],
    } as unknown as WorkflowRun;
    const emitted: WorkflowRun[] = [];
    const m = await WorkflowManager.load({ homeDir: dir, cwd: dir, projectDir: dir });
    const host = {
      sessionId: "s1",
      sessionDir: path.join(dir, "session"),
      cwd: dir,
      projectDir: dir,
      now: () => 5,
      closed: () => false,
      storedEvents: () => [{ event: "workflow.updated", payload: { run: before } }],
      emit: (_event: string, payload: { run: WorkflowRun }) => {
        emitted.push(payload.run);
      },
    } as unknown as WorkflowHost;
    m.bind(host, {} as WorkflowLauncher);
    const [after] = m.list();
    expect(after?.status).toBe("stopped");
    expect(after?.paused).toBeUndefined();
    expect(emitted.map((run) => [run.status, run.paused])).toEqual([["stopped", undefined]]);
  });
});

describe("the large-workflow warning", () => {
  const many = (n: number) => `export const meta = { name: 'many', description: 'Many jobs.' }
return await parallel(Array.from({ length: ${n} }, (_, i) => () => agent('job ' + i)))`;
  const quick = () => drivenLauncher(() => ({ kind: "completed", text: "ok" }));

  it("is given past 25 agents, or past the size guideline the person chose", async () => {
    const big = runner(many(26), quick().launcher, { runId: "wf-large001" });
    await big.start();
    expect(big.run.snapshot().warning).toContain(
      "Large workflow: it has scheduled 26 agents, more than the 25 dawg flags runs at.",
    );

    const fine = runner(many(25), quick().launcher, { runId: "wf-large002" });
    await fine.start();
    expect(fine.run.snapshot()).not.toHaveProperty("warning");

    const small = runner(many(6), quick().launcher, {
      runId: "wf-large003",
      sizeGuideline: { value: "small", chosen: true },
    });
    await small.start();
    expect(small.run.snapshot()).toMatchObject({ sizeGuideline: "small" });
    expect(small.run.snapshot().warning).toContain("more than the 5 of the small size guideline");

    // The default guideline is not the person's choice, so only dawg's own mark applies.
    const unchosen = runner(many(11), quick().launcher, {
      runId: "wf-large004",
      sizeGuideline: { value: "medium", chosen: false },
    });
    await unchosen.start();
    expect(unchosen.run.snapshot()).not.toHaveProperty("warning");
  });

  it("is not shown while ultracode is on", async () => {
    let ultracode = true;
    const big = runner(many(26), quick().launcher, { ultracode: () => ultracode });
    await big.start();
    expect(big.run.snapshot()).not.toHaveProperty("warning");
    ultracode = false;
    expect(big.run.snapshot().warning).toContain("26 agents");
  });

  it("is given when the run is on course for more than 1.5 million tokens", async () => {
    const d = drivenLauncher();
    const one = runner(many(3), d.launcher);
    const done = one.start();
    await until(() => d.attempts.length).toBe(3);
    const [a, b, c] = d.attempts as [Attempt, Attempt, Attempt];
    b.request.progress({ tokens: 10 });
    c.request.progress({ tokens: 10 });
    a.request.progress({ tokens: 700_000 });
    expect(one.run.snapshot()).not.toHaveProperty("warning");
    a.finish({ kind: "completed", text: "a" });
    await until(() => agentOf(one.run.snapshot(), a.request.index)?.state).toBe("completed");
    // A later report from a running agent checks again: 700,020 used, and two more at 700,000.
    b.request.progress({ tokens: 20 });
    expect(one.run.projectedTokens()).toBe(700_030 + 1_400_000);
    expect(one.run.snapshot().warning).toContain("about 2.1 million tokens, more than 1.5 million");
    expect(one.run.snapshot().tokens).toBe(700_030);
    b.finish({ kind: "completed", text: "b" });
    c.finish({ kind: "completed", text: "c" });
    await done;
  });
});
