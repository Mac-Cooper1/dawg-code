/**
 * A group chat at work (Phase 6, milestone 7; the spec's "Group chats"): one conversation between
 * the person and two to six dawgs, run by this loop, which calls no model itself.
 *
 * - **Kept and watched as a session.** Its conversation is a session's transcript (the person's
 *   messages, and each member's under its name), with its lock, its event log and its `seq`, so a
 *   client opens it, replays it, prompts it, stops it and answers its cards as any session. Its
 *   turn is the rounds after one message.
 * - **Each member speaks as itself**, in a member session of its own (./chats.ts, `openMember`):
 *   its prompt, tools, mode, rules, confinement, memory and budgets. It is given the lines said
 *   since it last spoke (./group-member.ts); its last message joins the group chat under its name,
 *   and its work stays in its session, which the message names for "Show work".
 * - **Who speaks** is ./group-rounds.ts's: the lead or everyone for a message naming nobody, `@`
 *   names bringing teammates in at the next round, the lead closing, passes, `@you`, and the limits
 *   at which the rounds pause. Only the person continues them (`continue`): nothing a member writes
 *   reaches that, and no tool, hook, rule or mode can call it.
 * - **A member's asks** are raised in its own session, which asks as any chat does, and this loop
 *   raises each again here with `askedBy` naming the member; the person's answer here goes back to
 *   the member's session. Nobody else answers them.
 */
import path from "node:path";
import {
  afterTurn,
  type ClientCapabilities,
  continued,
  DAWG_GROUP_LIMITS,
  type DawgGroupEnd,
  type DawgGroupPause,
  type DawgLabel,
  type ElicitationResponse,
  isPass,
  nextStep,
  type PendingRequest,
  type PermissionRequest,
  type PermissionResponse,
  type PlanResponse,
  type PromptInput,
  PromptSchema,
  type QuestionResponse,
  type RoundsGroup,
  type RoundsState,
  type SessionEventName,
  type SessionSnapshot,
  type SessionStatus,
  type SessionSummary,
  type Step,
  type StopReason,
  type SubagentInfo,
  type SubagentLabel,
  startRounds,
} from "@dawg/protocol";
import { errorInfo } from "../loop/errors.ts";
import type { EventFields } from "../loop/types.ts";
import type { EngineContext } from "../runtime/context.ts";
import { RuntimeError } from "../runtime/errors.ts";
import {
  closeUnfinished,
  EventLog,
  type LoggedEvent,
  type ReplayPage,
} from "../runtime/event-log.ts";
import { localDate } from "../runtime/known.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { turnIdFor } from "../runtime/transcript.ts";
import type { SessionRecord, SessionStore, SessionWriter } from "../session/index.ts";
import { SessionStoreError } from "../session/index.ts";
import type { DawgChats, TurnMeter } from "./chats.ts";
import { MEMORY_DIR } from "./folders.ts";
import { type DawgMemberLink, type GroupLine, linesMessage, memberNote } from "./group-member.ts";
import { type GroupState, newGroupState, readGroupState, writeGroupState } from "./group-state.ts";
import type { GroupRecord, GroupStore } from "./group-store.ts";
import { logSummary } from "./memory.ts";
import type { StoredDawg } from "./record.ts";
import { DawgError, type DawgStore } from "./store.ts";
import { GROUPS, type GroupMemberWords, RUNS } from "./words.ts";
import { doingOf } from "./work.ts";

const EVENTS_FILE = "events.jsonl";
const MEMBER_ID = /^member-(\d+)$/;

/** What the engine lends a group chat. */
export interface GroupChatHost {
  ctx: EngineContext;
  groups: GroupStore;
  dawgs: DawgStore;
  chats: DawgChats;
  /** Its conversation's session store. */
  sessions(groupId: string): SessionStore;
  /** Its state changed (working, waiting, paused): the roster looks again. */
  changed(): void;
  /** It closed. */
  closed(chat: GroupChat): void;
}

/** The view of a group chat the roster shows, beside its record. */
export interface GroupChatView {
  state: "resting" | "working" | "needs-you" | "paused";
  stateDetail: string | null;
  pause: DawgGroupPause | null;
  /** Milestone 8: whose ask it waits on, so the roster's row of that dawg opens it. */
  asking: { id: string; name: string } | null;
}

/** An ask raised here, the member session it came from, and the member speaking then. */
type Pending = { ask: PendingRequest; member: SessionRuntime; by: DawgLabel | null };

type Spoken =
  | { kind: "spoke"; text: string }
  | { kind: "passed"; took: boolean }
  | { kind: "failed" }
  | { kind: "skipped" }
  | { kind: "stopped" };

interface Busy {
  turnId: string;
  controller: AbortController;
  done: Promise<void>;
  release(): void;
}

interface Speaking {
  agentId: string;
  member: SessionRuntime;
  controller: AbortController;
  label: DawgLabel & { handle: string };
  /** Its calls in this turn, and what it is doing now, in words. */
  toolUses: number;
  activity: string | null;
}

const refused = (message: string) => new DawgError("InvalidState", message);

function textOf(content: readonly { type: string; text?: string }[]): string {
  return content
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
    .trim();
}

