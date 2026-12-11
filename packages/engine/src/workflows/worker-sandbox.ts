/**
 * Round 8: a workflow's interpreter on a worker thread of its own (./worker.ts), seen from the
 * engine. It does what `ScriptSandbox` does (./sandbox.ts) and is used the same way, but the
 * script's computing happens off the engine's thread: a script busy for its whole slice no longer
 * holds up every session's requests, events and agents while it computes.
 *
 * What the engine adds around the thread:
 * - Limits from this side too. The interpreter ends a stretch of computing longer than the slice,
 *   and a run whose computing adds up past the total, by itself. Should it fail to (a built-in that
 *   never checks the clock, say), the engine ends the thread: when it has been computing for twice
 *   the slice without a word, or its computing, timed from here, passes the total, each with a few
 *   seconds' grace. Only computing counts: while the script waits on agents (or the run is paused
 *   and gets no answers), nothing is timed.
 * - Memory: the thread runs with V8 resource limits sized from the interpreter's memory limit, so
 *   its own heap cannot grow past it either. A thread that runs out ends the run as the
 *   interpreter's memory limit does.
 * - Every message from the thread is checked before it is acted on: its kind, its fields' types,
 *   and their sizes against the run's limits. A message that does not fit ends the run.
 * - The thread gets no environment variables and no Node options, and is ended when the run ends.
 *
 * Nothing here loads the interpreter: it is only in the worker's own file, which the desktop app
 * builds beside its engine host (`workflow-worker.js`) and names with `setWorkflowWorkerEntry`.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type ResourceLimits, Worker } from "node:worker_threads";
import type {
  AgentDelivery,
  SandboxFactory,
  SandboxHost,
  SandboxInput,
  SandboxLimits,
  SandboxOutcome,
  WorkflowSandbox,
} from "./sandbox.ts";
import type { FromWorker, ToWorker, WorkerStart } from "./worker-messages.ts";

/** How long the thread may take to load the interpreter and set it up. */
const STARTUP_MS = 30_000;
/** The engine's backstops wait this much longer than the interpreter's own limits. */
const GRACE_MS = 5_000;
/** The interpreter's memory limit when the run sets none (as ./sandbox.ts's default). */
const DEFAULT_MEMORY_BYTES = 64 * 1024 * 1024;
/** The longest error text taken from the thread; a script's thrown message can be anything. */
const MAX_MESSAGE_CHARS = 10_000;
/** The longest schema mismatch description taken with a `done`. */
const MAX_DETAIL_CHARS = 4_000;
/** As ./sandbox.ts cuts them before they reach the host. */
const MAX_TITLE_CHARS = 120;
const MAX_NOTE_CHARS = 2_000;
const MAX_FEEDBACK_CHARS = 2_000;

const MB = 1024 * 1024;

// The words ./sandbox.ts uses for the same limits, so a run reads the same whichever caught it.
const sliceMessage = (limits: SandboxLimits) =>
  `The script computed for more than ${Math.round(limits.sliceMs / 1000)} seconds without waiting on an agent, so the run was ended.`;
const totalMessage = (limits: SandboxLimits) =>
  `The script's computing added up to more than ${Math.round(limits.totalComputeMs / 1000)} seconds, so the run was ended.`;
const memoryMessage = (memoryBytes: number) =>
  `The script used more than the ${Math.round(memoryBytes / MB)} MB of memory a workflow may, so the run was ended.`;
const MALFORMED =
  "The workflow interpreter sent the engine something it does not accept, so the run was ended.";

let entryOverride: string | null = null;

/**
 * Names the worker's file, for a build that bundles the engine (the desktop app's engine host:
 * `workflow-worker.js` beside it). Null goes back to the file beside this module.
 */
export function setWorkflowWorkerEntry(file: string | null): void {
  entryOverride = file;
}

/**
 * The worker's file: the one named with `setWorkflowWorkerEntry`, or ./worker.ts beside this
 * module when it runs from source (tests, `dawg` on Node), ./worker.js when it was compiled.
 */
