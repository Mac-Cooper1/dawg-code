/**
 * The interpreter a workflow's script runs in (Phase 5 spec, "Workflows": "run in an isolated
 * interpreter with no filesystem or network access of its own").
 *
 * QuickJS, compiled to WebAssembly (quickjs-emscripten, the synchronous single-file build). Each
 * run gets a WebAssembly module of its own, and one runtime and context in it, so nothing of one
 * run can reach another, and a run that breaks a limit is simply dropped with its module.
 *
 * - The global scope holds the language's own built-ins and what ./prelude.ts adds: `agent()`,
 *   `parallel()`, `pipeline()`, `phase()`, `log()`, `meta` and `args`. There is no `require`,
 *   no module loader (so `import()` fails), no timers, no `process`, no file or network access:
 *   QuickJS has none of its own, and dawg adds none.
 * - Values cross as text. The script's options and results reach the host as JSON strings the
 *   prelude made and measured; the host hands back JSON strings the prelude parses. No host
 *   object or function is ever given to the script, and the host never runs a getter or method
 *   of the script's values.
 * - Limits: a memory limit and a stack limit on the runtime, and an interrupt handler that ends a
 *   stretch of computing that runs longer than `sliceMs` without waiting on an agent, and a run
 *   whose computing adds up to more than `totalComputeMs`. A limit ends the run even when the
 *   script catches the error it raised. A recursion so deep that it exhausts the host's own stack
 *   (some built-ins recurse natively, such as `JSON.stringify` of a deeply nested value) is
 *   caught here and ends the run the same way; the module is then never touched again.
 */
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
} from "quickjs-emscripten-core";
import { PRELUDE, type PreludeLimits } from "./prelude.ts";

export interface SandboxLimits extends PreludeLimits {
  /** The runtime's heap. */
  memoryBytes: number;
  /** The interpreter's own stack. */
  stackBytes: number;
  /** The longest stretch of computing without waiting on an agent. */
  sliceMs: number;
  /** All the computing of one run, added up. */
  totalComputeMs: number;
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 256 * 1024,
  sliceMs: 10_000,
  totalComputeMs: 120_000,
  maxItems: 4096,
  maxPromptChars: 100_000,
  maxOptionsChars: 64 * 1024,
  maxReturnChars: 100_000,
  maxLogChars: 2_000,
  maxAttempts: 5,
};

/** What the host answers an `agent()` call or a retry with, once it has an answer. */
export type AgentDelivery =
  /** `text` null: the agent was stopped or hit an error it cannot recover from; agent() gives null. */
  | { call: number; text: string | null }
  /** The call is refused: agent() throws this message. */
  | { error: string };

/** The host's side of the script's functions. Called while the script runs: never re-enter. */
export interface SandboxHost {
  agent(prompt: string, optionsJson: string): Promise<AgentDelivery>;
  /** Another attempt for a call whose reply did not match its schema. */
  retry(call: number, feedback: string): Promise<AgentDelivery>;
  /** The script accepted (or gave up on) a call's latest reply. */
  done(call: number, ok: boolean, detail: string): void;
  phase(title: string): void;
  log(text: string): void;
  /** Something the run should mention, such as a parallel() task that failed. */
  note(text: string): void;
}

export type SandboxOutcome =
  | { ok: true; json: string }
  | {
      ok: false;
      message: string;
      /** A limit ended it (time, memory, stack, size), rather than the script's own error. */
      limit: boolean;
    };

/** Round 8: what a run gives its interpreter when it sets one up. */
export interface SandboxInput {
  host: SandboxHost;
  meta: unknown;
  args: unknown;
  limits?: Partial<SandboxLimits>;
}

/**
 * Round 8: what a run needs of its interpreter, whether it runs on the engine's own thread
 * (`ScriptSandbox`) or in a worker thread (./worker-sandbox.ts).
 */
