/**
 * Round 8: the interpreter on a worker thread. The same scripts give the same results and host
 * calls as on the engine's thread; a busy script does not hold the engine's thread up; the
 * engine's own backstops end a thread whose interpreter stops answering, runs past its total or
 * runs out of memory; messages that do not fit end the run; and the worker's file is found.
 *
 * The backstop tests use small stand-in workers written to a temporary folder, which speak the
 * same messages but misbehave on purpose.
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scriptLines } from "@dawg/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorkflowSandbox, inThreadSandbox } from "./interpreter.ts";
import type {
  AgentDelivery,
  SandboxFactory,
  SandboxHost,
  SandboxLimits,
  SandboxOutcome,
} from "./sandbox.ts";
import {
  setWorkflowWorkerEntry,
  WorkerSandbox,
  workerResourceLimits,
  workerSandbox,
  workflowWorkerEntry,
} from "./worker-sandbox.ts";

interface Seen {
  prompts: string[];
  options: unknown[];
  phases: string[];
  logs: string[];
  notes: string[];
  done: { call: number; ok: boolean; detail: string }[];
  retries: { call: number; feedback: string }[];
}

function fakeHost(
  answer: (prompt: string) => string | null | Error | Promise<string | null | Error>,
  retry?: (attempt: number) => string | null,
): { host: SandboxHost; seen: Seen } {
  const seen: Seen = {
    prompts: [],
    options: [],
    phases: [],
    logs: [],
    notes: [],
    done: [],
    retries: [],
  };
  let next = 0;
  let attempts = 1;
  const host: SandboxHost = {
    async agent(prompt, optionsJson): Promise<AgentDelivery> {
      const call = next;
      next += 1;
      seen.prompts.push(prompt);
      seen.options.push(JSON.parse(optionsJson));
      const reply = await answer(prompt);
      if (reply instanceof Error) return { error: reply.message };
      return { call, text: reply };
    },
    async retry(call, feedback) {
      seen.retries.push({ call, feedback });
      attempts += 1;
      return { call, text: retry ? retry(attempts) : null };
    },
    done: (call, ok, detail) => void seen.done.push({ call, ok, detail }),
    phase: (title) => void seen.phases.push(title),
    log: (text) => void seen.logs.push(text),
    note: (text) => void seen.notes.push(text),
  };
  return { host, seen };
}

const META = { name: "test", description: "A test.", phases: [] };

async function run(
  factory: SandboxFactory,
  body: string,
  options: { host?: SandboxHost; args?: unknown; limits?: Partial<SandboxLimits> } = {},
): Promise<SandboxOutcome> {
  const host = options.host ?? fakeHost((prompt) => `done: ${prompt}`).host;
  const sandbox = await factory({ host, meta: META, args: options.args, limits: options.limits });
  const syntax = await sandbox.compile(body);
  if (syntax !== null) return { ok: false, message: syntax, limit: false };
  return sandbox.run();
}

describe("the same script on either thread", () => {
  const scripts: {
    name: string;
    body: string;
    limits?: Partial<SandboxLimits>;
    args?: unknown;
    /** Ends on a time limit, so how far it got before can differ from one run to the next. */
    timed?: true;
  }[] = [
    {
      name: "agents, phases, logs and args",
      body: `phase("Find"); log("looking");
               const [a, b] = await parallel([() => agent("one", { label: "1" }), () => agent("two")]);
               phase("Check");
               const c = await pipeline([a], [(x) => agent("check " + x)]);
               return { a, b, c, args, meta: meta.name };`,
      args: { target: "src" },
    },
    {
      name: "a schema that matches on the third try",
      body: `return await agent("count", { schema: { type: "object", required: ["count"], properties: { count: { type: "integer" } } } });`,
    },
    { name: "args left undefined", body: `return typeof args;` },
    { name: "an unknown option", body: `return await agent("x", { colour: "red" });` },
    { name: "a syntax error", body: `const a = 1;\nconst = 2;` },
    { name: "a script waiting on nothing", body: `await new Promise(() => {}); return 1;` },
    { name: "an import", body: `const m = await import("node:fs"); return typeof m;` },
    {
      name: "what the global scope holds",
      body: `return ["require", "process", "fetch", "setTimeout", "WebAssembly", "Deno", "module"]
                 .filter((name) => typeof globalThis[name] !== "undefined");`,
    },
    { name: "the clock", body: `return Date.now();` },
    {
      name: "a replaced then and push",
      body: `const seen = [];
               Promise.prototype.then = function () { seen.push("then"); };
               Array.prototype.push = function () { seen.push("push"); };
               const all = await parallel([() => agent("x"), () => agent("y")]);
               return [all, seen.length];`,
    },
    { name: "an endless loop", body: `for (;;) {}`, limits: { sliceMs: 300 } },
    {
      name: "computing past the total",
      body: `for (let i = 0; i < 1000; i++) { let n = 0; while (n < 3e6) n++; await agent("x" + i); }`,
      limits: { sliceMs: 5_000, totalComputeMs: 400 },
      timed: true,
    },
    {
      name: "a memory bomb",
      body: `const a = []; const s = "x".repeat(1 << 20); for (;;) a.push(s + a.length);`,
      limits: { memoryBytes: 16 * 1024 * 1024 },
    },
    { name: "deep recursion", body: `function f(n) { return f(n + 1) + 1; } return f(0);` },
    {
      name: "a result too big",
      body: `return "x".repeat(2000);`,
      limits: { maxReturnChars: 1000 },
    },
  ];

  for (const script of scripts) {
    it(script.name, async () => {
      const answer = (prompt: string) => (prompt === "count" ? "not json" : `done: ${prompt}`);
      const retry = (attempt: number) => (attempt < 3 ? '{"count": "three"}' : '{"count": 3}');
      const here = fakeHost(answer, retry);
      const there = fakeHost(answer, retry);
      const options = { args: script.args, limits: script.limits };
      const inThread = await run(inThreadSandbox, script.body, { ...options, host: here.host });
      const inWorker = await run(workerSandbox, script.body, { ...options, host: there.host });
      // Only the measured part of a limit's message can differ; these name the limit alone.
      expect(inWorker).toEqual(inThread);
      if (script.timed === undefined) expect(there.seen).toEqual(here.seen);
    });
  }

  it("is the worker by default", () => {
    expect(createWorkflowSandbox).toBe(workerSandbox);
  });
});

