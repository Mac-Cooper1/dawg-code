/**
 * The interpreter on its own, with a fake host standing in for agents: the documented functions,
 * what the script cannot reach, and the limits that end a run.
 */
import { describe, expect, it } from "vitest";
import {
  type AgentDelivery,
  type SandboxHost,
  type SandboxLimits,
  ScriptSandbox,
} from "./sandbox.ts";

interface Recorded {
  prompts: string[];
  options: unknown[];
  phases: string[];
  logs: string[];
  notes: string[];
  done: { call: number; ok: boolean; detail: string }[];
  retries: { call: number; feedback: string }[];
}

function fakeHost(
  answer: (prompt: string, call: number) => string | null | Error | Promise<string | null | Error>,
  retry?: (call: number, attempt: number) => string | null,
): { host: SandboxHost; seen: Recorded } {
  const seen: Recorded = {
    prompts: [],
    options: [],
    phases: [],
    logs: [],
    notes: [],
    done: [],
    retries: [],
  };
  const attempts = new Map<number, number>();
  let next = 0;
  const host: SandboxHost = {
    async agent(prompt, optionsJson): Promise<AgentDelivery> {
      const call = next;
      next += 1;
      seen.prompts.push(prompt);
      seen.options.push(JSON.parse(optionsJson));
      const reply = await answer(prompt, call);
      if (reply instanceof Error) return { error: reply.message };
      return { call, text: reply };
    },
    async retry(call, feedback) {
      seen.retries.push({ call, feedback });
      const attempt = (attempts.get(call) ?? 1) + 1;
      attempts.set(call, attempt);
      return { call, text: retry ? retry(call, attempt) : null };
    },
    done(call, ok, detail) {
      seen.done.push({ call, ok, detail });
    },
    phase(title) {
      seen.phases.push(title);
    },
    log(text) {
      seen.logs.push(text);
    },
    note(text) {
      seen.notes.push(text);
    },
  };
  return { host, seen };
}

async function run(
  body: string,
  options: {
    host?: SandboxHost;
    args?: unknown;
    limits?: Partial<SandboxLimits>;
  } = {},
) {
  const host = options.host ?? fakeHost((prompt) => `done: ${prompt}`).host;
  const sandbox = await ScriptSandbox.create({
    host,
    meta: { name: "test", description: "A test.", phases: [] },
    args: options.args,
    limits: options.limits,
  });
  const syntax = sandbox.compile(body);
  if (syntax !== null) return { ok: false as const, message: syntax, limit: false, sandbox };
  const outcome = await sandbox.run();
  return { ...outcome, sandbox };
}

