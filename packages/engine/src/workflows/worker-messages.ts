/**
 * Round 8: the messages between the engine and the worker thread a workflow's script runs on
 * (./worker.ts, ./worker-sandbox.ts). Types only, so importing them loads nothing.
 *
 * Everything is plain data, copied across by the structured clone. The engine checks each message
 * it gets before acting on it (./worker-sandbox.ts); the worker trusts the engine.
 */
import type { AgentDelivery, SandboxLimits, SandboxOutcome } from "./sandbox.ts";

/** What the worker is started with (`workerData`). */
export interface WorkerStart {
  limits: Partial<SandboxLimits>;
  /** The script's `meta`, as JSON. */
  meta: string;
  /** The script's `args`, as JSON; null when there are none (the script sees `undefined`). */
  args: string | null;
}

/**
 * From the engine. `compile`, `run` and `deliver` can make the interpreter compute; the worker
 * counts them and says how many it has handled when it next has nothing left to do (`idle`).
 */
export type ToWorker =
  | { t: "compile"; body: string }
  | { t: "run" }
  /** The answer to the worker's `agent` or `retry` with the same id. */
  | { t: "deliver"; id: number; delivery: AgentDelivery };

/** From the worker. */
export type FromWorker =
  /** The interpreter is set up, with these limits in force. Sent once, first. */
  | { t: "ready"; limits: SandboxLimits }
  /** The interpreter could not be set up. Sent instead of `ready`. */
  | { t: "failed"; message: string }
  | { t: "compiled"; error: string | null }
  /** The script called `agent()`; the engine answers with `deliver` and the same id. */
  | { t: "agent"; id: number; prompt: string; options: string }
  | { t: "retry"; id: number; call: number; feedback: string }
  | { t: "done"; call: number; ok: boolean; detail: string }
  | { t: "phase"; title: string }
  | { t: "log"; text: string }
  | { t: "note"; text: string }
  /** Nothing left to compute for now; `handled` counts the computing messages taken so far. */
  | { t: "idle"; handled: number }
  /** The script returned, threw, or a limit ended it. The last message. */
  | { t: "outcome"; outcome: SandboxOutcome };
