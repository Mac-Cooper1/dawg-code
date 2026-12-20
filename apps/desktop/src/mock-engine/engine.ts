/**
 * The mock engine: serves the protocol over any number of transports and plays the recorded
 * sessions behind it. A client cannot tell it from the real engine except by what it says.
 *
 * Playback runs in the engine, not per connection: sessions with a `live` recording start
 * playing when the first connection initializes (see `startPlayback`), keep playing when
 * connections close, and a connection that opens a session gets a snapshot plus every event
 * from then on.
 */
import {
  createServer,
  DawgPictureInputSchema,
  type ElicitationContent,
  type ElicitationResponse,
  type EngineEvent,
  ErrorCodes,
  EVENT_NAMES,
  elicitationIssues,
  type ForkPoint,
  type Handlers,
  METHOD_NAMES,
  type ParsedParams,
  type PendingRequest,
  type PermissionResponse,
  type Prompt,
  type RosterEvent,
  RpcError,
  type Server,
  type SessionSnapshot,
  type Transport,
} from "@dawg/protocol";
import { findMockModel, MOCK_DEFAULT_MODEL_ID } from "../shared/mock-models.ts";
import type { MockClock, MockConnection, MockEngine, MockEngineOptions } from "./api.ts";
import { asksForAutoMode, autoModeRefusal, autoModeTurn } from "./auto-mode.ts";
import { MockAutoModeRules } from "./auto-mode-rules.ts";
import { byteLength, outputPage } from "./background.ts";
import {
  memoryText,
  mockCheckpoint,
  mockCheckpoints,
  mockRestore,
  rewindText,
} from "./checkpoints.ts";
import { realClock } from "./clock.ts";
import { contextText, helpText } from "./commands.ts";
import { mockSetupItems, sortReportItems } from "./compat.ts";
import { MockDawgChats } from "./dawg-chats.ts";
import { MockDawgGrants } from "./dawg-grants.ts";
import { MockGroups } from "./dawg-groups.ts";
import { MockDawgJobs } from "./dawg-jobs.ts";
import { rememberTurn, toRemember } from "./dawg-memory.ts";
import { asksForProposal, checkedMockAnswer, proposalTurn } from "./dawg-proposals.ts";
import { MockDawgRuns } from "./dawg-runs.ts";
import { ALONE_IDS, mockTeamGrants } from "./dawg-team.ts";
import { MockDawgWorkspace } from "./dawg-workspace.ts";
import { MOCK_STARTING_ROLES, MockDawgs } from "./dawgs.ts";
import { asksForElicitation, elicitationTurn } from "./elicitation.ts";
import { type LoadedScenario, pickBranch } from "./format.ts";
import {
  breakdownAfter,
  compactionSummary,
  contextAfterCompaction,
  type Decision,
  decisionResult,
  genericContinuation,
  genericTurn,
  IDLE,
  interruptTurn,
  modeAfterPlan,
  type Pace,
  promptText,
  titleFrom,
  WORKING,
} from "./generate.ts";
import { idsIn, newSessionId } from "./ids.ts";
import { MockMcp } from "./mcp.ts";
import { MockMemory } from "./memory.ts";
import { asksForNotebook, notebookTurn } from "./notebook.ts";
import { MockOutputStyles } from "./output-styles.ts";
import { expandHome } from "./paths.ts";
import { Player, type Step, scaledDelay } from "./player.ts";
import { MockPlugins } from "./plugins.ts";
import { MockPullRequests } from "./pull-requests.ts";
import { asksForDurable, asksForMonitor, MockSchedules } from "./schedules.ts";
import {
  MockSession,
  type RecordedContext,
  type SessionSettings,
  type Subscriber,
} from "./session.ts";
import { mockSkills } from "./skills.ts";
import { requestIdOf, toolCallOf } from "./state.ts";
import { MockSubagentFiles } from "./subagent-files.ts";
import { asksForAgent, MockAgents } from "./subagents.ts";
import { MockTrust } from "./trust.ts";
import { compactAtFor } from "./usage.ts";
import { asksForWorkflow, MockWorkflows } from "./workflows.ts";

/**
 * The status line while a turn waits for the model, as the real engine words it. Clients go by
 * `queuePosition`, not by this text.
 */
export const QUEUED_MESSAGE = "Waiting for the model";
const DEFAULT_ENGINE_INFO = { name: "dawg mock engine", version: "0.0.0" };
/** A queued session starts this long after the model is free (at speed 1). */
const QUEUE_HANDOFF_MS = 500;
const COMPACTION_MS = 1_800;

interface Connection {
  readonly transport: Transport;
  readonly open: Set<string>;
  readonly subscriber: Subscriber;
  /** Phase 6: sends an event of the roster, for a connection that watches it. */
  readonly sendRoster: (event: RosterEvent) => void;
}

export interface EngineOptions extends MockEngineOptions {
  /**
   * When the live parts start playing (and queued sessions start waiting):
   * - "first-initialize" (default): when the first connection's `initialize` succeeds. The
   *   engine host starts before any window connects, so a window that opens still sees the live
   *   sessions working, and a short live turn finishes while someone is looking.
   * - "created": at once, for tests that play recordings without a client.
   * Stored times are relative to the engine's creation either way.
   */
  startPlayback?: "first-initialize" | "created";
}

export function createMockEngine(options: EngineOptions): MockEngine {
  return new Engine(options);
}

class Engine implements MockEngine {
  readonly #clock: MockClock;
  readonly #speed: number;
  readonly #homeDir: string;
  readonly #engineInfo: { name: string; version: string };
  readonly #sessions = new Map<string, MockSession>();
  readonly #connections = new Set<Connection>();
  readonly #pace: Pace;
  /** Hooks and the consent the project's code has (trust.ts). */
  readonly #trust: MockTrust;
  /** Subagents a prompt asks for, and their own sessions (subagents.ts). */
  readonly #agents: MockAgents;
  /** MCP servers (mcp.ts). */
  readonly #mcp: MockMcp;
  /** Subagent definitions and the files the "New subagent" form writes (subagent-files.ts). */
  readonly #agentFiles: MockSubagentFiles;
  /** Claude Code's auto memory, to import (memory.ts, round 4). */
  readonly #memory: MockMemory;
  /** Phase 6: dawgs, none to start with (dawgs.ts). */
  readonly #dawgs: MockDawgs;
  /** Phase 6, milestone 7: group chats, scripted (dawg-groups.ts). */
  readonly #groups: MockGroups;
  readonly #dawgChats: MockDawgChats;
  /** Phase 6, milestone 3: what each dawg may touch beside its own folder (dawg-grants.ts). */
  readonly #dawgGrants = new MockDawgGrants();
  /** Phase 6, milestone 12: messages sent to dawgs (dawg-runs.ts). */
  readonly #dawgRuns: MockDawgRuns;
  /** Phase 6, milestone 17: their homes and copies of repositories (dawg-workspace.ts). */
  readonly #dawgWorkspace: MockDawgWorkspace;
  /** Phase 6, milestone 15: dawgs' jobs (dawg-jobs.ts). */
  readonly #dawgJobs: MockDawgJobs;
  readonly #plugins: MockPlugins;
  readonly #outputStyles: MockOutputStyles;
  readonly #autoModeRules: MockAutoModeRules;
  /** Round 6: scheduled prompts, loops and monitors (schedules.ts). */
  readonly #schedules: MockSchedules;
  /** Round 7: workflow runs (workflows.ts). */
  readonly #workflows: MockWorkflows;
  /** Round 6: a session's pull request, always outside a repository here (pull-requests.ts). */
  readonly #pullRequests: MockPullRequests;
  /** Sessions made from scenarios, in the order given. */
  readonly #scenarioSessions: MockSession[];
  #playbackStarted = false;
  #disposed = false;

