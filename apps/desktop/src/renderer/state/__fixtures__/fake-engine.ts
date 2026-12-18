/**
 * A scripted engine for the store and connection tests: the real protocol server
 * (`createServer`) over a message port, with sessions whose events the test emits by hand. It
 * keeps each session's log, status, running turn, pending requests and background commands, so
 * `session.resume`, `session.replay`, the answers and `background.*` behave like the engine's.
 * A background command's output is what the test gives `backgroundOutput`.
 */
import {
  type DawgGroup,
  createMessagePortTransport,
  createServer,
  type DawgJob,
  type DawgRunInfo,
  type EngineEvent,
  ErrorCodes,
  type EventName,
  type EventPayloadInput,
  type Handlers,
  type MarketplaceInfo,
  type MessagePortLike,
  type OutputStyleInfo,
  type PendingRequest,
  type PluginInfo,
  type PullRequestStatus,
  type RosterEvent,
  RpcError,
  type Server,
  type SessionSnapshot,
  type SessionSummary,
  type WorkflowRun,
} from "@dawg/protocol";
import { type MockTeamName, mockTeamGrants } from "../../../mock-engine/dawg-team.ts";
import { MockDawgGrants } from "../../../mock-engine/dawg-grants.ts";
import { MockDawgWorkspace } from "../../../mock-engine/dawg-workspace.ts";
import { MOCK_STARTING_ROLES, MockDawgs } from "../../../mock-engine/dawgs.ts";
import { HOME, makeEvent, makeSnapshot, makeSummary, T0 } from "./streams.ts";

type Fields<E extends EventName> = Omit<EventPayloadInput<E>, "sessionId" | "seq" | "time">;

export interface EngineSession {
  summary: SessionSummary;
  log: EngineEvent[];
  snapshot: Omit<SessionSnapshot, "session">;
  activeTurnId: string | null;
  pending: PendingRequest[];
}

export interface FakeEngineCall {
  method: string;
  params: Record<string, unknown>;
}

interface Connection {
  server: Server;
  open: Set<string>;
}

function requestIdOf(request: PendingRequest): string {
  return request.kind === "permission" ? request.request.requestId : request.requestId;
}

/** A remote server with no sign-in, for `mcp.signOut` and `mcp.cancelSignIn`. */
function signedOut(name: string) {
  return {
    name,
    scope: "user" as const,
    source: { path: "/Users/me/.dawg/mcp.json", origin: "dawg" as const, scope: "user" as const },
    transport: "http" as const,
    target: "https://mcp.example.com/mcp",
    state: "needs-sign-in" as const,
    reason: "The server wants you to sign in first.",
    tools: [],
    prompts: 0,
    resources: 0,
    enabled: true,
    notes: [],
    signIn: { status: "signed-out" as const, problem: null },
  };
}

export interface FakeEngineOptions {
  /** Versions `initialize` accepts. Default: the protocol's. */
  supportedVersions?: number[];
}

/** Settings → Plugins' fixtures (round 5). */
/** Round 6: a session nobody has looked up a pull request for yet. */
const NO_PULL_REQUEST: PullRequestStatus = {
  branch: null,
  repo: null,
  pullRequest: null,
  problem: null,
  checkedAt: null,
  checking: false,
};

const FAKE_PLUGIN: PluginInfo = {
  id: "formatter@acme",
  name: "formatter",
  marketplace: "acme",
  version: "1.0.0",
  description: "Formats code after each edit",
  installedBy: "dawg",
  scope: "user",
  installPath: "/Users/me/.dawg/plugins/cache/acme/formatter/1.0.0",
  source: "acme (github: acme/plugins)",
  enabled: true,
  enabledIn: "/Users/me/.dawg/settings.json",
  consent: "approved",
  codeHash: "sha256:abc",
  status: "loaded",
  notes: [],
  components: [
    {
      kind: "command",
      name: "/formatter:fmt",
      detail: "Format files",
      status: "loaded",
      notes: [],
      code: false,
    },
  ],
  installedAt: null,
  lastUpdated: null,
};

const FAKE_MARKETPLACE: MarketplaceInfo = {
  name: "acme",
  source: "github: acme/plugins",
  addedBy: "dawg",
  installLocation: "/Users/me/.dawg/plugins/marketplaces/acme",
  lastUpdated: null,
  pluginCount: 1,
  problems: [],
};

/** Round 9: the preview channel the fake engine names for a window that has a preview. */
export const FAKE_PREVIEW_CHANNEL = "fake-preview-channel";

export class FakeEngine {
  readonly sessions = new Map<string, EngineSession>();
  readonly calls: FakeEngineCall[] = [];
  /** Per-method overrides, called instead of the default handler. */
  readonly overrides: Partial<Handlers> = {};
  /** Background command output, by `sessionId:taskId`. Append to it to simulate more output. */
  readonly output = new Map<string, string>();
  private readonly connections = new Set<Connection>();
  private readonly options: FakeEngineOptions;
  private time = T0;
  private counter = 0;
  /** Phase 6: the mock engine's dawgs, none until a test asks for a team (`startWithTeam`). */
  dawgs = new MockDawgs(() => this.time);
  /** Phase 6: what each dawg may touch beside its own folder, as the mock engine keeps it. */
  dawgGrants = new MockDawgGrants();
  /** Phase 6, milestone 14: the messages "Send to a dawg…" left, by dawg, oldest first. */
  readonly sentToDawgs = new Map<string, DawgRunInfo[]>();
  /** Phase 6, milestone 8: group chats, each a fake session of its own (`addGroup`). */
  readonly groups = new Map<string, DawgGroup>();
  /** Phase 6, milestone 17: their homes and copies, as the mock engine keeps them. */
  dawgWorkspace = this.#workspace();
  /** Round 8: the files `workflow.save` wrote, by path. */
  readonly savedWorkflows = new Set<string>();

  constructor(options: FakeEngineOptions = {}) {
    this.options = options;
  }

  addSession(
    id: string,
    summary: Partial<SessionSummary> = {},
    snapshot: Partial<Omit<SessionSnapshot, "session">> = {},
  ): EngineSession {
    const { session: _session, ...rest } = makeSnapshot(makeSummary(id, summary), snapshot);
    const session: EngineSession = {
      summary: makeSummary(id, { ...summary, id, lastSeq: 0 }),
      log: [],
      snapshot: rest,
      activeTurnId: null,
      pending: [],
    };
    this.sessions.set(id, session);
    return session;
  }