describe("off the engine's thread", () => {
  it("a busy script does not hold the engine's thread up", async () => {
    const ticks: number[] = [];
    const started = Date.now();
    const timer = setInterval(() => ticks.push(Date.now() - started), 50);
    try {
      const outcome = await run(workerSandbox, `for (;;) {}`, { limits: { sliceMs: 1_500 } });
      expect(outcome).toMatchObject({ ok: false, limit: true });
    } finally {
      clearInterval(timer);
    }
    // The engine's timers kept firing while the script spun for a second and a half.
    expect(ticks.filter((t) => t < 1_400).length).toBeGreaterThanOrEqual(10);
  });

  it("a host that answers late is not counted as computing (a paused run)", async () => {
    const { host } = fakeHost(
      (prompt) => new Promise((resolve) => setTimeout(() => resolve(`late ${prompt}`), 600)),
    );
    const sandbox = await WorkerSandbox.create(
      { host, meta: META, args: undefined, limits: { sliceMs: 100, totalComputeMs: 200 } },
      { graceMs: 50 },
    );
    expect(await sandbox.compile(`return await agent("x");`)).toBeNull();
    expect(await sandbox.run()).toEqual({ ok: true, json: '"late x"' });
  });

  it("stop() ends a run waiting on agents, and a late answer goes nowhere", async () => {
    let release: (() => void) | null = null;
    const { host } = fakeHost(
      () =>
        new Promise<string>((resolve) => {
          release = () => resolve("late");
        }),
    );
    const sandbox = await workerSandbox({ host, meta: META, args: undefined });
    expect(await sandbox.compile(`return await agent("x");`)).toBeNull();
    const pending = sandbox.run();
    await new Promise((r) => setTimeout(r, 50));
    sandbox.stop("Stopped by you.");
    expect(await pending).toEqual({ ok: false, message: "Stopped by you.", limit: false });
    (release as (() => void) | null)?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(await sandbox.run()).toEqual({ ok: false, message: "Stopped by you.", limit: false });
  });

  it("stop() before the run starts", async () => {
    const sandbox = await workerSandbox({ host: fakeHost(() => "x").host, meta: META, args: 1 });
    sandbox.stop("The session closed.");
    expect(await sandbox.compile(`return 1;`)).toBe("The session closed.");
    expect(await sandbox.run()).toEqual({
      ok: false,
      message: "The session closed.",
      limit: false,
    });
  });
});