export class GroupChat {
  readonly id: string;
  readonly groupId: string;
  /** Its folder, which a session's summary names as its working directory. */
  readonly cwd: string;
  readonly #host: GroupChatHost;
  readonly #writer: SessionWriter;
  readonly #log: EventLog;
  readonly #dir: string;
  readonly #createdAt: number;
  #record: GroupRecord;
  #state: GroupState;
  readonly #lines: GroupLine[];
  #capabilities: ClientCapabilities;
  #status: {
    status: SessionStatus;
    waitingOn: PendingRequest["kind"] | null;
    message: string | null;
  } = { status: "idle", waitingOn: null, message: null };
  #busy: Busy | null = null;
  #speaking: Speaking | null = null;
  readonly #pending = new Map<string, Pending>();
  #nextAgent = 1;
  #lastActivity: number;
  #closed = false;
  #closing: Promise<void> | null = null;

  private constructor(input: {
    host: GroupChatHost;
    record: GroupRecord;
    writer: SessionWriter;
    log: EventLog;
    dir: string;
    state: GroupState;
    lines: GroupLine[];
    capabilities: ClientCapabilities;
    createdAt: number;
  }) {
    this.#host = input.host;
    this.#record = input.record;
    this.id = input.writer.sessionId;
    this.groupId = input.record.id;
    this.cwd = input.host.groups.folder(input.record.id);
    this.#writer = input.writer;
    this.#log = input.log;
    this.#dir = input.dir;
    this.#state = input.state;
    this.#lines = input.lines;
    this.#capabilities = input.capabilities;
    this.#createdAt = input.createdAt;
    this.#lastActivity = input.host.ctx.clock();
    this.#log.subscribe((event) => input.host.ctx.publish(event));
    for (const event of input.log.all()) {
      if (event.event !== "subagent.updated") continue;
      const agentId = (event.payload as unknown as { agent: SubagentInfo }).agent.agentId;
      const number = Number(MEMBER_ID.exec(agentId)?.[1] ?? 0);
      this.#nextAgent = Math.max(this.#nextAgent, number + 1);
    }
  }

  /** Opens a group chat's conversation for this engine. Refused while another process has it. */
  static async open(
    host: GroupChatHost,
    record: GroupRecord,
    capabilities: ClientCapabilities,
  ): Promise<GroupChat> {
    if (!host.groups.sound(record.id)) throw refused(GROUPS.chatMissing(record.name));
    const sessions = host.sessions(record.id);
    const cwd = host.groups.folder(record.id);
    const writer = await sessions.open(cwd, record.sessionId).catch((error: unknown) => {
      if (error instanceof SessionStoreError && error.code === "locked") {
        throw refused(GROUPS.openElsewhere(record.name));
      }
      if (error instanceof SessionStoreError && error.code === "not-found") {
        throw refused(GROUPS.chatMissing(record.name));
      }
      throw error;
    });
    let log: EventLog | null = null;
    try {
      const { dir } = await sessions.paths(cwd, record.sessionId);
      log = EventLog.open(path.join(dir, EVENTS_FILE), record.sessionId, host.ctx.clock);
      const now = host.ctx.clock();
      // What a crash left at work ended with it.
      closeUnfinished(log, now);
      const members = new Map<string, SubagentInfo>();
      for (const event of log.all()) {
        if (event.event !== "subagent.updated") continue;
        const agent = (event.payload as unknown as { agent: SubagentInfo }).agent;
        members.set(agent.agentId, agent);
      }
      for (const agent of members.values()) {
        if (agent.status !== "queued" && agent.status !== "running") continue;
        log.emit("subagent.updated", {
          agent: { ...agent, status: "stopped", queuePosition: null, endedAt: now, activity: null },
        });
      }
      const { records } = await sessions.read(cwd, record.sessionId);
      const state = (await readGroupState(dir)) ?? newGroupState(record.members);
      return new GroupChat({
        host,
        record,
        writer,
        log,
        dir,
        state,
        lines: linesOf(records),
        capabilities,
        createdAt: Date.parse(writer.snapshot.meta.time) || now,
      });
    } catch (error) {
      log?.close();
      await writer.close().catch(() => {});
      throw error;
    }
  }

  // What clients see ------------------------------------------------------------------------------

  get closed(): boolean {
    return this.#closed;
  }

  get busy(): boolean {
    return this.#busy !== null;
  }

  get activeTurnId(): string | null {
    return this.#busy?.turnId ?? null;
  }

  get lastSeq(): number {
    return this.#log.lastSeq;
  }

  get record(): GroupRecord {
    return this.#record;
  }

  get pause(): DawgGroupPause | null {
    return this.#state.pause;
  }

  /** What the roster shows of it. */
  view(): GroupChatView {
    const asking = [...this.#pending.values()][0];
    if (asking !== undefined) {
      const by = askedByOf(asking.ask);
      return {
        state: "needs-you",
        stateDetail: by === null ? null : GROUPS.asks(by.name),
        pause: null,
        asking: askerOf(asking),
      };
    }
    if (this.#speaking !== null) {
      return { state: "working", stateDetail: this.#status.message, pause: null, asking: null };
    }
    return stateView(this.#state, this.#lastSpeakerName());
  }

  summary(): SessionSummary {
    return {
      id: this.id,
      title: this.#record.name,
      cwd: this.cwd,
      projectDir: this.cwd,
      createdAt: this.#createdAt,
      lastActivityAt: this.#lastActivity,
      status: this.#closed ? "idle" : this.#status.status,
      queuePosition: null,
      mode: "default",
      model: null,
      effort: null,
      archived: false,
      forkedFrom: null,
      lastSeq: this.#log.lastSeq,
      group: { id: this.groupId, pause: this.#state.pause },
    };
  }

  snapshot(): SessionSnapshot {
    return {
      session: this.summary(),
      modelInfo: null,
      additionalDirectories: [],
      tasks: [],
      usage: null,
      pending: [...this.#pending.values()].map(({ ask }) => ask),
      activeTurnId: this.activeTurnId,
      commands: [],
      background: [],
    };
  }

  eventsAfter(afterSeq: number, limit?: number): ReplayPage {
    return this.#log.after(afterSeq, limit);
  }

  /** Every event stored: its turns' prompts are the person's messages, for auto mode's check. */
  personEvents(): readonly LoggedEvent[] {
    return this.#log.all();
  }

  setCapabilities(capabilities: Partial<ClientCapabilities>): void {
    this.#capabilities = { ...this.#capabilities, ...capabilities };
    this.#speaking?.member.setCapabilities(this.#capabilities);
  }

  /**
   * The record changed (the person's `dawg.group.update`): from the next step on. Answers with the
   * sessions of the members it no longer has, which keep nothing of the group chat (review).
   */
  takeRecord(record: GroupRecord): MemberSession[] {
    const before = this.#record;
    this.#record = record;
    if (before.name !== record.name) {
      void this.#writer.setState({ title: record.name }).catch(() => {});
    }
    const gone = dropMembers(this.#state, record.members);
    // Members added since start from the group's note and the last lines.
    for (const id of record.members) {
      if (this.#state.members[id] !== undefined) continue;
      this.#state.members[id] = {
        sessionId: null,
        seen: Math.max(0, this.#lines.length - DAWG_GROUP_LIMITS.newMemberLines),
        logged: null,
        joined: true,
      };
    }
    void this.#saveState();
    return gone;
  }

  /** Every member's session in this group chat, for deleting it with the group chat. */
  memberSessions(): MemberSession[] {
    return sessionsOf(this.#state);
  }

  // The person's acts ------------------------------------------------------------------------------

  /** `session.prompt`: the person's message, and the rounds after it. */
  async prompt(input: PromptInput): Promise<{ turnId: string }> {
    this.#assertOpen();
    if (this.#busy !== null) throw new RuntimeError("SessionBusy", "A turn is already running.");
    const prompt = PromptSchema.parse(input);
    const text = textOf(prompt.content);
    if (text === "") throw new DawgError("InvalidParams", GROUPS.textOnly);
    // Who speaks is worked out before anything is written: a failure here changes nothing.
    const group = await this.#roundsGroup();
    if (this.#busy !== null) throw new RuntimeError("SessionBusy", "A turn is already running.");
    this.#assertMembers(group);
    const busy = this.#begin();
    try {
      // Only the words: a member reads files itself, in its own folders.
      const record = await this.#writer.appendMessage({
        role: "user",
        kind: "prompt",
        content: [{ type: "text", text }],
      });
      busy.turnId = turnIdFor(record.seq);
    } catch (error) {
      this.#end(busy);
      throw error;
    }
    this.#lines.push({ from: null, text });
    // A message starts the rounds again: a pause or a hand-off before it is over.
    this.#state = { ...this.#state, paused: null, pause: null, needsYou: false };
    const rounds = startRounds(text, group);
    this.#emit("turn.started", {
      turnId: busy.turnId,
      prompt: { content: [{ type: "text", text }], mentions: [] },
      command: null,
    });
    void this.#run(busy, rounds);
    return { turnId: busy.turnId };
  }

  /** `dawg.group.continue`: on from where the rounds paused, under the same limits. */
  async continue(): Promise<{ turnId: string }> {
    this.#assertOpen();
    if (this.#busy !== null) throw new RuntimeError("SessionBusy", "A turn is already running.");
    const paused = this.#state.paused;
    if (paused === null) throw refused(GROUPS.nothingPaused(this.#record.name));
    this.#assertMembers(await this.#roundsGroup());
    if (this.#busy !== null) throw new RuntimeError("SessionBusy", "A turn is already running.");
    const busy = this.#begin();
    try {
      const record = await this.#writer.appendMessage({
        role: "user",
        kind: "note",
        content: [{ type: "text", text: GROUPS.continuedNote }],
      });
      busy.turnId = turnIdFor(record.seq);
    } catch (error) {
      this.#end(busy);
      throw error;
    }
    this.#state = { ...this.#state, paused: null, pause: null };
    this.#emit("turn.started", {
      turnId: busy.turnId,
      prompt: { content: [{ type: "text", text: GROUPS.continued }], mentions: [] },
      command: null,
      group: { id: this.groupId, name: this.#record.name, continued: true },
    });
    void this.#run(busy, continued(paused));
    return { turnId: busy.turnId };
  }

  /** Stop: the member speaking stops, and the rounds with it. */
  interrupt(): boolean {
    if (this.#busy === null) return false;
    this.#busy.controller.abort();
    return true;
  }

  /** `subagent.stop` on a member's turn: it stops, and the rounds go on. */
  stopMember(agentId: string): boolean {
    const speaking = this.#speaking;
    if (speaking === null || speaking.agentId !== agentId) return false;
    if (speaking.controller.signal.aborted) return false;
    speaking.controller.abort();
    return true;
  }

  /** Whether a member's turn of this id was ever reported here. */
  hasMember(agentId: string): boolean {
    return this.#log
      .all()
      .some(
        (event) =>
          event.event === "subagent.updated" &&
          (event.payload as unknown as { agent: SubagentInfo }).agent.agentId === agentId,
      );
  }

  /** The member session a request raised here came from, for the host's checks of an answer. */
  memberFor(requestId: string): SessionRuntime | null {
    return this.#pending.get(requestId)?.member ?? null;
  }

  respondPermission(requestId: string, response: PermissionResponse): void {
    this.#answering(requestId, "permission").respondPermission(requestId, response);
  }

  respondQuestion(requestId: string, response: QuestionResponse): void {
    this.#answering(requestId, "question").respondQuestion(requestId, response);
  }

  respondPlan(requestId: string, response: PlanResponse): void {
    this.#answering(requestId, "plan").respondPlan(requestId, response);
  }

  respondElicitation(
    requestId: string,
    response: { action: ElicitationResponse["action"]; content?: Record<string, unknown> },
  ): void {
    this.#answering(requestId, "elicitation").respondElicitation(requestId, response);
  }

  #answering(requestId: string, kind: PendingRequest["kind"]): SessionRuntime {
    const pending = this.#pending.get(requestId);
    if (pending === undefined || pending.ask.kind !== kind) {
      throw new RuntimeError("RequestNotFound", `No open ${kind} request ${requestId}.`);
    }
    return pending.member;
  }

  /** Closes it: the rounds stop first, and their member with them. */
  close(): Promise<void> {
    if (this.#closing !== null) return this.#closing;
    this.#closing = (async () => {
      const busy = this.#busy;
      if (busy !== null) {
        busy.controller.abort();
        await busy.done;
      }
      this.#closed = true;
      this.#log.close();
      await this.#writer.close().catch(() => {});
      this.#host.closed(this);
    })();
    return this.#closing;
  }

  /** Deleted: the rounds stop, then `session.deleted` is its last event. */
  async closeDeleted(): Promise<void> {
    const busy = this.#busy;
    if (busy !== null) {
      busy.controller.abort();
      await busy.done;
    }
    this.#log.emit("session.deleted", {});
    await this.close();
  }

  // The rounds -------------------------------------------------------------------------------------

  #begin(): Busy {
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const busy: Busy = { turnId: "", controller: new AbortController(), done, release };
    this.#busy = busy;
    this.#lastActivity = this.#host.ctx.clock();
    this.#refreshStatus();
    return busy;
  }

  #end(busy: Busy): void {
    if (this.#busy === busy) this.#busy = null;
    busy.release();
    this.#refreshStatus();
    this.#host.changed();
  }

  async #run(busy: Busy, from: RoundsState): Promise<void> {
    const startedAt = this.#host.ctx.clock();
    let state = from;
    let end: DawgGroupEnd = { ended: "done", pause: null };
    let finalText: string | null = null;
    let failure: string | null = null;
    try {
      for (;;) {
        if (busy.controller.signal.aborted) {
          end = { ended: "stopped", pause: null };
          break;
        }
        const group = await this.#roundsGroup();
        const next = nextStep(state, group, this.#record.limits);
        state = next.state;
        const step: Step = next.step;
        if (step.kind === "done") break;
        if (step.kind === "pause") {
          end = { ended: "limit", pause: step.pause };
          this.#state = { ...this.#state, paused: state, pause: step.pause };
          break;
        }
        const spoken = await this.#speak(busy, step, group);
        if (spoken.kind === "stopped") {
          end = { ended: "stopped", pause: null };
          break;
        }
        const said = spoken.kind === "spoke" ? spoken.text : null;
        const took = spoken.kind !== "passed" || spoken.took;
        const after = afterTurn(state, group, step.id, said, took);
        state = after.state;
        if (said !== null) finalText = said;
        if (after.you) {
          end = { ended: "you", pause: null };
          this.#state = { ...this.#state, needsYou: true };
          break;
        }
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      end = { ended: "failed", pause: null };
    }
    await this.#saveState();
    const stopReason: StopReason =
      end.ended === "stopped" ? "interrupted" : end.ended === "failed" ? "error" : "completed";
    this.#emit("turn.finished", {
      turnId: busy.turnId,
      stopReason,
      finalText,
      error: failure === null ? null : errorInfo("other", failure, null, false),
      durationMs: Math.max(0, this.#host.ctx.clock() - startedAt),
      group: end,
    });
    this.#lastActivity = this.#host.ctx.clock();
    this.#end(busy);
  }

  /** The members as the rounds see them now: those whose dawgs are there, with their handles. */
  async #roundsGroup(): Promise<RoundsGroup> {
    const { dawgs, unreadable } = await this.#host.dawgs.list();
    const handles = new Map<string, string>();
    for (const { record } of dawgs) handles.set(record.id, record.handle);
    for (const dawg of unreadable) handles.set(dawg.id, dawg.handle ?? "");
    const members = this.#record.members.filter((id) => handles.has(id));
    const lead =
      this.#record.lead !== null && members.includes(this.#record.lead)
        ? this.#record.lead
        : (members[0] ?? null);
    return { members, lead, answers: this.#record.answers, handles };
  }

  /** One member's turn. */
  async #speak(
    busy: Busy,
    step: Extract<Step, { kind: "speak" }>,
    group: RoundsGroup,
  ): Promise<Spoken> {
    const { ctx } = this.#host;
    const agentId = `member-${this.#nextAgent}`;
    this.#nextAgent += 1;
    const dawg = await this.#host.dawgs.get(step.id).catch(() => null);
    const known = this.#state.members[step.id];
    const label = {
      id: step.id,
      name: dawg?.record.name ?? GROUPS.unavailableName,
      handle: dawg?.record.handle ?? group.handles.get(step.id) ?? "",
    };
    let info: SubagentInfo = {
      agentId,
      sessionId: known?.sessionId ?? this.id,
      agentType: "dawg",
      description: GROUPS.memberDescription(label.name, this.#record.name),
      toolCallId: null,
      turnId: busy.turnId,
      fork: false,
      background: false,
      status: "queued",
      queuePosition: null,
      worktree: null,
      startedAt: ctx.clock(),
      endedAt: null,
      toolUses: 0,
      activity: null,
      result: null,
      error: null,
      member: { ...label, round: step.round, closing: step.closing, passed: null },
    };
    const update = (changes: Partial<SubagentInfo>) => {
      info = { ...info, ...changes };
      this.#emit("subagent.updated", { agent: info });
    };
    const passedOver = (passed: "paused" | "unavailable"): Spoken => {
      update({
        status: "completed",
        endedAt: ctx.clock(),
        member: { ...label, round: step.round, closing: step.closing, passed },
      });
      return { kind: "passed", took: false };
    };
    if (dawg === null) return passedOver("unavailable");
    if (dawg.record.paused) return passedOver("paused");

    // A member added after the group chat began starts from its last lines.
    const joined = known === undefined || known.joined === true;
    const seen = known?.seen ?? Math.max(0, this.#lines.length - DAWG_GROUP_LIMITS.newMemberLines);
    const link: DawgMemberLink = {
      group: { id: this.groupId, name: this.#record.name },
      personEvents: () => this.#log.all(),
    };
    let member: SessionRuntime;
    try {
      member = await this.#host.chats.openMember(step.id, {
        sessionId: known?.sessionId ?? null,
        link,
        capabilities: this.#capabilities,
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      update({
        status: "failed",
        endedAt: ctx.clock(),
        error: errorInfo("other", GROUPS.couldNotSpeak(label.name, why), null, false),
      });
      return { kind: "failed" };
    }
    // A session made now, or one whose first turn never started, has not had the group's note:
    // it goes first. Review: given only once a turn has started with it.
    const first = member.id !== (known?.sessionId ?? null) || known?.noted === false;
    this.#state.members[step.id] = {
      sessionId: member.id,
      seen,
      logged: known?.logged ?? null,
      ...(first ? { noted: false } : {}),
      ...(joined ? { joined: true } : {}),
    };
    await this.#saveState();
    const controller = new AbortController();
    const speaking: Speaking = { agentId, member, controller, label, toolUses: 0, activity: null };
    this.#speaking = speaking;
    update({ sessionId: member.id, status: "running" });
    this.#refreshStatus();
    this.#host.changed();
    const unsay = this.#host.chats.saying(member, step.id, GROUPS.speakingIn(this.#record.name));
    const stopListening = member.subscribe((event) => this.#heard(busy, speaking, event, update));
    const stop = () => controller.abort();
    if (busy.controller.signal.aborted) controller.abort();
    else busy.controller.signal.addEventListener("abort", stop, { once: true });
    const onAbort = () => member.interrupt();
    controller.signal.addEventListener("abort", onAbort, { once: true });
    let meter: TurnMeter | null = null;
    try {
      // Milestone 12: its turn is under its dawg's limits of minutes and tokens, as a handoff's
      // run. Last check: where they cannot be read, its turn does not start.
      try {
        meter = await this.#host.chats.meterTurn(step.id, member, () => member.interrupt());
      } catch (error) {
        const why = RUNS.limitsUnread(error instanceof Error ? error.message : String(error));
        update({
          status: "failed",
          endedAt: ctx.clock(),
          error: errorInfo("other", GROUPS.couldNotSpeak(label.name, why), null, false),
        });
        return { kind: "failed" };
      }
      const members = await this.#membersInWords(group, step.id);
      const message = linesMessage({
        group: this.#record.name,
        lines: this.#lines.slice(seen),
        self: step.id,
        members: new Set(group.members),
        ...(joined ? { joined: { before: seen } } : {}),
      });
      const note = memberNote({
        group: this.#record.name,
        first,
        closing: step.closing,
        members,
        everyone: this.#record.answers === "everyone",
      });
      if (controller.signal.aborted) {
        update({ status: "stopped", endedAt: ctx.clock() });
        return busy.controller.signal.aborted ? { kind: "stopped" } : { kind: "skipped" };
      }
      let outcome: Awaited<ReturnType<SessionRuntime["waitForIdle"]>>;
      try {
        const { turnId } = await member.prompt(
          { content: [{ type: "text", text: message.text }] },
          {
            dawgGroup: {
              group: { id: this.groupId, name: this.#record.name },
              note,
              teammates: message.teammates,
            },
          },
        );
        // Its turn started with the note, and with what it joined to: both are given now.
        const given = this.#state.members[step.id];
        if (given !== undefined) {
          const { noted: _noted, joined: _joined, ...rest } = given;
          this.#state.members[step.id] = rest;
          await this.#saveState();
        }
        const ended = await member.waitForIdle();
        outcome = ended?.turnId === turnId ? ended : null;
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        update({
          status: "failed",
          endedAt: ctx.clock(),
          activity: null,
          error: errorInfo("other", GROUPS.couldNotSpeak(label.name, why), null, false),
        });
        return { kind: "failed" };
      }
      // It saw every line up to now, whatever it said.
      this.#state.members[step.id] = {
        ...(this.#state.members[step.id] ?? { sessionId: member.id, logged: null }),
        seen: this.#lines.length,
      };
      // Milestone 12: stopped at its dawg's limit, which the group chat says.
      if (meter.passed !== null && !controller.signal.aborted) {
        update({
          status: "failed",
          endedAt: ctx.clock(),
          activity: null,
          error: errorInfo("other", GROUPS.couldNotSpeak(label.name, meter.passed), null, false),
        });
        return { kind: "failed" };
      }
      if (controller.signal.aborted || outcome === null || outcome.stopReason === "interrupted") {
        update({ status: "stopped", endedAt: ctx.clock(), activity: null });
        return busy.controller.signal.aborted ? { kind: "stopped" } : { kind: "skipped" };
      }
      if (outcome.stopReason === "error") {
        const why = outcome.error?.message ?? GROUPS.noAnswer(label.name);
        update({
          status: "failed",
          endedAt: ctx.clock(),
          activity: null,
          error: errorInfo("other", GROUPS.couldNotSpeak(label.name, why), null, false),
        });
        return { kind: "failed" };
      }
      const text = outcome.finalText?.trim() ?? "";
      if (text === "" || isPass(text)) {
        update({
          status: "completed",
          endedAt: ctx.clock(),
          activity: null,
          result: text === "" ? null : text,
          member: { ...label, round: step.round, closing: step.closing, passed: "pass" },
        });
        return { kind: "passed", took: true };
      }
      update({ status: "completed", endedAt: ctx.clock(), activity: null, result: text });
      await this.#said(label, agentId, member.id, busy.turnId, text);
      this.#state.members[step.id] = {
        ...(this.#state.members[step.id] ?? { sessionId: member.id, logged: null }),
        seen: this.#lines.length,
      };
      await this.#logged(step.id, group);
      return { kind: "spoke", text };
    } finally {
      meter?.stop();
      busy.controller.signal.removeEventListener("abort", stop);
      controller.signal.removeEventListener("abort", onAbort);
      stopListening();
      unsay();
      // What it still asks goes with it.
      for (const [requestId, pending] of this.#pending) {
        if (pending.member === member) this.#resolve(requestId, "cancelled", null);
      }
      await member.close().catch(() => {});
      if (this.#speaking === speaking) this.#speaking = null;
      this.#refreshStatus();
      this.#host.changed();
    }
  }

  /** A member's message joins the group chat, under its name. */
  async #said(
    label: DawgLabel & { handle: string },
    agentId: string,
    sessionId: string,
    turnId: string,
    text: string,
  ): Promise<void> {
    const messageId = this.#host.ctx.newId("message");
    this.#emit("message.started", {
      turnId,
      messageId,
      dawg: { ...label, agentId, sessionId },
    });
    this.#emit("message.finished", { turnId, messageId, text, reasoning: null, toolCalls: [] });
    await this.#writer.append({
      type: "assistant",
      message: { role: "assistant", content: text, toolCalls: [] },
      dawg: { id: label.id, name: label.name, handle: label.handle },
    });
    this.#lines.push({ from: { id: label.id, name: label.name, handle: label.handle }, text });
    this.#lastActivity = this.#host.ctx.clock();
    this.#host.chats.spoke({
      dawgId: label.id,
      group: this.#record.name,
      time: this.#lastActivity,
    });
  }

  /** Its work log gets one line a day for each group chat it spoke in. Never throws. */
  async #logged(dawgId: string, group: RoundsGroup): Promise<void> {
    const now = this.#host.ctx.clock();
    const day = localDate(now);
    const known = this.#state.members[dawgId];
    if (known === undefined || known.logged === day) return;
    this.#state.members[dawgId] = { ...known, logged: day };
    const { dawgs } = await this.#host.dawgs.list().catch(() => ({ dawgs: [] as StoredDawg[] }));
    const others = group.members
      .filter((id) => id !== dawgId)
      .flatMap((id) => dawgs.find(({ record }) => record.id === id)?.record.name ?? []);
    const memory = path.join(this.#host.dawgs.folder(dawgId), MEMORY_DIR);
    await logSummary(this.#host.ctx.storeRoot, memory, {
      title: GROUPS.logTitle(this.#record.name),
      summary: GROUPS.logEntry(this.#record.name, others),
      time: now,
    }).catch(() => {});
    await this.#saveState();
  }

  /** What a member reads of the members: each one's handle, name, role and description. */
  async #membersInWords(group: RoundsGroup, self: string): Promise<GroupMemberWords[]> {
    const { dawgs } = await this.#host.dawgs.list();
    return group.members.flatMap((id) => {
      const record = dawgs.find(({ record }) => record.id === id)?.record;
      if (record === undefined) return [];
      return [
        {
          name: record.name,
          handle: record.handle,
          role: record.role,
          description: record.description,
          lead: id === group.lead,
          self: id === self,
        },
      ];
    });
  }

  /** What the member session says: its work, and its asks, raised here again under its name. */
  #heard(
    busy: Busy,
    speaking: Speaking,
    event: LoggedEvent,
    update: (changes: Partial<SubagentInfo>) => void,
  ): void {
    const payload = event.payload as Record<string, unknown>;
    const turnId = busy.turnId;
    const askedBy = speaking.label;
    switch (event.event) {
      case "tool.started": {
        // Review: in the roster's words, never the model's own text (a command, a path).
        speaking.activity = doingOf(String(payload.toolName), payload.input);
        speaking.toolUses += 1;
        update({ activity: speaking.activity, toolUses: speaking.toolUses });
        this.#refreshStatus();
        return;
      }
      case "permission.requested": {
        const request = payload.request as PermissionRequest;
        this.#raise(speaking.member, {
          kind: "permission",
          turnId,
          request: { ...request, askedBy: request.askedBy ?? askedBy },
        });
        return;
      }
      case "question.asked":
        this.#raise(speaking.member, {
          kind: "question",
          turnId,
          requestId: String(payload.requestId),
          toolCallId: String(payload.toolCallId),
          questions: payload.questions as Extract<
            PendingRequest,
            { kind: "question" }
          >["questions"],
          askedBy,
        });
        return;
      case "plan.proposed":
        this.#raise(speaking.member, {
          kind: "plan",
          turnId,
          requestId: String(payload.requestId),
          toolCallId: String(payload.toolCallId),
          plan: String(payload.plan),
          planPath: (payload.planPath as string | null) ?? null,
          modeBeforePlan:
            (payload.modeBeforePlan as Extract<
              PendingRequest,
              { kind: "plan" }
            >["modeBeforePlan"]) ?? null,
          askedBy,
        });
        return;
      case "elicitation.requested": {
        const { sessionId: _s, seq: _q, time: _t, ...fields } = payload;
        this.#raise(speaking.member, {
          ...(fields as Omit<Extract<PendingRequest, { kind: "elicitation" }>, "kind">),
          kind: "elicitation",
          turnId,
          agent: memberAgent(
            askedBy.name,
            speaking.member.id,
            this.#record.name,
            fields.agent as SubagentLabel | null | undefined,
          ),
        });
        return;
      }
      case "request.resolved": {
        const requestId = String(payload.requestId);
        if (!this.#pending.has(requestId)) return;
        this.#resolve(
          requestId,
          payload.outcome === "answered" ? "answered" : "cancelled",
          payload.response ?? null,
        );
        return;
      }
      default:
        return;
    }
  }

  #raise(member: SessionRuntime, ask: PendingRequest): void {
    const requestId = ask.kind === "permission" ? ask.request.requestId : ask.requestId;
    // Milestone 8: asks are raised while a member speaks; which one, for the roster.
    this.#pending.set(requestId, { ask, member, by: this.#speaking?.label ?? null });
    const { kind: _kind, ...fields } = ask;
    const event =
      ask.kind === "permission"
        ? "permission.requested"
        : ask.kind === "question"
          ? "question.asked"
          : ask.kind === "plan"
            ? "plan.proposed"
            : "elicitation.requested";
    this.#emit(event, fields as never);
    this.#refreshStatus();
    this.#host.changed();
  }

  #resolve(requestId: string, outcome: "answered" | "cancelled", response: unknown): void {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    this.#pending.delete(requestId);
    this.#emit("request.resolved", {
      kind: pending.ask.kind,
      turnId: pending.ask.turnId,
      requestId,
      outcome,
      response: response as never,
    } as never);
    this.#refreshStatus();
    this.#host.changed();
  }

  // Internals ----------------------------------------------------------------------------------------

  #emit<E extends SessionEventName>(event: E, fields: EventFields<E>): void {
    if (this.#closed) return;
    this.#log.emit(event, fields);
  }

  /** `session.status`, when it changed: working with who speaks and what it does, or waiting. */
  #refreshStatus(): void {
    if (this.#closed) return;
    const first = [...this.#pending.values()][0];
    const status: SessionStatus =
      this.#busy === null ? "idle" : first !== undefined ? "waiting" : "working";
    const speaking = this.#speaking;
    const message =
      status !== "working" || speaking === null
        ? null
        : speaking.activity === null
          ? GROUPS.speaking(speaking.label.name)
          : GROUPS.speakingAt(speaking.label.name, speaking.activity);
    const waitingOn = status === "waiting" ? (first?.ask.kind ?? null) : null;
    const now = this.#status;
    if (now.status === status && now.waitingOn === waitingOn && now.message === message) return;
    this.#status = { status, waitingOn, message };
    this.#log.emit("session.status", { status, waitingOn, message, queuePosition: null });
  }

  #lastSpeakerName(): string | null {
    const last = [...this.#lines].reverse().find((line) => line.from !== null);
    return last?.from?.name ?? null;
  }

  async #saveState(): Promise<void> {
    await writeGroupState(this.#dir, this.#state).catch(() => {});
  }

  /**
   * Review: read-only with fewer than two members whose dawgs are there, as the roster counts them,
   * whoever deleted the others (`dawg dawgs rm` in a terminal leaves the record as it was).
   */
  #assertMembers(group: RoundsGroup): void {
    if (group.members.length < DAWG_GROUP_LIMITS.minMembers) {
      throw refused(GROUPS.readOnly(this.#record.name));
    }
  }

  #assertOpen(): void {
    if (this.#closed || this.#closing !== null) {
      throw new RuntimeError("InvalidState", `Session ${this.id} is closed.`);
    }
  }
}