  /** Phase 6, milestone 8: a group chat of these dawgs, its conversation a fake session. */
  addGroup(fields: Partial<DawgGroup> & { members: string[] }): DawgGroup {
    const id = fields.id ?? `g-${String(this.groups.size + 1).padStart(8, "0")}`;
    const sessionId = fields.sessionId ?? `group-${id}`;
    const group: DawgGroup = {
      id,
      name: "Release 0.9",
      lead: fields.members[0] ?? null,
      answers: "lead",
      limits: { rounds: 3, turns: 8 },
      sessionId,
      state: "resting",
      stateDetail: null,
      pause: null,
      readOnly: fields.members.length < 2,
      createdAt: this.time,
      updatedAt: this.time,
      ...fields,
    };
    this.groups.set(id, group);
    if (!this.sessions.has(sessionId)) {
      this.addSession(sessionId, {
        title: group.name,
        group: { id, pause: group.pause },
      });
    }
    return group;
  }

  /** Phase 6: starts over with one of the mock engine's teams of dawgs. */
  startWithTeam(team: MockTeamName): void {
    this.dawgs = new MockDawgs(() => this.time, team);
    this.sentToDawgs.clear();
    this.dawgGrants = new MockDawgGrants();
    this.dawgGrants.seed(mockTeamGrants(HOME));
    this.dawgWorkspace = this.#workspace();
    this.dawgWorkspace.seedTeam();
  }

