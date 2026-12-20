/**
 * The chats of an engine's dawgs (Phase 6, milestone 2; the spec's "Chats"). A chat is an ordinary
 * session that belongs to a dawg: kept in the dawg's `chats/`, working in its home, with the role
 * of ./role.ts. This is the one place that makes or opens one, so there is no way to open one
 * without its role, and no chat is made for a dawg that is not there.
 *
 * - The main chat is made the first time it is opened, and again when its file is gone. Two
 *   processes opening it at once make one (`DawgStore.hold`).
 * - Work on one dawg's chats goes one step after another in this process, so two windows that open
 *   the same chat at once get the same one.
 * - The mode is the dawg's. Choosing one writes the record and reaches every chat open here; a
 *   chat open in another process takes it at its next turn.
 * - Milestone 6: it also opens the runs a teammate's handoff starts (`openRun`): sessions of the
 *   dawg in its `runs/`, as it is, never as the sender. They are held by the handoff that started
 *   them (./handoffs.ts), never by a connection, and hear of their dawg's record as its chats do.
 */
import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import path from "node:path";
import type { InstructionSet, PluginComponents } from "@dawg/compat";
import {
  type ClientCapabilities,
  DAWG_CHAIN_LIMITS,
  type Dawg,
  type DawgChatChoice,
  type DawgGrant,
  type DawgGrants,
  type DawgRun,
  type DawgRunInfo,
  type ForkPoint,
  type PermissionMode,
  type SessionSummary,
  visibleText,
} from "@dawg/protocol";
import { mapEffort } from "../agents/manager.ts";
import type { RequestPriority } from "../contracts/model.ts";
import type { MemoryIndex } from "../memory/index.ts";
import { DEFAULT_SESSION_STYLE, type SessionOutputStyle } from "../output-styles/session-style.ts";
import { autoModeRefusal } from "../permissions/auto/index.ts";
import type { EngineContext } from "../runtime/context.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { loadSessionSettings } from "../runtime/settings-reload.ts";
import { readSidecar, type Sidecar } from "../runtime/sidecar.ts";
import { firstPromptText } from "../runtime/transcript.ts";
import type { ModelConnection } from "../runtime/types.ts";
import { stricterMode } from "../schedule/durable.ts";
import {
  type SessionStore,
  SessionStoreError,
  type SessionWriter,
  type SessionSummary as StoredSummary,
} from "../session/index.ts";
import { isLocked } from "../session/lock.ts";
import type { SessionSkills } from "../skills/session-skills.ts";
import { DawgChainRecords } from "./chain-record.ts";
import { readChatState, writeChatState } from "./chat-state.ts";
import { Confinement } from "./confinement.ts";
import { CHATS_DIR, HOME_DIR, isItself, MEMORY_DIR, madeFolder, RUNS_DIR } from "./folders.ts";
import { checkedGrant, type GrantOptions, giveGrant, takeGrant } from "./grants.ts";
import type { DawgMemberLink, SpokeEntry } from "./group-member.ts";
import type { Chain, DawgRunLink, HandoffTeam, RanEntry, RunAccount } from "./handoffs.ts";
import { DawgInbox, type InboxHandoff } from "./inbox.ts";
import type { DawgJobs } from "./jobs.ts";
import { TeammateLines } from "./line.ts";
import { logSummary } from "./memory.ts";
import { DawgMemoryBook } from "./memory-book.ts";
import { chatInstructions, chatSkills } from "./parts.ts";
import { proposalsWaiting } from "./proposals.ts";
import type { DawgRecord } from "./record.ts";
import { DawgRole } from "./role.ts";
import type { DawgRoster } from "./roster.ts";
import { loadDawgSettings } from "./settings.ts";
import { DawgError, type DawgStore } from "./store.ts";
import type { DawgTriggers } from "./triggers.ts";
import type { UnattendedRun } from "./unattended.ts";
import { DawgWakes } from "./wakes.ts";
import { CHAT, GROUPS, HANDOFFS, JOBS, NO_WAIT, RUNS } from "./words.ts";
import { DawgWork, type StoredChat } from "./work.ts";

/** What a session is to its dawg, in the meta record: a chat, or (milestone 6) a run. */
const CHAT_KIND = "chat";
const RUN_KIND = "run";
/** Milestone 7: a member session, the dawg's own session for one group chat, in its `chats/`. */
const MEMBER_KIND = "member";
/**
 * Milestone 12: what a run nobody watches can raise for the person: permission requests and MCP
 * servers' requests for input. Nobody is there to answer a question or a plan as it is put.
 */
const UNATTENDED_CAPABILITIES = {
  permissionPrompts: true,
  questions: false,
  planApproval: false,
  elicitation: true,
} as const;
/** Milestone 12: what keeps every run's budgets and report: the runner (./runner.ts). */
export interface RunKeeper {
  account(
    teammateId: string,
    run: DawgRun,
    asked: string,
  ): Promise<RunAccount | { refused: string }>;
  /** Milestone 14: a teammate's handoff that does not wait, left in its inbox with its chain. */
  leave(
    teammateId: string,
    message: string,
    run: DawgRun,
    handoff: InboxHandoff,
  ): Promise<DawgRunInfo>;
  /** Milestone 14: hears of each change to a dawg's runs, until the function returned is called. */
  follow(dawgId: string, listener: () => void): () => void;
  /** Milestone 14: where one run of a dawg is now; null when it is not among its runs. */
  place(dawgId: string, runId: string): Promise<{ run: DawgRunInfo; ahead: number } | null>;
  /** Milestone 14 (review): `dawg.stop`. */
  stop(dawgId: string, runId: string): Promise<boolean>;
  /** A member's turn in a group chat, measured against its dawg's limits on a turn. */
  meterTurn(dawgId: string, session: SessionRuntime, onLimit: () => void): Promise<TurnMeter>;
  /** Milestone 15: the dawgs' jobs, which a chat asks for. */
  readonly jobs?: DawgJobs;
  /** Milestone 18: and those that start on an event. */
  readonly triggers?: DawgTriggers;
  /** Milestone 16: dawg-code is on its way out, its model about to go: no chat is woken. */
  readonly leaving?: boolean;
  /** Milestone 16: "Pause on battery" holds back what would start by itself. */
  readonly onBattery?: boolean;
}

/** Milestone 12: one turn measured against its dawg's minutes and tokens. */
export interface TurnMeter {
  /** The limit it passed, in words; null while it has not. */
  readonly passed: string | null;
  stop(): void;
}

/** Milestone 12: with no runner (a test's engine pieces), a run is measured by nothing. */
const NO_ACCOUNT: RunAccount = {
  watch: () => {},
  passed: null,
  end: async () => {},
};

/** Milestone 14: chains kept for runs left without waiting that have not started yet, at most. */
const LIVE_CHAINS = 500;
/** Milestone 6: the runs each dawg's chats are told of, the latest of them. */
const RAN_KEPT = 20;
const MAX_META_BYTES = 64 * 1024;

const refused = (message: string) => new DawgError("InvalidState", message);

/** Where a chat is. */
export interface ChatPlace {
  store: SessionStore;
  cwd: string;
  dawgId: string;
}