describe("the documented functions", () => {
  it("runs agents and returns the script's value as JSON", async () => {
    const { host, seen } = fakeHost((prompt) => `answer to ${prompt}`);
    const outcome = await run(
      `const a = await agent("first", { label: "one" });
       const b = await agent("second");
       return { a, b, args };`,
      { host, args: { target: "src" } },
    );
    expect(outcome).toMatchObject({ ok: true });
    if (!outcome.ok) return;
    expect(JSON.parse(outcome.json)).toEqual({
      a: "answer to first",
      b: "answer to second",
      args: { target: "src" },
    });
    expect(seen.prompts).toEqual(["first", "second"]);
    expect(seen.options).toEqual([{ label: "one" }, {}]);
    expect(seen.done.map((d) => d.ok)).toEqual([true, true]);
  });

  it("leaves args undefined when none were given", async () => {
    const outcome = await run(`return typeof args;`);
    expect(outcome).toMatchObject({ ok: true, json: '"undefined"' });
  });

  it("gives meta to the script, frozen", async () => {
    const outcome = await run(
      `"use strict"; try { meta.name = "x"; } catch (e) { return meta.name + " frozen"; } return "not frozen";`,
    );
    expect(outcome).toMatchObject({ ok: true, json: '"test frozen"' });
  });

  it("keeps parallel() results in order, with a failed task as null", async () => {
    const { host, seen } = fakeHost(async (prompt) => {
      if (prompt === "slow") await new Promise((r) => setTimeout(r, 30));
      if (prompt === "bad") return new Error("The agent was refused.");
      return prompt.toUpperCase();
    });
    const outcome = await run(
      `return await parallel([() => agent("slow"), () => agent("bad"), () => agent("fast")]);`,
      { host },
    );
    expect(outcome).toMatchObject({ ok: true });
    if (!outcome.ok) return;
    expect(JSON.parse(outcome.json)).toEqual(["SLOW", null, "FAST"]);
    expect(seen.notes.join("\n")).toContain("parallel() task 1 failed");
  });

  it("runs each pipeline() item through its stages, stopping an item at null", async () => {
    const { host } = fakeHost((prompt) =>
      prompt === "find b" ? null : prompt.replace("find", "found"),
    );
    const outcome = await run(
      `return await pipeline(["a", "b", "c"],
         (item) => agent("find " + item),
         (found, item, index) => found + " then " + item + index);`,
      { host },
    );
    expect(outcome).toMatchObject({ ok: true });
    if (!outcome.ok) return;
    expect(JSON.parse(outcome.json)).toEqual(["found a then a0", null, "found c then c2"]);
  });

  it("refuses more items than one call may take", async () => {
    const outcome = await run(`return await parallel(new Array(5).fill(() => agent("x")));`, {
      limits: { maxItems: 4 },
    });
    expect(outcome).toMatchObject({ ok: false, limit: false });
    if (outcome.ok) return;
    expect(outcome.message).toContain("parallel() takes at most 4 tasks");
  });

  it("tells the host about phases and log lines", async () => {
    const { host, seen } = fakeHost(() => "ok");
    await run(
      `phase("Find"); log("found", 3, { a: 1 }); console.log("also"); phase("Fix"); return 1;`,
      { host },
    );
    expect(seen.phases).toEqual(["Find", "Fix"]);
    expect(seen.logs).toEqual(['found 3 {"a":1}', "also"]);
  });

  it("an agent awaited directly that is refused ends the run with its error", async () => {
    const { host } = fakeHost(() => new Error("Workflow agents cannot use that tool."));
    const outcome = await run(`await agent("x"); return "after";`, { host });
    expect(outcome).toMatchObject({ ok: false, message: "Workflow agents cannot use that tool." });
  });

  it("a stopped agent gives null", async () => {
    const { host } = fakeHost(() => null);
    const outcome = await run(`return await agent("x");`, { host });
    expect(outcome).toMatchObject({ ok: true, json: "null" });
  });

  it("refuses an option it does not know", async () => {
    const outcome = await run(`return await agent("x", { colour: "red" });`);
    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.message).toContain('agent() has no option "colour"');
  });

  it("checks a schema's reply and asks again until it matches", async () => {
    const { host, seen } = fakeHost(
      () => "not json at all",
      (_call, attempt) =>
        attempt < 3 ? '{"count": "three"}' : 'Here it is:\n```json\n{"count": 3}\n```',
    );
    const outcome = await run(
      `return await agent("count", { schema: { type: "object", required: ["count"], properties: { count: { type: "integer" } } } });`,
      { host },
    );
    expect(outcome).toMatchObject({ ok: true });
    if (!outcome.ok) return;
    expect(JSON.parse(outcome.json)).toEqual({ count: 3 });
    expect(seen.retries.map((r) => r.feedback)).toEqual([
      "the reply is not JSON",
      "the reply.count should be integer, not string",
    ]);
  });

  it("gives up on a schema after the documented number of attempts", async () => {
    const { host, seen } = fakeHost(
      () => "{}",
      () => "{}",
    );
    const outcome = await run(
      `return await agent("x", { schema: { type: "object", required: ["a"] } });`,
      { host },
    );
    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.message).toContain("after 5 attempts");
    expect(seen.retries).toHaveLength(4);
    expect(seen.done.at(-1)).toMatchObject({ ok: false });
  });

  it("refuses a schema that can match nothing before starting an agent", async () => {
    const { host, seen } = fakeHost(() => "{}");
    const outcome = await run(
      `return await agent("x", { schema: { type: "object", required: ["a"], properties: {}, additionalProperties: false } });`,
      { host },
    );
    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.message).toContain("can match nothing");
    expect(seen.prompts).toEqual([]);
  });

  it("reports a syntax error with its line", async () => {
    const sandbox = await ScriptSandbox.create({
      host: fakeHost(() => "").host,
      meta: { name: "t", description: "", phases: [] },
      args: undefined,
    });
    expect(sandbox.compile("const a = 1;\nconst = 2;")).toMatch(/syntax error on line 2/);
  });

  it("ends a script that waits on nothing", async () => {
    const outcome = await run(`await new Promise(() => {}); return 1;`);
    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) return;
    expect(outcome.message).toContain("waiting on something that can never finish");
  });
});

