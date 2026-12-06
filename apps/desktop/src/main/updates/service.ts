/**
 * The updater (Phase 5, "Auto-update"), on Electron's own `autoUpdater` (Squirrel.Mac). See
 * shared/updates.ts for how an update is found and why dawg reads its own feed first.
 *
 * - Nothing happens in a copy that may not update (support.ts): `setFeedURL` is never called and
 *   no request is made. Settings → General says why.
 * - The first check comes a couple of minutes after launch, so it never competes with starting
 *   up; then one a day, on the wall clock (a Mac that slept through the day checks when it wakes);
 *   one soon after the channel changes; and one whenever the person asks.
 * - A newer version downloads in the background and installs when dawg-code quits. Only the
 *   person's "Restart to update" calls `quitAndInstall`. Once an update is ready, checking stops.
 * - Squirrel is asked at most once at a time: asking twice downloads twice.
 */
import {
  channelFeedUrl,
  releaseUpdateUrl,
  type UpdateArch,
  type UpdateChannel,
  type UpdateState,
  type UpdateUnsupported,
} from "../../shared/updates.ts";
import { FeedError } from "./feed.ts";
import { isNewer } from "./version.ts";

/** The part of Electron's `autoUpdater` the service uses. */
export interface AutoUpdaterLike {
  setFeedURL(options: { url: string; serverType?: "json" | "default" }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface UpdateClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface UpdateServiceDeps {
  /** `app.getVersion()`. */
  currentVersion: string;
  /** This build's architecture; null on anything dawg-code does not ship for. */
  arch: UpdateArch | null;
  /** Null when this copy may check (support.ts); otherwise why not. Asked once. */
  support(): Promise<UpdateUnsupported | null>;
  /** The channel Settings → General holds now. */
  channel(): Promise<UpdateChannel>;
  /** Fetches and checks a channel's feed (feed.ts); rejects with a `FeedError` to show. */
  readFeed(url: string, channel: UpdateChannel, arch: UpdateArch): Promise<{ version: string }>;
  autoUpdater: AutoUpdaterLike;
  log(message: string): void;
  clock?: UpdateClock;
  /** Default 2 minutes. */
  firstCheckMs?: number;
  /** Default a day. */
  intervalMs?: number;
  /** How soon after the channel changes to check. Default 5 seconds. */
  channelChangeMs?: number;
  /** How often to look at the wall clock between checks. Default an hour. */
  tickMs?: number;
}

export interface UpdateService {
  /** Works out whether this copy may update, and if so schedules the first check. */
  start(): Promise<void>;
  state(): UpdateState;
  /** Checks now (unless a check or download is under way, or an update is ready). */
  check(): Promise<UpdateState>;
  /** Quits and installs the update; false when none is ready. */
  restart(): boolean;
  /** Desktop settings changed: a new channel is checked soon. */
  settingsChanged(settings: { updateChannel: UpdateChannel }): void;
  onState(listener: (state: UpdateState) => void): () => void;
  close(): void;
}

export const FIRST_CHECK_MS = 2 * 60_000;
export const CHECK_INTERVAL_MS = 24 * 60 * 60_000;
export const CHANNEL_CHANGE_MS = 5_000;
export const TICK_MS = 60 * 60_000;

/** Squirrel's messages can be long; Settings shows one line. */
function sentence(message: string): string {
  const line = message.replace(/\s+/g, " ").trim();
  if (line === "") return "The update could not be downloaded.";
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

const realClock: UpdateClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    // A pending check never keeps the app from quitting.
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createUpdateService(deps: UpdateServiceDeps): UpdateService {
  const clock = deps.clock ?? realClock;
  const firstCheckMs = deps.firstCheckMs ?? FIRST_CHECK_MS;
  const intervalMs = deps.intervalMs ?? CHECK_INTERVAL_MS;
  const channelChangeMs = deps.channelChangeMs ?? CHANNEL_CHANGE_MS;
  const tickMs = deps.tickMs ?? TICK_MS;
  const listeners = new Set<(state: UpdateState) => void>();

  let state: UpdateState = {
    currentVersion: deps.currentVersion,
    channel: "stable",
    // Until `start` has asked: nothing is checked before then either.
    unsupported: null,
    status: "idle",
    availableVersion: null,
    checkedAt: null,
    error: null,
  };
  let started: Promise<void> | null = null;
  let supported = false;
  let closed = false;
  let timer: unknown = null;
  /** When the next scheduled check is due (wall clock). */
  let dueAt: number | null = null;
  /** A check from feed to Squirrel's answer is under way. */
  let running: Promise<UpdateState> | null = null;
  /** Squirrel has been asked and has not answered yet. */
  let squirrelBusy = false;
  /** The channel changed during a check: check again soon after it ends. */
  let recheck = false;
  let listening = false;

  function publish(next: Partial<UpdateState>): void {
    state = { ...state, ...next };
    for (const listener of listeners) listener(state);
  }

  function clearTimer(): void {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  }

  /** Arms the timer for `dueAt`, waking at least every `tickMs` to look at the wall clock. */
  function arm(): void {
    clearTimer();
    if (closed || !supported || dueAt === null || state.status === "ready") return;
    const wait = Math.max(0, Math.min(dueAt - clock.now(), tickMs));
    timer = clock.setTimeout(() => {
      timer = null;
      if (dueAt !== null && clock.now() >= dueAt) void check();
      else arm();
    }, wait);
  }

  function scheduleIn(ms: number): void {
    dueAt = clock.now() + ms;
    arm();
  }

  /** A check (or Squirrel's download) ended: plan the next one. */
  function finished(): void {
    if (state.status === "ready") {
      dueAt = null;
      clearTimer();
      return;
    }
    if (recheck) {
      recheck = false;
      scheduleIn(channelChangeMs);
    } else {
      scheduleIn(intervalMs);
    }
  }

  function listen(): void {
    if (listening) return;
    listening = true;
    const updater = deps.autoUpdater;
    updater.on("checking-for-update", () => deps.log("Squirrel is checking the release."));
    updater.on("update-available", () => deps.log("Squirrel is downloading the update."));
    updater.on("update-not-available", () => {
      if (closed) return;
      squirrelBusy = false;
      deps.log("Squirrel found no update in the release.");
      publish({
        status: "up-to-date",
        availableVersion: null,
        error: null,
        checkedAt: clock.now(),
      });
      finished();
    });
    updater.on("update-downloaded", () => {
      if (closed) return;
      squirrelBusy = false;
      deps.log(`Update ${state.availableVersion ?? ""} is ready; it installs when the app quits.`);
      publish({ status: "ready", error: null, checkedAt: clock.now() });
      finished();
    });
    updater.on("error", (error: unknown) => {
      if (closed) return;
      const message = error instanceof Error ? error.message : String(error);
      deps.log(`Squirrel failed: ${message}`);
      // An error with nothing asked (a stray one) leaves a ready update ready.
      if (!squirrelBusy) return;
      squirrelBusy = false;
      publish({ status: "failed", error: sentence(message), checkedAt: clock.now() });
      finished();
    });
  }

  async function runCheck(): Promise<UpdateState> {
    const arch = deps.arch;
    if (arch === null) return state;
    clearTimer();
    dueAt = null;
    const channel = await deps.channel().catch(() => state.channel);
    publish({ status: "checking", channel, error: null });
    let version: string;
    try {
      ({ version } = await deps.readFeed(channelFeedUrl(channel, arch), channel, arch));
    } catch (error) {
      const message =
        error instanceof FeedError ? error.message : "The update feed could not be read.";
      deps.log(`Checking for updates failed: ${error instanceof Error ? error.message : error}`);
      publish({ status: "failed", error: message, checkedAt: clock.now(), availableVersion: null });
      finished();
      return state;
    }
    if (closed) return state;
    if (!isNewer(version, deps.currentVersion)) {
      deps.log(`Up to date on ${channel} (${deps.currentVersion}; the feed offers ${version}).`);
      publish({ status: "up-to-date", availableVersion: null, checkedAt: clock.now() });
      finished();
      return state;
    }
    // Only now is Squirrel told anything: the address of the chosen release's own update file,
    // built from the checked version.
    const url = releaseUpdateUrl(version, arch);
    deps.log(`Version ${version} is available on ${channel}; asking Squirrel for ${url}.`);
    publish({ status: "downloading", availableVersion: version });
    try {
      deps.autoUpdater.setFeedURL({ url, serverType: "default" });
      squirrelBusy = true;
      deps.autoUpdater.checkForUpdates();
    } catch (error) {
      squirrelBusy = false;
      const message = error instanceof Error ? error.message : String(error);
      deps.log(`Squirrel would not start: ${message}`);
      publish({ status: "failed", error: sentence(message), checkedAt: clock.now() });
      finished();
    }
    // The rest arrives as Squirrel's events (listen).
    return state;
  }

  async function check(): Promise<UpdateState> {
    if (started === null) await start();
    else await started;
    if (closed || !supported) return state;
    if (running !== null) return running;
    if (squirrelBusy || state.status === "ready" || state.status === "downloading") return state;
    running = runCheck().finally(() => {
      running = null;
    });
    return running;
  }

  function start(): Promise<void> {
    if (started !== null) return started;
    started = (async () => {
      const channel = await deps.channel().catch(() => "stable" as const);
      const unsupported =
        deps.arch === null
          ? ("platform" as const)
          : await deps.support().catch((error: unknown) => {
              deps.log(
                `Could not tell whether this copy can update: ${error instanceof Error ? error.message : String(error)}`,
              );
              return "unsigned" as const;
            });
      if (closed) return;
      supported = unsupported === null;
      publish({ channel, unsupported });
      if (!supported) {
        deps.log(`Updates are off in this copy (${unsupported}).`);
        return;
      }
      listen();
      scheduleIn(firstCheckMs);
    })();
    return started;
  }

  return {
    start,
    state: () => state,
    check,
    restart() {
      if (!supported || state.status !== "ready") return false;
      deps.log(`Restarting to install ${state.availableVersion ?? "the update"}.`);
      deps.autoUpdater.quitAndInstall();
      return true;
    },
    settingsChanged(settings) {
      const channel = settings.updateChannel;
      if (channel === state.channel) return;
      publish({ channel });
      if (closed || !supported) return;
      // A downloaded update stays ready: Squirrel installs it when the app quits whatever the
      // channel says now.
      if (state.status === "ready" || state.status === "downloading") return;
      if (running !== null) recheck = true;
      else scheduleIn(channelChangeMs);
    },
    onState(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      clearTimer();
      listeners.clear();
    },
  };
}