export interface WorkflowSandbox {
  readonly limits: SandboxLimits;
  /** Null when the body compiles; otherwise why not (a syntax error, with its line), in a sentence. */
  compile(body: string): string | null | Promise<string | null>;
  /** Runs the compiled body; resolves when it returns, throws, or a limit ends it. */
  run(): Promise<SandboxOutcome>;
  /** Ends the run: the script gets no more answers and its interpreter is dropped. */
  stop(reason: string): void;
  /**
   * Resolves once the interpreter has run all it can with what it was given, so every call the
   * script makes before its next answer has reached the host. A relaunch hands back its next
   * recorded reply only then (./run.ts). Resolves at once after the run's end.
   */
  settled(): Promise<void>;
}

/** Round 8: sets up one run's interpreter. */
export type SandboxFactory = (input: SandboxInput) => Promise<WorkflowSandbox>;

const TIME_LIMIT = (ms: number) =>
  `The script computed for more than ${Math.round(ms / 1000)} seconds without waiting on an agent, so the run was ended.`;

/** One run's interpreter. */
export class ScriptSandbox implements WorkflowSandbox {
  readonly limits: SandboxLimits;
  readonly #runtime: QuickJSRuntime;
  readonly #context: QuickJSContext;
  readonly #host: SandboxHost;
  #api: QuickJSHandle | null = null;
  #main: QuickJSHandle | null = null;
  readonly #deferred = new Map<number, QuickJSDeferredPromise>();
  #nextDeferred = 1;
  /** Set once a limit is broken or the run is ended: the module is not touched again. */
  #dead: string | null = null;
  #deadIsLimit = false;
  /** A host stack overflow happened inside the module: it may be in any state. */
  #trapped = false;
  #sliceDeadline = 0;
  /** The deadline is the run's total, not the slice's. */
  #deadlineIsTotal = false;
  #computed = 0;
  #pumping = false;
  #finish: ((outcome: SandboxOutcome) => void) | null = null;
  #outcome: SandboxOutcome | null = null;

  private constructor(
    runtime: QuickJSRuntime,
    context: QuickJSContext,
    host: SandboxHost,
    limits: SandboxLimits,
  ) {
    this.#runtime = runtime;
    this.#context = context;
    this.#host = host;
    this.limits = limits;
  }

  /** A fresh module, runtime and context with the prelude in place. */
  static async create(input: SandboxInput): Promise<ScriptSandbox> {
    const limits = { ...DEFAULT_SANDBOX_LIMITS, ...(input.limits ?? {}) };
    const module = await newQuickJSWASMModuleFromVariant(variant);
    const runtime = module.newRuntime();
    runtime.setMemoryLimit(limits.memoryBytes);
    runtime.setMaxStackSize(limits.stackBytes);
    // No module loader is set, so `import()` cannot load anything.
    const context = runtime.newContext();
    const sandbox = new ScriptSandbox(runtime, context, input.host, limits);
    runtime.setInterruptHandler(() => sandbox.#interrupt());
    sandbox.#install(input.meta, input.args);
    return sandbox;
  }

  /** Why the run ended early, or null. */
  get ended(): string | null {
    return this.#dead;
  }

  #interrupt(): boolean {
    if (this.#dead !== null) return true;
    if (Date.now() > this.#sliceDeadline) {
      this.#kill(
        this.#deadlineIsTotal ? this.#totalMessage() : TIME_LIMIT(this.limits.sliceMs),
        true,
      );
      return true;
    }
    return false;
  }