  #workspace(): MockDawgWorkspace {
    return new MockDawgWorkspace({
      now: () => this.time,
      homeDir: HOME,
      dawg: (dawgId) => this.dawgs.get(dawgId).dawg,
      grants: (dawgId) => this.dawgGrants.of(dawgId),
      grantToRead: (dawgId, folder) =>
        this.dawgGrants.grant({ dawgId, grant: { kind: "folder", path: folder } }),
    });
  }

  /**
   * Phase 6, milestone 14: "Send to a dawg…" leaves a message, queued in the dawg's inbox, and the
   * roster hears of it, as the engine does. It stays queued here.
   */
  #send(dawgId: string, message: string): { run: DawgRunInfo } {
    this.dawgs.get(dawgId);
    const text = message.trim();
    if (text === "") {
      throw new RpcError(ErrorCodes.InvalidParams, "Say what the dawg should do: the message is empty.");
    }
    const run: DawgRunInfo = {
      runId: `r-${String(this.sentToDawgs.get(dawgId)?.length ?? 0).padStart(12, "0")}`,
      dawgId,
      sessionId: null,
      run: { cause: "send", from: null },
      asked: text.slice(0, 300),
      status: "queued",
      sentAt: this.time,
      startedAt: null,
      endedAt: null,
      report: null,
    };
    this.sentToDawgs.set(dawgId, [...(this.sentToDawgs.get(dawgId) ?? []), run]);
    this.dawgs.tellRun(dawgId, run);
    return { run };
  }

  session(id: string): EngineSession {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No fake session ${id}`);
    return session;
  }

  /** Appends an event to the session's log and sends it to every connection that has it open. */
  emit<E extends EventName>(sessionId: string, event: E, fields: Fields<E>): EngineEvent {
    const session = this.session(sessionId);
    this.time += 100;
    const built = makeEvent(event, {
      ...fields,
      sessionId,
      seq: session.summary.lastSeq + 1,
      time: this.time,
    } as EventPayloadInput<E>);
    this.track(session, built);
    for (const connection of this.connections) {
      if (connection.open.has(sessionId)) {
        connection.server.notify(event, built.payload as EventPayloadInput<E>);
      }
    }
    return built;
  }

  /** Emits a whole turn's worth of prepared events, renumbered for the session. */
  emitAll(sessionId: string, events: readonly EngineEvent[]): void {
    for (const event of events) {
      const {
        sessionId: _s,
        seq: _seq,
        time: _time,
        ...fields
      } = event.payload as Record<string, unknown>;
      this.emit(sessionId, event.event, fields as Fields<typeof event.event>);
    }
  }

  private track(session: EngineSession, event: EngineEvent): void {
    session.log.push(event);
    const p = event.payload;
    session.summary = { ...session.summary, lastSeq: p.seq, lastActivityAt: p.time };
    switch (event.event) {
      case "session.status":
        session.summary = { ...session.summary, status: event.payload.status };
        break;
      case "session.updated": {
        const u = event.payload;
        session.summary = {
          ...session.summary,
          title: u.title,
          mode: u.mode,
          model: u.model,
          effort: u.effort,
          archived: u.archived,
        };
        break;
      }
      case "turn.started":
        session.activeTurnId = event.payload.turnId;
        break;
      case "turn.finished":
        session.activeTurnId = null;
        break;
      case "permission.requested":
        session.pending.push({ kind: "permission", ...event.payload });
        break;
      case "question.asked":
        session.pending.push({ kind: "question", ...event.payload });
        break;
      case "plan.proposed":
        session.pending.push({ kind: "plan", ...event.payload });
        break;
      case "elicitation.requested":
        session.pending.push({ kind: "elicitation", ...event.payload });
        break;
      case "request.resolved": {
        const id = event.payload.requestId;
        session.pending = session.pending.filter((request) => requestIdOf(request) !== id);
        break;
      }
      // Round 6: and the latest pull request status.
      case "pullRequest.updated":
        session.snapshot = { ...session.snapshot, pullRequest: event.payload.status };
        break;
      // Round 6: the snapshot keeps the latest list of scheduled prompts.
      case "schedules.updated": {
        const { tasks, active, inactiveReason } = event.payload;
        session.snapshot = { ...session.snapshot, schedules: { tasks, active, inactiveReason } };
        break;
      }
      // Round 8: and the workflow commands it now has.
      case "workflowCommands.updated": {
        const others = session.snapshot.commands.filter((command) => command.workflow !== true);
        session.snapshot = {
          ...session.snapshot,
          commands: [...others, ...event.payload.commands],
        };
        break;
      }
      // Round 7: and the latest state of each workflow run.
      case "workflow.updated": {
        const { run } = event.payload;
        const list = session.snapshot.workflows ?? [];
        const index = list.findIndex((candidate) => candidate.runId === run.runId);
        session.snapshot = {
          ...session.snapshot,
          workflows: index === -1 ? [...list, run] : list.map((old, i) => (i === index ? run : old)),
        };
        break;
      }
      case "background.updated": {
        const { task } = event.payload;
        const list = session.snapshot.background;
        const index = list.findIndex((candidate) => candidate.taskId === task.taskId);
        session.snapshot = {
          ...session.snapshot,
          background:
            index === -1 ? [...list, task] : list.map((old, i) => (i === index ? task : old)),
        };
        break;
      }
      default:
        break;
    }
  }

  /** Appends output to a background command (the engine's log of it). */
  backgroundOutput(sessionId: string, taskId: string, text: string): void {
    const key = `${sessionId}:${taskId}`;
    this.output.set(key, (this.output.get(key) ?? "") + text);
  }

  snapshotOf(id: string): SessionSnapshot {
    const session = this.session(id);
    return {
      ...session.snapshot,
      session: session.summary,
      activeTurnId: session.activeTurnId,
      pending: session.pending,
    };
  }

  /**
   * Deletes a session as the engine does (and as another window's `session.delete` would): a
   * running turn is cancelled and interrupted first, then every connection that has the session
   * open gets `session.deleted`, and the session is gone.
   */
  deleteSession(id: string): void {
    const session = this.session(id);
    const turnId = session.activeTurnId;
    if (turnId !== null) {
      for (const request of session.pending) {
        this.emit(id, "request.resolved", {
          kind: request.kind,
          turnId: request.turnId,
          requestId: requestIdOf(request),
          outcome: "cancelled",
          response: null,
        } as Fields<"request.resolved">);
      }
      this.emit(id, "turn.finished", {
        turnId,
        stopReason: "interrupted",
        finalText: null,
        error: null,
        durationMs: 0,
      });
      this.emit(id, "session.status", { status: "idle", waitingOn: null, message: null });
    }
    this.emit(id, "session.deleted", {});
    this.sessions.delete(id);
    for (const connection of this.connections) connection.open.delete(id);
  }

  /** Serves the protocol on one port, as the engine host does. */
  serve(port: MessagePort): void {
    const transport = createMessagePortTransport(port as unknown as MessagePortLike);
    const open = new Set<string>();
    // Phase 6: where this connection's roster events go, once it watches.
    const roster: { send(event: RosterEvent): void } = { send: () => {} };
    const handlers = this.handlers(open, roster);
    const server = createServer(
      transport,
      handlers,
      this.options.supportedVersions ? { supportedVersions: this.options.supportedVersions } : {},
    );
    const connection: Connection = { server, open };
    this.connections.add(connection);
    roster.send = (event) => server.notify(event.event, event.payload);
    server.onClose(() => {
      this.connections.delete(connection);
      this.dawgs.unwatch(roster);
    });
  }

  /** Closes every connection, as a crashed engine host would. */
  dropConnections(): void {
    for (const connection of [...this.connections]) connection.server.close();
    this.connections.clear();
  }

  /** Forgets every event after `keep` per session, as an engine restarted from scratch would. */
  truncate(sessionId: string, keep: number): void {
    const session = this.session(sessionId);
    const kept = session.log.slice(0, keep);
    session.log = [];
    session.summary = { ...session.summary, lastSeq: 0, status: "idle" };
    session.activeTurnId = null;
    session.pending = [];
    for (const event of kept) this.track(session, event);
  }

  get openConnections(): number {
    return this.connections.size;
  }

  callsOf(method: string): Record<string, unknown>[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.params);
  }

  private newId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }

  private handlers(
    open: Set<string>,
    roster: { send(event: RosterEvent): void },
  ): Partial<Handlers> {
    const record = (method: string, params: unknown) => {
      this.calls.push({ method, params: params as Record<string, unknown> });
    };
    const known = (id: string) => {
      const session = this.sessions.get(id);
      if (!session) throw new RpcError(ErrorCodes.SessionNotFound, `No session ${id}`);
      return session;
    };
    const defaults: Partial<Handlers> = {
      initialize: (params) => ({
        protocolVersion: params.protocolVersion,
        engine: { name: "fake engine", version: "1.0.0" },
        capabilities: {
          methods: [],
          events: [],
          maxMessageLength: null,
          // Round 9: a window with a preview gets the channel its preview requests name.
          ...(params.capabilities.preview === true ? { previewChannel: FAKE_PREVIEW_CHANNEL } : {}),
        },
      }),
      "session.list": (params) => {
        const all = [...this.sessions.values()]
          .map((session) => session.summary)
          .filter((summary) => params.includeArchived || !summary.archived)
          .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
        const start = params.cursor ? Number(params.cursor) : 0;
        const limit = params.limit ?? 100;
        const page = all.slice(start, start + limit);
        const next = start + limit < all.length ? String(start + limit) : null;
        return { sessions: page, nextCursor: next };
      },
      "session.resume": (params) => {
        known(params.sessionId);
        open.add(params.sessionId);
        return this.snapshotOf(params.sessionId);
      },
      "session.create": (params) => {
        const id = this.newId("created");
        this.addSession(id, {
          title: params.title ?? null,
          cwd: params.cwd,
          projectDir: params.projectDir ?? params.cwd,
          createdAt: this.time,
          lastActivityAt: this.time,
          // Round 5: the agent it runs as.
          ...(params.agent === undefined ? {} : { agent: params.agent }),
        });
        open.add(id);
        // An event before the response: clients must not rely on the order.
        this.emit(id, "session.status", { status: "idle", waitingOn: null, message: null });
        return this.snapshotOf(id);
      },
      "session.fork": (params) => {
        const parent = known(params.sessionId);
        const id = this.newId("fork");
        const fork = this.addSession(id, {
          ...parent.summary,
          title: params.title ?? `${parent.summary.title ?? "Session"} (fork)`,
          forkedFrom: { sessionId: params.sessionId, point: { position: "end" } },
        });
        for (const event of parent.log) {
          this.track(fork, {
            ...event,
            payload: { ...event.payload, sessionId: id, seq: fork.summary.lastSeq + 1 },
          } as EngineEvent);
        }
        open.add(id);
        return this.snapshotOf(id);
      },
      // A checkpoint per prompt in the session's log; no files (tests override what they need).
      "session.checkpoints": (params) => ({
        checkpoints: known(params.sessionId).log.flatMap((event) =>
          event.event === "turn.started"
            ? [
                {
                  id: event.payload.turnId,
                  turnId: event.payload.turnId,
                  time: event.payload.time,
                  prompt: event.payload.prompt.content
                    .map((part) => (part.type === "text" ? part.text : ""))
                    .join(""),
                  tracked: true,
                  files: [],
                  restore: [],
                },
              ]
            : [],
        ),
        retention: 100,
      }),
      // The conversation goes on in a fork from before the prompt, as the engine does.
      "session.rewind": (params) => {
        const parent = known(params.sessionId);
        const files =
          params.action === "files" || params.action === "both"
            ? { restored: [], deleted: [], skipped: [] }
            : null;
        if (params.action !== "conversation" && params.action !== "both") {
          return { outcome: "done", conflicts: [], files, session: null, prompt: null };
        }
        const id = this.newId("fork");
        this.addSession(id, {
          ...parent.summary,
          title: `${parent.summary.title ?? "Session"} (rewound)`,
          forkedFrom: {
            sessionId: params.sessionId,
            point: { position: "beforeTurn", turnId: params.checkpointId },
          },
        });
        open.add(id);
        return { outcome: "done", conflicts: [], files, session: this.snapshotOf(id), prompt: "" };
      },
      "session.replay": (params) => {
        const session = known(params.sessionId);
        const after = session.log.filter((event) => event.payload.seq > params.afterSeq);
        const limit = params.limit ?? after.length;
        return {
          events: after.slice(0, limit),
          lastSeq: session.summary.lastSeq,
          hasMore: after.length > limit,
        };
      },
      "session.prompt": (params) => {
        const session = known(params.sessionId);
        if (session.activeTurnId !== null) throw new RpcError(ErrorCodes.SessionBusy, "Busy");
        return { turnId: this.newId("turn") };
      },
      "session.interrupt": (params) => ({
        interrupted: known(params.sessionId).activeTurnId !== null,
      }),
      "session.command": (params) => {
        known(params.sessionId);
        if (params.name === "clear") {
          const id = this.newId("cleared");
          const parent = known(params.sessionId);
          this.addSession(id, {
            cwd: parent.summary.cwd,
            projectDir: parent.summary.projectDir,
            title: null,
          });
          open.add(id);
          return { output: null, turnId: null, openedSession: this.snapshotOf(id) };
        }
        if (params.name === "init")
          return { output: null, turnId: this.newId("turn"), openedSession: null };
        return { output: `Output of /${params.name}`, turnId: null, openedSession: null };
      },
      "session.rename": (params) => {
        this.updateSettings(params.sessionId, { title: params.title }, "title", open);
        return { session: known(params.sessionId).summary };
      },
      "session.archive": (params) => {
        this.updateSettings(
          params.sessionId,
          { archived: params.archived ?? true },
          "archived",
          open,
        );
        return { session: known(params.sessionId).summary };
      },
      "session.delete": (params) => {
        known(params.sessionId);
        this.deleteSession(params.sessionId);
        return {};
      },
      "session.setMode": (params) => {
        this.updateSettings(params.sessionId, { mode: params.mode }, "mode", open);
        return { mode: params.mode };
      },
      "session.setModel": (params) => {
        this.updateSettings(params.sessionId, { model: params.model }, "model", open);
        return { model: params.model, modelInfo: null, effort: null };
      },
      "session.setEffort": (params) => {
        this.updateSettings(params.sessionId, { effort: params.effort }, "effort", open);
        return { effort: params.effort };
      },
      "background.output": (params) => {
        const task = this.backgroundTask(params.sessionId, params.taskId);
        const text = this.output.get(`${params.sessionId}:${params.taskId}`) ?? "";
        // The fake's output is ASCII, so characters and bytes agree.
        const offset = Math.min(params.offset ?? 0, text.length);
        const limit = params.limit ?? 256 * 1024;
        const page = text.slice(offset, offset + limit);
        const nextOffset = offset + page.length;
        return {
          text: page,
          nextOffset,
          totalBytes: text.length,
          done: task.status !== "running" && nextOffset >= text.length,
        };
      },
      "background.stop": (params) => {
        const task = this.backgroundTask(params.sessionId, params.taskId);
        if (task.status !== "running") return { stopped: false };
        this.emit(params.sessionId, "background.updated", {
          task: {
            ...task,
            status: "stopped",
            signal: "SIGTERM",
            stopReason: "requested",
            endedAt: this.time + 100,
          },
        });
        return { stopped: true };
      },
      // Review (round 8): the composer's draft holds the session's own turns.
      "schedules.hold": (params) => {
        known(params.sessionId);
        return { held: params.held };
      },
      // Round 6: cancels a scheduled prompt or loop the snapshot lists.
      "schedules.cancel": (params) => {
        const state = known(params.sessionId).snapshot.schedules;
        if (state === undefined || !state.tasks.some((task) => task.id === params.id)) {
          return { cancelled: false };
        }
        this.emit(params.sessionId, "schedules.updated", {
          ...state,
          tasks: state.tasks.filter((task) => task.id !== params.id),
        });
        return { cancelled: true };
      },
      // Round 7: stops a workflow run the snapshot lists, and its agents still working.
      "workflow.cancel": (params) => {
        const run = (known(params.sessionId).snapshot.workflows ?? []).find(
          (candidate) => candidate.runId === params.runId,
        );
        if (run === undefined) {
          throw new RpcError(ErrorCodes.InvalidParams, `No workflow run ${params.runId}`);
        }
        if (run.status !== "running") return { stopped: false };
        const ended = this.time + 100;
        this.emit(params.sessionId, "workflow.updated", {
          run: {
            ...run,
            status: "stopped",
            endedAt: ended,
            error: "Stopped by you.",
            phases: run.phases.map((phase) => ({
              ...phase,
              agents: phase.agents.map((agent) =>
                agent.state === "running" || agent.state === "queued" || agent.state === "pending"
                  ? { ...agent, state: "stopped" as const, queuePosition: null, endedAt: ended }
                  : agent,
              ),
            })),
          },
        });
        return { stopped: true };
      },
      // Round 8: pauses and resumes a running run the snapshot lists.
      "workflow.pause": (params) => {
        const run = this.workflowRun(params.sessionId, params.runId);
        if (run.status !== "running") {
          return { paused: false, reason: "That workflow has already ended." };
        }
        if (run.paused !== true) {
          this.emit(params.sessionId, "workflow.updated", { run: { ...run, paused: true } });
        }
        return { paused: true, reason: null };
      },
      "workflow.resume": (params) => {
        const run = this.workflowRun(params.sessionId, params.runId);
        if (run.status !== "running") {
          return { resumed: false, reason: "That workflow has already ended." };
        }
        if (run.paused === true) {
          this.emit(params.sessionId, "workflow.updated", { run: { ...run, paused: false } });
        }
        return { resumed: true, reason: null };
      },
      // Round 8: a running agent starts over on its next attempt.
      "workflow.restartAgent": (params) => {
        const run = this.workflowRun(params.sessionId, params.runId);
        const agent = run.phases
          .flatMap((phase) => phase.agents)
          .find((candidate) => candidate.index === params.index);
        if (run.status !== "running" || agent?.state !== "running") {
          return { restarted: false, reason: "Only a running agent can be restarted." };
        }
        const restarted = {
          ...agent,
          attempt: (agent.attempt ?? 1) + 1,
          retryReason: "restarted" as const,
          activity: null,
          startedAt: this.time + 100,
        };
        this.emit(params.sessionId, "workflow.updated", {
          run: {
            ...run,
            phases: run.phases.map((phase) => ({
              ...phase,
              agents: phase.agents.map((a) => (a.index === params.index ? restarted : a)),
            })),
          },
        });
        return { restarted: true, reason: null };
      },
      // Round 8: saves the script; a name already saved needs `overwrite`.
      "workflow.save": (params) => {
        const run = this.workflowRun(params.sessionId, params.runId);
        const name = params.name ?? run.name;
        const dir =
          params.location === "user"
            ? "/Users/you/.dawg/workflows"
            : `${known(params.sessionId).summary.cwd}/.dawg/workflows`;
        const path = `${dir}/${name}.js`;
        if (this.savedWorkflows.has(path) && params.overwrite !== true) {
          return {
            saved: false,
            path,
            name,
            exists: true,
            reason: `A saved workflow called ${name} is already there.`,
          };
        }
        this.savedWorkflows.add(path);
        const commands = [...this.savedWorkflows].map((saved) => ({
          name: saved.slice(saved.lastIndexOf("/") + 1, -".js".length),
          description: "A saved workflow",
          argumentHint: "[args]",
          source: saved.startsWith("/Users/you/.dawg/") ? ("user" as const) : ("project" as const),
          workflow: true as const,
        }));
        this.emit(params.sessionId, "workflowCommands.updated", { commands });
        return { saved: true, path, name, exists: false, reason: null };
      },
      // Round 6: the pull request the snapshot holds; a failing Actions job's log is canned.
      "pullRequest.status": (params) => ({
        status: known(params.sessionId).snapshot.pullRequest ?? NO_PULL_REQUEST,
      }),
      "pullRequest.watch": (params) => ({
        status: known(params.sessionId).snapshot.pullRequest ?? NO_PULL_REQUEST,
      }),
      "pullRequest.failedLog": (params) => {
        const status = known(params.sessionId).snapshot.pullRequest;
        const check = status?.pullRequest?.checks.find((c) => c.id === params.checkId);
        if (status?.pullRequest == null || check === undefined || !check.logAvailable) {
          throw new RpcError(ErrorCodes.InvalidParams, "That check has no log to send.");
        }
        return {
          log: {
            checkName: check.name,
            workflow: check.workflow,
            number: status.pullRequest.number,
            url: check.url,
            text: "== Run tests ==\nFAIL src/split.test.ts\nExpected 0.33, got 0.3",
            lines: 3,
            omittedLines: 0,
          },
        };
      },
      "permission.respond": (params) => this.answer(params.sessionId, params.requestId),
      "question.respond": (params) => this.answer(params.sessionId, params.requestId),
      "plan.respond": (params) => this.answer(params.sessionId, params.requestId),
      "elicitation.respond": (params) => this.answer(params.sessionId, params.requestId),
      // A setup with nothing that needs consent and no hooks; tests override what they need.
      "project.inspect": (params) => ({ projectDir: params.projectDir, items: [], approval: null }),
      "project.trust": (params) => ({ approved: params.approved }),
      // Round 9: a failed language server started again.
      "lsp.restart": () => ({ state: "running", failure: null }),
      "hooks.list": (params) => ({ projectDir: params.projectDir, hooks: [], disabledBy: null }),
      "hooks.setEnabled": (params) => ({ enabled: params.enabled }),
      "project.skills": (params) => ({ projectDir: params.projectDir, skills: [], commands: [] }),
      "project.subagents": (params) => ({
        projectDir: params.projectDir,
        agents: [],
        folders: {
          user: "/Users/me/.dawg/agents",
          project: params.projectDir === null ? null : `${params.projectDir}/.dawg/agents`,
        },
      }),
      "subagent.create": (params) => {
        const path = `${params.scope === "user" ? "/Users/me" : params.projectDir}/.dawg/agents/${params.name}.md`;
        return {
          path,
          agent: {
            name: params.name,
            description: params.description,
            builtIn: false,
            source: { path, origin: "dawg", scope: params.scope },
            tools: params.tools ?? null,
            disallowedTools: [],
            model: null,
            mappedModel: null,
            permissionMode: null,
            readOnly: false,
            maxTurns: null,
            skills: [],
            memory: params.memory ?? null,
            memoryDirectory: null,
            mcpServers: [],
            background: false,
            isolation: null,
            status: "loaded",
            overriddenBy: null,
            notes: [],
          },
        };
      },
      "mcp.list": (params) => ({ projectDir: params.projectDir, servers: [], importable: 0 }),
      "mcp.restart": (params) => ({
        server: {
          name: params.name,
          scope: "user",
          source: { path: "/Users/me/.dawg/mcp.json", origin: "dawg", scope: "user" },
          transport: "stdio",
          target: params.name,
          state: "connected",
          reason: null,
          tools: [],
          prompts: 0,
          resources: 0,
          enabled: true,
          notes: [],
        },
      }),
      "mcp.setEnabled": (params) => ({ enabled: params.enabled }),
      "mcp.importPreview": () => ({ from: "/Users/me/.claude.json", to: "", hash: null, items: [] }),
      "mcp.import": () => ({ imported: 0, path: "/Users/me/.dawg/mcp.json" }),
      "mcp.session": () => ({ resources: [], prompts: [] }),
      "mcp.signIn": () => ({ url: "https://auth.example.com/authorize?state=s" }),
      "mcp.signOut": (params) => ({ server: signedOut(params.name) }),
      "mcp.cancelSignIn": (params) => ({ server: signedOut(params.name) }),
      // Round 4: Claude Code's memory for the project, one file to copy.
      "memory.importPreview": (params) => ({
        projectDir: params.projectDir,
        from: "/Users/me/.claude/projects/-Users-me-tally/memory",
        to: "/Users/me/.dawg/projects/-Users-me-tally/memory",
        hash: "mem-1a2b",
        files: [{ name: "notes.md", bytes: 12, action: "copy", target: "notes.md", reason: null }],
        indexLines: [],
        heading: "## Imported from Claude Code's memory (2026-12-04)",
        importedAt: null,
      }),
      "memory.import": () => ({
        copied: 1,
        renamed: 0,
        indexLines: 0,
        path: "/Users/me/.dawg/projects/-Users-me-tally/memory",
      }),
      // Round 5: the five built-in output styles and one of the person's own.
      "outputStyles.list": (params) => ({
        projectDir: params.projectDir,
        styles: ["default", "Proactive", "Concise", "Explanatory", "Learning"]
          .map((name): OutputStyleInfo => ({
            name,
            description: null,
            builtIn: true,
            source: null,
            label: null,
            keepCodingInstructions: true,
            status: "loaded",
            overriddenBy: null,
            notes: [],
          }))
          .concat({
            name: "Teacher",
            description: "Explains each step",
            builtIn: false,
            source: {
              path: "/Users/me/.claude/output-styles/teacher.md",
              origin: "claude",
              scope: "user",
            },
            label: null,
            keepCodingInstructions: false,
            status: "loaded",
            overriddenBy: null,
            notes: [],
          }),
        selected: { value: null, name: "default", source: null, unknown: false },
        active: params.sessionId === undefined ? null : "default",
        files: {
          local: params.projectDir === null ? null : `${params.projectDir}/.dawg/settings.local.json`,
          user: "/Users/me/.dawg/settings.json",
        },
      }),
      "outputStyles.select": (params) => ({
        name: params.name,
        path:
          params.projectDir === null || params.scope === "user"
            ? "/Users/me/.dawg/settings.json"
            : `${params.projectDir}/.dawg/settings.local.json`,
        selected: { value: params.name, name: params.name, source: null, unknown: false },
      }),
      // Round 8: auto mode's rules, dawg's defaults only; nothing of the person's to review.
      "autoMode.inspect": (params) => {
        const kept = { rules: [], defaults: "kept" as const, splicedAt: null, setBy: [], omitted: 0 };
        return {
          projectDir: params.projectDir,
          lists: { allow: kept, soft_deny: kept, hard_deny: kept, environment: kept },
          defaults: { allow: [], soft_deny: [], hard_deny: [], environment: [] },
          files: [],
          ignored: [],
          classifyAllShell: false,
          disabled: false,
        };
      },
      "autoMode.critique": () => ({ kind: "nothing" as const, notes: [] }),
      // Round 5: one plugin installed and one marketplace; each call answers as it would.
      "plugins.list": (params) => ({
        projectDir: params.projectDir,
        plugins: [FAKE_PLUGIN],
        marketplaces: [FAKE_MARKETPLACE],
        offers: [],
        storeDir: "/Users/me/.dawg/plugins",
      }),
      "plugins.preview": (params) => ({
        previewId: "preview-1",
        id: `${params.source}@direct`,
        name: params.source,
        marketplace: "direct",
        version: "1.0.0",
        description: null,
        source: params.source,
        status: "loaded",
        notes: [],
        components: FAKE_PLUGIN.components,
        codeHash: "sha256:abc",
        installedIn: [],
        defaultEnabled: true,
      }),
      "plugins.install": (params) => ({
        plugin: { ...FAKE_PLUGIN, scope: params.scope ?? "user" },
        settingsPath: "/Users/me/.dawg/settings.json",
      }),
      "plugins.update": () => ({ plugin: FAKE_PLUGIN, from: "1.0.0", to: "1.0.0", changed: false }),
      "plugins.remove": (params) => ({ scope: params.scope ?? "user" }),
      "plugins.setEnabled": (params) => ({
        path: "/Users/me/.dawg/settings.json",
        plugin: { ...FAKE_PLUGIN, enabled: params.enabled },
      }),
      "plugins.approve": () => ({ plugin: FAKE_PLUGIN }),
      "plugins.marketplaceAdd": () => ({ marketplace: FAKE_MARKETPLACE }),
      "plugins.marketplaceUpdate": () => ({ updated: [FAKE_MARKETPLACE] }),
      "plugins.marketplaceRemove": () => ({ removedPlugins: [] }),
      "plugins.marketplaceBrowse": () => ({ marketplace: FAKE_MARKETPLACE, entries: [] }),
      // Round 9: a plugin's values.
      "plugins.config": (params) => ({ config: { id: params.id, name: "acme", groups: [] } }),
      "plugins.configure": (params) => ({ config: { id: params.id, name: "acme", groups: [] } }),
      // A subagent's latest state is its latest `subagent.updated` in the parent's log.
      "subagent.stop": (params) => {
        const updates = known(params.sessionId).log.flatMap((event) =>
          event.event === "subagent.updated" && event.payload.agent.agentId === params.agentId
            ? [event.payload.agent]
            : [],
        );
        const agent = updates.at(-1);
        if (!agent) throw new RpcError(ErrorCodes.InvalidParams, `No agent ${params.agentId}`);
        if (agent.status !== "queued" && agent.status !== "running") return { stopped: false };
        this.emit(params.sessionId, "subagent.updated", {
          agent: { ...agent, status: "stopped", queuePosition: null, endedAt: this.time + 100 },
        });
        return { stopped: true };
      },
      // Round 5: the person's message to an agent whose turn is over: it runs again.
      "subagent.send": (params) => {
        const updates = known(params.sessionId).log.flatMap((event) =>
          event.event === "subagent.updated" && event.payload.agent.agentId === params.agentId
            ? [event.payload.agent]
            : [],
        );
        const latest = updates.at(-1);
        if (!latest) throw new RpcError(ErrorCodes.InvalidParams, `No agent ${params.agentId}`);
        if (latest.status === "queued" || latest.status === "running") {
          throw new RpcError(ErrorCodes.InvalidState, `${params.agentId} is still working.`);
        }
        const agent = {
          ...latest,
          status: "running" as const,
          background: true,
          endedAt: null,
          result: null,
          error: null,
          stoppedByPerson: false,
        };
        this.emit(params.sessionId, "subagent.updated", { agent });
        return { agent };
      },
      // Round 9: the window's answer to a preview tool; nothing waits on it here.
      "preview.respond": (params) => {
        known(params.sessionId);
        return {};
      },
      // Phase 6: dawgs, as the mock engine has them; a chat is a fake session of its dawg.
      "dawg.list": () => this.dawgs.list(),
      "dawg.watch": () => ({
        ...this.dawgs.watch(roster, (event) => roster.send(event)),
        // Milestone 8: and the group chats.
        groups: { groups: [...this.groups.values()], unreadable: [] },
        groupLastSeqs: {},
      }),
      "dawg.get": (params) => ({
        ...this.dawgs.get(params.dawgId),
        grants: this.dawgGrants.of(params.dawgId),
      }),
      "dawg.grant": (params) => {
        this.dawgs.get(params.dawgId);
        return this.dawgGrants.grant(params);
      },
      "dawg.revoke": (params) => {
        this.dawgs.get(params.dawgId);
        return this.dawgGrants.revoke(params);
      },
      "dawg.create": (params) => this.dawgs.create(params),
      "dawg.update": (params) => this.dawgs.update(params),
      "dawg.setInstructions": (params) =>
        this.dawgs.setInstructions(params.dawgId, params.instructions),
      "dawg.delete": (params) => this.dawgs.delete(params.dawgId),
      "dawg.startingRoles": () => ({ roles: [...MOCK_STARTING_ROLES] }),
      "dawg.settings": () => this.dawgs.settings(),
      "dawg.setSettings": (params) => this.dawgs.setSettings(params),
      "dawg.setPicture": (params) => this.dawgs.setPicture(params),
      "dawg.picture": (params) => this.dawgs.picture(params.dawgId),
      // Milestone 9: a dawg as files, as the mock engine keeps them.
      "dawg.export": (params) => this.dawgs.export(params),
      "dawg.importPreview": (params) => this.dawgs.importPreview(params),
      "dawg.chats": (params) => ({
        chats: [...this.sessions.values()]
          .map((session) => session.summary)
          .filter((summary) => summary.dawg?.id === params.dawgId),
      }),
      "dawg.openChat": (params) => {
        this.dawgs.get(params.dawgId);
        const chat = params.chat ?? { kind: "main" };
        const id =
          chat.kind === "saved"
            ? known(chat.sessionId).summary.id
            : chat.kind === "main"
              ? `chat-${params.dawgId}`
              : this.newId(`chat-${params.dawgId}`);
        if (!this.sessions.has(id)) {
          this.addSession(id, { dawg: { id: params.dawgId, main: chat.kind === "main" } });
        }
        open.add(id);
        return this.snapshotOf(id);
      },
      // Phase 6, milestone 8: group chats, kept as plain records; no rounds are played.
      "dawg.group.list": () => ({ groups: [...this.groups.values()], unreadable: [] }),
      "dawg.group.create": (params) => {
        for (const id of params.members) this.dawgs.get(id);
        const group = this.addGroup({
          name: params.name,
          members: [...params.members],
          lead: params.lead ?? params.members[0] ?? null,
          answers: params.answers ?? "lead",
          limits: { rounds: params.limits?.rounds ?? 3, turns: params.limits?.turns ?? 8 },
        });
        return { group };
      },
      "dawg.group.update": (params) => {
        const group = this.groups.get(params.groupId);
        if (!group) throw new RpcError(ErrorCodes.InvalidParams, `No group chat ${params.groupId}`);
        const members = params.members ?? group.members;
        const changed: DawgGroup = {
          ...group,
          ...(params.name === undefined ? {} : { name: params.name }),
          ...(params.answers === undefined ? {} : { answers: params.answers }),
          members,
          lead: params.lead ?? (members.includes(group.lead ?? "") ? group.lead : members[0]) ?? null,
          limits: { ...group.limits, ...params.limits },
          readOnly: members.length < 2,
        };
        this.groups.set(group.id, changed);
        return { group: changed };
      },
      "dawg.group.delete": (params) => {
        if (!this.groups.delete(params.groupId)) {
          throw new RpcError(ErrorCodes.InvalidParams, `No group chat ${params.groupId}`);
        }
        return {};
      },
      "dawg.group.open": (params) => {
        const group = this.groups.get(params.groupId);
        if (!group) throw new RpcError(ErrorCodes.InvalidParams, `No group chat ${params.groupId}`);
        open.add(group.sessionId);
        return this.snapshotOf(group.sessionId);
      },
      "dawg.group.continue": (params) => {
        const group = this.groups.get(params.groupId);
        if (group?.pause == null) {
          throw new RpcError(ErrorCodes.InvalidState, "It is not paused at a limit.");
        }
        return { turnId: "t-continued" };
      },
      // Phase 6, milestone 5: a dawg's memory, as the mock engine has it.
      "dawg.memory": (params) => this.dawgs.memory.view(params.dawgId),
      "dawg.memory.read": (params) => this.dawgs.memory.read(params),
      "dawg.memory.write": (params) => this.dawgs.memory.write(params),
      "dawg.memory.undo": (params) => this.dawgs.memory.undo(params),
      "dawg.about": () => this.dawgs.memory.about(),
      "dawg.setAbout": (params) => this.dawgs.memory.setAbout(params),
      // Phase 6, milestone 14: "Send to a dawg…" leaves a message, as the mock engine does.
      "dawg.send": (params) => this.#send(params.dawgId, params.message),
      // Phase 6, milestone 13: a dawg's runs: a report to read, and a message in its inbox.
      "dawg.runs": (params) => ({ runs: fakeRuns(params.dawgId, this.time) }),
      "dawg.stop": () => ({ stopped: true }),
      "dawg.markRead": () => ({}),
      // Phase 6, milestone 15: a dawg's job, and what the person does to it.
      "dawg.jobs": (params) => ({ jobs: [fakeJob(params.dawgId, this.time)], problem: null }),
      "dawg.job.update": (params) => ({
        job: {
          ...fakeJob(params.dawgId, this.time),
          ...(params.paused === undefined ? {} : { paused: params.paused }),
          ...(params.cron === undefined ? {} : { cron: params.cron }),
        },
      }),
      "dawg.job.remove": () => ({ removed: true }),
      "dawg.job.run": (params) => {
        const [queued] = fakeRuns(params.dawgId, this.time);
        const job = fakeJob(params.dawgId, this.time);
        const named = { id: job.id, name: job.name, schedule: job.schedule };
        return { run: { ...(queued as DawgRunInfo), run: { cause: "job", from: null, job: named } } };
      },
      // Phase 6, milestone 17: a dawg's workspace and copies, as the mock engine has them.
      "dawg.workspace": (params) => this.dawgWorkspace.view(params),
      "dawg.clone.make": (params) => this.dawgWorkspace.make(params),
      "dawg.clone.branch": (params) => this.dawgWorkspace.branch(params),
      "dawg.clone.diff": (params) => this.dawgWorkspace.diff(params),
      "dawg.clone.bring": (params) => this.dawgWorkspace.bring(params),
      // Round 5: no WorktreeCreate or WorktreeRemove hooks: git makes and removes worktrees.
      "worktreeHooks.create": () => ({ path: null, waitingForApproval: false }),
      "worktreeHooks.remove": () => ({ handled: false, removed: false, reason: null }),
    };
    const wrapped: Partial<Handlers> = {};
    for (const [method, handler] of Object.entries(defaults)) {
      (wrapped as Record<string, unknown>)[method] = (params: unknown, context: unknown) => {
        record(method, params);
        const override = (this.overrides as Record<string, unknown>)[method] as
          | ((params: unknown, context: unknown) => unknown)
          | undefined;
        return (override ?? (handler as (params: unknown, context: unknown) => unknown))(
          params,
          context,
        );
      };
    }
    return wrapped;
  }

  /** Changes a session setting; open sessions hear about it through `session.updated`. */
  private updateSettings(
    sessionId: string,
    patch: Partial<SessionSummary>,
    field: string,
    open: Set<string>,
  ): void {
    const session = this.session(sessionId);
    session.summary = { ...session.summary, ...patch };
    if (!open.has(sessionId)) return;
    const { summary } = session;
    this.emit(sessionId, "session.updated", {
      title: summary.title,
      mode: summary.mode,
      model: summary.model,
      modelInfo: session.snapshot.modelInfo,
      effort: summary.effort,
      archived: summary.archived,
      additionalDirectories: session.snapshot.additionalDirectories,
      changed: [field],
    });
  }

  private backgroundTask(sessionId: string, taskId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new RpcError(ErrorCodes.SessionNotFound, `No session ${sessionId}`);
    const task = session.snapshot.background.find((candidate) => candidate.taskId === taskId);
    if (!task) throw new RpcError(ErrorCodes.InvalidParams, `No background command ${taskId}`);
    return task;
  }

  /** Round 8: a workflow run the session's snapshot lists. */
  private workflowRun(sessionId: string, runId: string): WorkflowRun {
    const session = this.sessions.get(sessionId);
    if (!session) throw new RpcError(ErrorCodes.SessionNotFound, `No session ${sessionId}`);
    const run = (session.snapshot.workflows ?? []).find((candidate) => candidate.runId === runId);
    if (!run) throw new RpcError(ErrorCodes.InvalidParams, `No workflow run ${runId}`);
    return run;
  }

  private answer(sessionId: string, requestId: string): Record<string, never> {
    const session = this.sessions.get(sessionId);
    const pending = session?.pending.some(
      (request) =>
        (request.kind === "permission" ? request.request.requestId : request.requestId) ===
        requestId,
    );
    if (!pending) throw new RpcError(ErrorCodes.RequestNotFound, "No such request");
    return {};
  }
}

/** Phase 6, milestone 15: a dawg's job, made in a chat a week ago, not run yet. */
export function fakeJob(dawgId: string, now: number): DawgJob {
  return {
    id: "0a1b2c3d",
    dawgId,
    name: "Weekly dependency check",
    cron: "0 9 * * 1",
    schedule: "every Monday at 09:00",
    recurring: true,
    prompt: "Check the dependencies for new versions.",
    paused: false,
    nextAt: now + 86_400_000,
    mode: "default",
    createdAt: now - 7 * 86_400_000,
    madeIn: null,
    lastRun: null,
    caughtUp: null,
  };
}

/** Phase 6, milestone 13: a dawg's runs: a message in its inbox, then a report not read yet. */
export function fakeRuns(dawgId: string, now: number): DawgRunInfo[] {
  const base = {
    dawgId,
    run: { cause: "send" as const, from: null },
    asked: "Check the dependencies.",
    sentAt: now - 60_000,
  };
  return [
    {
      ...base,
      runId: "r-000000000002",
      sessionId: null,
      status: "queued",
      startedAt: null,
      endedAt: null,
      report: null,
      read: false,
    },
    {
      ...base,
      runId: "r-000000000001",
      sessionId: "run-000000000001",
      status: "ended",
      startedAt: now - 50_000,
      endedAt: now - 40_000,
      report: {
        outcome: "finished",
        limit: null,
        why: null,
        answer: "Nothing to change.",
        workMs: 10_000,
        tokens: 900,
        files: null,
        homeBytes: null,
        remembered: [],
        unanswered: [],
        notRun: [],
      },
      read: false,
    },
  ];
}