  constructor(options: EngineOptions) {
    this.#clock = options.clock ?? realClock;
    const speed = options.speed ?? 1;
    this.#speed = speed > 0 ? speed : 1;
    this.#homeDir = options.homeDir;
    this.#trust = new MockTrust(options.homeDir);
    this.#mcp = new MockMcp(options.homeDir);
    this.#agentFiles = new MockSubagentFiles(options.homeDir);
    this.#memory = new MockMemory(options.homeDir, () => this.#clock.now());
    this.#dawgs = new MockDawgs(() => this.#clock.now(), options.dawgs ?? null);
    this.#dawgRuns = new MockDawgRuns({
      now: () => this.#clock.now(),
      check: (dawgId) => {
        this.#dawgs.get(dawgId);
      },
      tell: (dawgId, run) => this.#dawgs.tellRun(dawgId, run),
      // Milestone 13: the runner (dawg-runs.ts).
      clock: this.#clock,
      speed: () => this.#speed,
      homeDir: options.homeDir,
      mayStart: (dawgId) => this.#dawgs.mayRun(dawgId),
      paused: (dawgId) => this.#dawgs.isPaused(dawgId),
      show: (dawgId, shown) => this.#dawgs.show(dawgId, shown),
      play: (session, steps) => this.#play(session, steps),
      remember: (dawgId, sessionId, line) => {
        this.#dawgs.memory.remember(dawgId, { sessionId, title: null }, line);
      },
    });
    if (options.dawgs === "alone") this.#dawgRuns.seed(ALONE_IDS);
    // Milestone 15: jobs, whose "Run now" goes through the runner (dawg-jobs.ts).
    this.#dawgJobs = new MockDawgJobs({
      now: () => this.#clock.now(),
      check: (dawgId) => {
        this.#dawgs.get(dawgId);
      },
      name: (dawgId) => this.#dawgs.get(dawgId).dawg.name,
      mayRun: (dawgId) => this.#dawgs.mayRun(dawgId),
      told: (dawgId) => this.#dawgs.tellJobs(dawgId),
      nextAt: (dawgId, at) => this.#dawgs.setNextJobAt(dawgId, at),
      queue: (...args) => this.#dawgRuns.queueJob(...args),
      run: (dawgId, runId) => this.#dawgRuns.info(dawgId, runId),
      stop: (dawgId, runId) => {
        this.#dawgRuns.stop({ dawgId, runId });
      },
      play: (session, steps) => this.#play(session, steps),
      speed: () => this.#speed,
    });
    if (options.dawgs === "alone") {
      this.#dawgJobs.seed(ALONE_IDS, (...args) => this.#dawgRuns.endedJob(...args));
    }
    // Phase 6, milestone 5: an undo is told in the chat where the change was made.
    this.#dawgs.tellChat = (sessionId, dawgId, change) =>
      this.#sessions
        .get(sessionId)
        ?.emit("memory.changed", { turnId: null, toolCallId: null, dawgId, change });
    this.#dawgWorkspace = new MockDawgWorkspace({
      now: () => this.#clock.now(),
      homeDir: options.homeDir,
      dawg: (dawgId) => this.#dawgs.get(dawgId).dawg,
      grants: (dawgId) => this.#dawgGrants.of(dawgId),
      grantToRead: (dawgId, folder) =>
        this.#dawgGrants.grant({ dawgId, grant: { kind: "folder", path: folder } }),
    });
    if (options.dawgs !== undefined && options.dawgs !== null) {
      this.#dawgGrants.seed(mockTeamGrants(options.homeDir));
      this.#dawgWorkspace.seedTeam();
    }
    this.#dawgChats = new MockDawgChats({
      dawgs: this.#dawgs,
      homeDir: options.homeDir,
      sessions: () => this.#sessions.values(),
      make: (settings) => this.#newSession(settings),
      remove: (session) => this.#delete(session),
    });
    this.#groups = new MockGroups({
      dawgs: this.#dawgs,
      homeDir: options.homeDir,
      clock: this.#clock,
      now: () => this.#clock.now(),
      speed: () => this.#speed,
      make: (settings) => this.#newSession(settings),
      remove: (session) => this.#delete(session),
      play: (session, steps) => this.#play(session, steps),
      session: (id) => this.#sessions.get(id),
    });
    this.#plugins = new MockPlugins(options.homeDir);
    this.#outputStyles = new MockOutputStyles(options.homeDir);
    this.#autoModeRules = new MockAutoModeRules(options.homeDir);
    this.#agents = new MockAgents({
      clock: this.#clock,
      speed: this.#speed,
      onBackgroundEnded: (parent, prompt) => this.#agentTurn(parent, prompt),
    });
    this.#pullRequests = new MockPullRequests(() => this.#clock.now());
    this.#schedules = new MockSchedules({
      clock: this.#clock,
      speed: () => this.#speed,
      play: (session, steps) => this.#play(session, steps),
      alive: (session) => !this.#disposed && this.#sessions.get(session.id) === session,
    });
    this.#workflows = new MockWorkflows({
      clock: this.#clock,
      speed: () => this.#speed,
      homeDir: options.homeDir,
      alive: (session) => !this.#disposed && this.#sessions.get(session.id) === session,
    });
    this.#engineInfo = options.engineInfo ?? DEFAULT_ENGINE_INFO;
    this.#pace = { speed: this.#speed, random: seededRandom(0x5eed) };
    const start = this.#clock.now();
    this.#scenarioSessions = (options.scenarios ?? []).map((loaded) =>
      this.#addScenario(loaded, start),
    );
    if (options.startPlayback === "created") this.#startPlayback();
  }

  // -------------------------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------------------------

  connect(transport: Transport): MockConnection {
    let resolveClosed = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    transport.onClose(() => resolveClosed());
    if (this.#disposed) {
      transport.close();
      return { close: () => {}, closed };
    }
    let server: Server | null = null;
    const connection: Connection = {
      transport,
      open: new Set(),
      subscriber: {
        send: (event) => {
          try {
            // One event of the union at a time; its payload matches its name by construction.
            server?.notify(event.event, event.payload as never);
          } catch {
            // An event that fails its schema is a bug in a recording; the tests catch it.
          }
        },
      },
      sendRoster: ({ event, payload }) => server?.notify(event, payload),
    };
    server = createServer(transport, this.#handlers(connection), { onProblem: () => {} });
    this.#connections.add(connection);
    transport.onClose(() => {
      this.#connections.delete(connection);
      this.#dawgs.unwatch(connection);
      this.#groups.unwatch(connection);
      for (const id of connection.open)
        this.#sessions.get(id)?.subscribers.delete(connection.subscriber);
      connection.open.clear();
    });
    return { close: () => transport.close(), closed };
  }

  /** Milestone 16: the battery's hold on runs that start by themselves (api.ts). */
  holdForBattery(on: boolean): void {
    this.#dawgs.holdForBattery(on);
    this.#dawgRuns.holdChanged();
    this.#dawgJobs.holdChanged();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const session of this.#sessions.values()) {
      session.player?.stop();
      session.player = null;
      session.queue = null;
      this.#schedules.forget(session.id);
      this.#workflows.forget(session.id);
    }
    for (const connection of [...this.#connections]) connection.transport.close();
  }

  /** Starts the scenarios' live parts, once; queued ones wait for the session they are behind. */
  #startPlayback(): void {
    if (this.#playbackStarted || this.#disposed) return;
    this.#playbackStarted = true;
    const sessions = this.#scenarioSessions;
    for (const session of sessions) {
      if (session.scenario?.scenario.queuedBehind == null) this.#startLive(session);
    }
    for (const session of sessions) {
      const behind = session.scenario?.scenario.queuedBehind;
      if (behind == null) continue;
      const blocker = this.#sessions.get(behind);
      if (
        blocker !== undefined &&
        (blocker.state.turn !== null || (blocker.player?.active ?? false))
      ) {
        session.queue = { behind };
      } else {
        this.#startLive(session);
      }
    }
    this.#reportQueue();
  }

  /**
   * Tells each session waiting for the model its place in line (1 = next), in scenario order,
   * when it changed. A session leaves the line when its live part starts playing.
   */
  #reportQueue(): void {
    const waiting = this.#scenarioSessions.filter(
      (session) => session.queue !== null && this.#sessions.has(session.id),
    );
    waiting.forEach((session, index) => {
      const position = index + 1;
      const { state } = session;
      if (
        state.status === "working" &&
        state.statusMessage === QUEUED_MESSAGE &&
        state.queuePosition === position
      ) {
        return;
      }
      session.emit("session.status", {
        ...WORKING,
        message: QUEUED_MESSAGE,
        queuePosition: position,
      });
    });
  }

  #addScenario(loaded: LoadedScenario, start: number): MockSession {
    const scenario = expandHome(loaded.scenario, this.#homeDir);
    const recordings: Record<string, EngineEvent[]> = {};
    for (const [name, events] of Object.entries(loaded.recordings)) {
      recordings[name] = expandHome(events, this.#homeDir);
    }
    const named = [
      scenario.stored,
      scenario.live,
      ...scenario.turns,
      ...Object.values(scenario.branches).flatMap((table) => Object.values(table)),
    ];
    for (const name of named) {
      if (name !== null && recordings[name] === undefined) {
        throw new Error(`Scenario ${scenario.id} names a recording it does not have: ${name}`);
      }
    }
    if (this.#sessions.has(scenario.id))
      throw new Error(`Two scenarios have the id ${scenario.id}`);

    const stored = scenario.stored === null ? [] : (recordings[scenario.stored] ?? []);
    const endedAt = start - scenario.storedEndedAgoMs;
    const last = stored.at(-1);
    const first = stored[0];
    const offset = last === undefined ? 0 : endedAt - last.payload.time;
    const session = new MockSession(
      {
        id: scenario.id,
        settings: { ...scenario.session, archived: false, additionalDirectories: [] },
        createdAt: first === undefined ? endedAt : first.payload.time + offset,
      },
      this.#hooks(),
    );
    session.scenario = { scenario, recordings };
    for (const [taskId, output] of Object.entries(scenario.backgroundOutput ?? {})) {
      session.backgroundOutput.set(taskId, output);
    }
    for (const template of stored) {
      const event = {
        event: template.event,
        payload: session.ids.remap(template.payload),
      } as EngineEvent;
      const requestId = raisedRequestId(event);
      if (requestId !== null) {
        session.origins.set(requestId, {
          recordedId: raisedRequestId(template) ?? requestId,
          scope: session.ids,
        });
      }
      session.load(event, template.payload.time + offset, { applySettings: true });
    }
    this.#sessions.set(session.id, session);
    return session;
  }

  #hooks() {
    return {
      clock: this.#clock,
      onTurnEnded: (session: MockSession) => this.#onTurnEnded(session),
    };
  }

  /** After a turn: the title made from the first prompt, and sessions queued behind this one. */
  #onTurnEnded(session: MockSession): void {
    const title = session.pendingTitle;
    session.pendingTitle = null;
    if (title !== null && session.settings.title === null) {
      session.updateSettings({ title }, ["title"]);
    }
    this.#startQueuedBehind(session.id);
    // Round 6: a scheduled run or a monitor's lines may be due now that it is idle.
    this.#schedules.turnEnded(session);
  }

  /** The model is free: sessions waiting behind this one start, the rest move up in line. */
  #startQueuedBehind(sessionId: string): void {
    for (const queued of this.#sessions.values()) {
      if (queued.queue?.behind !== sessionId) continue;
      queued.queue = null;
      this.#startLive(queued, scaledDelay(QUEUE_HANDOFF_MS, this.#speed));
    }
    this.#reportQueue();
  }

  #startLive(session: MockSession, firstDelay?: number): void {
    const scenario = session.scenario;
    if (this.#disposed || scenario === null || scenario.scenario.live === null) return;
    const events = scenario.recordings[scenario.scenario.live] ?? [];
    const storedName = scenario.scenario.stored;
    const lastStored = storedName === null ? undefined : scenario.recordings[storedName]?.at(-1);
    const gap =
      lastStored === undefined || events[0] === undefined
        ? 0
        : events[0].payload.time - lastStored.payload.time;
    this.#playRecording(session, events, {
      ctx: { scope: session.ids },
      firstDelay: firstDelay ?? scaledDelay(gap, this.#speed),
    });
  }

  // -------------------------------------------------------------------------------------------
  // Playback
  // -------------------------------------------------------------------------------------------

  /**
   * Plays recorded events in a session. With `syncUntilTurn`, the events up to the turn's
   * `turn.started` are sent at once (from the request handler, as the real engine does), so the
   * turn id is known when the prompt is answered.
   */
  #playRecording(
    session: MockSession,
    events: readonly EngineEvent[],
    options: {
      ctx: RecordedContext;
      firstDelay?: number;
      skipFirst?: boolean;
      syncUntilTurn?: boolean;
    },
  ): void {
    const steps: Step[] = events.map((event, i) => {
      const previous = events[i - 1];
      return {
        delay:
          previous === undefined
            ? (options.firstDelay ?? 0)
            : scaledDelay(event.payload.time - previous.payload.time, this.#speed),
        run: () => session.emitRecorded(event, options.ctx),
      };
    });
    let rest = options.skipFirst ? steps.slice(1) : steps;
    if (options.syncUntilTurn) {
      const played = options.skipFirst ? events.slice(1) : events;
      const turnIndex = played.findIndex((event) => event.event === "turn.started");
      for (const step of rest.slice(0, turnIndex + 1)) step.run();
      rest = rest.slice(turnIndex + 1);
    }
    this.#play(session, rest);
  }

  #play(session: MockSession, steps: Step[]): void {
    session.player?.stop();
    const player = new Player(this.#clock, steps, () => {
      if (session.player === player) session.player = null;
    });
    session.player = player;
    player.start();
  }

  // -------------------------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------------------------

  #handlers(connection: Connection): Partial<Handlers> {
    return {
      initialize: (params) => {
        // Only scheduled here: the first events reach the client after this answer.
        this.#startPlayback();
        return {
          protocolVersion: params.protocolVersion,
          engine: { ...this.#engineInfo },
          capabilities: {
            methods: [...METHOD_NAMES],
            events: [...EVENT_NAMES],
            maxMessageLength: null,
          },
        };
      },
      "session.list": (params) => this.#list(params),
      "session.create": (params) => this.#create(connection, params),
      "session.resume": (params) => this.#open(connection, this.#get(params.sessionId)).snapshot(),
      "session.fork": (params) => this.#fork(connection, params),
      "session.rename": (params) => {
        const session = this.#get(params.sessionId);
        session.pendingTitle = null;
        session.updateSettings({ title: params.title }, ["title"]);
        return { session: session.summary() };
      },
      "session.archive": (params) => {
        const session = this.#get(params.sessionId);
        session.updateSettings({ archived: params.archived ?? true }, ["archived"]);
        return { session: session.summary() };
      },
      "session.delete": (params) => {
        this.#delete(this.#get(params.sessionId));
        return {};
      },
      "session.prompt": (params) =>
        this.#prompt(this.#openHere(connection, params.sessionId), params.prompt),
      "session.interrupt": (params) => ({
        interrupted: this.#interrupt(this.#openHere(connection, params.sessionId)),
      }),
      "session.setMode": (params) => {
        const session = this.#openHere(connection, params.sessionId);
        // Round 9: refused where the mock project has no sandbox (auto-mode.ts).
        if (params.mode === "auto") this.#assertAutoMode(session.settings.projectDir);
        // Phase 6: a chat's mode is its dawg's, and so every chat's with it (dawg-chats.ts).
        // Milestone 19: a program's is its session's alone, which the app never asks for.
        if (session.settings.dawg !== undefined && params.forSession !== true) {
          this.#dawgChats.setMode(session.settings.dawg.id, params.mode);
        }
        if (params.mode !== session.settings.mode)
          session.updateSettings({ mode: params.mode }, ["mode"]);
        return { mode: session.settings.mode };
      },
      "session.setModel": (params) =>
        this.#setModel(this.#openHere(connection, params.sessionId), params.model),
      "session.setEffort": (params) =>
        this.#setEffort(this.#openHere(connection, params.sessionId), params.effort),
      "session.command": (params) => this.#command(connection, params),
      // Checkpoints and rewind (checkpoints.ts).
      "session.checkpoints": (params) =>
        mockCheckpoints(this.#openHere(connection, params.sessionId).log),
      "session.rewind": (params) => this.#rewind(connection, params),
      "session.replay": (params) => {
        // A subagent's own session is never listed or opened, but it can be read; so can a group
        // chat's member session (milestone 8).
        // Milestone 13: so can a dawg's run, which no connection opens.
        const session =
          this.#agents.child(params.sessionId) ??
          this.#groups.member(params.sessionId) ??
          this.#dawgRuns.session(params.sessionId) ??
          this.#get(params.sessionId);
        const after = session.log.filter((event) => event.payload.seq > params.afterSeq);
        const page = params.limit === undefined ? after : after.slice(0, params.limit);
        return { events: page, lastSeq: session.lastSeq, hasMore: page.length < after.length };
      },
      "background.output": (params) => {
        const session = this.#openHere(connection, params.sessionId);
        const task = backgroundTask(session, params.taskId);
        const output = session.backgroundOutput.get(task.taskId) ?? "";
        const page = outputPage(output, params.offset, params.limit);
        return { ...page, done: task.status !== "running" && page.nextOffset >= page.totalBytes };
      },
      // Round 6 (schedules.ts).
      "schedules.cancel": (params) => {
        const session = this.#openHere(connection, params.sessionId);
        return { cancelled: this.#schedules.cancel(session, params.id) };
      },
      // Review (round 8): the composer's draft holds the session's own turns.
      "schedules.hold": (params) => ({
        held: this.#schedules.hold(this.#openHere(connection, params.sessionId), params.held),
      }),
      // Round 7 (workflows.ts).
      "workflow.cancel": (params) => {
        const session = this.#openHere(connection, params.sessionId);
        return { stopped: this.#workflows.cancel(session, params.runId) };
      },
      // Round 8 (workflows.ts): pause, resume, restart one agent, save the script.
      "workflow.pause": (params) =>
        this.#workflows.pause(this.#openHere(connection, params.sessionId), params.runId),
      "workflow.resume": (params) =>
        this.#workflows.resume(this.#openHere(connection, params.sessionId), params.runId),
      "workflow.restartAgent": (params) =>
        this.#workflows.restartAgent(
          this.#openHere(connection, params.sessionId),
          params.runId,
          params.index,
        ),
      "workflow.save": (params) => {
        const { sessionId, runId, ...options } = params;
        return this.#workflows.save(this.#openHere(connection, sessionId), runId, options);
      },
      // Round 6 (pull-requests.ts).
      "pullRequest.status": (params) => ({
        status: this.#pullRequests.status(
          this.#openHere(connection, params.sessionId),
          params.refresh === true,
        ),
      }),
      "pullRequest.watch": (params) => ({
        status: this.#pullRequests.watch(
          this.#openHere(connection, params.sessionId),
          params.watching,
        ),
      }),
      "pullRequest.failedLog": (params) =>
        this.#pullRequests.failedLog(this.#openHere(connection, params.sessionId), params.checkId),
      "background.stop": (params) => {
        const session = this.#openHere(connection, params.sessionId);
        const task = backgroundTask(session, params.taskId);
        if (task.status !== "running") return { stopped: false };
        // As the real engine stops one: interrupted, and the shell ends by that signal.
        const output = session.backgroundOutput.get(task.taskId) ?? "";
        session.emit("background.updated", {
          task: {
            ...task,
            status: "stopped",
            stopReason: "requested",
            signal: "SIGINT",
            endedAt: Math.max(task.startedAt, this.#clock.now()),
            outputBytes: Math.max(task.outputBytes, byteLength(output)),
          },
        });
        return { stopped: true };
      },
      // Hooks and project trust, as the real engine answers them (trust.ts).
      "project.inspect": (params) => {
        // Hooks and consent from trust.ts, and the rest of the setup from compat.ts.
        const found = this.#trust.inspect(params.projectDir);
        const memory = this.#memory.item(params.projectDir);
        const items = [
          ...mockSetupItems(params.projectDir, this.#homeDir),
          ...(memory === null ? [] : [memory]),
        ];
        return { ...found, items: sortReportItems([...items, ...found.items]) };
      },
      "project.trust": (params) =>
        this.#trust.trust(params.projectDir, params.hash, params.approved),
      // Round 9: a failed language server started again (trust.ts).
      "lsp.restart": (params) =>
        this.#trust.restartLanguageServer(params.projectDir, params.server),
      "hooks.list": (params) => this.#trust.list(params.projectDir),
      "hooks.setEnabled": (params) =>
        this.#trust.setEnabled(params.projectDir, params.id, params.enabled),
      // Subagents (subagents.ts).
      "subagent.stop": (params) =>
        this.#agents.stop(this.#openHere(connection, params.sessionId), params.agentId),
      // Round 5: the person's message to an agent whose turn is over (subagents.ts).
      "subagent.send": (params) =>
        this.#agents.send(
          this.#openHere(connection, params.sessionId),
          params.agentId,
          params.message,
        ),
      // Round 5: the mock projects have no WorktreeCreate or WorktreeRemove hooks, so the app
      // makes and removes worktrees with git, as before.
      "worktreeHooks.create": () => ({ path: null, waitingForApproval: false }),
      "worktreeHooks.remove": () => ({ handled: false, removed: false, reason: null }),
      // Settings → Skills and commands (skills.ts).
      "project.skills": (params) => mockSkills(params.projectDir, this.#homeDir),
      // Settings → Subagents (subagent-files.ts).
      "project.subagents": (params) => this.#agentFiles.list(params.projectDir),
      "subagent.create": (params) => this.#agentFiles.create(params),
      // MCP servers, as the real engine answers for them (mcp.ts).
      "mcp.list": (params) => this.#mcp.list(params.projectDir, params.sessionId),
      "mcp.signIn": (params) =>
        this.#mcp.signIn(params.projectDir, params.name, params.sessionId, params.clientSecret),
      "mcp.signOut": (params) =>
        this.#mcp.signOut(params.projectDir, params.name, params.sessionId),
      "mcp.cancelSignIn": (params) =>
        this.#mcp.cancelSignIn(params.projectDir, params.name, params.sessionId),
      "mcp.restart": (params) => this.#mcp.restart(params.projectDir, params.name),
      "mcp.setEnabled": (params) =>
        this.#mcp.setEnabled(params.projectDir, params.name, params.enabled),
      "mcp.importPreview": () => this.#mcp.importPreview(),
      "mcp.import": (params) => this.#mcp.import(params.hash),
      "mcp.session": (params) =>
        this.#mcp.session(this.#openHere(connection, params.sessionId).summary().cwd),
      // Importing Claude Code's auto memory (memory.ts).
      // Phase 6: dawgs (dawgs.ts).
      "dawg.list": () => this.#dawgs.list(),
      "dawg.watch": () => ({
        ...this.#dawgs.watch(connection, connection.sendRoster),
        // Milestone 7: and the group chats.
        ...this.#groups.watch(connection, connection.sendRoster),
      }),
      "dawg.get": (params) => ({
        ...this.#dawgs.get(params.dawgId),
        grants: this.#dawgGrants.of(params.dawgId),
      }),
      "dawg.create": (params) => this.#dawgs.create(params),
      "dawg.update": (params) => {
        const answer = this.#dawgs.update(params);
        if (params.mode !== undefined) this.#dawgChats.setMode(params.dawgId, params.mode);
        // Milestone 13: paused or resumed, its runs' line follows, and its messages may start.
        if (params.paused !== undefined) {
          this.#dawgRuns.pausedChanged(params.dawgId);
          return { dawg: this.#dawgs.get(params.dawgId).dawg };
        }
        return answer;
      },
      "dawg.setInstructions": (params) =>
        this.#dawgs.setInstructions(params.dawgId, params.instructions),
      "dawg.delete": (params) => {
        const deleted = this.#dawgChats.delete(params.dawgId);
        // Milestone 8: a dawg deleted is no longer a member of a group chat.
        this.#groups.dawgGone(params.dawgId);
        // Milestone 15: its jobs go with it.
        this.#dawgJobs.forget(params.dawgId);
        return deleted;
      },
      "dawg.startingRoles": () => ({ roles: [...MOCK_STARTING_ROLES] }),
      "dawg.settings": () => this.#dawgs.settings(),
      "dawg.setSettings": (params) => {
        const before = this.#dawgs.settings().settings.pauseAll === true;
        const answer = this.#dawgs.setSettings(params);
        // Milestone 13: "Pause all" stops a run at work; turned off, messages may start.
        const after = answer.settings.pauseAll === true;
        if (after !== before) {
          this.#dawgRuns.pauseAllChanged(after);
          this.#dawgJobs.holdChanged();
        }
        return answer;
      },
      "dawg.setPicture": (params) => this.#dawgs.setPicture(params),
      "dawg.picture": (params) => this.#dawgs.picture(params.dawgId),
      "dawg.chats": (params) => ({ chats: this.#dawgChats.list(params) }),
      "dawg.openChat": (params) => this.#open(connection, this.#dawgChats.open(params)).snapshot(),
      // Milestone 9: a dawg as files; the yes to an import is `dawg.create`.
      "dawg.export": (params) => this.#dawgs.export(params),
      "dawg.importPreview": (params) => this.#dawgs.importPreview(params),
      // Milestone 7: group chats, scripted (dawg-groups.ts). Opening one opens its session.
      "dawg.group.list": () => this.#groups.list(),
      "dawg.group.create": (params) => this.#groups.create(params),
      "dawg.group.update": (params) => this.#groups.update(params),
      "dawg.group.delete": (params) => this.#groups.delete(params),
      "dawg.group.open": (params) => this.#open(connection, this.#groups.open(params)).snapshot(),
      "dawg.group.continue": (params) => this.#groups.continue(params),
      // Phase 6, milestone 5: a dawg's memory, and About you (dawg-memory.ts).
      "dawg.memory": (params) => this.#dawgs.memory.view(params.dawgId),
      "dawg.memory.read": (params) => this.#dawgs.memory.read(params),
      "dawg.memory.write": (params) => this.#dawgs.memory.write(params),
      "dawg.memory.undo": (params) => this.#dawgs.memory.undo(params),
      "dawg.about": () => this.#dawgs.memory.about(),
      "dawg.setAbout": (params) => this.#dawgs.memory.setAbout(params),
      // Milestone 3: grants, for a dawg that is there.
      "dawg.grant": (params) => {
        this.#dawgs.get(params.dawgId);
        return this.#dawgGrants.grant(params);
      },
      "dawg.revoke": (params) => {
        this.#dawgs.get(params.dawgId);
        return this.#dawgGrants.revoke(params);
      },
      // Milestone 12: runs with nobody there; the mock has no runner (dawg-runs.ts).
      "dawg.send": (params) => this.#dawgRuns.send(params),
      "dawg.runs": (params) => this.#dawgRuns.runs(params),
      "dawg.stop": (params) => this.#dawgRuns.stop(params),
      // Milestone 13: reports the person has read.
      "dawg.markRead": (params) => this.#dawgRuns.markRead(params),
      // Milestone 17: a dawg's workspace and its copies, from memory (dawg-workspace.ts).
      "dawg.workspace": (params) => this.#dawgWorkspace.view(params),
      "dawg.clone.make": (params) => this.#dawgWorkspace.make(params),
      "dawg.clone.branch": (params) => this.#dawgWorkspace.branch(params),
      "dawg.clone.diff": (params) => this.#dawgWorkspace.diff(params),
      "dawg.clone.bring": (params) => this.#dawgWorkspace.bring(params),
      // Milestone 15: a dawg's jobs, from the person's own client (dawg-jobs.ts).
      "dawg.jobs": (params) => this.#dawgJobs.list(params),
      "dawg.job.update": (params) => this.#dawgJobs.update(params),
      "dawg.job.remove": (params) => this.#dawgJobs.remove(params),
      "dawg.job.run": (params) => this.#dawgJobs.run(params),
      "memory.importPreview": (params) => this.#memory.preview(params.projectDir),
      "memory.import": (params) => this.#memory.import(params.projectDir, params.hash),
      // Plugins and marketplaces (plugins.ts), round 5.
      "plugins.list": (params) => this.#plugins.list(params.projectDir),
      "plugins.preview": (params) => this.#plugins.preview(params),
      "plugins.install": (params) => this.#plugins.install(params),
      "plugins.update": (params) => this.#plugins.update(params),
      "plugins.remove": (params) => this.#plugins.remove(params),
      "plugins.setEnabled": (params) => this.#plugins.setEnabled(params),
      "plugins.approve": (params) => this.#plugins.approve(params),
      "plugins.marketplaceAdd": (params) => this.#plugins.marketplaceAdd(params),
      "plugins.marketplaceUpdate": (params) => this.#plugins.marketplaceUpdate(params),
      "plugins.marketplaceRemove": (params) => this.#plugins.marketplaceRemove(params),
      "plugins.marketplaceBrowse": (params) => this.#plugins.marketplaceBrowse(params),
      // Round 9: a plugin's values.
      "plugins.config": (params) => this.#plugins.config(params),
      "plugins.configure": (params) => this.#plugins.configure(params),
      // Output styles (output-styles.ts), round 5.
      "outputStyles.list": (params) => this.#outputStyles.list(params),
      "outputStyles.select": (params) => this.#outputStyles.select(params),
      // Auto mode's rules for Settings → Permissions (auto-mode-rules.ts), round 8.
      "autoMode.inspect": (params) => this.#autoModeRules.inspect(params.projectDir),
      "autoMode.critique": (_params, rpc) => this.#autoModeRules.critique(rpc.signal),
      "permission.respond": (params) => {
        // Phase 6, milestone 13: a run's ask is answered by its id, from any connection.
        if (this.#dawgRuns.respond(params.sessionId, params.requestId, params.response)) return {};
        // Phase 6, milestone 15: a job's card: a yes makes it once its name is checked.
        if (this.#dawgJobs.answer(this.#openHere(connection, params.sessionId), params)) return {};
        // Phase 6, milestone 9: a yes to a dawg's proposal is checked first, and makes it.
        this.#answerProposal(this.#openHere(connection, params.sessionId), params);
        return this.#respond(connection, params, { kind: "permission", response: params.response });
      },
      "question.respond": (params) =>
        this.#respond(connection, params, { kind: "question", response: params.response }),
      "plan.respond": (params) =>
        this.#respond(connection, params, { kind: "plan", response: params.response }),
      "elicitation.respond": (params) => this.#respondElicitation(connection, params),
      // Round 9: the mock's sessions have no preview tools, so no preview request waits.
      "preview.respond": (params) => {
        this.#openHere(connection, params.sessionId);
        throw new RpcError(
          ErrorCodes.RequestNotFound,
          `No preview request ${params.requestId} waits in this session.`,
        );
      },
    };
  }

  #get(sessionId: string): MockSession {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new RpcError(ErrorCodes.SessionNotFound, `No session has the id ${sessionId}`);
    }
    return session;
  }

  /** The session, which must be open on this connection. */
  #openHere(connection: Connection, sessionId: string): MockSession {
    const session = this.#get(sessionId);
    if (!connection.open.has(sessionId)) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `Session ${sessionId} is not open on this connection; resume it first`,
      );
    }
    return session;
  }

  /** Opens a session on a connection: from now on the connection gets its events. */
  #open(connection: Connection, session: MockSession): MockSession {
    connection.open.add(session.id);
    session.subscribers.add(connection.subscriber);
    return session;
  }

  #list(params: ParsedParams<"session.list">) {
    const projectDir = params.projectDir?.replace(/\/+$/, "");
    const query = params.query?.trim().toLowerCase() ?? "";
    let offset = 0;
    if (params.cursor !== undefined) {
      if (!/^\d+$/.test(params.cursor)) {
        throw new RpcError(ErrorCodes.InvalidParams, "The cursor is not one this engine gave out");
      }
      offset = Number(params.cursor);
    }
    const all = [...this.#sessions.values()]
      .map((s) => s.summary())
      // Phase 6: a dawg's chats are under their dawg only.
      .filter((s) => s.dawg === undefined && s.group === undefined)
      .filter((s) => projectDir === undefined || s.projectDir === projectDir)
      .filter((s) => params.includeArchived === true || !s.archived)
      .filter((s) => query === "" || (s.title?.toLowerCase().includes(query) ?? false))
      .sort(
        (a, b) =>
          b.lastActivityAt - a.lastActivityAt ||
          b.createdAt - a.createdAt ||
          a.id.localeCompare(b.id),
      );
    const limit = params.limit ?? all.length;
    const sessions = all.slice(offset, offset + limit);
    const end = offset + sessions.length;
    return { sessions, nextCursor: end < all.length ? String(end) : null };
  }

  /** Round 9: auto mode is refused in the mock's project without a sandbox (auto-mode.ts). */
  #assertAutoMode(projectDir: string): void {
    const refusal = autoModeRefusal(projectDir, this.#homeDir);
    if (refusal !== null) throw new RpcError(ErrorCodes.InvalidState, refusal);
  }

  #create(connection: Connection, params: ParsedParams<"session.create">): SessionSnapshot {
    if (params.mode === "auto") this.#assertAutoMode(params.projectDir ?? params.cwd);
    const model = params.model ?? MOCK_DEFAULT_MODEL_ID;
    const info = findMockModel(model)?.info;
    if (info === undefined) throw new RpcError(ErrorCodes.InvalidParams, `Unknown model ${model}`);
    const effort = params.effort ?? null;
    if (effort !== null && !info.effortLevels.includes(effort)) {
      throw new RpcError(
        ErrorCodes.InvalidParams,
        `${model} accepts the effort levels ${info.effortLevels.join(", ")}, not ${effort}`,
      );
    }
    const session = this.#newSession({
      title: params.title ?? null,
      cwd: params.cwd,
      projectDir: params.projectDir ?? params.cwd,
      mode: params.mode ?? "default",
      model,
      effort,
      archived: false,
      additionalDirectories: params.additionalDirectories ?? [],
      // Round 5: the agent it runs as, by name.
      ...(params.agent === undefined ? {} : { agent: params.agent }),
    });
    // The session's own MCP servers come from the person: no approval (mcp.ts).
    this.#mcp.setSessionServers(session.id, params.mcpServers, params.strictMcpConfig);
    return this.#open(connection, session).snapshot();
  }

  #newSession(settings: SessionSettings, forkedFrom?: MockSession["forkedFrom"]): MockSession {
    const now = this.#clock.now();
    const session = new MockSession(
      { id: newSessionId(now), settings, createdAt: now, forkedFrom: forkedFrom ?? null },
      this.#hooks(),
    );
    this.#sessions.set(session.id, session);
    return session;
  }

  #fork(connection: Connection, params: ParsedParams<"session.fork">): SessionSnapshot {
    const parent = this.#get(params.sessionId);
    const point: ForkPoint = params.point ?? { position: "end" };
    const cut = forkCut(parent, point);
    const title =
      params.title ?? (parent.settings.title === null ? null : `${parent.settings.title} (fork)`);
    const dawg = parent.settings.dawg;
    const child = this.#newSession(
      {
        ...parent.settings,
        title,
        cwd: params.cwd ?? parent.settings.cwd,
        archived: false,
        // Phase 6: a copy of a chat is another chat of its dawg.
        ...(dawg === undefined ? {} : { dawg: { ...dawg, main: false } }),
      },
      { sessionId: parent.id, point },
    );
    for (const event of parent.log.slice(0, cut)) {
      // Background commands stay with the parent, as in the real engine.
      if (event.event === "background.updated") continue;
      for (const id of idsIn(event.payload)) child.ids.reserve(id);
      child.load(event, event.payload.time, { applySettings: false });
    }
    child.lastActivityAt = child.createdAt;
    this.#dawgChats.adopt(child);
    return this.#open(connection, child).snapshot();
  }

  #prompt(session: MockSession, prompt: Prompt): { turnId: string } {
    if (session.busy) {
      throw new RpcError(
        ErrorCodes.SessionBusy,
        "A turn is running; wait for it to end or interrupt it",
      );
    }
    // Phase 6, milestone 7: a group chat's rounds, scripted (dawg-groups.ts).
    if (this.#groups.owns(session)) return this.#groups.prompt(session, promptText(prompt));
    if (session.state.turns === 0 && session.settings.title === null)
      session.pendingTitle = titleFrom(prompt);
    const scenario = session.scenario;
    const name = scenario?.scenario.turns[session.nextTurn];
    const events = name === undefined ? undefined : scenario?.recordings[name];
    if (events?.some((event) => event.event === "turn.started")) {
      session.nextTurn += 1;
      this.#playRecording(session, events, {
        ctx: { scope: session.ids.child(), prompt },
        syncUntilTurn: true,
      });
      return { turnId: session.state.turn?.turnId ?? "" };
    }
    // The project's UserPromptSubmit hook runs before the prompt becomes a turn, as in the real
    // engine: its line comes first, outside the turn.
    const ran = this.#trust.promptHookRan(session.settings.projectDir, 24);
    if (ran !== null) session.emit("hook.ran", ran);
    const text = promptText(prompt);
    const proposing = asksForProposal(session, text);
    if (proposing !== null) {
      // Phase 6, milestone 9: a dawg suggests a dawg, or a change to itself (dawg-proposals.ts).
      const dawgs = { ...this.#dawgs.proposals(), homeDir: this.#homeDir };
      const { turnId, steps } = proposalTurn(session, this.#pace.speed, text, proposing, dawgs);
      this.#play(session, steps);
      return { turnId };
    }
    if (this.#dawgJobs.asks(session, text)) {
      // Phase 6, milestone 15: a dawg asked for something on a schedule asks to make a job.
      const { turnId, steps } = this.#dawgJobs.turn(session, text);
      this.#play(session, steps);
      return { turnId };
    }
    if (session.settings.dawg !== undefined && toRemember(text) !== null) {
      // Phase 6, milestone 5: a dawg told to remember something writes it down (dawg-memory.ts).
      const { turnId, steps } = rememberTurn(session, this.#pace.speed, text, this.#dawgs.memory);
      this.#play(session, steps);
      return { turnId };
    }
    if (asksForWorkflow(text)) {
      // Round 7: a scripted Workflow call; the run goes on in the background (workflows.ts).
      const { turnId, steps } = this.#workflows.turn(session, text);
      this.#play(session, steps);
      return { turnId };
    }
    if (asksForAgent(text)) {
      // A scripted Agent call (subagents.ts).
      const { turnId, steps } = this.#agents.turn(session, text);
      this.#play(session, steps);
      return { turnId };
    }
    if (asksForElicitation(text)) {
      // A scripted MCP server's request for input (elicitation.ts).
      const { turnId, steps } = elicitationTurn(session, this.#pace.speed, text);
      this.#play(session, steps);
      return { turnId };
    }
    if (asksForMonitor(text)) {
      // Round 6: a scripted Monitor call; its lines start a turn of their own (schedules.ts).
      const { turnId, steps } = this.#schedules.monitorTurn(session, text);
      this.#play(session, steps);
      return { turnId };
    }
    if (asksForDurable(text)) {
      // Round 8: a scripted CronCreate call with `durable: true` (schedules.ts).
      const { turnId, steps } = this.#schedules.durableTurn(session, text);
      this.#play(session, steps);
      return { turnId };
    }
    if (asksForNotebook(text)) {
      // Round 6: a scripted NotebookEdit and an Edit with the language server's problems (notebook.ts).
      const { turnId, steps } = notebookTurn(session, this.#pace.speed, text);
      this.#play(session, steps);
      return { turnId };
    }
    if (asksForAutoMode(session)) {
      // Round 7: in auto mode, one call its safety check allows and one it sends to the person.
      const { turnId, steps } = autoModeTurn(session, this.#pace.speed, text);
      this.#play(session, steps);
      return { turnId };
    }
    const { turnId, steps } = genericTurn(session, this.#pace, prompt);
    this.#play(session, steps);
    return { turnId };
  }

  /**
   * A background agent ended while its session was idle: the engine starts a turn by itself so
   * the model can act on the result, as the real engine does. Not while a turn runs.
   */
  #agentTurn(session: MockSession, prompt: string): void {
    if (session.busy || !this.#sessions.has(session.id)) return;
    session.emit("session.status", { ...WORKING, message: "Working" });
    const turnId = session.ids.fresh("turn");
    session.emit("turn.started", {
      turnId,
      prompt: { content: [{ type: "text", text: prompt }], mentions: [] },
      command: null,
    });
    this.#play(
      session,
      this.#agents.reply(
        session,
        turnId,
        "The background agent found it: settings come from the environment, then `config.toml`.",
      ),
    );
  }

  #interrupt(session: MockSession): boolean {
    const compaction = session.state.compaction;
    if (compaction !== null) {
      session.player?.stop();
      session.player = null;
      session.emit("compaction.finished", {
        compactionId: compaction.compactionId,
        outcome: "interrupted",
        summary: null,
        contextBefore: compaction.contextUsed,
        contextAfter: null,
        error: null,
      });
      session.emit("session.status", IDLE);
      return true;
    }
    if (session.state.turn === null) return false;
    session.player?.stop();
    session.player = null;
    // Milestone 8: a group chat's member at work stops with its rounds.
    if (this.#groups.owns(session)) this.#groups.interrupted(session);
    const wasQueued = session.queue !== null;
    session.queue = null;
    interruptTurn(session, this.#clock.now());
    this.#agents.interrupted(session);
    if (wasQueued) this.#reportQueue();
    return true;
  }

  /**
   * Deletes a session for good. A running turn or compaction is interrupted first; then every
   * connection that has the session open gets `session.deleted`, its last event, and the session
   * is gone: later calls on it fail with SessionNotFound. Forks keep their own copy of the events.
   */
  #delete(session: MockSession): void {
    this.#schedules.forget(session.id);
    this.#workflows.forget(session.id);
    this.#pullRequests.forget(session.id);
    this.#interrupt(session);
    session.player?.stop();
    session.player = null;
    session.queue = null;
    session.emit("session.deleted", {});
    session.subscribers.clear();
    for (const connection of this.#connections) connection.open.delete(session.id);
    this.#sessions.delete(session.id);
    this.#startQueuedBehind(session.id);
  }

  #setModel(session: MockSession, model: string) {
    if (session.state.turn !== null || session.state.compaction !== null) {
      throw new RpcError(ErrorCodes.SessionBusy, "The model cannot change while a turn runs");
    }
    const info = findMockModel(model)?.info;
    if (info === undefined) throw new RpcError(ErrorCodes.InvalidParams, `Unknown model ${model}`);
    const changed = ["model"];
    const changes: Partial<SessionSettings> = { model };
    const effort = session.settings.effort;
    if (effort !== null && !info.effortLevels.includes(effort)) {
      changes.effort = null;
      changed.push("effort");
    }
    session.updateSettings(changes, changed);
    return { model, modelInfo: info, effort: session.settings.effort };
  }

  #setEffort(session: MockSession, effort: string | null) {
    const levels = session.modelInfo?.effortLevels;
    if (effort !== null && levels !== undefined && !levels.includes(effort)) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        levels.length === 0
          ? "This model has no effort levels."
          : `Effort must be one of: ${levels.join(", ")}.`,
      );
    }
    if (effort !== session.settings.effort) session.updateSettings({ effort }, ["effort"]);
    return { effort: session.settings.effort };
  }

  #command(connection: Connection, params: ParsedParams<"session.command">) {
    const session = this.#openHere(connection, params.sessionId);
    const none = { output: null, turnId: null, openedSession: null };
    switch (params.name) {
      case "help":
        return { ...none, output: helpText(params.args) };
      case "rewind":
        return { ...none, output: rewindText(session.log) };
      case "memory":
        return { ...none, output: memoryText(session.settings.projectDir) };
      case "agents":
        return { ...none, output: this.#agentFiles.text(session.settings.projectDir) };
      case "plugin":
        return { ...none, output: this.#plugins.text(session.settings.projectDir) };
      case "context":
        return { ...none, output: contextText(session) };
      // Round 6: loops and the list of what runs (schedules.ts).
      case "loop": {
        const { output, turnId } = this.#schedules.loop(session, params.args);
        return { ...none, output, turnId };
      }
      case "tasks":
        return { ...none, output: this.#schedules.tasks(session, params.args) };
      case "compact":
        this.#requireIdle(session, "Compacting");
        this.#compact(session, params.args.trim() === "" ? null : params.args.trim());
        return none;
      case "clear": {
        this.#requireIdle(session, "Clearing");
        const name = params.args.trim();
        if (name !== "") session.updateSettings({ title: name }, ["title"]);
        const next = this.#newSession({ ...session.settings, title: null, archived: false });
        this.#dawgChats.adopt(next);
        this.#dawgChats.succeed(session, next);
        return {
          output: "Started a new conversation. The previous one stays in the list.",
          turnId: null,
          openedSession: this.#open(connection, next).snapshot(),
        };
      }
      default:
        throw new RpcError(
          ErrorCodes.InvalidParams,
          `There is no command /${params.name}. Type /help for the list.`,
        );
    }
  }

  /** `session.rewind`: files reported, the conversation forked, or a summary from the prompt. */
  #rewind(connection: Connection, params: ParsedParams<"session.rewind">) {
    const session = this.#openHere(connection, params.sessionId);
    this.#requireIdle(session, "Rewinding");
    const checkpoint = mockCheckpoint(session.log, params.checkpointId);
    const done = { outcome: "done" as const, conflicts: [], files: null, session: null };
    if (params.action === "summarize") {
      this.#compact(session, params.instructions?.trim() || null);
      return { ...done, prompt: checkpoint.prompt };
    }
    const files =
      params.action === "files" || params.action === "both" ? mockRestore(checkpoint) : null;
    if (params.action === "files") return { ...done, files, prompt: null };
    const title = session.settings.title === null ? null : `${session.settings.title} (rewound)`;
    const fork = this.#fork(connection, {
      sessionId: session.id,
      point: { position: "beforeTurn", turnId: checkpoint.turnId },
      ...(title === null ? {} : { title }),
    });
    // Phase 6: the main chat goes on in what its rewind opened.
    this.#dawgChats.succeed(session, this.#get(fork.session.id));
    const opened = this.#get(fork.session.id).snapshot();
    return { ...done, files, session: opened, prompt: checkpoint.prompt };
  }

  #requireIdle(session: MockSession, what: string): void {
    if (session.busy)
      throw new RpcError(ErrorCodes.SessionBusy, `${what} has to wait until the turn ends`);
  }

  /** `/compact`: working, `compaction.started` at once; the result a moment later. */
  #compact(session: MockSession, focus: string | null): void {
    const usage = session.state.usage;
    const before = usage?.contextUsed ?? 0;
    const window = session.modelInfo?.contextWindow ?? usage?.contextWindow ?? 0;
    const compactionId = session.ids.fresh("compaction");
    session.emit("session.status", { ...WORKING, message: "Compacting the conversation" });
    session.emit("compaction.started", {
      compactionId,
      trigger: "manual",
      turnId: null,
      contextUsed: before,
      contextWindow: window,
      focus,
    });
    this.#play(session, [
      {
        delay: scaledDelay(COMPACTION_MS, this.#speed),
        run: () => {
          const after = contextAfterCompaction(before);
          session.emit("compaction.finished", {
            compactionId,
            outcome: "completed",
            summary: compactionSummary(session),
            contextBefore: before,
            contextAfter: after,
            error: null,
          });
          const totals = session.state.usage?.totals;
          const summaryTokens = 1_180;
          session.emit("usage.updated", {
            usage: {
              contextWindow: window,
              contextUsed: after,
              last: session.state.usage?.last ?? {
                promptTokens: null,
                completionTokens: null,
                cachedTokens: null,
                promptTokensPerSecond: null,
                completionTokensPerSecond: null,
              },
              totals: {
                requests: (totals?.requests ?? 0) + 1,
                promptTokens: (totals?.promptTokens ?? 0) + before,
                completionTokens: (totals?.completionTokens ?? 0) + summaryTokens,
                cachedTokens: (totals?.cachedTokens ?? 0) + before,
                malformedToolCalls: totals?.malformedToolCalls ?? 0,
              },
              compactAt: compactAtFor(window),
              breakdown: breakdownAfter(session, after),
            },
          });
          session.emit("session.status", IDLE);
        },
      },
    ]);
  }

  /** An answer to a server's request for input, checked against its form as the engine does. */
  #respondElicitation(
    connection: Connection,
    params: {
      sessionId: string;
      requestId: string;
      action: ElicitationResponse["action"];
      content?: ElicitationContent | undefined;
    },
  ): Record<string, never> {
    const session = this.#openHere(connection, params.sessionId);
    const request = session.state.pending.get(params.requestId);
    const form =
      request?.kind === "elicitation" && request.mode === "form" && params.action === "accept";
    if (form) {
      const issues = elicitationIssues(request.fields, params.content ?? {});
      if (issues.length > 0) {
        throw new RpcError(
          ErrorCodes.InvalidParams,
          `The answer does not fit the form. ${issues.map((i) => `${i.field ?? "form"}: ${i.message}`).join(" ")}`,
        );
      }
    }
    return this.#respond(connection, params, {
      kind: "elicitation",
      response: { action: params.action, content: form ? (params.content ?? {}) : null },
    });
  }

  /** Milestone 9: what a yes to a proposal makes, once it is checked (dawg-proposals.ts). */
  #answerProposal(
    session: MockSession,
    params: { requestId: string; response: PermissionResponse },
  ): void {
    const pending = session.state.pending.get(params.requestId);
    if (pending?.kind !== "permission") return;
    const checked = checkedMockAnswer(pending.request, params.response, this.#dawgs.proposals());
    if (checked?.kind === "create") {
      const { grants, picture, ...fields } = checked.fields;
      const drawing = DawgPictureInputSchema.safeParse(picture);
      const { dawg } = this.#dawgs.create({
        ...fields,
        ...(drawing.success ? { picture: drawing.data } : {}),
      });
      // Only the boxes ticked, as `dawg.grant` gives each; one it refuses is not given.
      for (const asked of grants) {
        const grant =
          asked.kind === "folder"
            ? { kind: "folder" as const, path: asked.path, write: asked.write }
            : asked.kind === "host"
              ? { kind: "host" as const, host: asked.host }
              : { kind: "mcp" as const, server: asked.server };
        try {
          this.#dawgGrants.grant({ dawgId: dawg.id, grant });
        } catch {
          // As the engine says in its result: not given.
        }
      }
    } else if (checked?.kind === "edit") {
      const dawgId = session.settings.dawg?.id ?? "";
      const { instructions, ...lines } = checked.fields;
      if (Object.keys(lines).length > 0) this.#dawgs.update({ dawgId, ...lines });
      if (instructions !== undefined) this.#dawgs.setInstructions(dawgId, instructions);
    }
  }

  #respond(
    connection: Connection,
    params: { sessionId: string; requestId: string },
    decision: Decision,
  ): Record<string, never> {
    const session = this.#openHere(connection, params.sessionId);
    const request = session.state.pending.get(params.requestId);
    if (request === undefined || request.kind !== decision.kind) {
      throw new RpcError(
        ErrorCodes.RequestNotFound,
        `No ${decision.kind} request ${params.requestId} is waiting for an answer`,
      );
    }
    emitAnswer(session, request.turnId, params.requestId, decision);
    if (session.player?.active) {
      // The recording that raised it is still playing and resolves it itself; let it go on.
      session.answeredEarly.add(params.requestId);
      return {};
    }
    this.#continueAfter(session, request, decision);
    return {};
  }

  /** The recorded branch for this answer, or a generated end of the turn when there is none. */
  #continueAfter(session: MockSession, request: PendingRequest, decision: Decision): void {
    const requestId = requestIdOf(request);
    const origin = session.origins.get(requestId);
    const scenario = session.scenario;
    const table = origin === undefined ? undefined : scenario?.scenario.branches[origin.recordedId];
    const name = pickBranch(table, decision);
    const events = name === null ? undefined : scenario?.recordings[name];
    if (origin === undefined || events === undefined || events.length === 0) {
      this.#play(session, genericContinuation(session, this.#pace, request, decision));
      return;
    }
    const mode =
      decision.kind === "plan" ? modeAfterPlan(session, request, decision.response) : null;
    const allowed = decision.kind === "permission" && decision.response.behavior === "allow";
    const result = decisionResult(request, decision, mode ?? session.settings.mode);
    this.#playRecording(session, events, {
      ctx: {
        scope: origin.scope.child(),
        decision: {
          toolCallId: toolCallOf(request),
          content: allowed ? null : result.content,
          ...(mode === null ? {} : { mode }),
        },
      },
      skipFirst: events[0]?.event === "request.resolved",
    });
  }
}