/** What `SessionRuntime.start` is given of a chat, beside what every session has. */
export interface ChatStart {
  writer: SessionWriter;
  ctx: EngineContext;
  settings: Awaited<ReturnType<typeof loadSessionSettings>>["settings"];
  settingsStamp: string;
  connection: ModelConnection;
  capabilities: Partial<ClientCapabilities> | undefined;
  startSource: "startup" | "resume" | "clear" | "fork";
  sidecar: Sidecar;
  startNotices: string[];
  instructions: InstructionSet;
  pluginParts?: PluginComponents;
  skills: SessionSkills;
  memory: MemoryIndex | null;
  outputStyle: SessionOutputStyle;
  dawg: DawgRole;
  /** Milestone 6: what its handoffs are given of the engine. */
  team: HandoffTeam;
  /** Milestone 6: for a run, where it was handed from; it is then held by that handoff alone. */
  run?: DawgRunLink;
  /** Milestone 7: for a member session, its group chat; it is then held by the group chat alone. */
  member?: DawgMemberLink;
  /** Milestone 12: for a run nobody watches, which the runner holds (./runner.ts). */
  unattended?: UnattendedRun;
  priority?: RequestPriority;
}

/** What the engine lends its dawgs' chats. */
export interface ChatHost {
  ctx: EngineContext;
  /** A session store of one folder, as the engine's own is in everything else. */
  newStore(folder: string): SessionStore;
  get(sessionId: string): SessionRuntime | undefined;
  openSessions(): SessionRuntime[];
  start(input: ChatStart): Promise<SessionRuntime>;
  /** A stored chat as a client sees it; null for one that cannot be read. */
  summary(place: ChatPlace, stored: StoredSummary): Promise<SessionSummary | null>;
}

export interface OpenChatOptions {
  capabilities?: Partial<ClientCapabilities>;
}

/** What a chat `/clear` starts keeps of the one before. */
interface Carried {
  model: string | null;
  effort: string | null;
  additionalDirectories: string[];
  personDirectories: string[];
}

/**
 * Milestone 3 (review): how often the records of the dawgs with an open chat are looked at. One
 * `lstat` each: often enough that a grant taken back elsewhere stops their commands at once.
 */
const RECORD_LOOK_MS = 250;

export class DawgChats implements HandoffTeam {
  readonly #roster: DawgRoster;
  readonly #host: ChatHost;
  readonly #stores = new Map<string, SessionStore>();
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #work: DawgWork;
  /** Milestone 5: the dawgs' memory, as the person sees and corrects it. */
  readonly memory: DawgMemoryBook;
  /** Milestone 3 (review): the record stamps of the dawgs with a chat open here, as last read. */
  readonly #recordStamps = new Map<string, string>();
  #recordTimer: ReturnType<typeof setInterval> | null = null;
  #lookingAtRecords = false;
  /** Milestone 6: the handoffs to each teammate, one at a time. */
  readonly lines = new TeammateLines();
  /** Milestone 6: the runs open here, which no connection holds. */
  readonly #runs = new Set<SessionRuntime>();
  readonly #runStores = new Map<string, SessionStore>();
  /** Milestone 12: the runner, which keeps every run's budgets and report, handoffs' too. */
  #runner: RunKeeper | null = null;
  /** Milestone 6: by dawg, the runs that ended here lately, for its chats' next turn. */
  readonly #ran = new Map<string, RanEntry[]>();
  /** Milestone 7: by dawg, the group chats it spoke in lately, for its chats' next turn. */
  readonly #spoke = new Map<string, SpokeEntry[]>();
  /**
   * Milestone 14: the reports of handoffs that did not wait, for the sessions that handed the work
   * over: now when one is open here, else at its next turn here (./wakes.ts).
   */
  /** Milestone 14: the chains of handoffs this engine left without waiting, by run, until it runs. */
  readonly #liveChains = new Map<string, Chain>();
  /** Milestone 14 (second look): the records of chains with work in an inbox (./chain-record.ts). */
  readonly chains: DawgChainRecords;
  readonly wakes = new DawgWakes({
    find: (sessionId) =>
      this.#host.get(sessionId) ?? this.runOf(sessionId) ?? this.memberOf(sessionId),
    paused: async (dawgId) => {
      if (this.#runner?.leaving === true) return true;
      const { store } = this.#roster;
      const { record } = await store.get(dawgId);
      const { settings, problem } = await store.settings();
      return record.paused || settings.pauseAll === true || problem !== null;
    },
    onBattery: () => this.#runner?.onBattery === true,
  });

  constructor(roster: DawgRoster, host: ChatHost) {
    this.#roster = roster;
    this.#host = host;
    const inbox = new DawgInbox({
      store: roster.store,
      dataRoot: host.ctx.storeRoot,
      now: () => host.ctx.clock(),
    });
    this.chains = new DawgChainRecords({
      dataRoot: host.ctx.storeRoot,
      dawgsDir: roster.store.dir,
      now: () => host.ctx.clock(),
      // Third look: a chain is kept while a run it lists is still in its dawg's inbox.
      waiting: async (dawgId) => {
        const messages = await inbox.waiting(dawgId);
        return new Set(
          messages.flatMap((m) =>
            m.handoff?.sessionId === undefined ? [] : [m.handoff.sessionId],
          ),
        );
      },
    });
    this.memory = new DawgMemoryBook({
      roster,
      dataRoot: host.ctx.storeRoot,
      now: () => host.ctx.clock(),
    });
    this.#work = new DawgWork({
      stored: (dawgId) => this.#stored(dawgId).catch(() => []),
      changed: () => roster.workChanged(),
    });
    roster.follow(this.#work);
  }

  /** A chat stopped running here. */
  closed(chat: SessionRuntime): void {
    this.#runs.delete(chat);
    if (chat.dawg !== null) this.#work.closed(chat, chat.dawg.id);
    chat.dawg?.detach();
  }

