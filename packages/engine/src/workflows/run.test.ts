/**
 * A run with a fake launcher in place of real subagents: order, failures, stopping, limits,
 * concurrency, phases, and relaunching from the records.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WorkflowRun } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inThreadSandbox } from "./interpreter.ts";
import { RunWriter, readRun, runDirectory } from "./records.ts";
import {
  type AgentOutcome,
  concurrencyCap,
  type WorkflowAgentRequest,
  type WorkflowLauncher,
  WorkflowRunner,
} from "./run.ts";
import type { SandboxFactory, SandboxHost } from "./sandbox.ts";
import { parseScript } from "./script.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "dawg-workflow-run-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface FakeOptions {
  /** How long an agent takes, by its prompt. */
  delay?: (prompt: string) => number;
  /** Its reply, by its prompt; an Error fails it; "hang" waits until stopped. */
  reply?: (prompt: string) => string | Error | "hang";
}

function fakeLauncher(options: FakeOptions = {}) {
  const started: string[] = [];
  const followUps: string[] = [];
  let running = 0;
  let most = 0;
  let next = 1;
  const launcher: WorkflowLauncher = {
    async start(request: WorkflowAgentRequest): Promise<AgentOutcome> {
      started.push(request.prompt);
      const agentId = `agent-${next}`;
      next += 1;
      request.progress({ agentId, sessionId: `child-${agentId}`, state: "queued" });
      running += 1;
      most = Math.max(most, running);
      request.progress({ state: "running", activity: "Read src/app.ts" });
      try {
        const reply = options.reply?.(request.prompt) ?? `done: ${request.prompt}`;
        const wait = reply === "hang" ? 60_000 : (options.delay?.(request.prompt) ?? 1);
        const stopped = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), wait);
          request.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve(true);
            },
            { once: true },
          );
        });
        if (stopped) return { kind: "stopped" };
        if (reply instanceof Error) return { kind: "failed", message: reply.message };
        return { kind: "completed", text: reply as string };
      } finally {
        running -= 1;
      }
    },
    async followUp(_agentId, message) {
      followUps.push(message);
      return { kind: "completed", text: '{"ok": true}' };
    },
  };
  return {
    launcher,
    started,
    followUps,
    get most() {
      return most;
    },
  };
}

