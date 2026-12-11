/**
 * Round 8: which interpreter a run's script gets. A run asks for one here unless it was given its
 * own factory (tests that drive the clock by hand use the in-thread one).
 *
 * By default the script runs on a worker thread of its own (./worker-sandbox.ts), so its computing
 * never holds up the engine's thread. If that thread cannot start (its file missing from a build,
 * say), the run does not start either and says why: it does not quietly fall back to computing on
 * the engine's thread, which would bring back the stall the thread is there to prevent.
 */
import type { SandboxFactory } from "./sandbox.ts";
import { workerSandbox } from "./worker-sandbox.ts";

/**
 * The interpreter on the engine's own thread. Loaded only when asked for, so the engine (and the
 * app's engine host, which bundles it) does not load the interpreter where only the worker needs it.
 */
export const inThreadSandbox: SandboxFactory = async (input) => {
  const { ScriptSandbox } = await import("./sandbox.ts");
  return ScriptSandbox.create(input);
};

/** The interpreter runs get by default. */
export const createWorkflowSandbox: SandboxFactory = workerSandbox;
