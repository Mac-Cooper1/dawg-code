/**
 * A dawg's Activity view (Phase 6, milestone 13; the spec's "Reporting back"): its runs, the one
 * that shows, its transcript, and what the person does there. The engine keeps the runs and their
 * reports; this keeps what was read of them.
 *
 * - A dawg's runs are listed (`dawg.runs`) when any page of it shows, for the count of reports to
 *   read on the tab; from then on `dawg.run.updated` keeps them. They live in `DawgsState.runs`.
 * - A run shown in Activity is read (`session.replay`) from where the last read stopped, live while
 *   it works: each change of the run, or of its dawg's line on the roster, reads on, and so does a
 *   look every `RUN_LOOK_MS` while it is at work.
 * - A report is unread until the person sees it here: a run they open, or one that shows while the
 *   window is in front and focused, is marked read (`dawg.markRead`), in every window. Review: one
 *   that shows while nobody looks stays unread until they do.
 * - "Pause all", the default limits and whether the Dawgs settings can be read are read at each
 *   connect, when the window comes forward and every `SETTINGS_LOOK_MS` while it shows, so a change
 *   another process made is followed (review). With settings that cannot be read the engine runs
 *   nothing alone, which the window says where "Pause all" is.
 * - Its asks are answered here, by the run's session (`permission.respond`), from this window
 *   though no connection opened it. Only the person answers.
 * - Every text of a report is a model's: shown written out, never followed.
 */
import type {
  DawgRunBudgets,
  DawgRunInfo,
  MethodName,
  MethodParams,
  MethodResult,
  PermissionResponse,
  RosterEvent,
  SessionId,
  SessionSummary,
} from "@dawg/protocol";
import { emptyEngineSlice, reduceAll } from "./reducer.ts";
import type { ElicitationAnswer, EngineSlice } from "./types.ts";

// ---------------------------------------------------------------------------------------------
// The state
// ---------------------------------------------------------------------------------------------

/** A run's own session, as read so far. */
export interface RunTranscript {
  dawgId: string;
  slice: EngineSlice;
  /** Why the last read failed, as a sentence; null otherwise. */
  error: string | null;
}

export interface ActivityState {
  /** Each dawg's runs were listed since the window connected, or are being, or could not be. */
  listed: Readonly<
    Record<string, { phase: "loading" | "ready" | "failed"; problem: string | null }>
  >;
  /** The run each dawg's Activity view shows; absent: the one `shownRunId` picks. */
  open: Readonly<Record<string, string>>;
  /** Runs' transcripts, by their session's id. */
  transcripts: Readonly<Record<SessionId, RunTranscript>>;
  /** "Pause all", as the engine last said; null before it was read. */
  pauseAll: boolean | null;
  /** Milestone 16: the Mac's battery holds back what would start by itself. */
  onBattery: boolean;
  /** Review: why the Dawgs settings cannot be read, in the engine's words; nothing runs alone. */
  settingsProblem: string | null;
  /** The default limits on runs, as the settings give them; null before they were read. */
  defaults: DawgRunBudgets | null;
}

export const NO_ACTIVITY: ActivityState = {
  listed: {},
  open: {},
  transcripts: {},
  pauseAll: null,
  onBattery: false,
  settingsProblem: null,
  defaults: null,
};

/** How often the Dawgs settings are read again while the window shows. */
export const SETTINGS_LOOK_MS = 5000;

/** How often a run at work that shows is read on, between the events that say it moved. */
export const RUN_LOOK_MS = 1500;
/** Events read from a run at a time. */
const PAGE = 500;

/** Runs as the view lists them: in the inbox, at work, then ended; newest first in each. */
export function runsInOrder(
  runs: Readonly<Record<string, DawgRunInfo>> | undefined,
): DawgRunInfo[] {
  const rank = (run: DawgRunInfo) => (run.status === "queued" ? 0 : run.status === "ended" ? 2 : 1);
  const when = (run: DawgRunInfo) => run.endedAt ?? run.startedAt ?? run.sentAt;
  return Object.values(runs ?? {}).sort((a, b) => rank(a) - rank(b) || when(b) - when(a));
}

/** Whether the report of a run waits to be read. An engine that keeps no marks has none. */
export function isUnread(run: DawgRunInfo): boolean {
  return run.status === "ended" && run.read === false;
}

/** The runs whose report waits to be read: the count on the Activity tab. */
export function unreadCount(runs: Readonly<Record<string, DawgRunInfo>> | undefined): number {
  return Object.values(runs ?? {}).filter(isUnread).length;
}

