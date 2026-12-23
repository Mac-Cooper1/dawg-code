/**
 * The engine host: an Electron utility process started (and restarted) by main. It runs one
 * engine and serves the engine protocol on every message port main hands it, one connection per
 * window.
 *
 * Environment, set by main:
 * - DAWG_ENGINE: "mock" replays recorded sessions (`src/mock-engine`); unset or "real" runs
 *   `@dawg/engine`, which asks main for models over the parent port.
 * - DAWG_HOME: the data root (default `~/.dawg`). HOME: the person's home directory.
 * - DAWG_RESOURCES_DIR: the app's resources folder; the bundled ripgrep is
 *   `bin/<platform>-<arch>/rg` in it. Without it, ripgrep is looked up (DAWG_RG_PATH, the
 *   checkout's fetched copy, PATH).
 * - DAWG_MOCK_SPEED: the mock engine's playback speed.
 * - DAWG_MOCK_LONG_SESSION: with the mock engine, adds a synthetic session of that many
 *   transcript items, for the performance tests (`src/mock-engine/long-session.ts`).
 * - DAWG_MOCK_DAWGS: with the mock engine, starts with a team of dawgs: "five", "twenty" or
 *   "unreadable" (`src/mock-engine/dawg-team.ts`).
 * - DAWG_MOCK_TICKS: with the mock engine, "1" writes a tick a second to the log, for the App Nap
 *   measurement (`e2e/app-nap.spec.ts`).
 *
 * Main stops the host with SIGTERM: the engine closes its sessions (a running turn is
 * interrupted, transcripts are flushed, locks released) before the process exits, within
 * `STOP_DEADLINE_MS`.
 *
 * Output goes to stdout/stderr, which main forwards to its log with an "[engine-host]" prefix.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolveDawgHome, setOutputCheckWorker, setWorkflowWorkerEntry } from "@dawg/engine";
import { parseMockTeam } from "../mock-engine/dawg-team.ts";
import { parseLongSession } from "../mock-engine/long-session.ts";
import { MainToHostSchema } from "../shared/engine-host-messages.ts";
import { watchDawgs } from "./dawg-attention.ts";
import { watchAway } from "./dawg-away.ts";
import { createHostedEngine, type EngineConfig, parseEngineKind, parseSpeed } from "./engine.ts";
import { startEngineHost } from "./host.ts";
import { appWorkflowWorker, bundledRipgrepPath, outputCheckWorkerPath } from "./real-engine.ts";

/**
 * How long closing the engine may take before the process exits anyway. Main's `kill()` gives a
 * utility process about 2 s after its SIGTERM, then SIGKILL (Electron 45, measured: 1.95 s; it
 * does not wait longer while main waits). Exiting before that runs the engine's exit hooks, which
 * kill what is left of the process groups it started (monitors, background commands, language
 * servers, hooks). Those are sessions of their own: after a SIGKILL they ran on past the app.
 */
const STOP_DEADLINE_MS = 1_500;

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

const parentPort = process.parentPort;
if (!parentPort) {
  log("The engine host must run as an Electron utility process (no parentPort).");
  process.exit(64);
}

process.on("uncaughtException", (error) => {
  log(`Uncaught exception: ${error.stack ?? error.message}`);
  // Main restarts the host; a half-broken engine is worse than a fresh one.
  process.exit(70);
});
process.on("unhandledRejection", (reason) => {
  log(
    `Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
  );
});

// Round 8: structured output's checker runs this file as a worker thread (inside app.asar when
// packaged, which Electron's worker threads read as they do the host's own files).
setOutputCheckWorker(outputCheckWorkerPath(import.meta.dirname));

const env = process.env;
const homeDir = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();

function engineConfig(): EngineConfig {
  if (parseEngineKind(env.DAWG_ENGINE, log) === "mock") {
    return {
      kind: "mock",
      homeDir,
      speed: parseSpeed(env.DAWG_MOCK_SPEED, log),
      longSession: parseLongSession(env.DAWG_MOCK_LONG_SESSION, log),
      dawgs: parseMockTeam(env.DAWG_MOCK_DAWGS, log),
    };
  }
  const resources = env.DAWG_RESOURCES_DIR;
  let ripgrepPath: string | null = null;
  if (resources !== undefined && resources !== "") {
    ripgrepPath = bundledRipgrepPath(resources);
    if (!existsSync(ripgrepPath)) {
      log(`No ripgrep at ${ripgrepPath}; Grep and Glob will look for one elsewhere.`);
    }
  }
  // Round 8: workflow scripts run on a thread of their own, from out/main/workflow-worker.js.
  setWorkflowWorkerEntry(appWorkflowWorker(import.meta.dirname));
  return {
    kind: "real",
    homeDir,
    dataRoot: resolveDawgHome({ env, homeDir }),
    ripgrepPath,
    log,
  };
}

const { engine } = startEngineHost(
  parentPort,
  (send) => createHostedEngine(engineConfig(), send),
  log,
);
// Phase 6, milestone 13: what main tells the person of the dawgs, window or none.
const attention =
  engine === null
    ? null
    : watchDawgs({
        connect: (transport) => engine.connect(transport),
        send: (message) => parentPort.postMessage(message),
        log,
      });

// Phase 6, milestone 16: the work that goes on while the person is away, for the menu bar item,
// the Quit question and the sleep blocker; main's questions about it come here.
const away =
  engine === null
    ? null
    : watchAway({
        connect: (transport) => engine.connect(transport),
        send: (message) => parentPort.postMessage(message),
        log,
      });
parentPort.on("message", (event: { data: unknown }) => {
  const parsed = MainToHostSchema.safeParse(event.data);
  if (!parsed.success) return;
  const message = parsed.data;
  if (message.type !== "stop-runs") {
    away?.receive(message);
    return;
  }
  // Review: dawg-code is on its way out, and the models go once this is answered.
  void Promise.resolve(engine?.stopRuns?.())
    .then(() => log("The dawgs' runs have stopped: Dawg Code is quitting."))
    .catch((error: unknown) => {
      log(`Stopping the runs failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => parentPort.postMessage({ type: "runs-stopped", requestId: message.requestId }));
});

// Phase 6, milestone 16: the App Nap measurement (e2e/app-nap.spec.ts) reads a tick a second from
// this process's own clock in main's log. The mock engine only, which a packaged app never runs.
if (env.DAWG_ENGINE === "mock" && env.DAWG_MOCK_TICKS === "1") {
  setInterval(() => log(`[ticks] ${Date.now()}`), 1000);
}

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`Stopping (${signal}).`);
  const deadline = setTimeout(() => {
    log("The engine did not close in time; exiting anyway.");
    process.exit(0);
  }, STOP_DEADLINE_MS);
  attention?.close();
  away?.close();
  try {
    await engine?.dispose();
  } catch (error) {
    log(`Closing the engine failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  clearTimeout(deadline);
  process.exit(0);
}
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
