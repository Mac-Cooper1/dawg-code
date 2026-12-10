/**
 * Imported first by ./check-worker.ts (round 8 review fix): in the checker's worker, everything
 * written to `process.stdout` or `process.stderr` (a `console` call, a process warning) is
 * dropped.
 *
 * Why: ./checker.ts pipes the worker's output away from the engine's own (`dawg -p` writes its
 * answer to stdout) and never reads it, because reading it would keep the process alive for as
 * long as the worker runs. Output the parent does not read still holds the process open once any
 * arrives, so the worker sends none. The worker's results go back as messages, never as output.
 */
import { isMainThread, workerData } from "node:worker_threads";
import { CHECKER_MARK } from "./limits.ts";

type Write = typeof process.stdout.write;

/** Accepts a write and does nothing with it, calling its callback as a real write would. */
const dropped = ((_chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
  const done = typeof encoding === "function" ? encoding : callback;
  if (typeof done === "function") queueMicrotask(() => (done as () => void)());
  return true;
}) as Write;

if (!isMainThread && (workerData as Record<string, unknown> | null)?.[CHECKER_MARK] === true) {
  process.stdout.write = dropped;
  process.stderr.write = dropped;
}