/**
 * The run Activity shows: the one the person opened, while it is there; else one that waits on
 * them; else the newest that started; else the first in line.
 */
export function shownRunId(
  runs: Readonly<Record<string, DawgRunInfo>> | undefined,
  open: string | undefined,
): string | null {
  if (open !== undefined && runs?.[open] !== undefined) return open;
  const ordered = runsInOrder(runs);
  const pick =
    ordered.find((run) => run.status === "waiting") ??
    ordered.find((run) => run.status !== "queued") ??
    ordered[0];
  return pick?.runId ?? null;
}

const RANK: Readonly<Record<DawgRunInfo["status"], number>> = {
  queued: 0,
  working: 1,
  waiting: 1,
  ended: 2,
};

/**
 * A dawg's runs as `dawg.runs` gave them, with what events said since kept where it is newer: an
 * answer may be on its way while a run moves on.
 */
export function withListed(
  known: Readonly<Record<string, DawgRunInfo>> | undefined,
  listed: readonly DawgRunInfo[],
): Record<string, DawgRunInfo> {
  const next: Record<string, DawgRunInfo> = {};
  for (const run of listed) {
    const seen = known?.[run.runId];
    const keep =
      seen !== undefined &&
      (RANK[seen.status] > RANK[run.status] ||
        (seen.status === run.status && (seen.read === true || run.read !== true)));
    next[run.runId] = keep ? seen : run;
  }
  return next;
}

/** A run's session as the reducer takes it: a stored session that stands for the run. */
function runSummary(run: DawgRunInfo, cwd: string): SessionSummary {
  const at = run.startedAt ?? run.sentAt;
  return {
    id: run.sessionId as string,
    title: null,
    cwd,
    projectDir: cwd,
    createdAt: at,
    lastActivityAt: at,
    status: "idle",
    queuePosition: null,
    mode: "default",
    model: null,
    effort: null,
    archived: false,
    forkedFrom: null,
    lastSeq: 0,
  };
}

// ---------------------------------------------------------------------------------------------
// The runtime
// ---------------------------------------------------------------------------------------------

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

export interface ActivityDeps {
  get(): ActivityState;
  set(activity: ActivityState): void;
  /** A dawg's runs as the window knows them. */
  runs(dawgId: string): Readonly<Record<string, DawgRunInfo>> | undefined;
  setRuns(dawgId: string, runs: Record<string, DawgRunInfo>): void;
  request: Request;
  sentence(error: unknown): string;
  /** Where a dawg's paths are shown from: its home, as its chats know it. */
  homeOf(dawgId: string): string;
  /** The dawg whose page shows, with its view, or null. */
  shown(): { dawgId: string; page: string } | null;
  notice(text: string): void;
  /** Review: whether the person can see the window now: in front, focused and not hidden. */
  looking(): boolean;
  /** Its words for "Pause all" that could not be changed. */
  pauseFailed(why: string): string;
}

export interface ActivityActions {
  /** Shows a run in its dawg's Activity view; its report counts as read from then on. */
  openRun(dawgId: string, runId: string): void;
  /** Stops a run at work, or takes one out of the inbox (`dawg.stop`). */
  stopRun(dawgId: string, runId: string): Promise<void>;
  /** Answers an ask of a run, in its transcript; only the person does. */
  answerRun(sessionId: SessionId, requestId: string, response: PermissionResponse): Promise<void>;
  answerRunForm(sessionId: SessionId, requestId: string, answer: ElicitationAnswer): Promise<void>;
  /** Lists a dawg's runs again after they could not be read. */
  readDawgRuns(dawgId: string): Promise<void>;
  /** Milestone 13: "Pause all", or back. Resolves with the engine's words when it refused. */
  setPauseAll(on: boolean): Promise<string | null>;
}

export interface ActivityRuntime {
  actions: ActivityActions;
  /** A page of the dawg shows: what it needs is read. */
  follow(): void;
  heard(event: RosterEvent): void;
  /** The engine is back: lists are read again where they show; the settings as read then. */
  reconnected(settings: MethodResult<"dawg.settings"> | null): void;
  /** Review: reads the Dawgs settings again: the window came forward, or a while went by. */
  readSettings(): Promise<void>;
  dispose(): void;
}