  /**
   * Milestone 3 (review): while a chat of a dawg is open here, its record is looked at as the
   * roster looks at the stamps, four times a second, and read when it changed: a grant taken back in
   * another process (`dawg dawgs revoke` in a terminal) stops its chats' commands at once.
   */
  #watchRecords(): void {
    if (this.#recordTimer !== null) return;
    const timer = setInterval(() => {
      if (this.#lookingAtRecords) return;
      this.#lookingAtRecords = true;
      void this.#lookAtRecords().finally(() => {
        this.#lookingAtRecords = false;
      });
    }, RECORD_LOOK_MS);
    timer.unref?.();
    this.#recordTimer = timer;
  }

  async #lookAtRecords(): Promise<void> {
    const open = new Set(
      [...this.#host.openSessions(), ...this.#runs].flatMap((chat) =>
        chat.dawg === null || chat.closed ? [] : [chat.dawg.id],
      ),
    );
    for (const id of [...this.#recordStamps.keys()])
      if (!open.has(id)) this.#recordStamps.delete(id);
    if (open.size === 0) {
      if (this.#recordTimer !== null) clearInterval(this.#recordTimer);
      this.#recordTimer = null;
      return;
    }
    const { store } = this.#roster;
    for (const id of open) {
      const stamp = await store.recordStamp(id).catch(() => null);
      if (stamp === null || this.#recordStamps.get(id) === stamp) continue;
      this.#recordStamps.set(id, stamp);
      const record = await store.get(id).then(
        (stored) => stored.record,
        () => null,
      );
      if (record !== null) this.recordChanged(id, record);
    }
  }

  /** A dawg's chats as they are stored. Nothing is read through a link, so none are there. */
  async #listed(dawgId: string): Promise<StoredSummary[]> {
    if (!this.#sound(dawgId)) return [];
    const { store, cwd } = this.#place(dawgId);
    const stored = await store.list(cwd, { includeArchived: true });
    return stored.filter(({ dawg }) => dawg?.id === dawgId && dawg.kind === CHAT_KIND);
  }

  #sound(dawgId: string): boolean {
    const folder = path.join(this.#roster.store.folder(dawgId), CHATS_DIR);
    return isItself(this.#host.ctx.storeRoot, folder);
  }

  async #stored(dawgId: string): Promise<StoredChat[]> {
    const { store, cwd } = this.#place(dawgId);
    const chats: StoredChat[] = [];
    for (const { id } of await this.#listed(dawgId)) {
      if (this.#host.get(id) !== undefined) continue;
      const { dir, lock } = await store.paths(cwd, id);
      chats.push({ sessionId: id, dir, open: await isLocked(lock).catch(() => false) });
    }
    return chats;
  }

  // Finding --------------------------------------------------------------------------------------

  /** The place of a stored chat, or null when no dawg has one with this id. */
  async find(sessionId: string): Promise<ChatPlace | null> {
    const { store } = this.#roster;
    for (const id of await store.ids().catch(() => [])) {
      if (await this.#has(id, sessionId)) return this.#place(id);
    }
    return null;
  }

  #place(dawgId: string): ChatPlace {
    const folder = this.#roster.store.folder(dawgId);
    let store = this.#stores.get(dawgId);
    if (store === undefined) {
      store = this.#host.newStore(path.join(folder, CHATS_DIR));
      this.#stores.set(dawgId, store);
    }
    return { store, cwd: path.join(folder, HOME_DIR), dawgId };
  }

  /** A dawg's chats, newest activity first; the main one even when it is archived. */
  async list(dawgId: string, includeArchived = false): Promise<SessionSummary[]> {
    const { record } = await this.#roster.store.get(dawgId);
    const place = this.#place(dawgId);
    const chats: SessionSummary[] = [];
    for (const stored of await this.#listed(dawgId)) {
      const main = stored.id === record.mainChat;
      if (stored.archived && !includeArchived && !main) continue;
      const summary = await this.#host.summary(place, stored);
      if (summary === null) continue;
      const title = summary.title ?? (await this.#begins(place, stored));
      // One that is not open has the dawg's mode when it opens.
      const mode = this.#host.get(stored.id)?.mode ?? record.mode;
      chats.push({ ...summary, title, mode, dawg: { id: dawgId, main } });
    }
    return chats;
  }

  /** The start of a chat's first message, for one with no title of its own. */
  async #begins(place: ChatPlace, stored: StoredSummary): Promise<string | null> {
    if (stored.messageCount === 0) return null;
    const read = await place.store.read(place.cwd, stored.id).catch(() => null);
    return read === null ? null : CHAT.begins(firstPromptText(read.records) ?? "");
  }

  // Opening --------------------------------------------------------------------------------------

  /** `dawg.openChat`. */
  async open(
    dawgId: string,
    choice: DawgChatChoice,
    options: OpenChatOptions = {},
  ): Promise<SessionRuntime> {
    return this.#inTurn(dawgId, async () => {
      if (choice.kind === "new") return this.#create(dawgId, { main: false, options });
      const { record } = await this.#roster.store.get(dawgId);
      if (choice.kind === "saved") {
        const { sessionId } = choice;
        const there = await this.#has(dawgId, sessionId);
        if (there) return this.#reopen(dawgId, sessionId, options);
        throw new DawgError("SessionNotFound", CHAT.noSuchChat(record.name, sessionId));
      }
      const { mainChat } = record;
      if (mainChat !== undefined && (await this.#has(dawgId, mainChat))) {
        return this.#reopen(dawgId, mainChat, options);
      }
      return this.#create(dawgId, { main: true, options });
    });
  }

  /** Opens a stored chat by its id, for whatever opens a session by its id. */
  resume(
    dawgId: string,
    sessionId: string,
    options: OpenChatOptions,
    forkPoint: ForkPoint | null = null,
  ): Promise<SessionRuntime> {
    return this.#inTurn(dawgId, () => this.#reopen(dawgId, sessionId, options, forkPoint));
  }

  /** A chat takes nothing from whoever opens it that its dawg was not given by the person. */
  async assertOwnSetup(dawgId: string, options: object): Promise<void> {
    const foreign = ["mcpServers", "strictMcpConfig", "agents", "outputFormat"];
    if (!foreign.some((name) => (options as Record<string, unknown>)[name] !== undefined)) return;
    const { record } = await this.#roster.store.get(dawgId);
    throw new DawgError("InvalidParams", CHAT.ownSetup(record.name));
  }

  async #create(
    dawgId: string,
    input: {
      main: boolean;
      options: OpenChatOptions;
      /** It takes the place of a chat with these (`/clear`), so also as the main one. */
      after?: Carried;
    },
  ): Promise<SessionRuntime> {
    const { store } = this.#roster;
    const { ctx } = this.#host;
    const { record } = await this.#ready(dawgId);
    const place = this.#place(dawgId);
    const notices: string[] = [];
    // Everything slow comes before the lock, which every dawg's writers share.
    const wanted = input.after?.model ?? record.model;
    const { connection, model } = await this.#connect(record, wanted, notices);
    const { settings, stamp } = await this.#settings(place.cwd, record, notices);
    const mode = this.#modeNow(record.mode, settings, []);
    const levels = connection.client.endpoint.template?.reasoningEffortLevels ?? [];
    const level = input.after === undefined ? record.effort : input.after.effort;
    const effort = level === null ? null : mapEffort(level, levels);
    const directories = input.after?.additionalDirectories ?? [];
    // Milestone 3: no git is run in its folders outside its sandbox.
    const environment = await chatContext(ctx, place.store).environment({
      cwd: place.cwd,
      additionalDirectories: directories,
      now: ctx.clock(),
    });
    const context = ctx.assembler.sessionContext(environment);
    const made = await store.hold(dawgId, async ({ record: now }, nameMain) => {
      const { mainChat } = now;
      if (input.main && input.after === undefined && mainChat !== undefined) {
        // Another process made it while this one got ready.
        if (await this.#has(dawgId, mainChat)) return mainChat;
      }
      const writer = await place.store.create({
        cwd: place.cwd,
        dawg: { id: dawgId, kind: CHAT_KIND },
        initialState: {
          mode,
          model,
          effort,
          additionalDirectories: directories,
          ...(input.after === undefined || input.after.personDirectories.length === 0
            ? {}
            : { personDirectories: input.after.personDirectories }),
        },
        initialMessages: [{ ...context, kind: "note" }],
      });
      try {
        if (input.main) await nameMain(writer.sessionId);
      } catch (error) {
        await writer.close().catch(() => {});
        await unlink(writer.file).catch(() => {});
        throw error;
      }
      return writer;
    });
    if (typeof made === "string") return this.#reopen(dawgId, made, input.options);
    return this.#start(made, place, {
      record,
      main: input.main,
      connection,
      settings,
      stamp,
      notices,
      capabilities: input.options.capabilities,
      startSource: input.after === undefined ? "startup" : "clear",
      lastSeq: 0,
      forkPoint: null,
      lastTurnFailed: false,
    });
  }

  async #reopen(
    dawgId: string,
    sessionId: string,
    options: OpenChatOptions,
    forkPoint: ForkPoint | null = null,
  ): Promise<SessionRuntime> {
    const live = this.#host.get(sessionId);
    if (live !== undefined && !live.closed) {
      if (options.capabilities !== undefined) live.setCapabilities(options.capabilities);
      return live;
    }
    const { record } = await this.#ready(dawgId);
    const place = this.#place(dawgId);
    const writer = await place.store.open(place.cwd, sessionId).catch((error: unknown) => {
      if (!(error instanceof SessionStoreError)) throw error;
      if (error.code === "locked") throw refused(CHAT.openElsewhere(record.name));
      if (error.code === "not-found") {
        throw new DawgError("SessionNotFound", CHAT.noSuchChat(record.name, sessionId));
      }
      throw error;
    });
    try {
      const notices: string[] = [];
      const { dir } = await place.store.paths(place.cwd, sessionId);
      const sidecar = await readSidecar(dir);
      const { settings, stamp } = await this.#settings(place.cwd, record, notices);
      const { state } = writer.snapshot;
      const { connection } = await this.#connect(record, state.model, notices);
      return await this.#start(writer, place, {
        record,
        main: record.mainChat === sessionId,
        connection,
        settings,
        stamp,
        notices,
        capabilities: options.capabilities,
        startSource: forkPoint === null ? "resume" : "fork",
        lastSeq: sidecar?.lastSeq ?? 0,
        forkPoint: forkPoint ?? sidecar?.forkPoint ?? null,
        lastTurnFailed: sidecar?.lastTurnFailed ?? false,
      });
    } catch (error) {
      if (!writer.closed) await writer.close().catch(() => {});
      throw error;
    }
  }

  /** From a writer on a chat's transcript to the chat, running as its dawg. */
  async #start(
    writer: SessionWriter,
    place: ChatPlace,
    input: {
      record: DawgRecord;
      main: boolean;
      connection: ModelConnection;
      settings: ChatStart["settings"];
      stamp: string;
      notices: string[];
      capabilities: Partial<ClientCapabilities> | undefined;
      startSource: ChatStart["startSource"];
      lastSeq: number;
      forkPoint: ForkPoint | null;
      lastTurnFailed: boolean;
      /** Milestone 6: a run, handed to it from this link. */
      run?: DawgRunLink;
      /** Milestone 7: a member session, held by its group chat. */
      member?: DawgMemberLink;
      /** Milestone 12: a run nobody watches. */
      unattended?: UnattendedRun;
      priority?: RequestPriority;
    },
  ): Promise<SessionRuntime> {
    const { record, settings, notices } = input;
    const { ctx } = this.#host;
    const { dir } = await place.store.paths(place.cwd, writer.sessionId);
    try {
      const dawg = await DawgRole.open({
        store: this.#roster.store,
        dataRoot: ctx.storeRoot,
        homeDir: ctx.homeDir,
        recordChanged: (changed) => this.recordChanged(place.dawgId, changed),
        record,
        sessionDir: dir,
        main: input.main,
        used: writer.snapshot.messageCount > 0,
        chooseMode: (mode) => this.#chooseMode(place.dawgId, mode),
        // Milestone 6: a chat hears of the runs its dawg did since its last turn; a run does not.
        // Milestone 7: nor does a member session, which hears its group chat's lines; and a chat
        // hears of the group chats its dawg spoke in. Milestone 12: nor does a run nobody watches.
        ...(input.run === undefined && input.member === undefined && input.unattended === undefined
          ? {
              ran: (since: number) => this.#ranSince(place.dawgId, since),
              spoke: (since: number) => this.#spokeSince(place.dawgId, since),
              now: ctx.clock,
            }
          : {}),
        // Milestone 7: where a member session's changes to memory were made.
        ...(input.member === undefined ? {} : { group: input.member.group }),
        // Milestone 15: a chat asks for jobs; a run or a member session never does.
        ...(input.run === undefined &&
        input.member === undefined &&
        input.unattended === undefined &&
        this.#runner?.jobs !== undefined &&
        this.#runner.triggers !== undefined
          ? {
              jobs: {
                jobs: this.#runner.jobs,
                triggers: this.#runner.triggers,
                waiting: (dawgId: string, except: { sessionId: string; toolCallId: string }) =>
                  proposalsWaiting(this.#host.openSessions(), dawgId, except),
              },
            }
          : {}),
        // Milestone 9: the dawg's proposals, counted across this engine's open chats.
        proposals: {
          store: this.#roster.store,
          waiting: (dawgId, except) => proposalsWaiting(this.#host.openSessions(), dawgId, except),
          changed: () => this.#roster.changed(),
          // A ticked box is given as `dawg.grant` gives one, and taken back as `dawg.revoke` does.
          dataRoot: ctx.storeRoot,
          checkGrant: (grant) => this.checkGrant(grant),
          grant: (dawgId, grant, leadsTo) => this.grant(dawgId, grant, { leadsTo }),
          revoke: (dawgId, grant) => this.revoke(dawgId, grant),
        },
        book: this.memory,
      });
      let { connection } = input;
      const changes: { mode?: PermissionMode; model?: string | null; effort?: string | null } = {};
      // The person's latest word counts: what they changed of the dawg since, over the chat's own.
      const chosen = await dawg.takeChoices();
      if (chosen.model !== undefined) {
        const taken = await this.#connect(record, chosen.model, notices);
        connection = taken.connection;
        changes.model = taken.model;
      }
      const levels = connection.client.endpoint.template?.reasoningEffortLevels ?? [];
      if (chosen.effort !== undefined) {
        changes.effort = chosen.effort === null ? null : mapEffort(chosen.effort, levels);
      }
      const { state } = writer.snapshot;
      const planning = dawg.planning && state.mode === "plan";
      const dawgMode = planning ? "plan" : this.#modeNow(record.mode, settings, notices);
      // Milestone 15: a job's run works in the mode the job was approved in, or a stricter one.
      const cap = input.unattended?.mode;
      const mode = cap === undefined ? dawgMode : stricterMode(cap, dawgMode);
      if (dawg.planning && !planning) await dawg.setPlanning(false);
      if (mode !== state.mode) changes.mode = mode;
      if (Object.keys(changes).length > 0) await writer.setState(changes);
      const where = { homeDir: ctx.homeDir, cwd: place.cwd, projectDir: place.cwd };
      const plugins = await ctx.plugins.components(place.cwd, place.cwd).catch(() => null);
      const chat = await this.#host.start({
        writer,
        ctx: chatContext(ctx, place.store),
        instructions: await chatInstructions({ ...where, externalImports: ctx.externalImports }),
        ...(plugins === null ? {} : { pluginParts: plugins }),
        skills: await chatSkills(record, {
          ...where,
          contextWindow: connection.client.endpoint.contextWindow,
          plugins: plugins?.skills ?? [],
          only: ctx.skillNames,
          noShell: ctx.noSkillShell === true,
        }),
        memory: dawg.index,
        outputStyle: DEFAULT_SESSION_STYLE,
        settings,
        settingsStamp: input.stamp,
        connection,
        capabilities: input.capabilities,
        startSource: input.startSource,
        sidecar: {
          v: 1,
          lastSeq: input.lastSeq,
          projectDir: place.cwd,
          mode,
          model: writer.snapshot.state.model,
          effort: writer.snapshot.state.effort,
          lastTurnFailed: input.lastTurnFailed,
          forkPoint: input.forkPoint,
        },
        startNotices: [...notices, ...dawg.notices],
        dawg,
        team: this,
        ...(input.run === undefined ? {} : { run: input.run }),
        ...(input.member === undefined ? {} : { member: input.member }),
        ...(input.unattended === undefined ? {} : { unattended: input.unattended }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
      });
      this.#work.follow(chat, place.dawgId);
      this.#watchRecords();
      // Milestone 5: what was undone of its changes to memory while it was closed.
      await dawg.reconcile().catch(() => {});
      return chat;
    } catch (error) {
      if (!writer.closed) await writer.close().catch(() => {});
      throw error;
    }
  }

  /** The dawg, with its folders made and sound: its chats', or (milestone 6) its runs'. */
  async #ready(dawgId: string, sessions: string = CHATS_DIR) {
    const { store } = this.#roster;
    return store.hold(dawgId, async (dawg) => {
      const { storeRoot } = this.#host.ctx;
      const made = (name: string) => madeFolder(storeRoot, path.join(store.folder(dawgId), name));
      for (const name of [HOME_DIR, sessions]) {
        if (!(await made(name))) throw refused(CHAT.folder(dawg.record.name, name));
      }
      // A chat without its memory still works, and says that it has none.
      await made(MEMORY_DIR).catch(() => false);
      return dawg;
    });
  }

  /**
   * The model a chat runs on. A name is the person's wish for this dawg, and means something only
   * where the server offers it: anywhere else the dawg uses the main model, as every dawg does.
   */
  async #connect(
    record: DawgRecord,
    model: string | null,
    notices: string[],
  ): Promise<{ connection: ModelConnection; model: string | null }> {
    const { models } = this.#host.ctx;
    if (model === null) return { connection: await models.connect(null), model };
    try {
      return { connection: await models.connect(model), model };
    } catch {
      const connection = await models.connect(null);
      notices.push(CHAT.model(record.name, model));
      return { connection, model: null };
    }
  }

  /**
   * Milestone 3: a chat's settings are the person's own, with only what its home may tighten
   * (./settings.ts). What was set aside is said when the chat opens.
   */
  async #settings(home: string, record: DawgRecord, notices: string[]) {
    const { homeDir, settingsFlags } = this.#host.ctx;
    const read = await loadDawgSettings({
      cwd: home,
      home,
      homeDir,
      ...(settingsFlags === undefined ? {} : { flags: settingsFlags }),
      name: record.name,
    });
    if (read.setAside !== null) notices.push(read.setAside);
    return read;
  }

  /** The dawg's mode, or default mode with a word on why while auto mode cannot run here. */
  #modeNow(mode: Dawg["mode"], settings: ChatStart["settings"], notices: string[]): PermissionMode {
    if (mode !== "auto") return mode;
    const refusal = autoModeRefusal(settings, () => this.#host.ctx.sandbox.availability());
    if (refusal === null) return mode;
    notices.push(CHAT.notAuto(refusal));
    return "default";
  }

  async #has(dawgId: string, sessionId: string): Promise<boolean> {
    const chats = path.join(this.#roster.store.folder(dawgId), CHATS_DIR);
    const file = path.join(chats, `${sessionId}.jsonl`);
    return (await isChatOf(file, dawgId, sessionId)) && this.#sound(dawgId);
  }

  // Runs (milestone 6) ------------------------------------------------------------------------------

  get store(): DawgStore {
    return this.#roster.store;
  }

  /** Every dawg as the roster shows it now, with what each is doing. */
  async team(): Promise<Dawg[]> {
    return (await this.#roster.list()).dawgs;
  }

  /** How far a chain of handoffs reaches, as the person set it in the Dawgs settings. */
  async hops(): Promise<number> {
    const { settings } = await this.#roster.store.settings();
    return settings.hopsPerChain ?? DAWG_CHAIN_LIMITS.hops;
  }

  #runPlace(dawgId: string): ChatPlace {
    const folder = this.#roster.store.folder(dawgId);
    let store = this.#runStores.get(dawgId);
    if (store === undefined) {
      store = this.#host.newStore(path.join(folder, RUNS_DIR));
      this.#runStores.set(dawgId, store);
    }
    return { store, cwd: path.join(folder, HOME_DIR), dawgId };
  }

  /**
   * Opens a run of a dawg for a teammate's handoff: a session of its own in its `runs/`, as the
   * dawg is now, with its prompt, tools, mode, rules, confinement and memory. Nothing in it can ask
   * the person itself: its asks go where its link says (./handoffs.ts).
   */
  async openRun(
    dawgId: string,
    link: DawgRunLink,
    priority?: RequestPriority,
  ): Promise<SessionRuntime> {
    return this.#inTurn(dawgId, async () => {
      const { ctx } = this.#host;
      const { record } = await this.#ready(dawgId, RUNS_DIR);
      const place = this.#runPlace(dawgId);
      const notices: string[] = [];
      const { connection, model } = await this.#connect(record, record.model, notices);
      const { settings, stamp } = await this.#settings(place.cwd, record, notices);
      const mode = this.#modeNow(record.mode, settings, notices);
      const levels = connection.client.endpoint.template?.reasoningEffortLevels ?? [];
      const effort = record.effort === null ? null : mapEffort(record.effort, levels);
      const environment = await chatContext(ctx, place.store).environment({
        cwd: place.cwd,
        additionalDirectories: [],
        now: ctx.clock(),
      });
      const context = ctx.assembler.sessionContext(environment);
      const from = link.run.from?.name ?? record.name;
      const writer = await this.#roster.store.hold(dawgId, () =>
        place.store.create({
          cwd: place.cwd,
          title: HANDOFFS.runTitle(from, link.asked),
          dawg: { id: dawgId, kind: RUN_KIND },
          initialState: { mode, model, effort, additionalDirectories: [] },
          initialMessages: [{ ...context, kind: "note" }],
        }),
      );
      const run = await this.#start(writer, place, {
        record,
        main: false,
        connection,
        settings,
        stamp,
        notices,
        // Nobody is asked in the run itself; its link raises its asks.
        capabilities: {
          permissionPrompts: false,
          questions: false,
          planApproval: false,
          elicitation: false,
        },
        startSource: "startup",
        lastSeq: 0,
        forkPoint: null,
        lastTurnFailed: false,
        run: link,
        ...(priority === undefined ? {} : { priority }),
      });
      this.#runs.add(run);
      return run;
    });
  }

  /**
   * Milestone 7: opens a dawg's member session for a group chat: the one named, or a new one in its
   * `chats/` (meta `dawg: {id, kind: "member"}`). It is an ordinary session of the dawg, as it is
   * now: its prompt, tools, mode, rules, confinement and memory. It is held by the group chat, never
   * by a connection; what it asks is raised in it, and the group chat raises it again for the person.
   */
  async openMember(
    dawgId: string,
    input: {
      sessionId: string | null;
      link: DawgMemberLink;
      capabilities: Partial<ClientCapabilities>;
    },
  ): Promise<SessionRuntime> {
    return this.#inTurn(dawgId, async () => {
      const { record } = await this.#ready(dawgId);
      const place = this.#place(dawgId);
      const notices: string[] = [];
      const { settings, stamp } = await this.#settings(place.cwd, record, notices);
      const known =
        input.sessionId !== null &&
        (await isSessionOf(
          path.join(this.#roster.store.folder(dawgId), CHATS_DIR, `${input.sessionId}.jsonl`),
          dawgId,
          input.sessionId,
          MEMBER_KIND,
        ));
      let writer: SessionWriter;
      let lastSeq = 0;
      let lastTurnFailed = false;
      let connection: ModelConnection;
      if (known && input.sessionId !== null) {
        const sessionId = input.sessionId;
        writer = await place.store.open(place.cwd, sessionId).catch((error: unknown) => {
          if (error instanceof SessionStoreError && error.code === "locked") {
            throw refused(CHAT.openElsewhere(record.name));
          }
          throw error;
        });
        try {
          const { dir } = await place.store.paths(place.cwd, sessionId);
          const sidecar = await readSidecar(dir);
          lastSeq = sidecar?.lastSeq ?? 0;
          lastTurnFailed = sidecar?.lastTurnFailed ?? false;
          ({ connection } = await this.#connect(record, writer.snapshot.state.model, notices));
        } catch (error) {
          await writer.close().catch(() => {});
          throw error;
        }
      } else {
        const found = await this.#connect(record, record.model, notices);
        connection = found.connection;
        const levels = connection.client.endpoint.template?.reasoningEffortLevels ?? [];
        const effort = record.effort === null ? null : mapEffort(record.effort, levels);
        const mode = this.#modeNow(record.mode, settings, []);
        const environment = await chatContext(this.#host.ctx, place.store).environment({
          cwd: place.cwd,
          additionalDirectories: [],
          now: this.#host.ctx.clock(),
        });
        const context = this.#host.ctx.assembler.sessionContext(environment);
        writer = await this.#roster.store.hold(dawgId, () =>
          place.store.create({
            cwd: place.cwd,
            title: GROUPS.memberTitle(input.link.group.name),
            dawg: { id: dawgId, kind: MEMBER_KIND },
            initialState: { mode, model: found.model, effort, additionalDirectories: [] },
            initialMessages: [{ ...context, kind: "note" }],
          }),
        );
      }
      const member = await this.#start(writer, place, {
        record,
        main: false,
        connection,
        settings,
        stamp,
        notices,
        capabilities: input.capabilities,
        startSource: known ? "resume" : "startup",
        lastSeq,
        forkPoint: null,
        lastTurnFailed,
        member: input.link,
      });
      this.#runs.add(member);
      return member;
    });
  }

  /**
   * Milestone 7 (review): deletes a dawg's member session when its group chat is deleted or the dawg
   * leaves it. Only a member session of that dawg, in its own folder, not at work here; one another
   * process holds stays.
   */
  async deleteMember(dawgId: string, sessionId: string): Promise<void> {
    await this.#inTurn(dawgId, async () => {
      if (this.runOf(sessionId) !== undefined) return;
      const file = path.join(this.#roster.store.folder(dawgId), CHATS_DIR, `${sessionId}.jsonl`);
      if (!(await isSessionOf(file, dawgId, sessionId, MEMBER_KIND)) || !this.#sound(dawgId))
        return;
      const { store, cwd } = this.#place(dawgId);
      await store.delete(cwd, sessionId);
    });
  }

  /** Milestone 7: a member session's live session, for replaying it while it works. */
  memberOf(sessionId: string): SessionRuntime | undefined {
    return this.runOf(sessionId);
  }

  /** Milestone 7: a stored member session, by its id: its dawg's chats and its session there. */
  async findMember(sessionId: string): Promise<ChatPlace | null> {
    const { store } = this.#roster;
    for (const id of await store.ids().catch(() => [])) {
      const file = path.join(store.folder(id), CHATS_DIR, `${sessionId}.jsonl`);
      if ((await isSessionOf(file, id, sessionId, MEMBER_KIND)) && this.#sound(id)) {
        return this.#place(id);
      }
    }
    return null;
  }

  /**
   * Milestone 7: a member spoke in a group chat. Its chats hear of it at their next turn, once.
   */
  spoke(entry: SpokeEntry): void {
    const kept = [...(this.#spoke.get(entry.dawgId) ?? []), entry].slice(-RAN_KEPT);
    this.#spoke.set(entry.dawgId, kept);
  }

  #spokeSince(dawgId: string, since: number): SpokeEntry[] {
    return (this.#spoke.get(dawgId) ?? []).filter((entry) => entry.time > since);
  }

  /**
   * Milestone 12: opens a run nobody watches (./runner.ts): a session of the dawg in its `runs/`, as
   * it is now, held by the runner. It raises its asks itself, so it has a client's capabilities for
   * them: permission requests and MCP servers' requests for input wait for the person. Questions
   * and plans are not raised: nobody is there to talk it through.
   */
  async openUnattended(
    dawgId: string,
    unattended: UnattendedRun,
    title: string,
    /** Milestone 14 (review): the session's id, chosen when a handoff that did not wait was left. */
    sessionId?: string,
  ): Promise<SessionRuntime> {
    return this.#inTurn(dawgId, async () => {
      const { ctx } = this.#host;
      const { record } = await this.#ready(dawgId, RUNS_DIR);
      const place = this.#runPlace(dawgId);
      const notices: string[] = [];
      const { connection, model } = await this.#connect(record, record.model, notices);
      const { settings, stamp } = await this.#settings(place.cwd, record, notices);
      const modeNow = this.#modeNow(record.mode, settings, notices);
      // Milestone 15: a job's run, in the mode its job was approved in or a stricter one.
      const mode = unattended.mode === undefined ? modeNow : stricterMode(unattended.mode, modeNow);
      const levels = connection.client.endpoint.template?.reasoningEffortLevels ?? [];
      const effort = record.effort === null ? null : mapEffort(record.effort, levels);
      const environment = await chatContext(ctx, place.store).environment({
        cwd: place.cwd,
        additionalDirectories: [],
        now: ctx.clock(),
      });
      const context = ctx.assembler.sessionContext(environment);
      const writer = await this.#roster.store.hold(dawgId, () =>
        place.store.create({
          cwd: place.cwd,
          title,
          dawg: { id: dawgId, kind: RUN_KIND },
          ...(sessionId === undefined ? {} : { id: sessionId }),
          initialState: { mode, model, effort, additionalDirectories: [] },
          initialMessages: [{ ...context, kind: "note" }],
        }),
      );
      const run = await this.#start(writer, place, {
        record,
        main: false,
        connection,
        settings,
        stamp,
        notices,
        capabilities: UNATTENDED_CAPABILITIES,
        startSource: "startup",
        lastSeq: 0,
        forkPoint: null,
        lastTurnFailed: false,
        unattended,
        priority: "background",
      });
      this.#runs.add(run);
      return run;
    });
  }

  /**
   * Milestone 12: opens again a run nobody watches that the runner held when its process stopped:
   * a turn that waited on the person waits again, with what is left of its limit.
   */
  async reopenUnattended(
    dawgId: string,
    sessionId: string,
    unattended: UnattendedRun,
  ): Promise<SessionRuntime> {
    return this.#inTurn(dawgId, async () => {
      const { record } = await this.#ready(dawgId, RUNS_DIR);
      const place = this.#runPlace(dawgId);
      const file = path.join(this.#roster.store.folder(dawgId), RUNS_DIR, `${sessionId}.jsonl`);
      if (!(await isSessionOf(file, dawgId, sessionId, RUN_KIND)) || !this.#soundRuns(dawgId)) {
        throw new DawgError("SessionNotFound", CHAT.noSuchChat(record.name, sessionId));
      }
      const writer = await place.store.open(place.cwd, sessionId);
      try {
        const notices: string[] = [];
        const { dir } = await place.store.paths(place.cwd, sessionId);
        const sidecar = await readSidecar(dir);
        const { settings, stamp } = await this.#settings(place.cwd, record, notices);
        const { connection } = await this.#connect(record, writer.snapshot.state.model, notices);
        const run = await this.#start(writer, place, {
          record,
          main: false,
          connection,
          settings,
          stamp,
          notices,
          capabilities: UNATTENDED_CAPABILITIES,
          startSource: "resume",
          lastSeq: sidecar?.lastSeq ?? 0,
          forkPoint: null,
          lastTurnFailed: sidecar?.lastTurnFailed ?? false,
          unattended,
          priority: "background",
        });
        this.#runs.add(run);
        return run;
      } catch (error) {
        if (!writer.closed) await writer.close().catch(() => {});
        throw error;
      }
    });
  }

  /** Milestone 12: the runner the engine made, which keeps the budgets of handoffs' runs too. */
  useRunner(runner: RunKeeper): void {
    this.#runner = runner;
  }

  /**
   * Milestone 12 (with group chats): a member's turn under its dawg's limits of minutes and tokens
   * in a turn, as a handoff's run is (./runner.ts); nothing measured where there is no runner.
   */
  meterTurn(dawgId: string, session: SessionRuntime, onLimit: () => void): Promise<TurnMeter> {
    if (this.#runner === null) return Promise.resolve({ passed: null, stop: () => {} });
    return this.#runner.meterTurn(dawgId, session, onLimit);
  }

  /**
   * Milestone 14: a handoff that does not wait goes to the teammate's inbox, for the runner. Any
   * process may leave one: the one that runs the dawgs' inboxes runs it.
   */
  async leave(
    teammateId: string,
    message: string,
    run: DawgRun,
    handoff: InboxHandoff,
    live?: Chain,
  ): Promise<DawgRunInfo> {
    if (this.#runner === null) throw refused(NO_WAIT.noInbox);
    const left = await this.#runner.leave(teammateId, message, run, handoff);
    if (live !== undefined) {
      this.#liveChains.set(left.runId, live);
      while (this.#liveChains.size > LIVE_CHAINS) {
        const [oldest] = this.#liveChains.keys();
        if (oldest === undefined) break;
        this.#liveChains.delete(oldest);
      }
    }
    return left;
  }

  /**
   * Milestone 14: the chain a handoff that did not wait was made in, when this engine made it, for
   * its run to share: its handoffs then count with the sender's. Taken once.
   */
  takeChain(runId: string): Chain | null {
    const live = this.#liveChains.get(runId) ?? null;
    this.#liveChains.delete(runId);
    return live;
  }

  /** Milestone 14: each change to a dawg's runs here, for a handoff's row that did not wait. */
  followRuns(dawgId: string, listener: () => void): () => void {
    return this.#runner?.follow(dawgId, listener) ?? (() => {});
  }

  /** Milestone 14 (review): stops a run left in a dawg's inbox, as `dawg.stop` does. */
  stopRun(dawgId: string, runId: string): Promise<boolean> {
    return this.#runner?.stop(dawgId, runId) ?? Promise.resolve(false);
  }

  /** Milestone 14: where a run left in a dawg's inbox is now, or null. */
  runPlace(dawgId: string, runId: string): Promise<{ run: DawgRunInfo; ahead: number } | null> {
    return this.#runner?.place(dawgId, runId) ?? Promise.resolve(null);
  }

  /** Milestone 14: the reports a session's next turn is told of, taken once (./wakes.ts). */
  woken(sessionId: string): string[] {
    return this.wakes.take(sessionId);
  }

  /** Milestone 12: a handoff's run under the teammate's budgets (./runner.ts). */
  account(
    teammateId: string,
    run: DawgRun,
    asked: string,
  ): Promise<RunAccount | { refused: string }> {
    if (this.#runner === null) return Promise.resolve(NO_ACCOUNT);
    return this.#runner.account(teammateId, run, asked);
  }

  /** A run's live session, for replaying it while it works. */
  runOf(sessionId: string): SessionRuntime | undefined {
    for (const run of this.#runs) if (run.id === sessionId && !run.closed) return run;
    return undefined;
  }

  /** A stored run, by its id: its dawg's runs folder and its session there; null for none. */
  async findRun(sessionId: string): Promise<ChatPlace | null> {
    const { store } = this.#roster;
    for (const id of await store.ids().catch(() => [])) {
      const file = path.join(store.folder(id), RUNS_DIR, `${sessionId}.jsonl`);
      if ((await isSessionOf(file, id, sessionId, RUN_KIND)) && this.#soundRuns(id)) {
        return this.#runPlace(id);
      }
    }
    return null;
  }

  #soundRuns(dawgId: string): boolean {
    const folder = path.join(this.#roster.store.folder(dawgId), RUNS_DIR);
    return isItself(this.#host.ctx.storeRoot, folder);
  }

  /** The roster's line for a session of a dawg while it works for or waits on a teammate. */
  saying(session: SessionRuntime, dawgId: string, line: string): () => void {
    return this.#work.say(session, dawgId, line);
  }

  /**
   * A run ended: a line in its dawg's work log (who asked, for what, how it ended), and a note for
   * its chats' next turn. Never throws.
   */
  async ran(entry: RanEntry): Promise<void> {
    const kept = [...(this.#ran.get(entry.dawgId) ?? []), entry].slice(-RAN_KEPT);
    this.#ran.set(entry.dawgId, kept);
    const ended =
      entry.outcome === "failed"
        ? HANDOFFS.ended.failed(entry.why ?? "")
        : entry.outcome === "needs-you"
          ? RUNS.ended.needsYou
          : HANDOFFS.ended[entry.outcome];
    // Quoted line by line, so what was asked cannot pass for an entry of the log's own, with what
    // hides or reorders text written out (review).
    const asked = visibleText(entry.asked)
      .split(/\r\n?|\n/)
      .map((line) => `> ${line}`)
      .join("\n");
    const memoryDir = path.join(this.#roster.store.folder(entry.dawgId), MEMORY_DIR);
    // Milestone 12: a message sent from elsewhere is said as that, with no teammate to name.
    // Milestone 15: a job's run, by the job's name.
    const { from, job } = entry;
    await logSummary(this.#host.ctx.storeRoot, memoryDir, {
      title:
        job !== undefined
          ? JOBS.logTitle(job.name)
          : from === null
            ? RUNS.logTitle
            : HANDOFFS.logTitle(from.name),
      summary:
        job !== undefined
          ? JOBS.logEntry(job.name, asked, ended)
          : from === null
            ? RUNS.logEntry(asked, ended)
            : HANDOFFS.logEntry(from.name, asked, ended),
      time: entry.time,
    }).catch(() => {});
  }

  /**
   * Milestone 12: what the roster shows for a dawg whose messages wait in its inbox (for room on
   * the model, or "Pause all"), until its run starts; null when none waits.
   */
  queued(dawgId: string, shown: { state: Dawg["state"]; stateDetail: string } | null): void {
    this.#work.queued(dawgId, shown);
  }

  /**
   * Milestone 12: a dawg's run transcripts are kept for its last `runs` runs, or since `since`,
   * whichever keeps more; older ones go. One still open (`open`) stays. Never throws.
   */
  /**
   * Milestone 13 (review): a run's session that never began its turn ("Pause all" came while it
   * opened) goes, so its message starts afresh when the person resumes. Never throws.
   */
  async dropRun(dawgId: string, sessionId: string): Promise<void> {
    const { store, cwd } = this.#runPlace(dawgId);
    await store.delete(cwd, sessionId).catch(() => {});
  }

  async pruneRuns(
    dawgId: string,
    runs: number,
    since: number,
    open: (sessionId: string) => boolean,
  ): Promise<void> {
    if (!this.#soundRuns(dawgId)) return;
    const { store, cwd } = this.#runPlace(dawgId);
    const stored = (await store.list(cwd, { includeArchived: true }).catch(() => []))
      .filter(({ dawg }) => dawg?.id === dawgId && dawg.kind === RUN_KIND)
      .sort((a, b) => Date.parse(b.lastActivity) - Date.parse(a.lastActivity));
    for (const run of stored.slice(runs)) {
      const at = Date.parse(run.lastActivity);
      if (Number.isFinite(at) && at >= since) continue;
      if (open(run.id) || this.runOf(run.id) !== undefined) continue;
      await store.delete(cwd, run.id).catch(() => {});
    }
  }

  #ranSince(dawgId: string, since: number): RanEntry[] {
    return (this.#ran.get(dawgId) ?? []).filter((entry) => entry.time > since);
  }

  // What happens to a chat -------------------------------------------------------------------------

  /** `/clear`: closes the chat and starts another in its place, as the main one if it was that. */
  async clear(old: SessionRuntime, dawg: DawgRole): Promise<SessionRuntime> {
    return this.#inTurn(dawg.id, async () => {
      await this.#ready(dawg.id);
      const after: Carried = {
        model: old.modelSetting,
        effort: old.effort,
        additionalDirectories: old.additionalDirectories,
        personDirectories: old.personDirectories,
      };
      const options = { capabilities: old.capabilities };
      const own = old.ownMode;
      await old.close("clear");
      const chat = await this.#create(dawg.id, { main: dawg.main, options, after });
      // Milestone 19: the mode a program gave the chat before holds in the one it goes on in.
      if (own !== null) chat.takeOwnMode(own);
      return chat;
    });
  }

  /** Before a fork is opened: it starts from the bytes its parent was sent. */
  async forked(place: ChatPlace, parentId: string, forkId: string): Promise<void> {
    const state = await readChatState((await place.store.paths(place.cwd, parentId)).dir);
    if (state === null) return;
    const { dir } = await place.store.paths(place.cwd, forkId);
    await madeFolder(this.#host.ctx.storeRoot, dir);
    // What the parent learned after the fork's point is news to the fork.
    const seen = state.start?.index ?? state.seen;
    await writeChatState(dir, { ...state, seen, planning: false }).catch(() => {});
  }

  /** Rewinding the main chat goes on in a fork of it, which is the main chat from then on. */
  async succeed(from: SessionRuntime, to: SessionRuntime): Promise<void> {
    const before = from.dawg;
    const after = to.dawg;
    if (before?.main !== true || after === null) return;
    await this.#roster.store.hold(before.id, (_dawg, nameMain) => nameMain(to.id));
    before.main = false;
    after.main = true;
  }

  /** `session.setMode` in a chat. */
  async setMode(chat: SessionRuntime, dawg: DawgRole, mode: PermissionMode): Promise<void> {
    chat.assertMode(mode);
    await this.#chooseMode(dawg.id, mode as Dawg["mode"], chat);
  }

  async #chooseMode(dawgId: string, mode: Dawg["mode"], here?: SessionRuntime): Promise<void> {
    await this.#roster.store.update(dawgId, { mode });
    this.modeChanged(dawgId, mode, here);
    await this.#roster.changed();
  }

  /**
   * Milestone 3: `dawg.grant`. Checked, written to the record, and in force at once in the chats
   * open here; one open elsewhere takes it at its next turn.
   */
  async grant(dawgId: string, grant: DawgGrant, options: GrantOptions = {}): Promise<DawgGrants> {
    const { dawg, changed } = await giveGrant(
      this.#roster.store,
      dawgId,
      grant,
      this.#places(),
      undefined,
      options,
    );
    return this.#confined(dawgId, dawg.record, changed);
  }

  /** Milestone 9: the data root, which no dawg is granted. */
  get dataRoot(): string {
    return this.#host.ctx.storeRoot;
  }

  /** Milestone 9: confinement's checks of a grant, as `dawg.grant` makes them, giving nothing. */
  async checkGrant(grant: DawgGrant): Promise<void> {
    await checkedGrant(grant, this.#places());
  }

  /** Milestone 3: `dawg.revoke`. It stops working in the chats open here from their next call. */
  async revoke(dawgId: string, grant: DawgGrant): Promise<DawgGrants> {
    const { dawg, changed } = await takeGrant(this.#roster.store, dawgId, grant);
    return this.#confined(dawgId, dawg.record, changed);
  }

  /** Milestone 3: the grants of a dawg, as they are now. */
  async grants(dawgId: string): Promise<DawgGrants> {
    const { record } = await this.#roster.store.get(dawgId);
    return Confinement.of(record, this.#places()).grants();
  }

  async #confined(dawgId: string, record: DawgRecord, changed: boolean): Promise<DawgGrants> {
    if (changed) {
      this.recordChanged(dawgId, record);
      await this.#roster.changed();
    }
    return Confinement.of(record, this.#places()).grants();
  }

  #places() {
    return { dataRoot: this.#host.ctx.storeRoot, homeDir: this.#host.ctx.homeDir };
  }

  /**
   * Milestone 3: this engine changed a dawg's record (a grant, an "always allow"): its chats open
   * here are confined by it from their next call, and look at their MCP servers again.
   */
  recordChanged(dawgId: string, record: DawgRecord): void {
    for (const chat of this.#of(dawgId)) {
      const narrowed = chat.dawg?.takeRecord(record) ?? false;
      chat.confinementChanged(narrowed);
    }
  }

  /** The record's mode changed here: the chats open here have it at once. */
  modeChanged(dawgId: string, mode: Dawg["mode"], here?: SessionRuntime): void {
    for (const chat of this.#of(dawgId)) {
      chat.takeMode(mode, chat === here ? "here" : "elsewhere");
    }
  }

  /**
   * Deletes a dawg: its chats here are closed first, a turn in one interrupted. Refused, with
   * nothing closed, while another process has one open.
   */
  async delete(dawgId: string, options: { forGood?: boolean } = {}): Promise<void> {
    await this.#inTurn(dawgId, async () => {
      const name = await this.#openElsewhere(dawgId);
      if (name !== null) throw refused(CHAT.stillOpen(name));
      for (const chat of this.#of(dawgId)) await chat.closeDeleted();
      await this.#roster.store.delete(dawgId, options);
      this.#stores.delete(dawgId);
      this.#work.forget(dawgId);
    });
  }

  /** The dawg's sessions open here: its chats, and (milestone 6) its runs. */
  #of(dawgId: string): SessionRuntime[] {
    return [...this.#host.openSessions(), ...this.#runs].filter(
      (chat) => chat.dawg?.id === dawgId && !chat.closed,
    );
  }

  /** The dawg's name when a chat with it is open in another process, else null. */
  async #openElsewhere(dawgId: string): Promise<string | null> {
    const stored = await this.#stored(dawgId).catch(() => []);
    if (!stored.some((chat) => chat.open)) return null;
    const { dawgs } = await this.#roster.store.list();
    return dawgs.find(({ record }) => record.id === dawgId)?.record.name ?? dawgId;
  }

  #inTurn<T>(dawgId: string, work: () => Promise<T>): Promise<T> {
    const done = (this.#queues.get(dawgId) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => {});
    this.#queues.set(dawgId, settled);
    void settled.then(() => {
      if (this.#queues.get(dawgId) === settled) this.#queues.delete(dawgId);
    });
    return done;
  }
}

/**
 * What a chat's session shares with every other, less what a chat does without: the status line
 * and the pull request are a project's, and a task that outlives its session is a job, which has
 * its own place and consent (milestone 15).
 */
function chatContext(ctx: EngineContext, store: SessionStore): EngineContext {
  const { durable: _durable, pullRequests: _pullRequests, ...rest } = ctx;
  return {
    ...rest,
    store,
    statusLine: false,
    // Milestone 3: nothing runs outside its sandbox in its folders: git is asked nothing there,
    // for the chat or anything it starts.
    environment: async (input) => ({
      ...(await ctx.environment({ ...input, git: false })),
      git: null,
    }),
  };
}

/** Whether a file is the transcript of this chat of this dawg, by its first record. */
function isChatOf(file: string, dawgId: string, sessionId: string): Promise<boolean> {
  return isSessionOf(file, dawgId, sessionId, CHAT_KIND);
}

/** Whether a file is the transcript of this dawg's session of this kind, by its first record. */
async function isSessionOf(
  file: string,
  dawgId: string,
  sessionId: string,
  kind: string,
): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) return false;
    const buffer = Buffer.alloc(MAX_META_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const [line = ""] = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1);
    const meta = JSON.parse(line) as {
      type?: unknown;
      sessionId?: unknown;
      dawg?: { id?: unknown; kind?: unknown };
    };
    return (
      meta.type === "meta" &&
      meta.sessionId === sessionId &&
      meta.dawg?.id === dawgId &&
      meta.dawg.kind === kind
    );
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}
