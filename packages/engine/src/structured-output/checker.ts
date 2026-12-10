/**
 * The structured output checker (Phase 5, round 8): one worker thread per process
 * (./check-worker.ts) that compiles output schemas and checks answers, so neither ever holds the
 * engine's thread or grows its memory.
 *
 * - Jobs run one at a time, in the order they came. Each has a time limit, counted from when it
 *   is handed to the worker (not while it waits behind another): past it, the worker is stopped
 *   (`terminate()` ends whatever JavaScript it runs, a pattern backtracking without end
 *   included) and the job fails. The next job starts a new worker.
 * - The worker runs under `resourceLimits`: a job that needs more memory stops the worker (Node
 *   reports ERR_WORKER_OUT_OF_MEMORY) and fails, and the engine's own heap is untouched.
 * - A new worker has no compiled schemas; a check it cannot do comes back "missing", and the
 *   caller compiles the schema again (./schema.ts keeps what it needs for that).
 * - The worker never keeps the process alive: it is unref'd, and its output, piped away from the
 *   engine's, is never read (reading it would hold the process open until the worker ends; the
 *   worker writes none, ./worker-quiet.ts). While a job runs, its timer keeps the process alive.
 *   The worker is let go after a minute without work.
 *
 * Where the worker's file is: beside this one (`.ts` from source, `.js` when built), as
 * `watchdogEntry()` finds the runtime's watchdog. A bundle that moves this code elsewhere (the
 * app's engine host) builds the worker as a file of its own and names it with
 * `setOutputCheckWorker()`.
 */
import { fileURLToPath } from "node:url";
import { type ResourceLimits, Worker } from "node:worker_threads";
import type { CheckJob, CheckReply } from "./check-worker.ts";
import { CHECKER_MARK, READY } from "./limits.ts";

/**
 * The worker's limits. A 100,000-character schema compiles in a few megabytes; an answer is at
 * most 500,000 characters, and checking it with every error listed stays well under this.
 */
export const CHECKER_LIMITS: ResourceLimits = {
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 32,
  stackSizeMb: 4,
};
/** How long a new worker may take to load. */
const START_TIME_MS = 10_000;
/** A worker without work for this long is let go. */
const IDLE_MS = 60_000;

export type JobOutcome =
  | { reply: CheckReply; ms: number }
  | {
      /** timeout: past the job's limit; memory: past the worker's; stopped: it failed or exited. */
      failure: "timeout" | "memory" | "stopped";
      detail: string;
      ms: number;
    };

let entryOverride: string | null = null;

/**
 * Names the worker's file, for a bundle in which it is not beside this module (the app's engine
 * host builds it as `structured-output-worker.js`). Takes effect from the next worker started.
 */
export function setOutputCheckWorker(file: string): void {
  entryOverride = file;
}

/** The worker's file: the one named with `setOutputCheckWorker`, or the one beside this module. */
export function outputCheckWorkerEntry(): string {
  if (entryOverride !== null) return entryOverride;
  const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(new URL(`./check-worker.${ext}`, import.meta.url));
}

interface Queued {
  job: CheckJob;
  limitMs: number;
  resolve: (outcome: JobOutcome) => void;
}

class CheckerThread {
  #limits: ResourceLimits = CHECKER_LIMITS;
  #worker: Worker | null = null;
  #ready: Promise<Worker> | null = null;
  readonly #queue: Queued[] = [];
  #busy = false;
  #seq = 0;
  #idle: ReturnType<typeof setTimeout> | null = null;

  run(job: CheckJob, limitMs: number): Promise<JobOutcome> {
    return new Promise((resolve) => {
      this.#queue.push({ job, limitMs, resolve });
      this.#next();
    });
  }

  /** For tests: the limits from the next worker on (null: the usual ones). */
  async setLimits(limits: ResourceLimits | null): Promise<void> {
    this.#limits = limits ?? CHECKER_LIMITS;
    await this.stop();
  }

  /** Lets the worker go; the next job starts another. */
  async stop(): Promise<void> {
    const worker = this.#worker;
    this.#forget(worker);
    if (worker !== null) await worker.terminate();
  }