  /** Runs `fn` inside the module, timed, with a host stack overflow turned into the run's end. */
  #enter<T>(fn: () => T): T | null {
    if (this.#dead !== null) return null;
    const started = Date.now();
    const left = this.limits.totalComputeMs - this.#computed;
    if (left <= 0) {
      this.#kill(this.#totalMessage(), true);
      return null;
    }
    this.#deadlineIsTotal = left < this.limits.sliceMs;
    this.#sliceDeadline = started + Math.min(this.limits.sliceMs, left);
    try {
      return fn();
    } catch (error) {
      // Thrown by the host itself, not the script: most often its stack ran out inside a
      // built-in that recurses natively. The module may be half way through anything.
      this.#trapped = true;
      const stack = error instanceof RangeError;
      this.#kill(
        stack
          ? "The script went deeper than its stack allows (deep recursion, or a value nested too deeply), so the run was ended."
          : `The interpreter failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
      return null;
    } finally {
      this.#computed += Date.now() - started;
      if (this.#computed >= this.limits.totalComputeMs && this.#dead === null) {
        this.#kill(this.#totalMessage(), true);
      }
    }
  }

  #install(meta: unknown, args: unknown): void {
    const ctx = this.#context;
    const host = ctx.newObject();
    const fn = (name: string, impl: (...args: QuickJSHandle[]) => QuickJSHandle | undefined) => {
      const handle = ctx.newFunction(name, impl);
      ctx.setProp(host, name, handle);
      handle.dispose();
    };
    fn("agent", (prompt, options) => {
      const text = this.#string(prompt);
      const json = this.#string(options);
      if (text === null || json === null)
        return this.#rejected("agent() was given a value it cannot take.");
      return this.#promise(() => this.#host.agent(text, json));
    });
    fn("retry", (call, feedback) => {
      const id = this.#number(call);
      const text = this.#string(feedback);
      if (id === null || text === null) return this.#rejected("A retry was asked for wrongly.");
      return this.#promise(() => this.#host.retry(id, text.slice(0, 2_000)));
    });
    fn("done", (call, ok, detail) => {
      const id = this.#number(call);
      if (id !== null) {
        this.#host.done(
          id,
          ctx.typeof(ok) === "boolean" && ctx.dump(ok) === true,
          this.#string(detail) ?? "",
        );
      }
      return undefined;
    });
    fn("phase", (title) => {
      const text = this.#string(title);
      if (text !== null) this.#host.phase(text.slice(0, 120));
      return undefined;
    });
    fn("log", (text) => {
      const value = this.#string(text);
      if (value !== null) this.#host.log(value.slice(0, this.limits.maxLogChars));
      return undefined;
    });
    fn("note", (text) => {
      const value = this.#string(text);
      if (value !== null) this.#host.note(value.slice(0, 2_000));
      return undefined;
    });

    const preludeLimits: PreludeLimits = {
      maxItems: this.limits.maxItems,
      maxPromptChars: this.limits.maxPromptChars,
      maxOptionsChars: this.limits.maxOptionsChars,
      maxReturnChars: this.limits.maxReturnChars,
      maxLogChars: this.limits.maxLogChars,
      maxAttempts: this.limits.maxAttempts,
    };
    const result = this.#enter(() => {
      const factory = ctx.unwrapResult(ctx.evalCode(PRELUDE, "dawg-workflow-prelude.js"));
      const limitsJson = ctx.newString(JSON.stringify(preludeLimits));
      const metaJson = ctx.newString(JSON.stringify(meta ?? null));
      const argsJson = args === undefined ? ctx.undefined : ctx.newString(JSON.stringify(args));
      try {
        return ctx.unwrapResult(
          ctx.callFunction(factory, ctx.undefined, host, limitsJson, metaJson, argsJson),
        );
      } finally {
        factory.dispose();
        limitsJson.dispose();
        metaJson.dispose();
        if (args !== undefined) argsJson.dispose();
      }
    });
    host.dispose();
    if (result === null) throw new Error(this.#dead ?? "The workflow interpreter could not start.");
    this.#api = result;
  }

  /** A string argument, or null when it is not one. */
  #string(handle: QuickJSHandle | undefined): string | null {
    if (handle === undefined || this.#context.typeof(handle) !== "string") return null;
    return this.#context.getString(handle);
  }

  #number(handle: QuickJSHandle | undefined): number | null {
    if (handle === undefined || this.#context.typeof(handle) !== "number") return null;
    const value = this.#context.getNumber(handle);
    return Number.isSafeInteger(value) ? value : null;
  }

  /** A promise for the script whose answer comes from the host later, never in this call. */
  #promise(start: () => Promise<AgentDelivery>): QuickJSHandle {
    const deferred = this.#context.newPromise();
    const id = this.#nextDeferred;
    this.#nextDeferred += 1;
    this.#deferred.set(id, deferred);
    // The host answers on a later tick, so the interpreter is never entered from inside itself.
    void Promise.resolve()
      .then(start)
      .then(
        (delivery) => this.#settle(id, delivery),
        (error: unknown) =>
          this.#settle(id, { error: error instanceof Error ? error.message : String(error) }),
      );
    return deferred.handle;
  }

  #rejected(message: string): QuickJSHandle {
    return this.#promise(async () => ({ error: message }));
  }

  #settle(id: number, delivery: AgentDelivery): void {
    const deferred = this.#deferred.get(id);
    this.#deferred.delete(id);
    if (deferred === undefined || this.#dead !== null) return;
    this.#enter(() => {
      const value = this.#context.newString(JSON.stringify(delivery));
      deferred.resolve(value);
      value.dispose();
    });
    this.#pump();
  }

  /** Whether the host still owes the script an answer. */
  get waiting(): number {
    return this.#deferred.size;
  }

  /**
   * Compiles the body as an async function. Null when it compiles; otherwise the syntax error,
   * with its line in the file.
   */
  compile(body: string): string | null {
    const ctx = this.#context;
    const api = this.#api;
    if (api === null) return this.#dead ?? "The interpreter is not ready.";
    const out = this.#enter(() => {
      const compile = ctx.getProp(api, "compile");
      const source = ctx.newString(body);
      try {
        const result = ctx.unwrapResult(ctx.callFunction(compile, ctx.undefined, source));
        const fn = ctx.getProp(result, "fn");
        if (ctx.typeof(fn) === "function") {
          this.#main = fn;
          result.dispose();
          return null;
        }
        fn.dispose();
        const error = ctx.getProp(result, "error");
        const line = ctx.getProp(result, "line");
        const text = ctx.typeof(error) === "string" ? ctx.getString(error) : "it cannot be read";
        // The body is compiled as a function, whose text starts two lines in.
        const at = ctx.typeof(line) === "number" ? Math.max(1, ctx.getNumber(line) - 2) : null;
        error.dispose();
        line.dispose();
        result.dispose();
        return `The script has a syntax error${at === null ? "" : ` on line ${at}`}: ${text}`;
      } finally {
        compile.dispose();
        source.dispose();
      }
    });
    if (out === null && this.#dead !== null) return this.#dead;
    return out;
  }

  /** Runs the compiled body; resolves when it returns, throws, or a limit ends it. */
  run(): Promise<SandboxOutcome> {
    if (this.#outcome !== null) return Promise.resolve(this.#outcome);
    return new Promise<SandboxOutcome>((resolve) => {
      this.#finish = resolve;
      const api = this.#api;
      const fn = this.#main;
      if (api === null || fn === null) {
        this.#end({
          ok: false,
          message: this.#dead ?? "The script was not compiled.",
          limit: false,
        });
        return;
      }
      const ctx = this.#context;
      const promise = this.#enter(() => {
        const start = ctx.getProp(api, "start");
        try {
          return ctx.unwrapResult(ctx.callFunction(start, ctx.undefined, fn));
        } finally {
          start.dispose();
        }
      });
      if (promise === null) {
        this.#end({ ok: false, message: this.#dead ?? "The script could not start.", limit: true });
        return;
      }
      fn.dispose();
      this.#main = promise;
      this.#pump();
    });
  }

  /** Runs what the script has queued, then looks at whether it has finished. */
  #pump(): void {
    if (this.#pumping || this.#dead !== null) {
      if (this.#dead !== null)
        this.#end({ ok: false, message: this.#dead, limit: this.#deadIsLimit });
      return;
    }
    this.#pumping = true;
    try {
      this.#enter(() => {
        for (;;) {
          const result = this.#runtime.executePendingJobs(1024);
          if (result.error) {
            result.error.dispose();
            if (this.#dead !== null) return;
            continue;
          }
          if (result.value === 0 || this.#dead !== null) return;
        }
      });
    } finally {
      this.#pumping = false;
    }
    if (this.#dead !== null) {
      this.#end({ ok: false, message: this.#dead, limit: this.#deadIsLimit });
      return;
    }
    this.#check();
  }

  #check(): void {
    const main = this.#main;
    if (main === null || this.#finish === null) return;
    const ctx = this.#context;
    const state = this.#enter(() => ctx.getPromiseState(main));
    if (state === null) {
      this.#end({ ok: false, message: this.#dead ?? "The run ended.", limit: true });
      return;
    }
    if (state.type === "pending") {
      if (this.#deferred.size === 0) {
        this.#end({
          ok: false,
          message:
            "The script is waiting on something that can never finish: no agent is working for it and nothing else is queued.",
          limit: false,
        });
      }
      return;
    }
    const value = state.type === "fulfilled" ? state.value : state.error;
    const text =
      state.type === "fulfilled" && ctx.typeof(value) === "string" ? ctx.getString(value) : null;
    value.dispose();
    if (text === null) {
      // The prelude's own handler failed, which happens only when memory ran out inside it.
      this.#end({ ok: false, message: this.#memoryMessage(), limit: true });
      return;
    }
    let parsed: { ok: true; value: string } | { ok: false; limit: boolean; error: string };
    try {
      parsed = JSON.parse(text);
    } catch {
      this.#end({ ok: false, message: "The script's result could not be read.", limit: false });
      return;
    }
    if (parsed.ok === true) {
      // Checked again here: what the prelude hands over is never taken on trust.
      if (typeof parsed.value !== "string") {
        this.#end({ ok: false, message: "The script's result could not be read.", limit: false });
      } else if (parsed.value.length > this.limits.maxReturnChars) {
        this.#end({
          ok: false,
          message: `The script returned ${parsed.value.length.toLocaleString("en-US")} characters of JSON; a workflow's result may be at most ${this.limits.maxReturnChars.toLocaleString("en-US")}.`,
          limit: true,
        });
      } else {
        this.#end({ ok: true, json: parsed.value });
      }
      return;
    }
    if (typeof parsed.error !== "string") {
      this.#end({ ok: false, message: "The script failed.", limit: false });
      return;
    }
    // The interpreter's own limits surface as errors the script could catch; when one reaches
    // the end of the script, it is the limit that ended the run.
    if (/^InternalError: out of memory/.test(parsed.error)) {
      this.#end({ ok: false, message: this.#memoryMessage(), limit: true });
    } else if (/^InternalError: stack overflow/.test(parsed.error)) {
      this.#end({
        ok: false,
        message:
          "The script went deeper than its stack allows (deep recursion), so the run was ended.",
        limit: true,
      });
    } else {
      this.#end({ ok: false, message: parsed.error, limit: parsed.limit });
    }
  }

  #totalMessage(): string {
    return `The script's computing added up to more than ${Math.round(this.limits.totalComputeMs / 1000)} seconds, so the run was ended.`;
  }

  #memoryMessage(): string {
    return `The script used more than the ${Math.round(this.limits.memoryBytes / (1024 * 1024))} MB of memory a workflow may, so the run was ended.`;
  }

  #kill(reason: string, limit: boolean): void {
    if (this.#dead !== null) return;
    this.#dead = reason;
    this.#deadIsLimit = limit;
  }

  /** Ends the run from outside (stopped, or the session closing). */
  stop(reason: string): void {
    this.#kill(reason, false);
    this.#end({ ok: false, message: reason, limit: false });
  }

  /**
   * On the engine's thread the script computes only in promise jobs, which have all run by the
   * next immediate.
   */
  settled(): Promise<void> {
    return new Promise<void>((resolve) => setImmediate(resolve));
  }

  #end(outcome: SandboxOutcome): void {
    if (this.#outcome !== null) return;
    // A limit broken while the script carried on (it caught the error) still ends the run.
    this.#outcome =
      this.#dead !== null && outcome.ok ? { ok: false, message: this.#dead, limit: true } : outcome;
    if (this.#dead === null) this.#dead = outcome.ok ? "The run has ended." : outcome.message;
    const finish = this.#finish;
    this.#finish = null;
    this.#release();
    finish?.(this.#outcome);
  }

  /**
   * Frees the interpreter. After a trap, or with answers still owed, the module is left to the
   * garbage collector whole instead: freeing a runtime in an unknown state can abort.
   */
  #release(): void {
    if (this.#trapped || this.#deferred.size > 0) {
      this.#deferred.clear();
      return;
    }
    try {
      this.#main?.dispose();
      this.#api?.dispose();
      this.#main = null;
      this.#api = null;
      this.#context.dispose();
      this.#runtime.dispose();
    } catch {
      // Left to the garbage collector with its module.
    }
  }
}