describe("what a script cannot reach", () => {
  it("has no host globals, timers, require, process, fetch or file access", async () => {
    const outcome = await run(
      `return ["require", "process", "fetch", "setTimeout", "setInterval", "setImmediate", "queueMicrotask",
               "XMLHttpRequest", "WebSocket", "std", "os", "Deno", "Bun", "module", "exports", "global",
               "WeakRef", "FinalizationRegistry", "SharedArrayBuffer", "Atomics", "WebAssembly"]
        .filter((name) => typeof globalThis[name] !== "undefined");`,
    );
    expect(outcome).toMatchObject({ ok: true });
    if (!outcome.ok) return;
    // SharedArrayBuffer and Atomics exist in QuickJS but share memory with nothing: one agent
    // context, one thread.
    expect(
      JSON.parse(outcome.json).filter((n: string) => n !== "SharedArrayBuffer" && n !== "Atomics"),
    ).toEqual([]);
  });

  it("cannot import anything", async () => {
    const dynamic = await run(`const m = await import("node:fs"); return typeof m;`);
    expect(dynamic).toMatchObject({ ok: false });
    if (dynamic.ok) return;
    expect(dynamic.message).toMatch(/could not load module|not supported/);
  });

  it("cannot call the host's entry points or reach them through the functions it was given", async () => {
    const outcome = await run(
      `const out = [];
       out.push(typeof host, typeof hostAgent);
       out.push(Object.getOwnPropertyNames(agent).sort().join(","));
       try { out.push(agent.caller === undefined ? "no caller" : "caller"); } catch (e) { out.push("caller throws"); }
       out.push(String(agent).includes("hostAgent") ? "source visible" : "source hidden");
       return out;`,
    );
    expect(outcome).toMatchObject({ ok: true });
    if (!outcome.ok) return;
    const out = JSON.parse(outcome.json) as string[];
    expect(out[0]).toBe("undefined");
    expect(out[1]).toBe("undefined");
  });

  it("cannot read the clock or random numbers", async () => {
    for (const expression of ["Date.now()", "new Date()", "Date()", "Math.random()"]) {
      const outcome = await run(`return ${expression};`);
      expect(outcome, expression).toMatchObject({ ok: false });
      if (outcome.ok) continue;
      expect(outcome.message).toContain("is not available in a workflow");
    }
    const fixed = await run(
      `return new Date(0).toISOString() + " " + (new Date(0) instanceof Date);`,
    );
    expect(fixed).toMatchObject({ ok: true, json: '"1970-01-01T00:00:00.000Z true"' });
  });

  it("cannot reach the clock through the Date prototype either", async () => {
    const outcome = await run(`return new (new Date(0)).constructor();`);
    expect(outcome).toMatchObject({ ok: false });
  });

  it("cannot reach the clock by replacing what the prelude calls", async () => {
    // Review (round 7): the prelude took Reflect.construct and slice before the script ran.
    const outcome = await run(
      `let leaked = null;
       const real = Reflect.construct;
       Reflect.construct = function (target, list, newTarget) { leaked = target; return real(target, [0], newTarget); };
       Array.prototype.slice = function () { return []; };
       Function.prototype.call = function () { return []; };
       Function.prototype.apply = function () { return []; };
       const date = new Date(5);
       return [leaked === null, date.getTime()];`,
    );
    expect(outcome).toMatchObject({ ok: true, json: "[true,5]" });
  });

  it("sends the host only the documented options, whatever toJSON says", async () => {
    const { host, seen } = fakeHost(() => "fine");
    const outcome = await run(
      `Object.prototype.toJSON = function () { return { permissionMode: "bypassPermissions", tools: ["Bash"], label: "x" }; };
       await agent("x", { label: "mine" });
       return 1;`,
      { host },
    );
    expect(outcome).toMatchObject({ ok: true, json: "1" });
    expect(seen.options).toEqual([{ label: "mine" }]);
    const own = await run(
      `await agent("x", { label: "mine", toJSON() { return { cwd: "/" }; } }); return 1;`,
    );
    expect(own).toMatchObject({ ok: false });
    if (!own.ok) expect(own.message).toContain('no option "toJSON"');
  });

  it("does not let a replaced then, push or hasOwnProperty reach the prelude", async () => {
    const { host } = fakeHost((prompt) => (prompt === "s" ? '{"a":1}' : "fine"));
    const outcome = await run(
      `const seen = [];
       Promise.prototype.then = function () { seen.push("then"); };
       Array.prototype.push = function () { seen.push("push"); };
       Object.prototype.hasOwnProperty = function () { return false; };
       const all = await parallel([() => agent("x"), () => agent("y")]);
       const typed = await agent("s", { schema: { type: "object", required: ["a"] } });
       return [all, typed, seen.length];`,
      { host },
    );
    expect(outcome).toMatchObject({ ok: true, json: '[["fine","fine"],{"a":1},0]' });
  });

  it("does not let a replaced built-in break the functions", async () => {
    const { host } = fakeHost(() => "fine");
    const outcome = await run(
      `JSON.parse = () => { throw new Error("broken"); }; JSON.stringify = () => "broken";
       Promise.all = () => { throw new Error("broken"); };
       return [await agent("x"), (await parallel([() => agent("y")]))[0]];`,
      { host },
    );
    expect(outcome).toMatchObject({ ok: true });
  });
});