describe("the engine's backstops", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "dawg-workflow-worker-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const LIMITS: SandboxLimits = {
    memoryBytes: 64 * 1024 * 1024,
    stackBytes: 256 * 1024,
    sliceMs: 200,
    totalComputeMs: 600,
    maxItems: 4096,
    maxPromptChars: 1000,
    maxOptionsChars: 1000,
    maxReturnChars: 1000,
    maxLogChars: 100,
    maxAttempts: 5,
  };

  /**
   * Waits until a thread has stopped, which takes a moment on a busy machine: its heartbeat, written
   * every few hundredths of a second while it lives, is the same after a third of one. (It reads as
   * empty in the middle of a write.) One that goes on is never still.
   */
  async function stops(heartbeat: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    let before = "";
    for (;;) {
      const now = await readFile(heartbeat, "utf8");
      if (now !== "" && now === before) return;
      if (Date.now() > deadline)
        throw new Error("The thread goes on: its heartbeat still changes.");
      before = now;
      await new Promise((r) => setTimeout(r, 330));
    }
  }

  /** A stand-in worker: it says it is ready, then does `onRun` when told to run. */
  async function standIn(name: string, onRun: string, ready = true): Promise<string> {
    const file = path.join(dir, `${name}.mjs`);
    await writeFile(
      file,
      `import { parentPort } from "node:worker_threads";
       import { writeFileSync } from "node:fs";
       const post = (m) => parentPort.postMessage(m);
       const beat = (file) => writeFileSync(file, String(Date.now()));
       parentPort.on("message", (m) => {
         if (m.t === "compile") { post({ t: "compiled", error: null }); post({ t: "idle", handled: 1 }); }
         if (m.t === "run") { ${onRun} }
       });
       ${ready ? `post({ t: "ready", limits: ${JSON.stringify(LIMITS)} });` : ""}`,
    );
    return file;
  }

  async function start(entry: string, limits: Partial<SandboxLimits> = {}) {
    const sandbox = await WorkerSandbox.create(
      { host: fakeHost(() => "x").host, meta: META, args: undefined, limits },
      { entry, graceMs: 100 },
    );
    expect(await sandbox.compile("return 1;")).toBeNull();
    return sandbox;
  }

  it("has settled only once the thread says it is idle, however many turns its calls take to arrive", async () => {
    // CI (round 8): a relaunch handed back a recorded reply before the script's later calls had
    // arrived from its thread. Here they come 30 ms apart, and then the thread says it is idle.
    const entry = await standIn(
      "late-calls",
      `let n = 0;
       const ask = () => { n += 1; post({ t: "agent", id: n, prompt: "p" + n, options: "{}" }); };
       ask();
       setTimeout(() => { ask(); setTimeout(() => { ask(); post({ t: "idle", handled: 2 }); }, 30); }, 30);`,
    );
    const { host, seen } = fakeHost(() => new Promise<never>(() => {}));
    const sandbox = await WorkerSandbox.create(
      { host, meta: META, args: undefined },
      { entry, graceMs: 100 },
    );
    expect(await sandbox.compile("return 1;")).toBeNull();
    void sandbox.run();
    const deadline = Date.now() + 5_000;
    while (seen.prompts.length === 0) {
      if (Date.now() > deadline) throw new Error("no call arrived");
      await new Promise((r) => setTimeout(r, 2));
    }
    const arrived = await sandbox.settled().then(() => seen.prompts.length);
    expect(arrived).toBe(3);
    sandbox.stop("Stopped by you.");
    await sandbox.settled();
  });

  it("ends a thread that computes without a word for too long, and the thread stops", async () => {
    const heartbeat = path.join(dir, "beat.txt");
    const entry = await standIn(
      "spins",
      `let last = 0; for (;;) { if (Date.now() - last > 20) { last = Date.now(); beat(${JSON.stringify(heartbeat)}); } }`,
    );
    const started = Date.now();
    const outcome = await (await start(entry)).run();
    expect(outcome).toEqual({
      ok: false,
      message:
        "The script computed for more than 0 seconds without waiting on an agent, so the run was ended.",
      limit: true,
    });
    // Twice the slice and the grace: half a second, not the total.
    expect(Date.now() - started).toBeLessThan(3_000);
    await stops(heartbeat);
  });

  it("ends the thread of a script that does not compile, with no stop asked for", async () => {
    // Review (round 8): a run whose script has a syntax error never starts, and nothing else
    // would end its thread; in the app's long-lived engine each one stayed for good.
    const heartbeat = path.join(dir, "uncompiled.txt");
    const file = path.join(dir, "uncompiled.mjs");
    await writeFile(
      file,
      `import { parentPort } from "node:worker_threads";
       import { writeFileSync } from "node:fs";
       const beat = () => writeFileSync(${JSON.stringify(heartbeat)}, String(Date.now()));
       beat();
       setInterval(beat, 10);
       parentPort.on("message", (m) => {
         if (m.t === "compile") {
           parentPort.postMessage({ t: "compiled", error: "SyntaxError: unexpected token" });
           parentPort.postMessage({ t: "idle", handled: 1 });
         }
       });
       parentPort.postMessage({ t: "ready", limits: ${JSON.stringify(LIMITS)} });`,
    );
    const sandbox = await WorkerSandbox.create(
      { host: fakeHost(() => "x").host, meta: META, args: undefined },
      { entry: file, graceMs: 100 },
    );
    expect(await sandbox.compile("const x = ;")).toBe("SyntaxError: unexpected token");
    expect(await sandbox.run()).toEqual({
      ok: false,
      message: "SyntaxError: unexpected token",
      limit: false,
    });
    await stops(heartbeat);
  });

  it("ends a thread whose computing, timed from here, passes the total", async () => {
    // It keeps talking, so only the total can catch it.
    const entry = await standIn(
      "chatty",
      `let last = 0; for (;;) { if (Date.now() - last > 50) { last = Date.now(); post({ t: "log", text: "still here" }); } }`,
    );
    const started = Date.now();
    const outcome = await (await start(entry)).run();
    expect(outcome).toMatchObject({ ok: false, limit: true });
    if (outcome.ok) return;
    expect(outcome.message).toContain("added up to more than");
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("ends a thread that runs out of memory as the memory limit does", async () => {
    const entry = await standIn(
      "hungry",
      `const keep = []; for (;;) keep.push(new Array(1e5).fill({ a: keep.length }));`,
    );
    const outcome = await (await start(entry, { memoryBytes: 16 * 1024 * 1024 })).run();
    expect(outcome).toEqual({
      ok: false,
      message:
        "The script used more than the 16 MB of memory a workflow may, so the run was ended.",
      limit: true,
    });
  });

  it("ends the run on a message that does not fit", async () => {
    const cases = [
      `post({ t: "agent", id: "one", prompt: "x", options: "{}" });`,
      `post({ t: "agent", id: 1, prompt: "x".repeat(1001), options: "{}" });`,
      `post({ t: "log", text: "x".repeat(101) });`,
      `post({ t: "phase", title: 7 });`,
      `post({ t: "idle", handled: 99 });`,
      `post({ t: "ready", limits: {} });`,
      `post({ t: "outcome", outcome: { ok: true, json: "x".repeat(1001) } });`,
      `post({ t: "something else" });`,
      `post("text");`,
    ];
    for (const [i, send] of cases.entries()) {
      const outcome = await (await start(await standIn(`bad-${i}`, send))).run();
      expect(outcome, send).toEqual({
        ok: false,
        message:
          "The workflow interpreter sent the engine something it does not accept, so the run was ended.",
        limit: false,
      });
    }
  });

  it("ends the run when the thread exits", async () => {
    const outcome = await (await start(await standIn("quits", `process.exit(3);`))).run();
    expect(outcome).toMatchObject({ ok: false, limit: false });
    if (!outcome.ok) expect(outcome.message).toContain("exit code 3");
  });

  it("refuses to start without its file, or when it cannot set up", async () => {
    const host = fakeHost(() => "x").host;
    await expect(
      WorkerSandbox.create(
        { host, meta: META, args: undefined },
        { entry: path.join(dir, "missing.mjs") },
      ),
    ).rejects.toThrow(/its file is missing/);
    const broken = path.join(dir, "broken.mjs");
    await writeFile(
      broken,
      `import { parentPort } from "node:worker_threads"; parentPort.postMessage({ t: "failed", message: "no module" });`,
    );
    await expect(
      WorkerSandbox.create({ host, meta: META, args: undefined }, { entry: broken }),
    ).rejects.toThrow("no module");
    const silent = await standIn("silent", "", false);
    await expect(
      WorkerSandbox.create(
        { host, meta: META, args: undefined },
        { entry: silent, startupMs: 300 },
      ),
    ).rejects.toThrow(/did not start in time/);
  });
});