export function createActivityRuntime(deps: ActivityDeps): ActivityRuntime {
  const { get, set, request, sentence } = deps;
  const listing = new Set<string>();
  const reading = new Map<SessionId, Promise<void>>();
  const again = new Set<SessionId>();
  const marking = new Set<string>();
  /** Review: runs the person opened, which are read whether or not the window is in front. */
  const opened = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settingsTimer: ReturnType<typeof setTimeout> | null = null;
  let readingSettings = false;
  let disposed = false;

  const change = (next: (activity: ActivityState) => ActivityState) => {
    const before = get();
    const after = next(before);
    if (after !== before) set(after);
  };

  async function list(dawgId: string): Promise<void> {
    if (listing.has(dawgId)) return;
    listing.add(dawgId);
    change((a) => ({
      ...a,
      listed: { ...a.listed, [dawgId]: { phase: "loading", problem: null } },
    }));
    try {
      const { runs } = await request("dawg.runs", { dawgId });
      deps.setRuns(dawgId, withListed(deps.runs(dawgId), runs));
      change((a) => ({
        ...a,
        listed: { ...a.listed, [dawgId]: { phase: "ready", problem: null } },
      }));
    } catch (error) {
      const problem = sentence(error);
      change((a) => ({ ...a, listed: { ...a.listed, [dawgId]: { phase: "failed", problem } } }));
    } finally {
      listing.delete(dawgId);
      follow();
    }
  }

  /** Reads a run's session from where the last read stopped; one read at a time per run. */
  function readRun(run: DawgRunInfo): Promise<void> {
    const sessionId = run.sessionId;
    if (sessionId === null) return Promise.resolve();
    const running = reading.get(sessionId);
    if (running !== undefined) {
      again.add(sessionId);
      return running;
    }
    const read = (async () => {
      do {
        again.delete(sessionId);
        await readOnce(run, sessionId);
      } while (again.has(sessionId) && !disposed);
    })().finally(() => reading.delete(sessionId));
    reading.set(sessionId, read);
    return read;
  }

  async function readOnce(run: DawgRunInfo, sessionId: SessionId): Promise<void> {
    const first: RunTranscript = get().transcripts[sessionId] ?? {
      dawgId: run.dawgId,
      slice: reduceAll(emptyEngineSlice(), [
        { type: "summaries", sessions: [runSummary(run, deps.homeOf(run.dawgId))] },
      ]),
      error: null,
    };
    const put = (entry: RunTranscript) =>
      change((a) =>
        a.transcripts[sessionId] === entry
          ? a
          : { ...a, transcripts: { ...a.transcripts, [sessionId]: entry } },
      );
    put(first);
    let afterSeq = first.slice.sessions[sessionId]?.highWaterSeq ?? 0;
    try {
      for (;;) {
        const page = await request("session.replay", { sessionId, afterSeq, limit: PAGE });
        const last = page.events.at(-1);
        const done = !page.hasMore || last === undefined;
        const current = get().transcripts[sessionId] ?? first;
        const slice = reduceAll(current.slice, [
          { type: "replay", sessionId, events: page.events, done },
        ]);
        if (slice !== current.slice || current.error !== null) {
          put({ ...current, slice, error: null });
        }
        if (done) return;
        afterSeq = last.payload.seq;
      }
    } catch (error) {
      const current = get().transcripts[sessionId] ?? first;
      put({ ...current, error: sentence(error) });
    }
  }

  async function markRead(dawgId: string, run: DawgRunInfo): Promise<void> {
    if (marking.has(run.runId)) return;
    marking.add(run.runId);
    // Shown read at once; the engine's word follows as `dawg.run.updated`.
    deps.setRuns(dawgId, { ...deps.runs(dawgId), [run.runId]: { ...run, read: true } });
    try {
      await request("dawg.markRead", { dawgId, runIds: [run.runId] });
    } catch {
      // Still unread in the engine: the next look at it marks it again.
      const now = deps.runs(dawgId)?.[run.runId];
      if (now !== undefined)
        deps.setRuns(dawgId, { ...deps.runs(dawgId), [run.runId]: { ...now, read: false } });
    } finally {
      marking.delete(run.runId);
    }
  }

  /** The run that shows in Activity now, if Activity shows. */
  function shownRun(): DawgRunInfo | null {
    const shown = deps.shown();
    if (shown === null || shown.page !== "activity") return null;
    const runs = deps.runs(shown.dawgId);
    const id = shownRunId(runs, get().open[shown.dawgId]);
    return id === null ? null : (runs?.[id] ?? null);
  }

  function follow(): void {
    if (disposed) return;
    const shown = deps.shown();
    if (shown === null) {
      stopLooking();
      return;
    }
    const { dawgId } = shown;
    if (get().listed[dawgId] === undefined && !listing.has(dawgId)) void list(dawgId);
    const run = shownRun();
    if (run === null) {
      stopLooking();
      return;
    }
    if (run.sessionId !== null && get().transcripts[run.sessionId] === undefined) void readRun(run);
    // Review: read when the person opened it, or while they can see it; not behind their back.
    if (isUnread(run) && (opened.has(run.runId) || deps.looking())) void markRead(dawgId, run);
    if (run.status === "working" || run.status === "waiting") lookLater();
    else stopLooking();
  }

  function lookLater(): void {
    if (timer !== null || disposed) return;
    timer = setTimeout(() => {
      timer = null;
      const run = shownRun();
      if (run === null || run.status === "ended" || run.status === "queued") return;
      void readRun(run).finally(() => follow());
    }, RUN_LOOK_MS);
  }

  /** What the settings say now: "Pause all", the battery, the defaults, and whether they can be read. */
  function applySettings({ settings, problem, host }: MethodResult<"dawg.settings">): void {
    change((a) => {
      const next = {
        pauseAll: settings.pauseAll === true,
        onBattery: host?.onBattery === true,
        settingsProblem: problem,
        defaults: settings.budgets ?? {},
      };
      const same =
        a.pauseAll === next.pauseAll &&
        a.onBattery === next.onBattery &&
        a.settingsProblem === next.settingsProblem &&
        JSON.stringify(a.defaults) === JSON.stringify(next.defaults);
      return same ? a : { ...a, ...next };
    });
  }

  async function readSettings(): Promise<void> {
    if (readingSettings || disposed) return;
    readingSettings = true;
    try {
      applySettings(await request("dawg.settings", {}));
    } catch {
      // Read again at the next look; what was known stands meanwhile.
    } finally {
      readingSettings = false;
    }
  }

  function lookAtSettingsLater(): void {
    if (settingsTimer !== null || disposed) return;
    settingsTimer = setTimeout(() => {
      settingsTimer = null;
      if (disposed) return;
      const next = deps.looking() ? readSettings() : Promise.resolve();
      void next.finally(lookAtSettingsLater);
    }, SETTINGS_LOOK_MS);
    (settingsTimer as { unref?: () => void }).unref?.();
  }

  function stopLooking(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  const actions: ActivityActions = {
    openRun(dawgId, runId) {
      opened.add(runId);
      change((a) =>
        a.open[dawgId] === runId ? a : { ...a, open: { ...a.open, [dawgId]: runId } },
      );
      follow();
    },
    async stopRun(dawgId, runId) {
      try {
        await request("dawg.stop", { dawgId, runId });
      } catch (error) {
        deps.notice(sentence(error));
      }
    },
    async answerRun(sessionId, requestId, response) {
      try {
        await request("permission.respond", { sessionId, requestId, response });
      } catch (error) {
        deps.notice(sentence(error));
      }
      const run = shownRun();
      if (run?.sessionId === sessionId) void readRun(run);
    },
    async answerRunForm(sessionId, requestId, answer) {
      try {
        await request("elicitation.respond", { sessionId, requestId, ...answer });
      } catch (error) {
        deps.notice(sentence(error));
      }
      const run = shownRun();
      if (run?.sessionId === sessionId) void readRun(run);
    },
    readDawgRuns: (dawgId) => list(dawgId),
    async setPauseAll(on) {
      const before = get().pauseAll;
      change((a) => ({ ...a, pauseAll: on }));
      try {
        const answer = await request("dawg.setSettings", { pauseAll: on });
        applySettings(answer);
        return null;
      } catch (error) {
        const problem = sentence(error);
        change((a) => ({ ...a, pauseAll: before }));
        // Review: said wherever it was asked from, not only on Settings → Dawgs.
        deps.notice(deps.pauseFailed(problem));
        return problem;
      }
    },
  };

  return {
    actions,
    follow,
    heard(event) {
      if (event.event === "dawg.run.updated") {
        const run = shownRun();
        if (run !== null && run.runId === event.payload.run.runId) void readRun(run);
        follow();
        return;
      }
      if (event.event === "dawg.updated") {
        // Its line moved: a run of it that shows and works has more to read.
        const run = shownRun();
        if (run !== null && run.dawgId === event.payload.dawgId && run.status !== "ended") {
          void readRun(run);
        }
      }
    },
    reconnected(settings) {
      change((a) => ({ ...a, listed: {} }));
      if (settings !== null) applySettings(settings);
      follow();
      lookAtSettingsLater();
    },
    readSettings,
    dispose() {
      disposed = true;
      stopLooking();
      if (settingsTimer !== null) clearTimeout(settingsTimer);
      settingsTimer = null;
    },
  };
}