/** A member's session in a group chat, by its dawg. */
export interface MemberSession {
  dawgId: string;
  sessionId: string;
}

/** The members' sessions a group chat's state names. */
export function sessionsOf(state: GroupState): MemberSession[] {
  return Object.entries(state.members).flatMap(([dawgId, member]) =>
    member.sessionId === null ? [] : [{ dawgId, sessionId: member.sessionId }],
  );
}

/** Takes out of the state the members no longer among `members`, and answers with their sessions. */
export function dropMembers(state: GroupState, members: readonly string[]): MemberSession[] {
  const gone: MemberSession[] = [];
  for (const [dawgId, member] of Object.entries(state.members)) {
    if (members.includes(dawgId)) continue;
    delete state.members[dawgId];
    if (member.sessionId !== null) gone.push({ dawgId, sessionId: member.sessionId });
  }
  return gone;
}

/** The lines of a group chat from its transcript: the person's messages and the members'. */
function linesOf(records: readonly SessionRecord[]): GroupLine[] {
  const lines: GroupLine[] = [];
  for (const record of records) {
    if (record.type === "user") {
      const text = textOf(record.message.content);
      if (text !== "") lines.push({ from: null, text });
    } else if (record.type === "assistant" && record.dawg !== undefined) {
      lines.push({ from: record.dawg, text: record.message.content });
    }
  }
  return lines;
}