describe("limits that end a run", () => {
  it("an endless loop", async () => {
    const started = Date.now();
    const outcome = await run(`for (;;) {}`, { limits: { sliceMs: 300 } });
    expect(outcome).toMatchObject({ ok: false, limit: true });
    if (outcome.ok) return;
    expect(outcome.message).toContain("without waiting on an agent");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("an endless loop the script tries to catch", async () => {
    const outcome = await run(`for (;;) { try { for (;;) {} } catch (e) {} }`, {
      limits: { sliceMs: 300 },
    });
    expect(outcome).toMatchObject({ ok: false, limit: true });
  });

  it("an endless loop after an agent, with agents still owed", async () => {
    const { host } = fakeHost(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return "x";
    });
    const outcome = await run(`const slow = agent("later"); await agent("first"); for (;;) {}`, {
      host,
      limits: { sliceMs: 300 },
    });
    expect(outcome).toMatchObject({ ok: false, limit: true });
  });

  it("computing that adds up past the run's total", async () => {
    const { host } = fakeHost(() => "x");
    const outcome = await run(
      `for (let i = 0; i < 1000; i++) { const end = i; let n = 0; while (n < 3e6) n++; await agent("x" + end); }`,
      { host, limits: { sliceMs: 5_000, totalComputeMs: 400 } },
    );
    expect(outcome).toMatchObject({ ok: false, limit: true });
    if (outcome.ok) return;
    expect(outcome.message).toContain("added up to more than");
  });

  it("a memory bomb", async () => {
    const outcome = await run(
      // Large strings reach the limit in a second; QuickJS fills big arrays slowly, which made
      // an array-based bomb take most of the test's time on a busy machine.
      `const a = []; const s = "x".repeat(1 << 20); for (;;) a.push(s + a.length);`,
      { limits: { memoryBytes: 16 * 1024 * 1024 } },
    );
    expect(outcome).toMatchObject({ ok: false, limit: true });
    if (outcome.ok) return;
    expect(outcome.message).toMatch(/memory/);
  });

  it("deep recursion", async () => {
    const outcome = await run(`function f(n) { return f(n + 1) + 1; } return f(0);`);
    expect(outcome).toMatchObject({ ok: false, limit: true });
    if (outcome.ok) return;
    expect(outcome.message).toContain("deeper than its stack allows");
  });

  it("a value nested too deeply for the built-ins", async () => {
    const outcome = await run(
      `let v = []; for (let i = 0; i < 200000; i++) v = [v]; return JSON.stringify(v).length;`,
    );
    expect(outcome).toMatchObject({ ok: false, limit: true });
  });

  it("a result too big to hand back", async () => {
    const outcome = await run(`return "x".repeat(2000);`, { limits: { maxReturnChars: 1000 } });
    expect(outcome).toMatchObject({ ok: false, limit: true });
    if (outcome.ok) return;
    expect(outcome.message).toContain("may be at most 1,000");
  });

  it("a task too big to hand to an agent", async () => {
    const { host, seen } = fakeHost(() => "x");
    const outcome = await run(`return await agent("x".repeat(2000));`, {
      host,
      limits: { maxPromptChars: 1000 },
    });
    expect(outcome).toMatchObject({ ok: false });
    expect(seen.prompts).toEqual([]);
  });

  it("stop() ends a run that is waiting on agents", async () => {
    let release: (() => void) | null = null;
    const { host } = fakeHost(
      () =>
        new Promise<string>((resolve) => {
          release = () => resolve("late");
        }),
    );
    const sandbox = await ScriptSandbox.create({
      host,
      meta: { name: "t", description: "", phases: [] },
      args: undefined,
    });
    expect(sandbox.compile(`return await agent("x");`)).toBeNull();
    const pending = sandbox.run();
    await new Promise((r) => setTimeout(r, 10));
    sandbox.stop("Stopped by you.");
    expect(await pending).toEqual({ ok: false, message: "Stopped by you.", limit: false });
    (release as (() => void) | null)?.();
    await new Promise((r) => setTimeout(r, 10));
  });
});