function runner(
  script: string,
  options: {
    launcher: WorkflowLauncher;
    runId?: string;
    concurrency?: number;
    maxAgents?: number;
    previous?: Awaited<ReturnType<typeof readRun>>;
    args?: unknown;
    updates?: WorkflowRun[];
    sandbox?: SandboxFactory;
  },
) {
  const runId = options.runId ?? "wf-test0001";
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
    runId,
    plan,
    parsed,
    args: options.args,
    turnId: "t1",
    writer,
    previous: options.previous ?? null,
    launcher: options.launcher,
    concurrency: options.concurrency ?? 4,
    ...(options.maxAgents === undefined ? {} : { maxAgents: options.maxAgents }),
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    now: () => Date.now(),
    onUpdate: (snapshot) => options.updates?.push(snapshot),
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

const META = (phases = "[]") =>
  `export const meta = { name: 'test-run', description: 'A test run.', phases: ${phases} }\n`;

describe("a run", () => {
  it("runs the script's agents and completes with its result", async () => {
    const fake = fakeLauncher();
    const updates: WorkflowRun[] = [];
    const { run, start } = runner(
      `${META("['Find', 'Check']")}phase('Find'); const a = await agent('find things', { label: 'finder' });
       phase('Check'); const b = await parallel([() => agent('check one'), () => agent('check two')]);
       return { a, b };`,
      { launcher: fake.launcher, updates },
    );
    await start();
    expect(run.status).toBe("completed");
    expect(JSON.parse(run.fullResult ?? "null")).toEqual({
      a: "done: find things",
      b: ["done: check one", "done: check two"],
    });
    const last = updates.at(-1) as WorkflowRun;
    expect(last.status).toBe("completed");
    expect(last.agentCount).toBe(3);
    expect(last.phases.map((p) => [p.title, p.declared, p.counts.completed])).toEqual([
      ["Find", true, 1],
      ["Check", true, 2],
    ]);
    expect(last.phases[0]?.agents[0]).toMatchObject({
      label: "finder",
      phase: "Find",
      state: "completed",
      agentId: "agent-1",
      replayed: false,
      result: "done: find things",
    });
  });

  it("groups a phase meta does not list on its own, after the listed ones", async () => {
    const fake = fakeLauncher();
    const updates: WorkflowRun[] = [];
    const { start } = runner(
      `${META("['Listed', 'Never']")}phase('Extra'); await agent('x'); phase('Listed'); await agent('y'); return 1;`,
      { launcher: fake.launcher, updates },
    );
    await start();
    const last = updates.at(-1) as WorkflowRun;
    expect(last.phases.map((p) => [p.title, p.declared, p.agents.length])).toEqual([
      ["Listed", true, 1],
      ["Never", true, 0],
      ["Extra", false, 1],
    ]);
  });

  it("never runs more agents at once than its concurrency", async () => {
    const fake = fakeLauncher({ delay: () => 15 });
    const { run, start } = runner(
      `${META()}return await parallel(Array.from({ length: 12 }, (_, i) => () => agent('item ' + i)));`,
      { launcher: fake.launcher, concurrency: 3 },
    );
    await start();
    expect(run.status).toBe("completed");
    expect(fake.started).toHaveLength(12);
    expect(fake.most).toBeLessThanOrEqual(3);
    expect(fake.most).toBe(3);
  });

  it("gives null for a failed agent inside parallel() and logs it", async () => {
    const fake = fakeLauncher({
      reply: (p) => (p === "bad" ? new Error("The model server went away.") : `ok ${p}`),
    });
    const updates: WorkflowRun[] = [];
    const { run, start } = runner(
      `${META()}return await parallel([() => agent('good'), () => agent('bad')]);`,
      {
        launcher: fake.launcher,
        updates,
      },
    );
    await start();
    expect(JSON.parse(run.fullResult ?? "null")).toEqual(["ok good", null]);
    const last = updates.at(-1) as WorkflowRun;
    expect(last.logs.join("\n")).toContain("The model server went away.");
    expect(last.phases[0]?.counts.failed).toBe(1);
  });

  it("ends the run when an agent cannot start and the script awaited it directly", async () => {
    const launcher: WorkflowLauncher = {
      start: async () => ({ kind: "refused", message: 'There is no agent type "nope".' }),
      followUp: async () => ({ kind: "stopped" }),
    };
    const { run, start } = runner(`${META()}await agent('x', { agentType: 'nope' }); return 1;`, {
      launcher,
    });
    await start();
    expect(run.status).toBe("failed");
    expect(run.snapshot().error).toContain('There is no agent type "nope"');
  });

  it("asks the same agent again when its reply does not match the schema", async () => {
    const fake = fakeLauncher({ reply: () => "I could not decide." });
    const { run, start } = runner(
      `${META()}return await agent('decide', { schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } });`,
      { launcher: fake.launcher },
    );
    await start();
    expect(run.status).toBe("completed");
    expect(JSON.parse(run.fullResult ?? "null")).toEqual({ ok: true });
    expect(fake.followUps).toHaveLength(1);
    expect(fake.followUps[0]).toContain("the reply is not JSON");
    expect(fake.followUps[0]).toContain('"required"');
  });

  it("ends the run past the most agent() calls a run may make, and stops its agents", async () => {
    const fake = fakeLauncher({ reply: (p) => (p === "slow" ? "hang" : "ok") });
    const { run, start } = runner(
      `${META()}const slow = agent('slow'); for (let i = 0; i < 10; i++) await agent('quick ' + i); return await slow;`,
      { launcher: fake.launcher, maxAgents: 5 },
    );
    await start();
    expect(run.status).toBe("failed");
    expect(run.snapshot().error).toContain("at most 5 agents");
    expect(run.working).toBe(0);
  });

  it("refuses an option value it cannot use", async () => {
    const fake = fakeLauncher();
    const { run, start } = runner(`${META()}return await agent('x', { isolation: 'container' });`, {
      launcher: fake.launcher,
    });
    await start();
    expect(run.status).toBe("failed");
    expect(run.snapshot().error).toContain('isolation takes "worktree"');
    expect(fake.started).toEqual([]);
  });

  it("notes an option it accepts but cannot apply", async () => {
    const fake = fakeLauncher();
    // Round 8: stallMs is honoured; only one below a second is noted, as raised to a second.
    const { run, start } = runner(
      `${META()}return await agent('x', { stallMs: 10, model: 'haiku' });`,
      {
        launcher: fake.launcher,
      },
    );
    await start();
    expect(run.status).toBe("completed");
    const notes = run.snapshot().notes.join("\n");
    expect(notes).toContain("stallMs is at least a second");
    expect(notes).toContain("model");
  });

  it("stop() ends the run and every agent in it", async () => {
    const fake = fakeLauncher({ reply: () => "hang" });
    const { run, start } = runner(
      `${META()}return await parallel([() => agent('a'), () => agent('b'), () => agent('c')]);`,
      { launcher: fake.launcher, concurrency: 2 },
    );
    const done = start();
    // Stopped once both slots are taken and c waits for one. The calls arrive from the
    // interpreter's thread one by one, so on a slow runner a and b were working, and the run was
    // stopped, before c was made: an agent the run never had.
    const deadline = Date.now() + 10_000;
    while (run.working < 2 || run.snapshot().phases[0]?.counts.pending !== 1) {
      if (Date.now() > deadline) throw new Error("a and b did not start, or c did not arrive");
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(run.working).toBe(2);
    // The cap holds: c waits for a slot.
    expect(fake.started).toHaveLength(2);
    expect(await run.stop("Stopped by you.")).toBe(true);
    await done;
    expect(run.status).toBe("stopped");
    expect(run.working).toBe(0);
    const phase = run.snapshot().phases[0];
    expect(phase?.counts).toMatchObject({ stopped: 3, running: 0, pending: 0 });
    expect(await run.stop("again")).toBe(false);
  });

  it("caps what it says about one phase, counting the rest", async () => {
    const fake = fakeLauncher();
    const { run, start } = runner(
      `${META()}return (await parallel(Array.from({ length: 60 }, (_, i) => () => agent('n' + i)))).length;`,
      { launcher: fake.launcher, concurrency: 8 },
    );
    await start();
    const phase = run.snapshot().phases[0];
    expect(phase?.counts.completed).toBe(60);
    expect((phase?.agents.length ?? 0) + (phase?.hidden ?? 0)).toBe(60);
    expect(phase?.agents.length).toBeLessThanOrEqual(40);
  });

  it("reads its concurrency cap from the environment", () => {
    expect(concurrencyCap({ CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "32" })).toEqual({
      cap: 32,
      problem: null,
    });
    expect(concurrencyCap({ CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "0" }).problem).toContain(
      "1 to 256",
    );
    expect(concurrencyCap({ CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "300" }).problem).toContain(
      "1 to 256",
    );
    expect(concurrencyCap({}).cap).toBeLessThanOrEqual(16);
  });
});

/**
 * The interpreter on the engine's thread, with each agent() call reaching the run a turn of the
 * loop after the one before it, as a worker thread's messages can on a busy machine. It has
 * settled once the interpreter has and every call has arrived.
 */
const lateCalls: SandboxFactory = async (input) => {
  let travelling = 0;
  const arrived: (() => void)[] = [];
  let line: Promise<void> = Promise.resolve();
  const host: SandboxHost = {
    ...input.host,
    agent: (prompt, options) => {
      travelling += 1;
      line = line.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
      return line.then(() => {
        travelling -= 1;
        const answer = input.host.agent(prompt, options);
        if (travelling === 0) for (const resolve of arrived.splice(0)) resolve();
        return answer;
      });
    },
  };
  const real = await inThreadSandbox({ ...input, host });
  return {
    limits: real.limits,
    compile: (body) => real.compile(body),
    run: () => real.run(),
    stop: (reason) => real.stop(reason),
    settled: async () => {
      await real.settled();
      if (travelling > 0) await new Promise<void>((resolve) => arrived.push(resolve));
    },
  };
};

describe("relaunching from the records", () => {
  const FAN = `${META()}return await parallel([() => agent('a'), () => agent('b'), () => agent('c'), () => agent('d')]);`;

  it("replays completed agents and starts over the ones that were running when it stopped", async () => {
    const first = fakeLauncher({ reply: (p) => (p === "b" ? "hang" : `first ${p}`) });
    const seen: WorkflowRun[] = [];
    const one = runner(FAN, { launcher: first.launcher, runId: "wf-first001", updates: seen });
    const done = one.start();
    // Stopped once a, c and d are done while b hangs. A fixed 40 ms raced slow runners, where
    // a was still running when the stop came and was recorded as stopped.
    const deadline = Date.now() + 10_000;
    const finished = () =>
      (seen.at(-1)?.phases[0]?.agents ?? []).filter((a) => a.state === "completed").length;
    while (finished() < 3) {
      if (Date.now() > deadline) throw new Error("a, c and d did not finish");
      await new Promise((r) => setTimeout(r, 5));
    }
    await one.run.stop("Stopped by you.");
    await done;

    const previous = await readRun(runDirectory(dir, "wf-first001"));
    expect(previous?.calls.get(1)?.status).toBe("stopped");
    expect(previous?.calls.get(0)?.status).toBe("completed");

    const second = fakeLauncher({ reply: (p) => `second ${p}` });
    const updates: WorkflowRun[] = [];
    const two = runner(FAN, { launcher: second.launcher, runId: "wf-second01", previous, updates });
    await two.start();
    expect(second.started).toEqual(["b"]);
    expect(JSON.parse(two.run.fullResult ?? "null")).toEqual([
      "first a",
      "second b",
      "first c",
      "first d",
    ]);
    const agents = (updates.at(-1) as WorkflowRun).phases[0]?.agents ?? [];
    expect(agents.filter((a) => a.replayed).map((a) => a.label)).toEqual(["a", "c", "d"]);
  });

  it("survives being read back from disk after a restart, and can be relaunched again", async () => {
    const first = fakeLauncher();
    const one = runner(FAN, { launcher: first.launcher, runId: "wf-first002" });
    await one.start();
    const two = runner(FAN, {
      launcher: fakeLauncher().launcher,
      runId: "wf-second02",
      previous: await readRun(runDirectory(dir, "wf-first002")),
    });
    await two.start();
    const third = fakeLauncher();
    const three = runner(FAN, {
      launcher: third.launcher,
      runId: "wf-third003",
      previous: await readRun(runDirectory(dir, "wf-second02")),
    });
    await three.start();
    expect(third.started).toEqual([]);
    expect(JSON.parse(three.run.fullResult ?? "null")).toEqual([
      "done: a",
      "done: b",
      "done: c",
      "done: d",
    ]);
  });

  it("reruns a failed agent and every agent after it", async () => {
    const first = fakeLauncher({ reply: (p) => (p === "b" ? new Error("broke") : `first ${p}`) });
    await runner(FAN, { launcher: first.launcher, runId: "wf-first003" }).start();
    const second = fakeLauncher();
    const two = runner(FAN, {
      launcher: second.launcher,
      runId: "wf-second03",
      previous: await readRun(runDirectory(dir, "wf-first003")),
    });
    await two.start();
    expect(second.started).toEqual(["b", "c", "d"]);
  });

  it("an edited script replays up to its first different call", async () => {
    const first = fakeLauncher();
    await runner(FAN, { launcher: first.launcher, runId: "wf-first004" }).start();
    const edited = `${META()}return await parallel([() => agent('a'), () => agent('c'), () => agent('b'), () => agent('d')]);`;
    const second = fakeLauncher();
    await runner(edited, {
      launcher: second.launcher,
      runId: "wf-second04",
      previous: await readRun(runDirectory(dir, "wf-first004")),
    }).start();
    expect(second.started).toEqual(["c", "b", "d"]);
  });

  it("hands recorded results back in their first order, so later calls start in the same order", async () => {
    // Stage one finishes in the order c, a, b, so stage two's calls start in that order.
    const delays: Record<string, number> = { "find a": 30, "find b": 50, "find c": 5 };
    const script = `${META()}return await pipeline(['a', 'b', 'c'], (x) => agent('find ' + x), (found) => agent('check ' + found));`;
    const first = fakeLauncher({ delay: (p) => delays[p] ?? 1 });
    await runner(script, { launcher: first.launcher, runId: "wf-first005" }).start();
    expect(first.started.slice(3)).toEqual([
      "check done: find c",
      "check done: find a",
      "check done: find b",
    ]);
    const second = fakeLauncher();
    const two = runner(script, {
      launcher: second.launcher,
      runId: "wf-second05",
      previous: await readRun(runDirectory(dir, "wf-first005")),
    });
    await two.start();
    expect(second.started).toEqual([]);
    expect(two.run.status).toBe("completed");
  });

  it("hands a recorded reply back only once every call the script made before it has arrived", async () => {
    // CI (round 8): replies went back one turn of the loop after a call arrived, so a script on
    // a worker thread, whose calls came in over several turns, got "find a" before it had asked
    // for "find c", and every later call started again. Here the calls always arrive late.
    const delays: Record<string, number> = { "find a": 30, "find b": 50, "find c": 5 };
    const script = `${META()}return await pipeline(['a', 'b', 'c'], (x) => agent('find ' + x), (found) => agent('check ' + found));`;
    const first = fakeLauncher({ delay: (p) => delays[p] ?? 1 });
    await runner(script, {
      launcher: first.launcher,
      runId: "wf-first006",
      sandbox: inThreadSandbox,
    }).start();
    expect(first.started.slice(3)).toEqual([
      "check done: find c",
      "check done: find a",
      "check done: find b",
    ]);
    const second = fakeLauncher();
    const two = runner(script, {
      launcher: second.launcher,
      runId: "wf-second06",
      previous: await readRun(runDirectory(dir, "wf-first006")),
      sandbox: lateCalls,
    });
    await two.start();
    expect(second.started).toEqual([]);
    expect(two.run.status).toBe("completed");
    expect(JSON.parse(two.run.fullResult ?? "null")).toEqual([
      "done: check done: find a",
      "done: check done: find b",
      "done: check done: find c",
    ]);
  });

  it("does not replay a call whose options changed", async () => {
    const first = fakeLauncher();
    await runner(`${META()}return await agent('a', { label: 'one' });`, {
      launcher: first.launcher,
      runId: "wf-first006",
    }).start();
    const relabelled = fakeLauncher();
    await runner(`${META()}return await agent('a', { label: 'renamed' });`, {
      launcher: relabelled.launcher,
      runId: "wf-second06",
      previous: await readRun(runDirectory(dir, "wf-first006")),
    }).start();
    // A label only names the agent for people: the call is the same one.
    expect(relabelled.started).toEqual([]);
    const reshaped = fakeLauncher({ reply: () => '{"x": 1}' });
    await runner(`${META()}return await agent('a', { schema: { type: 'object' } });`, {
      launcher: reshaped.launcher,
      runId: "wf-third006",
      previous: await readRun(runDirectory(dir, "wf-first006")),
    }).start();
    expect(reshaped.started).toEqual(["a"]);
  });
});
