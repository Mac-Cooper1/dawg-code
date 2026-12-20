/**
 * `dawg dawgs host` (Phase 6, milestone 16): runs the dawgs' work with nobody there from a
 * terminal, for a Mac with no dawg-code open. It is the app's runner, in this process: it walks the
 * inboxes and starts runs only while it holds `dawgs/host.lock`, so it refuses, naming the holder,
 * while dawg-code or another terminal does. Ctrl-C stops it as quitting dawg-code completely does:
 * the engine closes, a run at work stops where it is, and messages waiting stay for next time.
 *
 * - It prints a line as each run starts and ends: the dawg, what started it (a job by the name the
 *   person gave it), how it ended. Never the message or the report's text, which may come from what
 *   a model read.
 * - "Pause all" holds here as in the app (the engine reads it). "Pause on battery" is the app's
 *   setting (`desktop.pauseOnBattery` in the data root's `settings.json`, on unless it says false),
 *   read again at each look at the power. With no Electron to ask, the power is read from
 *   `/usr/bin/pmset -g ps`, once every 30 seconds: an argv list, a time limit, bounded output.
 * - A model file of its own is refused while another process holds the lock (./dawgs-chat.ts says
 *   the same): two copies of one model would not fit in memory. A server given with --endpoint is
 *   fine.
 *
 * Every word printed is in the engine's dawgs/words.ts (`HOSTING`, `HOST_HELP`).
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { DawgHostLock, HOST_HELP, HOSTING, type RosterListener } from "@dawg/engine";
import {
  type DawgHostHolder,
  type DawgRunInfo,
  type DawgRunOutcome,
  visibleLine,
} from "@dawg/protocol";
import { type CliOptions, parseArgs } from "./args.ts";
import { buildEngine, type Paths, resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";
import { RunError } from "./session.ts";
import { searchFromEnvironment, startModels } from "./start.ts";

/** How often the power is looked at. */
export const POWER_LOOK_MS = 30_000;
/** The app's settings file is small; one this large is not read. */
const MAX_SETTINGS_BYTES = 1024 * 1024;

export interface HostDeps {
  /** Whether the Mac runs on battery now; null when it cannot be told. Default `pmset`. */
  onBattery?: () => Promise<boolean | null>;
  powerLookMs?: number;
  /** The time a line is stamped with. */
  now?: () => Date;
}

/** The options `dawg dawgs host` takes: the model's. */
function refusedOptions(options: CliOptions): string[] {
  return [
    options.prompt !== null && options.prompt.trim() !== "" && "a message",
    options.print && "-p",
    options.permissionMode !== null && "--permission-mode",
    options.allowedTools.length > 0 && "--allowedTools",
    options.disallowedTools.length > 0 && "--disallowedTools",
    options.continue && "--continue",
    options.resume !== null && "--resume",
    options.cwd !== null && "--cwd",
    options.addDirs.length > 0 && "--add-dir",
    options.mcpConfigs.length > 0 && "--mcp-config",
    options.agents !== null && "--agents",
    options.agent !== null && "--agent",
  ].filter((option): option is string => typeof option === "string");
}

/** A holder as the refusal names it, written out. */
export function heldByLine(holder: DawgHostHolder, file: string): string {
  return HOSTING.heldBy(
    HOSTING.who(holder.by),
    holder.pid,
    visibleLine(holder.host, 80),
    visibleLine(holder.since, 40),
    file,
  );
}

/** The live process that hosts the dawgs' work, when another one does. Never throws. */
export function hostHolder(paths: Paths): Promise<DawgHostHolder | null> {
  const lock = hostLockOf(paths);
  return lock.holder().finally(() => void lock.release());
}

function hostLockOf(paths: Paths): DawgHostLock {
  const dir = path.join(paths.dawgHome, "dawgs");
  return new DawgHostLock({ dataRoot: paths.dawgHome, dir, by: "terminal" });
}

/**
 * Whether the person keeps the dawgs from starting work on battery: the app's "Pause on battery",
 * on unless its settings say false. Read bounded, without following a link; anything it cannot
 * read leaves it on.
 */
export async function pauseOnBattery(dawgHome: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      path.join(dawgHome, "settings.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    if (!(await handle.stat()).isFile()) return true;
    const buffer = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_SETTINGS_BYTES) return true;
    const parsed = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as unknown;
    const desktop = (parsed as { desktop?: { pauseOnBattery?: unknown } } | null)?.desktop;
    return desktop?.pauseOnBattery !== false;
  } catch {
    return true;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * The Mac's power from `pmset -g ps`: true on battery (or a UPS), false on AC, null when it cannot
 * be told (no battery to speak of, or pmset failed).
 */
export function pmsetOnBattery(): Promise<boolean | null> {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/pmset",
      ["-g", "ps"],
      { timeout: 5000, maxBuffer: 64 * 1024, env: { LC_ALL: "C", PATH: "/usr/bin:/bin" } },
      (error, stdout) => resolve(error === null ? powerSource(String(stdout)) : null),
    );
  });
}

/**
 * Milestone 19: whether "Pause on battery" holds back now what would start by itself, as the app and
 * `dawg dawgs host` judge it: for a command that says when a message starts.
 */
export async function heldOnBattery(
  dawgHome: string,
  onBattery: () => Promise<boolean | null> = pmsetOnBattery,
): Promise<boolean> {
  return (await pauseOnBattery(dawgHome)) && (await onBattery().catch(() => null)) === true;
}

/** What `pmset -g ps` says the power comes from. */
export function powerSource(output: string): boolean | null {
  const from = /drawing from '([^']+)'/.exec(output)?.[1];
  if (from === "AC Power") return false;
  if (from === "Battery Power" || from === "UPS Power") return true;
  return null;
}

