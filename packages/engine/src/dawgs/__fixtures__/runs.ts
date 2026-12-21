/** What the tests of runs share (Phase 6, milestone 12): a started runner and its reports. */
import { readFile } from "node:fs/promises";
import type { DawgRunInfo } from "@dawg/protocol";
import type { WatchFolder } from "../../hooks/file-watch.ts";
import type { GateClock } from "../../model/gate.ts";
import type { PullRequestOptions } from "../../pull-request/tracker.ts";
import type { Engine } from "../../runtime/engine.ts";
import type { LoggedEvent } from "../../runtime/event-log.ts";
import type { ActivityLine } from "../activity.ts";
import type { HomeMeasure } from "../budgets.ts";
import type { Search } from "../trigger-command.ts";
import { type ChatHarness, startChats } from "./chats.ts";

/**
 * A whole engine whose runner works, its runs' asks waiting `waitMs` (default an hour). `sandbox:
 * false` reports the sandbox unavailable, as on a Linux CI runner.
 */
export async function startRuns(
  options: {
    waitMs?: number;
    slots?: number;
    sandbox?: boolean;
    homeWalk?: { entries: number; ms: number };
    walkWaitMs?: number;
    walkFreshMs?: number;
    measure?: (home: string, limits: { entries: number; ms: number }) => Promise<HomeMeasure>;
    /** Milestone 16: leaves the runner unstarted, for a test that starts it later. */
    start?: boolean;
    /** Milestone 16: how often a host lock another process holds is looked at. */
    hostCheckMs?: number;
    /**
     * Milestone 14: background work runs beside the person's own at once, rather than half a
     * minute after their last request: a run a chat left in an inbox starts while the test waits.
     */
    share?: boolean;
    /**
     * Milestone 15: the clock of the hold-off after foreground work (../../model/gate.ts), for a
     * test whose chat turn is followed by a run once the engine's clock is moved on.
     */
    gateClock?: GateClock;
    /** Milestone 18: how triggers watch a folder, and the gh and glab their lookups run. */
    watchFolder?: WatchFolder;
    /** And how what their commands left running is stopped. */
    search?: Search;
    pullRequests?: PullRequestOptions;
  } = {},
): Promise<ChatHarness> {
  const h = await startChats([], {
    engine: {
      // As the app's: whoever holds a run can answer its asks.
      capabilities: { permissionPrompts: true },
      limits: { handoffWaitMs: options.waitMs ?? 60 * 60_000 },
      dawgRuns: {
        slots: options.slots ?? 1,
        lookMs: 20,
        tickMs: 20,
        recheckMs: 50,
        keepMs: 200,
        ...(options.homeWalk === undefined ? {} : { homeWalk: options.homeWalk }),
        ...(options.walkWaitMs === undefined ? {} : { walkWaitMs: options.walkWaitMs }),
        walkFreshMs: options.walkFreshMs ?? 50,
        ...(options.measure === undefined ? {} : { measure: options.measure }),
        triggers: {
          ...(options.watchFolder === undefined ? {} : { watchFolder: options.watchFolder }),
          ...(options.search === undefined ? {} : { search: options.search }),
        },
        ...(options.hostCheckMs === undefined ? {} : { hostCheckMs: options.hostCheckMs }),
      },
      ...(options.pullRequests === undefined ? {} : { pullRequests: options.pullRequests }),
      ...(options.gateClock === undefined ? {} : { backgroundWork: { clock: options.gateClock } }),
      ...(options.share === true ? { backgroundWork: { behaviour: () => "share" as const } } : {}),
      ...(options.sandbox === false
        ? {
            sandboxAvailability: () => ({
              available: false,
              reason: "switched off for this test",
              warnings: [],
            }),
          }
        : {}),
    },
  });
  if (options.start !== false) h.engine.runner.start();
  return h;
}

/** The activity lines of a dawg, oldest first, as they are on disk. */
export async function activityOf(h: ChatHarness, dawgId: string): Promise<ActivityLine[]> {
  const text = await readFile(h.of(dawgId, "activity.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as ActivityLine);
}

/** Waits for a run's line in its dawg's activity. */
export async function reportOf(
  h: ChatHarness,
  dawgId: string,
  runId: string,
  timeoutMs = 15_000,
): Promise<ActivityLine> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const line = (await activityOf(h, dawgId)).find((kept) => kept.runId === runId);
    if (line !== undefined) return line;
    if (Date.now() > until) throw new Error(`no report for ${runId}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Waits until a run is as `match` says, as `dawg.runs` gives it. */
export async function runBecomes(
  engine: Engine,
  dawgId: string,
  runId: string,
  match: (run: DawgRunInfo) => boolean,
  timeoutMs = 15_000,
): Promise<DawgRunInfo> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const run = (await engine.runner.runs(dawgId)).find((r) => r.runId === runId);
    if (run !== undefined && match(run)) return run;
    if (Date.now() > until) throw new Error(`run ${runId} never became so: ${JSON.stringify(run)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The first permission request raised in a session, once it is. */
export async function askIn(h: ChatHarness, sessionId: string): Promise<LoggedEvent> {
  return h.waitFor((e) => e.event === "permission.requested" && e.payload.sessionId === sessionId);
}

/** A dawg as the roster shows it now. */
export async function stateOf(h: ChatHarness, dawgId: string) {
  const { dawgs } = await h.engine.dawgs.list();
  return dawgs.find((dawg) => dawg.id === dawgId);
}