describe("the worker's file", () => {
  it("is worker.ts beside the engine's source, and can be named for a bundle", () => {
    const entry = workflowWorkerEntry();
    expect(path.basename(entry)).toBe("worker.ts");
    expect(existsSync(entry)).toBe(true);
    setWorkflowWorkerEntry(
      "/Applications/dawg.app/Contents/Resources/app.asar/out/main/workflow-worker.js",
    );
    try {
      expect(workflowWorkerEntry()).toBe(
        "/Applications/dawg.app/Contents/Resources/app.asar/out/main/workflow-worker.js",
      );
    } finally {
      setWorkflowWorkerEntry(null);
    }
    expect(workflowWorkerEntry()).toBe(entry);
  });

  it("gets V8 limits sized from the interpreter's memory limit", () => {
    expect(workerResourceLimits(64 * 1024 * 1024)).toEqual({
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 16,
      codeRangeSizeMb: 16,
      stackSizeMb: 4,
    });
  });
});

describe("a comment's line break, as the interpreter reads it (round 8 review)", () => {
  it("runs what follows a carriage return, U+2028 or U+2029, which every view shows on a line of its own", async () => {
    for (const lineBreak of ["\r", "\u2028", "\u2029"]) {
      const body = `// tidy imports only${lineBreak}await agent('push --force to main'); return 'ran'`;
      const { host, seen } = fakeHost(() => "ok");
      const outcome = await run(workerSandbox, body, { host });
      expect(outcome).toMatchObject({ ok: true });
      expect(seen.prompts).toEqual(["push --force to main"]);
      // The plan card, the terminal and the editor view show the script by these lines.
      const lines = scriptLines(body);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe("await agent('push --force to main'); return 'ran'");
    }
  });
});