/** `request.resolved` with the answer actually given. */
function emitAnswer(
  session: MockSession,
  turnId: string,
  requestId: string,
  decision: Decision,
): void {
  const base = { turnId, requestId, outcome: "answered" as const };
  switch (decision.kind) {
    case "permission":
      session.emit("request.resolved", {
        ...base,
        kind: "permission",
        response: decision.response,
      });
      return;
    case "question":
      session.emit("request.resolved", { ...base, kind: "question", response: decision.response });
      return;
    case "plan":
      session.emit("request.resolved", { ...base, kind: "plan", response: decision.response });
      return;
    case "elicitation":
      session.emit("request.resolved", {
        ...base,
        kind: "elicitation",
        response: decision.response,
      });
      return;
  }
}

/** The id of the request an event raises, or null. */
function raisedRequestId(event: EngineEvent): string | null {
  switch (event.event) {
    case "permission.requested":
      return event.payload.request.requestId;
    case "question.asked":
    case "plan.proposed":
    case "elicitation.requested":
      return event.payload.requestId;
    default:
      return null;
  }
}

/**
 * Where a fork stops copying, as an index into the parent's log. Turns are copied whole: a cut
 * falls before the status that started a turn, never inside one.
 */
function forkCut(parent: MockSession, point: ForkPoint): number {
  const log = parent.log;
  const starts = new Map<string, number>();
  log.forEach((event, i) => {
    if (event.event === "turn.started") {
      let start = i;
      while (start > 0 && isWorkingStatus(log[start - 1])) start -= 1;
      starts.set(event.payload.turnId, start);
    }
  });
  const active = parent.state.turn?.turnId ?? null;
  if (point.position === "end") {
    return active === null ? log.length : (starts.get(active) ?? log.length);
  }
  const start = starts.get(point.turnId);
  if (start === undefined) {
    throw new RpcError(ErrorCodes.InvalidState, `The session has no turn ${point.turnId}`);
  }
  if (point.position === "beforeTurn") return start;
  if (point.turnId === active) {
    throw new RpcError(ErrorCodes.InvalidState, `Turn ${point.turnId} is still running`);
  }
  // Everything up to the next turn, so notes between turns (a title, a compaction) come along.
  const later = [...starts.values()].filter((s) => s > start);
  return later.length > 0 ? Math.min(...later) : log.length;
}

/** A background command of the session, or InvalidParams naming the unknown id. */
function backgroundTask(session: MockSession, taskId: string) {
  const task = session.state.background.get(taskId);
  if (task === undefined) {
    throw new RpcError(
      ErrorCodes.InvalidParams,
      `There is no background task ${taskId} in this session.`,
    );
  }
  return task;
}

function isWorkingStatus(event: EngineEvent | undefined): boolean {
  return event?.event === "session.status" && event.payload.status === "working";
}

/** mulberry32, for generated pacing that is the same on every run. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
