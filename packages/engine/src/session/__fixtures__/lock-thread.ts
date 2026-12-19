/**
 * Run by lock.test.ts as a thread of its own process: says whether the lock named in its
 * `workerData` looks held from there, and how taking it goes ("taken", or the error's code).
 */
import { parentPort, workerData } from "node:worker_threads";
import { acquireLock, isLocked } from "../lock.ts";

const file = workerData as string;
const held = await isLocked(file);
const take = await acquireLock(file, "Test session").then(
  () => "taken",
  (error: { code?: string }) => error.code ?? String(error),
);
parentPort?.postMessage({ held, take });