  #next(): void {
    if (this.#busy) return;
    const queued = this.#queue.shift();
    if (queued === undefined) {
      this.#idleSoon();
      return;
    }
    if (this.#idle !== null) clearTimeout(this.#idle);
    this.#idle = null;
    this.#busy = true;
    const finish = (outcome: JobOutcome) => {
      this.#busy = false;
      queued.resolve(outcome);
      this.#next();
    };
    this.#runOne(queued).then(finish, (error: unknown) =>
      finish({ failure: "stopped", detail: messageOf(error), ms: 0 }),
    );
  }

  async #runOne({ job, limitMs }: Queued): Promise<JobOutcome> {
    let worker: Worker;
    const starting = performance.now();
    try {
      worker = await this.#started();
    } catch (error) {
      return {
        failure: "stopped",
        detail: `it did not start: ${messageOf(error)}`,
        ms: performance.now() - starting,
      };
    }
    const seq = ++this.#seq;
    return new Promise<JobOutcome>((resolve) => {
      const started = performance.now();
      const done = (outcome: Omit<JobOutcome, "ms">) => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
        resolve({ ...outcome, ms: performance.now() - started } as JobOutcome);
      };
      const onMessage = (message: { seq?: unknown; reply?: CheckReply }) => {
        if (message?.seq === seq && message.reply !== undefined) done({ reply: message.reply });
      };
      const onError = (error: unknown) => {
        this.#forget(worker);
        const memory = (error as { code?: unknown } | null)?.code === "ERR_WORKER_OUT_OF_MEMORY";
        done({ failure: memory ? "memory" : "stopped", detail: messageOf(error) });
      };
      const onExit = (code: number) => {
        this.#forget(worker);
        done({ failure: "stopped", detail: `it exited with code ${code}` });
      };
      // This timer, not the worker, keeps the process alive while the job runs.
      const timer = setTimeout(
        () => {
          this.#forget(worker);
          void worker.terminate();
          done({ failure: "timeout", detail: `it took more than ${limitMs} ms` });
        },
        Math.max(1, Math.ceil(limitMs)),
      );
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);
      try {
        worker.postMessage({ seq, job });
      } catch (error) {
        done({ failure: "stopped", detail: messageOf(error) });
      }
    });
  }

  /** The running worker, or a new one once it has loaded. */
  #started(): Promise<Worker> {
    if (this.#ready !== null) return this.#ready;
    const ready = new Promise<Worker>((resolve, reject) => {
      const worker = new Worker(outputCheckWorkerEntry(), {
        workerData: { [CHECKER_MARK]: true },
        resourceLimits: this.#limits,
        // Its output is not the engine's: `dawg -p` writes its answer to stdout. The streams are
        // never read, since a stream being read holds the process open while the worker lives;
        // the worker writes nothing to them (./worker-quiet.ts), so nothing piles up either.
        stdout: true,
        stderr: true,
      });
      worker.unref();
      this.#worker = worker;
      const timer = setTimeout(() => {
        this.#forget(worker);
        void worker.terminate();
        reject(new Error(`it took more than ${START_TIME_MS / 1000} seconds`));
      }, START_TIME_MS);
      const onMessage = (message: unknown) => {
        if (message !== READY) return;
        clearTimeout(timer);
        worker.off("message", onMessage);
        resolve(worker);
      };
      worker.on("message", onMessage);
      // Always listened to, so a failure is never an uncaught 'error' event; a job's own
      // listeners say what it meant for that job.
      worker.on("error", (error) => {
        clearTimeout(timer);
        this.#forget(worker);
        reject(error);
      });
      worker.on("exit", (code) => {
        clearTimeout(timer);
        this.#forget(worker);
        reject(new Error(`it exited with code ${code}`));
      });
    });
    // Settled once: a later rejection is for a worker already let go.
    ready.catch(() => {});
    this.#ready = ready;
    return ready;
  }

  #forget(worker: Worker | null): void {
    if (worker === null || this.#worker !== worker) return;
    this.#worker = null;
    this.#ready = null;
  }

  #idleSoon(): void {
    if (this.#idle !== null || this.#worker === null) return;
    this.#idle = setTimeout(() => {
      this.#idle = null;
      if (!this.#busy && this.#queue.length === 0) void this.stop();
    }, IDLE_MS);
    this.#idle.unref();
  }
}

let thread: CheckerThread | null = null;

/** The process's checker. */
export function outputChecker(): CheckerThread {
  thread ??= new CheckerThread();
  return thread;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