/** The roster's view of a group chat that is not at work, from what it kept. */
export function stateView(state: GroupState | null, lastSpeaker: string | null): GroupChatView {
  if (state?.pause != null) {
    const pause = state.pause;
    return { state: "paused", stateDetail: GROUPS.paused(pause), pause, asking: null };
  }
  if (state?.needsYou === true) {
    return {
      state: "needs-you",
      stateDetail: lastSpeaker === null ? null : GROUPS.handedToYou(lastSpeaker),
      pause: null,
      asking: null,
    };
  }
  return { state: "resting", stateDetail: null, pause: null, asking: null };
}

/**
 * Review: whose request for input an MCP server's is, in the group chat: the member's, by its name,
 * though one of its subagents' calls raised it (said in the description); a teammate's whose run
 * the member handed work to keeps the teammate's.
 */
export function memberAgent(
  name: string,
  sessionId: string,
  group: string,
  agent: SubagentLabel | null | undefined,
): SubagentLabel {
  // Second look: a teammate's run that the member handed work to has its own label, by the
  // teammate's name, and its ask is the teammate's (as its permission requests' `askedBy` are).
  if (agent?.agentType === "dawg") return agent;
  const about = GROUPS.memberDescription(name, group);
  return {
    agentId: name,
    sessionId,
    agentType: "dawg",
    description: agent == null ? about : `${about}: ${agent.agentType}, ${agent.description}`,
  };
}

/**
 * Milestone 8: the dawg whose ask it is, by its id, for the roster's row of that dawg to open the
 * group chat: the one a request names, else the member speaking when it was raised. A form an MCP
 * server of a teammate's run raised names no id: none, rather than the wrong dawg.
 */
function askerOf({ ask, by }: Pending): { id: string; name: string } | null {
  const named =
    ask.kind === "permission"
      ? (ask.request.askedBy ?? by)
      : ask.kind === "elicitation"
        ? ask.agent == null || ask.agent.agentId === by?.name
          ? by
          : null
        : (ask.askedBy ?? by);
  return named === null ? null : { id: named.id, name: named.name };
}

/** Who asks, by name, for the roster's line. */
function askedByOf(ask: PendingRequest): { name: string } | null {
  if (ask.kind === "permission") return ask.request.askedBy ?? null;
  if (ask.kind === "elicitation") return ask.agent == null ? null : { name: ask.agent.agentId };
  return ask.askedBy ?? null;
}