/** What started a run, by where it came from, a job by its name: never what it was asked. */
function startedBy(run: DawgRunInfo["run"]): string {
  if (run.from !== null) return HOSTING.handedOver(visibleLine(run.from.name, 80));
  if (run.job !== undefined) return HOSTING.job(visibleLine(run.job.name, 80));
  if (run.cause === "trigger") return HOSTING.trigger;
  return HOSTING.sent;
}

function clock(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export async function runDawgsHost(
  argv: readonly string[],
  io: Io,
  deps: HostDeps = {},
): Promise<number> {
  const say = (message: string) => void io.stderr.write(`dawg dawgs host: ${message}\n`);
  const line = (message: string) => void io.stdout.write(`${message}\n`);
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout.write(HOST_HELP);
    return EXIT.ok;
  }
  const parsed = parseArgs(argv);
  if (parsed.kind === "help" || parsed.kind === "version") {
    io.stdout.write(HOST_HELP);
    return EXIT.ok;
  }
  if (parsed.kind === "error") {
    say(parsed.message);
    return EXIT.usage;
  }
  const { options } = parsed;
  const refused = refusedOptions(options);
  if (refused.length > 0) {
    say(HOSTING.notHere(refused));
    return EXIT.usage;
  }
  const paths = resolvePaths(io.env);
  // Before any model starts: a model file would be a second copy beside the host's.
  const before = await hostHolder(paths);
  if (before !== null) {
    say(heldByLine(before, path.join(paths.dawgHome, "dawgs", "host.lock")));
    return EXIT.error;
  }

  let models: Awaited<ReturnType<typeof startModels>>["models"];
  try {
    ({ models } = await startModels(options, io, () => {}));
  } catch (error) {
    if (!(error instanceof RunError)) throw error;
    say(error.message);
    return error.exitCode;
  }
  const engine = buildEngine({
    options,
    paths,
    models,
    generateTitles: false,
    statusLine: false,
    search: await searchFromEnvironment(io.env, paths.dawgHome, say),
    env: io.env,
    dawgRuns: { host: "terminal" },
  });
  let closing: Promise<void> | null = null;
  let stopWatching = () => {};
  let powerTimer: ReturnType<typeof setInterval> | null = null;
  const close = () => {
    closing ??= (async () => {
      if (powerTimer !== null) clearInterval(powerTimer);
      stopWatching();
      await engine.close().catch(() => {});
      await models.close().catch(() => {});
    })();
    return closing;
  };
  const offHangup = io.onHangup?.(close);
  let offSignal = () => {};
  try {
    const took = await engine.runner.hostLock.take();
    if (!took.taken) {
      const { file } = engine.runner.hostLock;
      say(
        took.holder !== null
          ? heldByLine(took.holder, file)
          : (took.problem ?? HOSTING.cannotTake(file, HOSTING.takenFirst)),
      );
      return EXIT.error;
    }

    // A line as each run starts and ends.
    const names = new Map<string, string>();
    const statuses = new Map<string, DawgRunInfo["status"]>();
    const listener: RosterListener = (event) => {
      if (event.event === "dawg.updated" && event.payload.dawg !== null) {
        names.set(event.payload.dawg.id, event.payload.dawg.name);
      } else if (event.event === "dawg.run.updated") {
        const { run } = event.payload;
        const before = statuses.get(run.runId);
        statuses.set(run.runId, run.status);
        const name = visibleLine(names.get(run.dawgId) ?? run.dawgId, 80);
        const time = clock((deps.now ?? (() => new Date()))());
        const atWork = run.status === "working" || run.status === "waiting";
        if (atWork && (before === undefined || before === "queued")) {
          line(HOSTING.runStarted(time, name, startedBy(run.run)));
        } else if (run.status === "ended" && before !== "ended" && run.report !== null) {
          const outcome = HOSTING.outcomes[run.report.outcome as DawgRunOutcome];
          line(HOSTING.runEnded(time, name, outcome, startedBy(run.run)));
        }
      }
    };
    const watched = await engine.dawgs.watch(listener);
    stopWatching = watched.stop;
    for (const dawg of watched.answer.dawgs) names.set(dawg.id, dawg.name);

    // The power, and the person's "Pause on battery", looked at before the first run can start,
    // and every 30 seconds from then on.
    const onBattery = deps.onBattery ?? pmsetOnBattery;
    const lookAtPower = async (): Promise<string | null> => {
      const held =
        (await pauseOnBattery(paths.dawgHome)) && (await onBattery().catch(() => null)) === true;
      if (held === engine.runner.onBattery || closing !== null) return null;
      engine.runner.holdForBattery(held);
      return held ? HOSTING.onBatteryNow : HOSTING.pluggedIn;
    };
    const first = await lookAtPower();
    engine.runner.start();
    line(HOSTING.started);
    if ((await engine.dawgs.store.settings()).settings.pauseAll === true) line(HOSTING.allPaused);
    if (first !== null) line(first);
    powerTimer = setInterval(() => {
      void lookAtPower().then((said) => {
        if (said !== null) line(said);
      });
    }, deps.powerLookMs ?? POWER_LOOK_MS);

    const signal = await new Promise<"SIGINT" | "SIGTERM">((resolve) => {
      // Review: heard until everything has closed. With nobody to hear it, another Ctrl-C would end
      // the process there, its locks left behind and the run's report not written.
      let first = true;
      offSignal = io.onSignal((received) => {
        if (first) resolve(received);
        else line(HOSTING.stillStopping);
        first = false;
      });
    });
    line(HOSTING.stopping);
    await close();
    return signal === "SIGTERM" ? EXIT.terminated : EXIT.interrupted;
  } finally {
    await close();
    offHangup?.();
    offSignal();
  }
}