export function workflowWorkerEntry(): string {
  if (entryOverride !== null) return entryOverride;
  const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(new URL(`./worker.${ext}`, import.meta.url));
}

/** The thread's V8 limits, sized from the interpreter's memory limit. */
export function workerResourceLimits(memoryBytes: number): ResourceLimits {
  const mb = Math.max(16, Math.ceil(memoryBytes / MB));
  return {
    // The interpreter's heap lives in WebAssembly memory, which its own limit bounds; the
    // thread's heap holds the glue and the text crossing to and from the engine.
    maxOldGenerationSizeMb: mb,
    maxYoungGenerationSizeMb: 16,
    codeRangeSizeMb: 16,
    stackSizeMb: 4,
  };
}

export interface WorkerSandboxOptions {
  /** The worker's file; `workflowWorkerEntry()` when absent. */
  entry?: string;
  /** Extra time the engine's backstops give the interpreter's own limits. Default 5 s. */
  graceMs?: number;
  /** How long the thread may take to start. Default 30 s. */
  startupMs?: number;
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

function cut(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function isLimits(value: unknown): value is SandboxLimits {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const keys: (keyof SandboxLimits)[] = [
    "memoryBytes",
    "stackBytes",
    "sliceMs",
    "totalComputeMs",
    "maxItems",
    "maxPromptChars",
    "maxOptionsChars",
    "maxReturnChars",
    "maxLogChars",
    "maxAttempts",
  ];
  return keys.every((key) => {
    const n = record[key];
    return typeof n === "number" && Number.isFinite(n) && n > 0;
  });
}

/** Ends a thread; an error it raises while being ended goes nowhere. */
function endThread(worker: Worker): void {
  worker.on("error", () => {});
  void worker.terminate().catch(() => {});
}

/** A run's interpreter on a worker thread. */
export class WorkerSandbox implements WorkflowSandbox {
  readonly limits: SandboxLimits;
  readonly #worker: Worker;
  readonly #host: SandboxHost;
  readonly #graceMs: number;
  /** Questions the script asked (`agent`, `retry`) that the host has not answered yet. */
  readonly #asked = new Set<number>();
  #outcome: SandboxOutcome | null = null;
  #finish: ((outcome: SandboxOutcome) => void) | null = null;
  #running: Promise<SandboxOutcome> | null = null;
  #compiled: ((error: string | null) => void) | null = null;
  // Computing, as seen from here.
  /** Computing messages sent, and how many the thread has said it handled. */
  #sent = 0;
  #handled = 0;
  /** When the current stretch of computing began; null while the thread is idle. */
  #busySince: number | null = null;
  /** Computing before the current stretch. */
  #busyTotal = 0;
  /** The thread's latest message. */
  #lastWord = 0;
  #timer: NodeJS.Timeout | null = null;
  /** Waiting for the thread to say it is idle with nothing left to handle (`settled()`). */
  readonly #settling: (() => void)[] = [];

  private constructor(worker: Worker, host: SandboxHost, limits: SandboxLimits, graceMs: number) {
    this.#worker = worker;
    this.#host = host;
    this.limits = limits;
    this.#graceMs = graceMs;
  }

  /** Starts a thread and sets the interpreter up in it, the prelude in place. */
  static create(input: SandboxInput, options: WorkerSandboxOptions = {}): Promise<WorkerSandbox> {
    const entry = options.entry ?? workflowWorkerEntry();
    if (!existsSync(entry)) {
      return Promise.reject(new Error(`its file is missing (${entry}).`));
    }
    const memoryBytes = input.limits?.memoryBytes ?? DEFAULT_MEMORY_BYTES;
    const start: WorkerStart = {
      limits: { ...(input.limits ?? {}) },
      meta: JSON.stringify(input.meta ?? null),
      args: input.args === undefined ? null : JSON.stringify(input.args),
    };
    let worker: Worker;
    try {
      worker = new Worker(entry, {
        workerData: start,
        resourceLimits: workerResourceLimits(memoryBytes),
        env: {},
        execArgv: [],
        name: "dawg-workflow",
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return new Promise<WorkerSandbox>((resolve, reject) => {
      // Only these listeners are taken off again: the Worker has listeners of its own, which
      // start and stop its message port as listeners come and go.
      const detach = () => {
        clearTimeout(timer);
        worker.off("error", onError);
        worker.off("exit", onExit);
        worker.off("message", onMessage);
      };
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        detach();
        endThread(worker);
        reject(new Error(message));
      };
      const onError = (error: Error & { code?: string }) =>
        fail(
          error.code === "ERR_WORKER_OUT_OF_MEMORY"
            ? "its thread ran out of memory while starting."
            : `its thread failed while starting: ${cut(error.message, 500)}`,
        );
      const onExit = (code: number) => fail(`its thread ended while starting (exit code ${code}).`);
      const onMessage = (message: unknown) => {
        const first = message as Partial<FromWorker> | null;
        if (first?.t === "failed" && typeof first.message === "string") {
          fail(cut(first.message, 500));
          return;
        }
        if (first?.t !== "ready" || !isLimits(first.limits)) {
          fail("its thread answered in a way the engine does not accept.");
          return;
        }
        if (settled) return;
        settled = true;
        detach();
        // The limits asked for stand whatever the thread says; it fills in the rest.
        const limits = { ...first.limits, ...(input.limits ?? {}) };
        const sandbox = new WorkerSandbox(worker, input.host, limits, options.graceMs ?? GRACE_MS);
        sandbox.#listen();
        resolve(sandbox);
      };
      const timer = setTimeout(
        () => fail("its thread did not start in time."),
        options.startupMs ?? STARTUP_MS,
      );
      worker.on("error", onError);
      worker.on("exit", onExit);
      worker.on("message", onMessage);
    });
  }

  readonly #onMessage = (message: unknown) => this.#receive(message);
  readonly #onMessageError = () => this.#end({ ok: false, message: MALFORMED, limit: false });
  readonly #onError = (error: Error & { code?: string }) => {
    if (error.code === "ERR_WORKER_OUT_OF_MEMORY") {
      this.#end({ ok: false, message: memoryMessage(this.limits.memoryBytes), limit: true });
    } else {
      this.#end({
        ok: false,
        message: `The workflow interpreter failed: ${cut(error.message, 500)}`,
        limit: false,
      });
    }
  };
  readonly #onExit = (code: number) =>
    this.#end({
      ok: false,
      message: `The workflow interpreter stopped unexpectedly (exit code ${code}), so the run was ended.`,
      limit: false,
    });

  #listen(): void {
    const worker = this.#worker;
    // Waiting on agents (or paused) the thread does not keep the engine's process alive; it does
    // while it computes (#send), as computing on the engine's own thread would.
    worker.unref();
    worker.on("message", this.#onMessage);
    worker.on("messageerror", this.#onMessageError);
    worker.on("error", this.#onError);
    worker.on("exit", this.#onExit);
  }

  // -------------------------------------------------------------------------------------------
  // The run
  // -------------------------------------------------------------------------------------------

  compile(body: string): Promise<string | null> {
    if (this.#outcome !== null) {
      return Promise.resolve(this.#outcome.ok ? "The run has ended." : this.#outcome.message);
    }
    if (this.#compiled !== null || this.#running !== null) {
      return Promise.resolve("The script was already compiled.");
    }
    return new Promise<string | null>((resolve) => {
      this.#compiled = resolve;
      this.#send({ t: "compile", body });
    });
  }

  run(): Promise<SandboxOutcome> {
    if (this.#outcome !== null) return Promise.resolve(this.#outcome);
    if (this.#running === null) {
      this.#running = new Promise<SandboxOutcome>((resolve) => {
        this.#finish = resolve;
      });
      this.#send({ t: "run" });
    }
    return this.#running;
  }

  stop(reason: string): void {
    this.#end({ ok: false, message: reason, limit: false });
  }

  /**
   * Resolves once the thread has said it is idle after every message sent to it. The calls the
   * script made meanwhile have all arrived by then, since a thread's messages keep their order,
   * though they can take several turns of the engine's loop to do so. Checked after the current
   * promise jobs, so an answer on its way to the thread counts as sent.
   */
  settled(): Promise<void> {
    return new Promise<void>((resolve) => {
      setImmediate(() => {
        if (this.#outcome !== null || this.#handled === this.#sent) resolve();
        else this.#settling.push(resolve);
      });
    });
  }

  #wake(): void {
    for (const resolve of this.#settling.splice(0)) resolve();
  }

  /** Every message to the thread can make the interpreter compute: the stretch starts here. */
  #send(message: ToWorker): void {
    if (this.#outcome !== null) return;
    if (this.#sent === this.#handled) {
      const now = Date.now();
      this.#busySince = now;
      this.#lastWord = now;
      this.#worker.ref();
    }
    this.#sent += 1;
    this.#arm();
    this.#worker.postMessage(message);
  }

  #receive(raw: unknown): void {
    if (this.#outcome !== null) return;
    this.#lastWord = Date.now();
    const message = this.#read(raw);
    if (message === null) {
      this.#end({ ok: false, message: MALFORMED, limit: false });
      return;
    }
    switch (message.t) {
      case "compiled": {
        const resolve = this.#compiled;
        this.#compiled = null;
        const error = message.error === null ? null : cut(message.error, MAX_MESSAGE_CHARS);
        // Review (round 8): a script that does not compile can never run, so its thread ends
        // now rather than waiting for a stop its caller may never send.
        if (error !== null) this.#end({ ok: false, message: error, limit: false });
        resolve?.(error);
        return;
      }
      case "agent":
        this.#ask(message.id, () => this.#host.agent(message.prompt, message.options));
        return;
      case "retry":
        this.#ask(message.id, () => this.#host.retry(message.call, message.feedback));
        return;
      case "done":
        this.#host.done(message.call, message.ok, cut(message.detail, MAX_DETAIL_CHARS));
        return;
      case "phase":
        this.#host.phase(message.title);
        return;
      case "log":
        this.#host.log(message.text);
        return;
      case "note":
        this.#host.note(message.text);
        return;
      case "idle":
        this.#idle(message.handled);
        return;
      case "outcome":
        this.#end(
          message.outcome.ok
            ? message.outcome
            : { ...message.outcome, message: cut(message.outcome.message, MAX_MESSAGE_CHARS) },
        );
        return;
      default:
        this.#end({ ok: false, message: MALFORMED, limit: false });
        return;
    }
  }

  /** A message from the thread with every field checked, or null when it does not fit. */
  #read(raw: unknown): FromWorker | null {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const m = raw as Record<string, unknown>;
    const limits = this.limits;
    switch (m.t) {
      case "compiled":
        if (this.#compiled === null) return null;
        return m.error === null || typeof m.error === "string"
          ? { t: "compiled", error: m.error }
          : null;
      case "agent":
        return isId(m.id) &&
          !this.#asked.has(m.id) &&
          boundedString(m.prompt, limits.maxPromptChars) &&
          boundedString(m.options, limits.maxOptionsChars)
          ? { t: "agent", id: m.id, prompt: m.prompt, options: m.options }
          : null;
      case "retry":
        return isId(m.id) &&
          !this.#asked.has(m.id) &&
          isId(m.call) &&
          boundedString(m.feedback, MAX_FEEDBACK_CHARS)
          ? { t: "retry", id: m.id, call: m.call, feedback: m.feedback }
          : null;
      case "done":
        return isId(m.call) && typeof m.ok === "boolean" && typeof m.detail === "string"
          ? { t: "done", call: m.call, ok: m.ok, detail: m.detail }
          : null;
      case "phase":
        return boundedString(m.title, MAX_TITLE_CHARS) ? { t: "phase", title: m.title } : null;
      case "log":
        return boundedString(m.text, limits.maxLogChars) ? { t: "log", text: m.text } : null;
      case "note":
        return boundedString(m.text, MAX_NOTE_CHARS) ? { t: "note", text: m.text } : null;
      case "idle":
        return isId(m.handled) && m.handled >= this.#handled && m.handled <= this.#sent
          ? { t: "idle", handled: m.handled }
          : null;
      case "outcome": {
        if (this.#running === null) return null;
        const o = m.outcome as Record<string, unknown> | null;
        if (typeof o !== "object" || o === null) return null;
        if (o.ok === true) {
          return boundedString(o.json, limits.maxReturnChars)
            ? { t: "outcome", outcome: { ok: true, json: o.json } }
            : null;
        }
        return o.ok === false && typeof o.message === "string" && typeof o.limit === "boolean"
          ? { t: "outcome", outcome: { ok: false, message: o.message, limit: o.limit } }
          : null;
      }
      default:
        // Including `ready` and `failed`, which only ever come first and go to create().
        return null;
    }
  }

  /** Asks the host and sends its answer back on a later tick, as ./sandbox.ts does. */
  #ask(id: number, start: () => Promise<AgentDelivery>): void {
    this.#asked.add(id);
    void Promise.resolve()
      .then(start)
      .then(
        (delivery) => delivery,
        (error: unknown): AgentDelivery => ({
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      .then((delivery) => {
        if (!this.#asked.delete(id)) return;
        this.#send({ t: "deliver", id, delivery });
      });
  }

  // -------------------------------------------------------------------------------------------
  // The engine's backstops
  // -------------------------------------------------------------------------------------------

  #idle(handled: number): void {
    const now = Date.now();
    if (this.#busySince !== null) this.#busyTotal += now - this.#busySince;
    this.#handled = handled;
    if (this.#handled === this.#sent) {
      this.#busySince = null;
      this.#disarm();
      this.#worker.unref();
      this.#wake();
    } else {
      // More was sent while it computed: a new stretch starts now.
      this.#busySince = now;
      this.#arm();
    }
    this.#check(now);
  }

  /** The longest stretch without a word from a thread that is computing. */
  get #stretchMs(): number {
    return 2 * this.limits.sliceMs + this.#graceMs;
  }

  /** When computing, timed from here, will have passed the total. */
  #totalDeadline(): number | null {
    if (this.#busySince === null) return null;
    return this.#busySince + this.limits.totalComputeMs + this.#graceMs - this.#busyTotal;
  }

  #check(now: number): boolean {
    if (this.#outcome !== null) return true;
    if (this.#busyTotal > this.limits.totalComputeMs + this.#graceMs) {
      this.#end({ ok: false, message: totalMessage(this.limits), limit: true });
      return true;
    }
    if (this.#busySince === null) return false;
    const total = this.#totalDeadline();
    if (total !== null && now >= total) {
      this.#end({ ok: false, message: totalMessage(this.limits), limit: true });
      return true;
    }
    if (now - this.#lastWord >= this.#stretchMs) {
      this.#end({ ok: false, message: sliceMessage(this.limits), limit: true });
      return true;
    }
    return false;
  }

  #arm(): void {
    this.#disarm();
    if (this.#busySince === null || this.#outcome !== null) return;
    const total = this.#totalDeadline() ?? Number.POSITIVE_INFINITY;
    const due = Math.min(total, this.#lastWord + this.#stretchMs);
    this.#timer = setTimeout(
      () => {
        this.#timer = null;
        if (!this.#check(Date.now())) this.#arm();
      },
      Math.max(0, due - Date.now()),
    );
    this.#timer.unref();
  }

  #disarm(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #end(outcome: SandboxOutcome): void {
    if (this.#outcome !== null) return;
    this.#outcome = outcome;
    this.#disarm();
    this.#asked.clear();
    const worker = this.#worker;
    worker.off("message", this.#onMessage);
    worker.off("messageerror", this.#onMessageError);
    worker.off("error", this.#onError);
    worker.off("exit", this.#onExit);
    endThread(worker);
    const compiled = this.#compiled;
    this.#compiled = null;
    compiled?.(outcome.ok ? "The run has ended." : outcome.message);
    const finish = this.#finish;
    this.#finish = null;
    finish?.(outcome);
    this.#wake();
  }
}

/** A run's interpreter on a worker thread, as runs get it by default (./interpreter.ts). */
export const workerSandbox: SandboxFactory = (input) => WorkerSandbox.create(input);
