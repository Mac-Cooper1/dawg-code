/**
 * Handoffs that wait (Phase 6, milestone 6; the spec's "Handoffs"): one dawg hands part of the
 * person's work to a teammate, waits for its answer and brings the answers together.
 *
 * - **Whose work it is.** The work is a run of the teammate: a session of its own, in its own
 *   folder (`<id>/runs/`), with its instructions, memory, home, mode, rules, grants and
 *   confinement (./chats.ts, `openRun`). Nothing of the sender's is lent. The sender's call waits
 *   and lends its seat, as for a foreground subagent; the teammate's last message is the result.
 * - **Whose word it is.** The message reaches the teammate as another dawg's words, by name, in a
 *   note of dawg-code's own before it (`HANDOFFS.fromTeammate`): never the person's word, and never
 *   read as theirs by auto mode's check (`turn.started.dawgRun`). The run's turn begins marked as
 *   holding text from outside (../runtime/session.ts), as the sender's turn is once the answer is in.
 * - **Who may hand work to whom** is the sender's grant (`grants.dawgs`). With none, the first
 *   handoff raises a card that only the person answers: it is raised here, not by the permission
 *   check, so no rule, hook, mode or auto mode's check ever sees it. "Always" keeps the grant in
 *   the sender's record. With nobody to ask, the handoff is refused.
 * - **Asks** of the run go to the chat that started the chain (`AskTarget`), under the teammate's
 *   name, and are the person's to answer. Questions and plans are not raised in a run.
 * - **Limits** (the spec's "Budgets"): a chain is everything one turn of the person's sets off. A
 *   run started by a handoff cannot hand off again unless the person raised the hops; no dawg is
 *   handed work twice in one chain; a chain makes eight handoffs at most; a handoff still in line
 *   for its teammate after the wait limit returns to its sender. A paused teammate refuses.
 *
 * Each handoff is listed among the sender session's subagents (`subagent.updated` with
 * `SubagentInfo.dawg`), so its row, the Tasks pane and "Show work" follow it as they follow a
 * subagent. The subagent manager leaves those entries to this class (../agents/manager.ts).
 *
 * Milestone 14:
 * - **Not waiting** (`wait: false`). The same checks, card, chain and limits as a handoff that
 *   waits; then the message goes to the teammate's inbox with its chain (`HandoffTeam.leave`), and
 *   the call returns at once. The runner runs it as the teammate's own (./runner.ts), and the
 *   sender hears of its report when it ends (./wakes.ts).
 * - **A Workflow's step** (`agent()`'s `dawg`, `step`): a handoff that waits, held by the workflow
 *   rather than the sender's turn. In a dawg's session it is under that dawg's grants, card and the
 *   chain of the turn that started the workflow. In a coding session (no record: the person's own
 *   session) the workflow is the person's, so no grant is asked for; the chain's limits hold.
 */
import {
  askedText,
  DAWG_CHAIN_LIMITS,
  type Dawg,
  type DawgLabel,
  type DawgRun,
  type DawgRunInfo,
  type ElicitationResponse,
  type PermissionMode,
  type PermissionRequest,
  type PermissionResponse,
  type SubagentInfo,
  type SubagentLabel,
  visibleLine,
} from "@dawg/protocol";
import { activityOf } from "../agents/manager.ts";
import { type Seat, seatsFor } from "../agents/seats.ts";
import type { RequestPriority } from "../contracts/model.ts";
import type { AnyTool, ElicitationRequest, ToolContext, ToolOutput } from "../contracts/tools.ts";
import { redactPaths } from "../host/errors.ts";
import type { Emit } from "../loop/types.ts";
import type { SlotScheduler } from "../model/slots.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { TurnOutcome } from "../runtime/types.ts";
import { newSessionId } from "../session/index.ts";
import type { AgentOutcome, AgentProgress, WorkflowAgentRequest } from "../workflows/run.ts";
import { type ChainState, type DawgChainRecords, newChainId } from "./chain-record.ts";
import type { InboxHandoff } from "./inbox.ts";
import type { TeammateLines } from "./line.ts";
import type { DawgRecord } from "./record.ts";
import type { DawgStore } from "./store.ts";
import { DAWG_LIST, DAWG_SEND, mayHandTo, teamList } from "./team.ts";
import { HANDOFFS, JOBS, NO_WAIT, RUNS } from "./words.ts";

/** Where a dawg session's handoffs are found by its tools (`ToolContext.state`). */
export const HANDOFFS_STATE_KEY = "dawgs.handoffs";

/** The longest a handoff waits in line, and an ask of its run for an answer, by default. */
export const HANDOFF_WAIT_MS = DAWG_CHAIN_LIMITS.waitMinutes * 60_000;

/**
 * Review: the longest any wait may be set to, a week. A timer of more than 2^31 - 1 ms fires at
 * once, so a limit the person set larger is this one.
 */
export const MAX_WAIT_MS = 7 * 24 * 60 * 60_000;

/** A wait limit as it is used: within a week, and at least one millisecond. */
export function waitLimit(ms: number): number {
  return Number.isFinite(ms) ? Math.min(Math.max(1, Math.round(ms)), MAX_WAIT_MS) : HANDOFF_WAIT_MS;
}

/** Milestone 19: the wait of a run nobody can be asked in (./runner.ts, `runOne`): none. */
export const NO_WAIT_MS = 0;

/** A wait in minutes, as its refusal says it; null where nobody was there to wait for. */
export function waitedMinutes(waitMs: number): number | null {
  return waitMs <= waitLimit(NO_WAIT_MS) ? null : Math.round(waitMs / 60_000);
}

/** A handoff's id in its sender's session, beside the subagents' `agent-N`. */
const HANDOFF_ID = /^handoff-(\d+)$/;

/**
 * Milestone 14: the chains of a session's latest turns. A workflow's steps join the chain of the
 * turn that started it, which may no longer be the latest.
 */
const KEPT_CHAINS = 32;

/**
 * Where a chain's asks go: the chat that started it. Asks raised there are the person's to answer,
 * under the name of the dawg whose call it is.
 */
export interface AskTarget {
  readonly sessionId: string;
  canAsk(): boolean;
  /**
   * `turnId` (milestone 14): the turn of the chain the ask is for, when that turn may have ended
   * (a Workflow's step goes on after it): the ask is raised under it.
   */
  ask(
    request: PermissionRequest,
    signal: AbortSignal,
    turnId?: string | null,
  ): Promise<PermissionResponse>;
  /** Second look: the chat's mode now, by which its chain's cards are judged. */
  mode(): PermissionMode;
  /**
   * Review: the answer to this call's card as it was raised before a restart, which the person
   * answers once the chat is open again; null when there is none. Taken once, and only by the
   * chat's own call of that id, from that sender to that teammate (second look).
   */
  restored?(
    toolCallId: string,
    teammateId: string,
    senderId: string,
  ): ((signal: AbortSignal) => Promise<PermissionResponse>) | null;
  /** Second look: a card brought back that the chat's own call did not take goes, granting nothing. */
  dropRestored?(toolCallId: string): void;
  /** An MCP server's request for input during a run's call, labelled with it. Absent: nobody. */
  elicit?(
    request: ElicitationRequest,
    signal: AbortSignal,
    label: SubagentLabel,
    turnId?: string | null,
  ): Promise<ElicitationResponse>;
  /** The events holding the person's messages, for auto mode's check of a run's calls. */
  personEvents(): readonly LoggedEvent[];
}

/** A chain: everything one turn of the person's sets off, however far it is handed on. */
export interface Chain {
  readonly target: AskTarget;
  /** The dawgs in it: the one whose chat started it, and every one handed work since. */
  readonly dawgs: Set<string>;
  /** Handoffs made in it so far. */
  handoffs: number;
  /** How far it may reach, and how many handoffs it may make, as they were when it began. */
  readonly hops: number;
  readonly most: number;
  /**
   * Milestone 14: the turn it is of, under which its asks are raised in its chat, also once that
   * turn has ended (a Workflow's steps go on after it). Absent for a run nobody watches.
   */
  readonly turnId?: string | null;
  /**
   * Milestone 14 (second look): its id, from its first handoff that did not wait on: its record on
   * disk (./chain-record.ts) is then read and changed with each handoff in it, wherever made.
   */
  id?: string;
}

/**
 * Milestone 14 (review): a chain carried to the turn a report wakes, which goes on in it: the
 * chain itself when this engine has it, else what it held when the run ended.
 */
export interface CarriedChain {
  readonly live: Chain | null;
  readonly hops: number;
  readonly most: number;
  readonly handoffs: number;
  readonly dawgs: readonly string[];
  /** Second look: its id, where it has a record. */
  readonly id?: string;
}

/** A chain as it is carried on: itself, and what it holds now. */
export function carriedOf(chain: Chain, live: Chain | null = null): CarriedChain {
  return {
    live,
    hops: chain.hops,
    most: chain.most,
    handoffs: chain.handoffs,
    dawgs: [...chain.dawgs],
    ...(chain.id === undefined ? {} : { id: chain.id }),
  };
}

/** Second look: what a chain's record holds, taken into the chain here. */
export function absorb(chain: Chain, kept: ChainState | null): void {
  if (kept === null) return;
  for (const dawg of kept.dawgs) chain.dawgs.add(dawg);
  if (kept.handoffs > chain.handoffs) chain.handoffs = kept.handoffs;
}

function stateOf(chain: Chain): ChainState {
  return {
    hops: chain.hops,
    most: chain.most,
    handoffs: chain.handoffs,
    dawgs: [...chain.dawgs],
  };
}

/** What a run's session is given: where its asks go, and the chain it is part of. */
export interface DawgRunLink {
  readonly chain: Chain;
  /** Handoffs from the chat to this run: 1 for a run the chat's dawg started. */
  readonly depth: number;
  readonly run: DawgRun;
  /** What its first turn is told before the message (`HANDOFFS.fromTeammate`). */
  readonly note: string;
  /** Its label in the chat that started the chain. */
  readonly label: DawgLabel;
  /** What it was asked, cut as a field carries it. */
  readonly asked: string;
  /** The longest one of its asks waits for an answer. */
  readonly waitMs: number;
  /**
   * Milestone 14: the runner holds this run, with nobody there (./unattended.ts): its asks are
   * raised in it. It may be a handoff that did not wait, deeper in its chain than the first.
   */
  readonly unattended?: boolean;
}

/** What the engine lends every dawg session's handoffs (./chats.ts). */
export interface HandoffTeam {
  readonly store: DawgStore;
  /** Every dawg as the roster shows it now. */
  team(): Promise<Dawg[]>;
  /** How far a chain reaches: the Dawgs settings' hops, or the default when they cannot be read. */
  hops(): Promise<number>;
  readonly lines: TeammateLines;
  /** Opens a run of a teammate, in its folder, as its own. */
  openRun(
    teammateId: string,
    link: DawgRunLink,
    priority?: RequestPriority,
  ): Promise<SessionRuntime>;
  /** A dawg's record changed here (a grant given at the card): its open sessions take it. */
  recordChanged(dawgId: string, record: DawgRecord): void;
  /**
   * The roster's line for a session while it works ("Working for Rex", "Waiting for Scout"), until
   * the function returned is called.
   */
  saying(session: SessionRuntime, dawgId: string, line: string): () => void;
  /** A run ended: its teammate's work log, and a note for its chats. Never throws. */
  ran(entry: RanEntry): Promise<void>;
  /**
   * Milestone 12: a handoff's run is a run, under the teammate's budgets (./runner.ts): refused
   * when its day or its home is over a limit; else measured while it works, and reported.
   */
  account?(
    teammateId: string,
    run: DawgRun,
    asked: string,
  ): Promise<RunAccount | { refused: string }>;
  /**
   * Milestone 14: leaves a handoff that does not wait in the teammate's inbox, with its chain, for
   * the runner to run as the teammate's own. Absent: nothing can be left from here.
   */
  leave?(
    teammateId: string,
    message: string,
    run: DawgRun,
    handoff: InboxHandoff,
    /** The chain itself, which the run shares when this engine runs it. */
    live?: Chain,
  ): Promise<DawgRunInfo>;
  /** Milestone 14: hears of each change to a dawg's runs, until the function returned is called. */
  followRuns?(dawgId: string, listener: () => void): () => void;
  /** Milestone 14 (second look): the chains' records, for a chain with work in an inbox. */
  readonly chains?: DawgChainRecords;
  /** Milestone 14: where a run left in a dawg's inbox is now, and the runs ahead of it; or null. */
  runPlace?(dawgId: string, runId: string): Promise<{ run: DawgRunInfo; ahead: number } | null>;
  /** A run's live session, while one is open here. */
  runOf?(sessionId: string): SessionRuntime | undefined;
  /**
   * Milestone 14 (review): stops a run left in a dawg's inbox, or takes it out before it starts,
   * as `dawg.stop` does. False when it had ended, or another process holds it.
   */
  stopRun?(dawgId: string, runId: string): Promise<boolean>;
  /**
   * Milestone 14: the reports of work a session handed over without waiting that ended while it
   * was closed here, for its next turn; each taken once.
   */
  woken?(sessionId: string): string[];
}

/** Milestone 12: one run's budgets and report (./runner.ts). */
export interface RunAccount {
  /** Measures the run's work; `onLimit` is called once, when it passes one. */
  watch(run: SessionRuntime, onLimit: () => void): void;
  /** The limit it passed, in words for the sender; null while it has not. */
  readonly passed: string | null;
  /** Its report, once it has ended. Never throws. */
  end(ended: {
    sessionId: string;
    outcome: RanEntry["outcome"];
    why: string | null;
    answer: string | null;
  }): Promise<void>;
}

export interface RanEntry {
  dawgId: string;
  /** The teammate that handed it the work; milestone 12: null for a message sent from elsewhere. */
  from: DawgLabel | null;
  asked: string;
  /** Milestone 12: `needs-you` for a run nobody watched that left something for the person. */
  outcome: "finished" | "limit" | "failed" | "stopped" | "needs-you";
  /** Why it failed. */
  why: string | null;
  time: number;
  /** Milestone 15: a job's run: the job, by its name. */
  job?: { name: string };
}

/** What a dawg session lends its handoffs (../runtime/session.ts). */
export interface HandoffHost {
  readonly sessionId: string;
  /**
   * The dawg whose session it is, as last read. Milestone 14: null for the person's own coding
   * session, whose Workflows alone hand steps to dawgs.
   */
  record(): DawgRecord | null;
  /** The session, for the roster's line while it waits. */
  readonly session: SessionRuntime;
  readonly team: HandoffTeam;
  /** For a chat: where its turns' asks go. A run hands on its own chain instead. */
  readonly target: AskTarget;
  /** For a run: the chain it is part of. */
  readonly link: DawgRunLink | null;
  readonly emit: Emit;
  now(): number;
  newId(kind: "request"): string;
  activeTurnId(): string | null;
  closed(): boolean;
  storedEvents(): readonly LoggedEvent[];
  scheduler(): SlotScheduler | null;
  readonly priority?: RequestPriority;
  /**
   * Milestone 14 (second look): the priority of what a turn started, where it is not the
   * session's: a dawg's woken turn is background work, its handoffs and its workflows' steps too.
   */
  priorityOf?(turnId: string | null): RequestPriority;
  /** The longest a handoff waits in line, and its run's asks. */
  readonly waitMs: number;
}

interface Handoff {
  info: SubagentInfo;
  controller: AbortController | null;
  /** How its run ended, for the teammate's log; absent while it has not, or never ran. */
  ended?: RanEntry["outcome"];
  /**
   * Milestone 14: a Workflow's step is shown with its workflow, through this, and is no row of
   * the session's own.
   */
  progress: ((update: AgentProgress) => void) | null;
}

/**
 * What one handoff is asked from: a call of DawgSend, or (milestone 14) a Workflow's step. The
 * checks and the card are the same for both.
 */
interface Call {
  signal: AbortSignal;
  toolCallId: string;
  mode(): PermissionMode;
  /** The turn whose chain it joins. */
  turnId: string | null;
  /** A Workflow's step: it holds its run itself, and its sender's turn is not waiting. */
  step: WorkflowAgentRequest | null;
  /**
   * Milestone 14 (review): the dawg this step was handed to before, when the workflow restarts it:
   * it is in the chain and counted already, so it is not refused as handed work twice.
   */
  again?: string;
}

/** How the person let a handoff go ahead: the sender's grant, or a yes on its card. */
type Consent = InboxHandoff["consent"];

export interface DawgSendInput {
  to: string;
  message: string;
  wait?: boolean;
}

type Teammate = { record: DawgRecord } | { problem: string };

function text(content: string, isError = false): ToolOutput {
  return { content: [{ type: "text", text: content }], ...(isError ? { isError: true } : {}) };
}

/** A dawg as a field names it: its handle too, since names need not be unique (review). */
function labelOf(record: DawgRecord): DawgLabel {
  return { id: record.id, name: record.name, handle: record.handle };
}

function clock(time: number): string {
  const at = new Date(time);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** The handoffs of one dawg session: its chat, or a run it does for a teammate. */
export class DawgHandoffs {
  readonly #host: HandoffHost;
  readonly #handoffs = new Map<string, Handoff>();
  /**
   * The chains of a chat's latest turns, by turn; a run has the one it was started in. Kept as each
   * is being made, so calls of one reply that ask at once share it.
   */
  readonly #chains = new Map<string | null, Promise<Chain>>();
  #next = 1;
  #closing = false;
  /**
   * Milestone 14 (review): in a coding session, the dawgs the person let its workflows hand steps
   * to, for the rest of the session.
   */
  readonly #stepsAllowed = new Set<string>();
  /** Milestone 14 (review): each workflow step handed over, by run and place, and to whom. */
  readonly #stepsHanded = new Map<string, string>();
  /** Milestone 14: the rows of handoffs that did not wait whose runs are followed, by row. */
  readonly #following = new Map<string, () => void>();
  /**
   * What a call does before its run, one call at a time in the order they came: the checks, and
   * the person's card. So of the calls of one reply, the first are handed over when a limit
   * comes, and the person sees one card at a time. The runs then go on side by side.
   */
  #before: Promise<unknown> = Promise.resolve();

  constructor(host: HandoffHost) {
    this.#host = host;
    // Rebuilt from the stored events: one left in line or at work when the session stopped ended.
    const latest = new Map<string, SubagentInfo>();
    for (const event of host.storedEvents()) {
      if (event.event !== "subagent.updated") continue;
      const info = (event.payload as unknown as { agent: SubagentInfo }).agent;
      if (info.dawg !== undefined) latest.set(info.agentId, info);
    }
    for (const info of latest.values()) {
      const number = Number(HANDOFF_ID.exec(info.agentId)?.[1] ?? 0);
      this.#next = Math.max(this.#next, number + 1);
      const handoff: Handoff = { info, controller: null, progress: null };
      this.#handoffs.set(info.agentId, handoff);
      const going = info.status === "queued" || info.status === "running";
      // Milestone 14: one that did not wait went on without this session: it is followed again.
      if (going && info.background && info.dawg?.runId !== undefined) {
        this.#followLeft(handoff);
        continue;
      }
      if (going) {
        this.#update(handoff, {
          status: "stopped",
          queuePosition: null,
          endedAt: host.now(),
          activity: null,
        });
      }
    }
  }

  /** The session's `DawgList` and `DawgSend`. */
  static readonly tools: readonly AnyTool[] = [makeDawgListTool(), makeDawgSendTool()];

  /**
   * Milestone 14 (review): the turn a teammate's report woke goes on in the chain the work was
   * handed over in: its handoffs count there, and no dawg already in it is handed work again. So
   * one message of the person's cannot set off handoffs without end, report after report.
   */
  continueChain(turnId: string, carried: CarriedChain): void {
    const host = this.#host;
    const { live } = carried;
    const chain: Chain =
      live === null
        ? {
            target: host.target,
            turnId,
            dawgs: new Set(carried.dawgs),
            handoffs: carried.handoffs,
            hops: carried.hops,
            most: carried.most,
            ...(carried.id === undefined ? {} : { id: carried.id }),
          }
        : {
            // This turn's place to ask; the chain's dawgs and count are its own.
            target: host.target,
            turnId,
            get dawgs() {
              return live.dawgs;
            },
            get handoffs() {
              return live.handoffs;
            },
            set handoffs(count: number) {
              live.handoffs = count;
            },
            get id() {
              return live.id;
            },
            set id(id: string | undefined) {
              live.id = id;
            },
            hops: live.hops,
            most: live.most,
          };
    this.#chains.set(turnId, Promise.resolve(chain));
  }

  /** Every handoff of the session, oldest first. */
  list(): SubagentInfo[] {
    return [...this.#handoffs.values()].map(({ info }) => ({ ...info }));
  }

  has(agentId: string): boolean {
    return this.#handoffs.has(agentId);
  }

  /**
   * Stops one handoff's run (the Tasks pane). False when it had ended. Milestone 14 (review): one
   * that did not wait is the runner's, stopped by its run, wherever it is; false when another
   * process holds it.
   */
  stop(agentId: string): boolean | Promise<boolean> {
    const handoff = this.#handoffs.get(agentId);
    const dawg = handoff?.info.dawg;
    if (handoff?.info.background === true && dawg?.runId !== undefined) {
      const { status } = handoff.info;
      const team = this.#host.team;
      if ((status !== "queued" && status !== "running") || team.stopRun === undefined) return false;
      return team.stopRun(dawg.id, dawg.runId).catch(() => false);
    }
    if (handoff?.controller == null || handoff.controller.signal.aborted) return false;
    handoff.controller.abort();
    return true;
  }

  /** The session closes: every handoff still waiting or at work is stopped. */
  close(): void {
    this.#closing = true;
    for (const { controller } of this.#handoffs.values()) controller?.abort();
    // Milestone 14: runs that did not wait go on; only this session stops following them.
    for (const stop of [...this.#following.values()]) stop();
  }

  // The tools -------------------------------------------------------------------------------------

  async list_(ctx: ToolContext): Promise<ToolOutput> {
    if (ctx.sessionId !== this.#host.sessionId) return text(HANDOFFS.notHere, true);
    const self = await this.#fresh();
    if (self === null) return text(HANDOFFS.notHere, true);
    const team = await this.#host.team.team().catch(() => [] as Dawg[]);
    return text(teamList(self, team));
  }

  async send(input: DawgSendInput, ctx: ToolContext): Promise<ToolOutput> {
    const host = this.#host;
    if (ctx.sessionId !== host.sessionId || host.record() === null) {
      return text(HANDOFFS.notHere, true);
    }
    // Numbered in the order the calls came, before anything is awaited: calls of one reply run
    // side by side, and their rows keep that order. One refused leaves its number unused.
    const number = this.#next;
    this.#next += 1;
    const call: Call = {
      signal: ctx.signal,
      toolCallId: ctx.toolCallId,
      mode: () => ctx.session.getMode(),
      turnId: host.activeTurnId(),
      step: null,
    };
    const ready = this.#before.then(() => this.#prepare(input, call));
    this.#before = ready.catch(() => {});
    const prepared = await ready.finally(() => {
      // Second look: a card brought back for this call that it did not take goes, granting nothing.
      if (host.link === null) host.target.dropRestored?.(ctx.toolCallId);
    });
    if ("refused" in prepared) return text(prepared.refused, true);
    const { chain, sender, teammate, message, notes, consent } = prepared;
    // Milestone 14: checked, and asked about, exactly as one that waits; then left in the inbox.
    if (input.wait === false && sender !== null) {
      return this.#leave(number, call, chain, sender, teammate, message, notes, consent);
    }
    return this.#handOff(number, chain, sender, teammate, message, call, notes, { handoff: null });
  }

  /**
   * Milestone 14: one step of a Workflow handed to a dawg (`agent()`'s `dawg`). A handoff that
   * waits, held by the workflow, with the checks, card, chain and limits of a call of DawgSend in
   * this session: in a dawg's session its grants and the chain of the turn that started the
   * workflow; in a coding session, the person's own, no grant, and a chain of that turn's.
   */
  async step(request: WorkflowAgentRequest): Promise<AgentOutcome> {
    const host = this.#host;
    if (this.#closing || host.closed()) return { kind: "refused", message: HANDOFFS.closing };
    if (request.signal.aborted) return { kind: "stopped" };
    const key = `${request.runId}:${request.index}`;
    const before = this.#stepsHanded.get(key);
    const call: Call = {
      signal: request.signal,
      toolCallId: `${request.runId}-dawg-${request.index}`,
      mode: () => host.session.mode,
      turnId: request.turnId,
      step: request,
      ...(before === undefined ? {} : { again: before }),
    };
    const input = { to: request.dawg ?? "", message: request.prompt };
    const ready = this.#before.then(() => this.#prepare(input, call));
    this.#before = ready.catch(() => {});
    const prepared = await ready;
    if ("refused" in prepared) {
      return request.signal.aborted
        ? { kind: "stopped" }
        : { kind: "refused", message: prepared.refused };
    }
    this.#stepsHanded.set(key, prepared.teammate.id);
    const { chain, sender, teammate, message } = prepared;
    const box: { handoff: Handoff | null } = { handoff: null };
    const output = await this.#handOff(0, chain, sender, teammate, message, call, [], box);
    const said = output.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    const handoff = box.handoff;
    if (output.isError !== true) return { kind: "completed", text: handoff?.info.result ?? said };
    if (request.signal.aborted || handoff?.info.status === "stopped") return { kind: "stopped" };
    return { kind: "failed", message: said };
  }

  /** The checks before a handoff, and the person's card where there is no grant. */
  async #prepare(
    input: DawgSendInput,
    call: Call,
  ): Promise<
    | { refused: string }
    | {
        chain: Chain;
        /** Null: the person's own coding session, whose Workflow hands a step to a dawg. */
        sender: DawgRecord | null;
        teammate: DawgRecord;
        message: string;
        notes: string[];
        consent: Consent;
      }
  > {
    const host = this.#host;
    const text = (refused: string) => ({ refused });
    if (call.signal.aborted) return text(HANDOFFS.stopped(String(input.to ?? "")));
    if (this.#closing || host.closed()) return text(HANDOFFS.closing);
    const message = typeof input.message === "string" ? input.message.trim() : "";
    if (message === "") return text(HANDOFFS.emptyMessage);
    if (call.mode() === "plan") return text(HANDOFFS.inPlan);
    const sender = await this.#fresh();
    const found = await this.#teammate(String(input.to ?? ""), sender);
    if ("problem" in found) return text(found.problem);
    const teammate = found.record;
    const chain = await this.#chainNow(call.turnId);
    // Checked before the person is asked anything: what is refused anyway is never asked about.
    const depth = host.link?.depth ?? 0;
    if (depth >= chain.hops) return text(HANDOFFS.hops(teammate.name, chain.hops));
    // Review: a step started over goes to the dawg it went to, counted in the chain once.
    const again = call.again === teammate.id && chain.dawgs.has(teammate.id);
    if (!again && chain.dawgs.has(teammate.id)) return text(HANDOFFS.twice(teammate.name));
    if (!again && chain.handoffs >= chain.most) return text(HANDOFFS.tooMany(chain.most));
    if (teammate.paused) return text(HANDOFFS.paused(teammate.name));
    const notes: string[] = [];
    let consent: Consent = "grant";
    // Milestone 14: a coding session's Workflow is the person's own, and needs no grant. Review:
    // the model writes it, so its first step to each dawg asks the person, on a card of its own.
    if (sender === null && call.step !== null && !this.#stepsAllowed.has(teammate.id)) {
      const allowed = await this.#askStep(chain, teammate, message, call);
      if (allowed !== null) return text(allowed);
      if (chain.dawgs.has(teammate.id)) return text(HANDOFFS.twice(teammate.name));
      if (chain.handoffs >= chain.most) return text(HANDOFFS.tooMany(chain.most));
    }
    if (sender !== null && !mayHandTo(sender, teammate.id)) {
      const allowed = await this.#askGrant(chain, sender, teammate, message, call, notes);
      if (allowed !== null) return text(allowed);
      consent = "card";
      // The person may have paused it, or a call of another chat taken its place, meanwhile.
      if (!again && chain.dawgs.has(teammate.id)) return text(HANDOFFS.twice(teammate.name));
      if (!again && chain.handoffs >= chain.most) return text(HANDOFFS.tooMany(chain.most));
    }
    if (!again) {
      const refused = await this.#count(chain, teammate);
      if (refused !== null) return text(refused);
    }
    return { chain, sender, teammate, message, notes, consent };
  }

  /**
   * A handoff counted in its chain. Second look: a chain with work in an inbox is counted in its
   * record too, under its lock, with what its other runs and processes added to it meanwhile.
   */
  async #count(chain: Chain, teammate: DawgRecord): Promise<string | null> {
    const records = this.#host.team.chains;
    const id = chain.id;
    const add = () => {
      chain.dawgs.add(teammate.id);
      chain.handoffs += 1;
    };
    if (id === undefined || records === undefined) {
      add();
      return null;
    }
    try {
      return await records.change(id, (kept) => {
        // None: nothing of it waits in an inbox now, so the chain here is all of it.
        if (kept === null) {
          add();
          return { next: "unchanged", result: null };
        }
        absorb(chain, kept);
        if (chain.dawgs.has(teammate.id)) {
          return { next: "unchanged", result: HANDOFFS.twice(teammate.name) };
        }
        if (chain.handoffs >= chain.most) {
          return { next: "unchanged", result: HANDOFFS.tooMany(chain.most) };
        }
        add();
        return { next: { ...stateOf(chain), runs: kept.runs }, result: null };
      });
    } catch {
      return NO_WAIT.chainUnread;
    }
  }

  // Before -------------------------------------------------------------------------------------

  /**
   * The dawg as it is now; as last read when its record cannot be read just now. Null in a coding
   * session.
   */
  async #fresh(): Promise<DawgRecord | null> {
    const known = this.#host.record();
    if (known === null) return null;
    return this.#host.team.store.get(known.id).then(
      ({ record }) => record,
      () => known,
    );
  }

  /** The teammate a call names, by handle (with or without its @) or id. */
  async #teammate(to: string, sender: DawgRecord | null): Promise<Teammate> {
    const shown = visibleLine(to.trim(), 60) || "(none)";
    const { dawgs, unreadable } = await this.#host.team.store.list();
    const wanted = to.trim().replace(/^@/, "").toLowerCase();
    const record = dawgs.find(
      ({ record: r }) => r.handle.toLowerCase() === wanted || r.id === wanted,
    )?.record;
    if (record === undefined) {
      if (unreadable.some((u) => u.handle === wanted || u.id === wanted)) {
        return { problem: HANDOFFS.unreadableTeammate(shown) };
      }
      const handles = dawgs
        .filter(({ record: r }) => r.id !== sender?.id)
        .map(({ record: r }) => r.handle);
      return { problem: HANDOFFS.noSuchTeammate(shown, handles) };
    }
    if (record.id === sender?.id) return { problem: HANDOFFS.notYourself };
    return { record };
  }

  /**
   * The chain a call is part of: the run's, or one for each turn of a chat (milestone 14: of a
   * coding session too, for its Workflows' steps), the turn's own.
   */
  #chainNow(turnId: string | null): Promise<Chain> {
    const host = this.#host;
    if (host.link !== null) return Promise.resolve(host.link.chain);
    const kept = this.#chains.get(turnId);
    if (kept !== undefined) return kept;
    const self = host.record();
    const chain = host.team
      .hops()
      .catch(() => DAWG_CHAIN_LIMITS.hops)
      .then(
        (hops): Chain => ({
          target: host.target,
          turnId,
          // Milestone 14: a coding session is no dawg of the chain's.
          dawgs: new Set(self === null ? [] : [self.id]),
          handoffs: 0,
          // A dawg's own limits, where the person set them, within what dawg-code allows.
          hops: Math.min(self?.budgets.hopsPerChain ?? hops, DAWG_CHAIN_LIMITS.maxHops),
          most: self?.budgets.handoffsPerChain ?? DAWG_CHAIN_LIMITS.handoffs,
        }),
      );
    // Milestone 14: the latest turns' chains are kept, for workflows they started; older go.
    this.#chains.set(turnId, chain);
    while (this.#chains.size > KEPT_CHAINS) {
      const [oldest] = this.#chains.keys();
      this.#chains.delete(oldest ?? null);
    }
    return chain;
  }

  /**
   * The first-handoff card. Null when the person let it go ahead; otherwise why not, for the
   * sender. Raised in the chat that started the chain, outside the permission check.
   */
  async #askGrant(
    chain: Chain,
    sender: DawgRecord,
    teammate: DawgRecord,
    message: string,
    ctx: Call,
    notes: string[],
  ): Promise<string | null> {
    const host = this.#host;
    const { target } = chain;
    if (!target.canAsk()) return HANDOFFS.noOneToAsk(teammate.name);
    // Review: a mode that asks nobody raises no card, which would hold its turn with no limit. The
    // chat that started the chain is where it would be raised, a run's card too (second look).
    if (target.mode() === "dontAsk") return HANDOFFS.dontAsk(teammate.name, host.link !== null);
    const request: PermissionRequest = {
      requestId: host.newId("request"),
      toolCallId: ctx.toolCallId,
      toolName: DAWG_SEND,
      input: { to: teammate.handle, message },
      title: HANDOFFS.cardTitle(labelOf(sender), labelOf(teammate)),
      reason: HANDOFFS.cardWhy(sender.name, teammate.name),
      suggestions: [],
      dawgGrant: { from: labelOf(sender), to: labelOf(teammate), message: askedText(message) },
      // A run's card says whose call it is, in the chat that started the chain.
      ...(host.link === null ? {} : { askedBy: host.link.label }),
    };
    let answer: PermissionResponse;
    const link = host.link;
    try {
      // The chat's card raised before a restart is this one: its answer counts, and no second is
      // raised. A run never takes one (second look): its calls' ids are the model's to repeat.
      // Milestone 14: nor a Workflow's step, which no turn of the chat calls again.
      const restored =
        link === null && ctx.step === null
          ? (target.restored?.(ctx.toolCallId, teammate.id, sender.id) ?? null)
          : null;
      if (restored !== null) answer = await restored(ctx.signal);
      else if (link === null) answer = await target.ask(request, ctx.signal, chain.turnId);
      else {
        // Second look: a run's card waits no longer than its other asks.
        const late = new AbortController();
        const timer = setTimeout(() => late.abort(), link.waitMs);
        timer.unref?.();
        try {
          // Milestone 12 (review): the run waits on the person meanwhile; its minutes stop.
          answer = await host.session.whileAsking(() =>
            target.ask(request, AbortSignal.any([ctx.signal, late.signal]), chain.turnId),
          );
        } catch (error) {
          if (late.signal.aborted && !ctx.signal.aborted) {
            // Milestone 12 (second look): a run nobody watches, paused meanwhile, does no more.
            host.session.stopIfPaused();
            return HANDOFFS.cardUnanswered(teammate.name, waitedMinutes(link.waitMs));
          }
          throw error;
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      return HANDOFFS.stopped(teammate.name);
    }
    if (answer.behavior === "deny") {
      const said = visibleLine(answer.message ?? "", 2000);
      const words = answer.unasked === true ? HANDOFFS.unasked : HANDOFFS.refused;
      return words(teammate.name, said);
    }
    // Rules and a changed input are no part of this answer: the person allowed this handoff.
    if (answer.scope === "always") {
      try {
        const stored = await host.team.store.confine(sender.id, (record) => {
          if (mayHandTo(record, teammate.id)) return null;
          const given = record.grants.dawgs === "all" ? [] : record.grants.dawgs;
          return { grants: { ...record.grants, dawgs: [...given, teammate.id] } };
        });
        host.team.recordChanged(sender.id, stored.record);
      } catch {
        notes.push(HANDOFFS.grantNotSaved(teammate.name));
      }
    }
    return null;
  }

  /**
   * Milestone 14 (review): a coding session's Workflow hands a step to a dawg for the first time in
   * the session. Its card is raised here, outside the permission check, as the first-handoff card
   * is: no rule, hook, mode or auto mode's check sees it. Null when the person let it go ahead.
   */
  async #askStep(
    chain: Chain,
    teammate: DawgRecord,
    message: string,
    call: Call,
  ): Promise<string | null> {
    const host = this.#host;
    const { target } = chain;
    if (!target.canAsk()) return NO_WAIT.stepNoOneToAsk(teammate.name);
    // A mode that asks nobody raises no card, which would hold the workflow with no limit.
    if (target.mode() === "dontAsk") return NO_WAIT.stepDontAsk(teammate.name);
    const request: PermissionRequest = {
      requestId: host.newId("request"),
      toolCallId: call.toolCallId,
      toolName: "Workflow",
      input: { dawg: teammate.handle, message },
      title: NO_WAIT.stepCardTitle(labelOf(teammate)),
      reason: NO_WAIT.stepCardWhy(teammate.name),
      suggestions: [],
      dawgStep: { to: labelOf(teammate), message: askedText(message) },
    };
    let answer: PermissionResponse;
    try {
      answer = await target.ask(request, call.signal, chain.turnId);
    } catch {
      return HANDOFFS.stopped(teammate.name);
    }
    if (answer.behavior === "deny") {
      const said = visibleLine(answer.message ?? "", 2000);
      const words = answer.unasked === true ? NO_WAIT.stepUnasked : NO_WAIT.stepRefused;
      return words(teammate.name, said);
    }
    // Rules and a changed input are no part of this answer. Second look: "once" is this step
    // alone; "always" is this dawg's steps until the session closes.
    if (answer.scope === "always") this.#stepsAllowed.add(teammate.id);
    return null;
  }

  // Not waiting ------------------------------------------------------------------------------------

  /**
   * Milestone 14: a handoff that does not wait. Its checks and card are done; the message goes to
   * the teammate's inbox with the chain it is part of and how the person let it go ahead, and the
   * call returns at once. The runner runs it as the teammate's own, under the teammate's budgets,
   * and the sender hears when it ends.
   */
  async #leave(
    number: number,
    call: Call,
    chain: Chain,
    sender: DawgRecord,
    teammate: DawgRecord,
    message: string,
    notes: readonly string[],
    consent: Consent,
  ): Promise<ToolOutput> {
    const host = this.#host;
    const { team } = host;
    if (team.leave === undefined) return text(NO_WAIT.noInbox, true);
    const from = labelOf(sender);
    const run: DawgRun = { cause: "handoff", from: { ...from, sessionId: host.sessionId } };
    // Review: its run's session is chosen now, so its row names it from the start, as a row does.
    const sessionId = newSessionId();
    // Second look: from now on the chain has work in an inbox, so it is kept on disk, with this run.
    const records = team.chains;
    if (records !== undefined) {
      chain.id ??= newChainId();
      try {
        await records.change(chain.id, (kept) => {
          absorb(chain, kept);
          return {
            next: {
              ...stateOf(chain),
              runs: [...(kept?.runs ?? []), { dawg: teammate.id, session: sessionId }],
            },
            result: null,
          };
        });
      } catch {
        return text(NO_WAIT.notLeft(teammate.name, NO_WAIT.chainUnread), true);
      }
    }
    let left: DawgRunInfo;
    try {
      left = await team.leave(
        teammate.id,
        message,
        run,
        {
          depth: (host.link?.depth ?? 0) + 1,
          hops: chain.hops,
          most: chain.most,
          handoffs: chain.handoffs,
          dawgs: [...chain.dawgs],
          consent,
          sessionId,
          ...(chain.id === undefined ? {} : { chain: chain.id }),
        },
        chain,
      );
    } catch (error) {
      if (records !== undefined && chain.id !== undefined) {
        await releaseRun(records, chain.id, sessionId).catch(() => {});
      }
      return text(NO_WAIT.notLeft(teammate.name, plainWhy(error)), true);
    }
    // Its row, as a background subagent's: in the inbox, at work, then its report. Its `sessionId`
    // is its run's session, which is made when the run starts.
    const handoff: Handoff = {
      controller: null,
      progress: null,
      info: {
        agentId: `handoff-${number}`,
        sessionId,
        agentType: "dawg",
        description: visibleLine(message, 120),
        toolCallId: call.toolCallId,
        turnId: host.activeTurnId(),
        fork: false,
        background: true,
        status: "queued",
        queuePosition: null,
        worktree: null,
        startedAt: host.now(),
        endedAt: null,
        toolUses: 0,
        activity: null,
        result: null,
        error: null,
        dawg: {
          ...labelOf(teammate),
          handle: teammate.handle,
          from,
          asked: askedText(message),
          runId: left.runId,
        },
      },
    };
    this.#handoffs.set(handoff.info.agentId, handoff);
    this.#emit(handoff);
    this.#followLeft(handoff);
    const output = text(NO_WAIT.left(teammate.name, teammate.handle));
    if (notes.length === 0) return output;
    return { ...output, content: [...output.content, { type: "text", text: notes.join(" ") }] };
  }

  /**
   * Milestone 14: a row of a handoff that did not wait follows its run, wherever the runner has it:
   * its place in the inbox, its steps while it works, and its report. It stops when the run has
   * ended, or this session closes; one brought back after a restart follows it again.
   */
  #followLeft(handoff: Handoff): void {
    const { team } = this.#host;
    const dawg = handoff.info.dawg;
    const runId = dawg?.runId;
    if (dawg === undefined || runId === undefined || this.#closing) return;
    if (team.followRuns === undefined || team.runPlace === undefined) return;
    const place = team.runPlace.bind(team);
    let live: { sessionId: string; stop(): void } | null = null;
    let looking: Promise<void> = Promise.resolve();
    let over = false;
    const stop = () => {
      over = true;
      unfollow();
      live?.stop();
      live = null;
      this.#following.delete(handoff.info.agentId);
    };
    const look = () => {
      looking = looking.then(async () => {
        if (over) return;
        const now = await place(dawg.id, runId).catch(() => null);
        if (over) return;
        if (now === null) {
          // Gone from the teammate's runs (the teammate deleted): it will not end otherwise.
          this.#end(handoff, { status: "stopped" });
          stop();
          return;
        }
        const { run, ahead } = now;
        if (run.status === "queued") {
          if (handoff.info.dawg?.ahead !== ahead || handoff.info.status !== "queued") {
            this.#update(handoff, {
              status: "queued",
              dawg: { ...dawg, ahead },
            });
          }
          return;
        }
        if (run.status === "working" || run.status === "waiting") {
          const sessionId = run.sessionId ?? handoff.info.sessionId;
          const activity =
            run.status === "waiting" ? NO_WAIT.waitsOnPerson(dawg.name) : handoff.info.activity;
          if (live?.sessionId !== sessionId) {
            live?.stop();
            live = this.#watchSteps(handoff, sessionId);
          }
          this.#update(handoff, {
            status: "running",
            sessionId,
            activity,
            dawg: withoutAhead(dawg),
          });
          return;
        }
        // Ended: its report is the row's end.
        const report = run.report;
        const sessionId = run.sessionId ?? handoff.info.sessionId;
        const done = { sessionId, dawg: withoutAhead(dawg), toolUses: handoff.info.toolUses };
        if (report === null || report.outcome === "stopped") {
          this.#update(handoff, done);
          this.#end(handoff, { status: "stopped" });
        } else if (report.outcome === "failed") {
          this.#update(handoff, done);
          this.#end(handoff, { status: "failed", error: report.why ?? NO_WAIT.noReport });
        } else {
          this.#update(handoff, done);
          this.#end(handoff, {
            status: "completed",
            result: report.answer ?? report.why ?? HANDOFFS.noAnswer(dawg.name),
            ...(report.outcome === "limit" ? { limit: true } : {}),
          });
        }
        stop();
      });
    };
    const unfollow = team.followRuns(dawg.id, look);
    this.#following.set(handoff.info.agentId, stop);
    look();
  }

  /** Milestone 14: a run the runner holds, while it works here: its steps, for its row. */
  #watchSteps(handoff: Handoff, sessionId: string): { sessionId: string; stop(): void } {
    const run = this.#host.team.runOf?.(sessionId);
    if (run === undefined) return { sessionId, stop: () => {} };
    const cwd = run.cwd;
    const stop = run.subscribe((event) => {
      if (event.event !== "tool.started" || handoff.info.status !== "running") return;
      const payload = event.payload as unknown as { toolName: string; input: unknown };
      this.#update(handoff, {
        toolUses: handoff.info.toolUses + 1,
        activity: activityOf(payload.toolName, payload.input, cwd),
      });
    });
    return { sessionId, stop };
  }

  // The run ---------------------------------------------------------------------------------------

  async #handOff(
    number: number,
    chain: Chain,
    sender: DawgRecord | null,
    teammate: DawgRecord,
    message: string,
    ctx: Call,
    notes: readonly string[],
    /** Milestone 14: the handoff, for a Workflow's step to read how it ended. */
    box: { handoff: Handoff | null },
  ): Promise<ToolOutput> {
    const host = this.#host;
    const { team } = host;
    const step = ctx.step;
    // Milestone 14: a coding session's Workflow is no dawg's: its step is sent, by nobody named.
    const from = sender === null ? null : labelOf(sender);
    // Review: a coding session's workflow is told apart from the person's own "Send to a dawg…".
    const sent: DawgRun =
      from === null
        ? { cause: "send", from: null, workflow: { sessionId: host.sessionId } }
        : { cause: "handoff", from: { ...from, sessionId: host.sessionId } };
    const asked = askedText(message);
    // Milestone 12: its run is a run, under the teammate's budgets: its day and its home first.
    // Review: before anything is listened to, so a refusal leaves nothing attached.
    const account = (await team.account?.(teammate.id, sent, message)) ?? null;
    if (account !== null && "refused" in account) return text(account.refused, true);
    const controller = new AbortController();
    const forward = () => controller.abort();
    if (ctx.signal.aborted) controller.abort();
    else ctx.signal.addEventListener("abort", forward, { once: true });
    const { signal } = controller;
    // The teammate's own limit on waiting, where the person set one.
    const minutes = teammate.budgets.askWaitMinutes;
    const waitMs = waitLimit(minutes === undefined ? host.waitMs : minutes * 60_000);
    const link: DawgRunLink = {
      chain,
      depth: (host.link?.depth ?? 0) + 1,
      run: sent,
      note:
        sender === null
          ? NO_WAIT.fromWorkflow
          : HANDOFFS.fromTeammate({ name: sender.name, handle: sender.handle }),
      label: labelOf(teammate),
      asked,
      waitMs,
    };
    // Second look: the priority of the turn that made the call, or started the workflow.
    const priority = host.priorityOf?.(ctx.turnId) ?? host.priority;
    // The sender waits from now on, so its seat is lent: the run takes it when its turn comes.
    // Milestone 14: a Workflow's step does not hold its sender's turn, which lends nothing.
    const seats = seatsFor(host.scheduler());
    const giveBack = step === null ? seats?.lend(host.sessionId) : undefined;
    const unsay =
      step === null && sender !== null
        ? host.team.saying(host.session, sender.id, HANDOFFS.waitingFor(teammate.name))
        : () => {};
    let unsayRun = () => {};
    let run: SessionRuntime | null = null;
    let handoff: Handoff | null = null;
    let seat: Seat | null = null;
    let place: { leave(): void } | null = null;
    try {
      try {
        // Its transcript exists from now on, so it can be opened while it waits.
        run = await team.openRun(teammate.id, link, priority);
      } catch (error) {
        return text(HANDOFFS.couldNotStart(teammate.name, plainWhy(error)), true);
      }
      handoff = {
        controller,
        progress: step?.progress ?? null,
        info: {
          agentId: `handoff-${number}`,
          sessionId: run.id,
          agentType: "dawg",
          description: visibleLine(message, 120),
          toolCallId: ctx.toolCallId,
          turnId: host.activeTurnId(),
          fork: false,
          background: false,
          status: "queued",
          queuePosition: null,
          worktree: null,
          startedAt: host.now(),
          endedAt: null,
          toolUses: 0,
          activity: team.lines.busy(teammate.id) ? HANDOFFS.inLine(teammate.name) : null,
          result: null,
          error: null,
          ...(from === null
            ? {}
            : { dawg: { ...labelOf(teammate), handle: teammate.handle, from, asked } }),
          ...(step === null ? {} : { workflowRunId: step.runId }),
        },
      };
      box.handoff = handoff;
      // Milestone 14: a Workflow's step shows with its workflow, not among the session's rows,
      // with the dawg it went to and the run's session, which opens as a run does.
      if (step === null) this.#handoffs.set(handoff.info.agentId, handoff);
      else step.progress({ dawg: labelOf(teammate), sessionId: run.id });
      this.#emit(handoff);

      // One at a time for each teammate, in order.
      // A run holds its own dawg's line while it works: that is what a crossing chain waits for.
      // Milestone 12: a run the runner holds is in no line of handoffs, so it holds none.
      const holding =
        host.link !== null && host.link.unattended !== true ? host.link.label.id : null;
      const entered = await team.lines.enter(teammate.id, signal, waitMs, holding);
      if (entered.kind === "crossing") {
        const why = HANDOFFS.crossing(teammate.name);
        this.#end(handoff, { status: "failed", error: why });
        return text(why, true);
      }
      if (entered.kind === "late") {
        const why = HANDOFFS.stillInLine(teammate.name, Math.round(waitMs / 60_000));
        this.#end(handoff, { status: "failed", error: why });
        return text(why, true);
      }
      if (entered.kind === "stopped") {
        this.#end(handoff, { status: "stopped" });
        return text(HANDOFFS.stopped(teammate.name), true);
      }
      place = entered;
      // Paused while it waited.
      const now = await team.store.get(teammate.id).then(
        ({ record }) => record,
        () => teammate,
      );
      if (now.paused) {
        this.#end(handoff, { status: "failed", error: HANDOFFS.paused(teammate.name) });
        return text(HANDOFFS.paused(teammate.name), true);
      }
      // One seat per slot of the model: handoffs of one reply run side by side only where there
      // is room, as foreground subagents do (../agents/seats.ts).
      if (seats !== null) {
        const current = handoff;
        try {
          seat = await seats.admit({
            owner: run.id,
            signal,
            onQueue: (position) => this.#update(current, { queuePosition: position }),
            ...(priority === undefined ? {} : { priority }),
          });
        } catch {
          this.#end(handoff, { status: "stopped" });
          return text(HANDOFFS.stopped(teammate.name), true);
        }
        // From here its own turn holds the seat, as a conversation does, and lends it to its own
        // helpers while it waits on them.
        seats.setActive(run.id, true, priority);
        seat.release();
        seat = null;
      }
      this.#update(handoff, { status: "running", queuePosition: null, activity: null });
      unsayRun = team.saying(
        run,
        teammate.id,
        from === null ? NO_WAIT.workingForWorkflow : HANDOFFS.workingFor(from.name),
      );
      // Milestone 12: at the teammate's limit of minutes or tokens its turn is interrupted.
      const working = run;
      account?.watch(working, () => working.interrupt());
      let outcome: TurnOutcome | null;
      try {
        outcome = await this.#work(handoff, run, message, link, signal);
      } catch (error) {
        // Review: its first turn did not start (a UserPromptSubmit hook refused the message, the
        // teammate was deleted meanwhile): it ends here, in words, never left at work.
        const why = plainWhy(error);
        if (signal.aborted) {
          this.#end(handoff, { status: "stopped" });
          return text(HANDOFFS.stopped(teammate.name), true);
        }
        this.#end(handoff, { status: "failed", error: why });
        return text(HANDOFFS.couldNotStart(teammate.name, why), true);
      }
      // Milestone 12: stopped at one of the teammate's budgets, which the sender is told.
      const passed = account?.passed ?? null;
      if (passed !== null && !signal.aborted) {
        this.#end(handoff, { status: "completed", result: passed, limit: true });
        return text(RUNS.teammateStopped(teammate.name, passed), true);
      }
      return this.#answer(handoff, teammate, outcome, signal, notes);
    } finally {
      ctx.signal.removeEventListener("abort", forward);
      seat?.release();
      unsayRun();
      if (run !== null) {
        seats?.setActive(run.id, false, priority);
        await run.close().catch(() => {});
      }
      place?.leave();
      giveBack?.();
      unsay();
      // A handoff whose run never began leaves nothing in the teammate's log.
      if (handoff?.ended !== undefined && run !== null) {
        // Milestone 12: and no report; one that began leaves one, as every run does.
        await account?.end({
          sessionId: run.id,
          outcome: handoff.ended,
          why:
            handoff.info.error?.message ?? (handoff.ended === "limit" ? handoff.info.result : null),
          answer: handoff.ended === "finished" ? handoff.info.result : null,
        });
      }
      if (handoff?.ended !== undefined) {
        await team.ran({
          dawgId: teammate.id,
          from,
          asked: message,
          outcome: handoff.ended,
          why: handoff.info.error?.message ?? null,
          time: host.now(),
        });
      }
    }
  }

  async #work(
    handoff: Handoff,
    run: SessionRuntime,
    message: string,
    link: DawgRunLink,
    signal: AbortSignal,
  ): Promise<TurnOutcome | null> {
    const cwd = run.cwd;
    const stop = run.subscribe((event) => {
      if (event.event !== "tool.started") return;
      const payload = event.payload as unknown as { toolName: string; input: unknown };
      this.#update(handoff, {
        toolUses: handoff.info.toolUses + 1,
        activity: activityOf(payload.toolName, payload.input, cwd),
      });
    });
    const onAbort = () => run.interrupt();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal.aborted) return null;
      // From here it has begun, and however it ends goes in the teammate's log.
      handoff.ended = "stopped";
      const { turnId } = await run.prompt(
        { content: [{ type: "text", text: message }] },
        { dawgRun: { run: link.run, note: link.note } },
      );
      const outcome = await run.waitForIdle();
      return outcome?.turnId === turnId ? outcome : null;
    } finally {
      signal.removeEventListener("abort", onAbort);
      stop();
    }
  }

  #answer(
    handoff: Handoff,
    teammate: DawgRecord,
    outcome: TurnOutcome | null,
    signal: AbortSignal,
    notes: readonly string[],
  ): ToolOutput {
    const { name, handle } = teammate;
    const withNotes = (output: ToolOutput) =>
      notes.length === 0
        ? output
        : {
            ...output,
            content: [...output.content, { type: "text" as const, text: notes.join(" ") }],
          };
    if (outcome === null || signal.aborted || outcome.stopReason === "interrupted") {
      this.#end(handoff, { status: "stopped" });
      return withNotes(text(HANDOFFS.stopped(name), true));
    }
    if (outcome.stopReason === "error") {
      const why = outcome.error?.message ?? HANDOFFS.noAnswer(name);
      this.#end(handoff, { status: "failed", error: why });
      return withNotes(text(HANDOFFS.failed(name, why), true));
    }
    const final = outcome.finalText?.trim() ?? "";
    const answer = final === "" ? HANDOFFS.noAnswer(name) : final;
    const atLimit = outcome.stopReason === "turn_limit";
    this.#end(handoff, {
      status: "completed",
      result: answer,
      ...(atLimit ? { limit: true } : {}),
    });
    return withNotes(
      text(
        atLimit
          ? HANDOFFS.answeredAtLimit(name, handle, answer)
          : HANDOFFS.answered(name, handle, answer),
      ),
    );
  }

  // What clients see --------------------------------------------------------------------------------

  #end(
    handoff: Handoff,
    ended:
      | { status: "completed"; result: string; limit?: boolean }
      | { status: "failed"; error: string }
      | { status: "stopped" },
  ): void {
    const base = {
      status: ended.status,
      endedAt: this.#host.now(),
      queuePosition: null,
      activity: null,
    };
    handoff.controller = null;
    if (handoff.ended !== undefined) {
      handoff.ended =
        ended.status === "completed"
          ? ended.limit === true
            ? "limit"
            : "finished"
          : ended.status === "failed"
            ? "failed"
            : "stopped";
    }
    if (ended.status === "completed") this.#update(handoff, { ...base, result: ended.result });
    else if (ended.status === "failed") {
      this.#update(handoff, {
        ...base,
        error: { kind: "other", message: ended.error, detail: null, retryable: false },
      });
    } else this.#update(handoff, base);
  }

  #update(handoff: Handoff, changes: Partial<SubagentInfo>): void {
    handoff.info = { ...handoff.info, ...changes };
    this.#emit(handoff);
  }

  #emit(handoff: Handoff): void {
    const host = this.#host;
    // Milestone 14: a Workflow's step tells its workflow where it is; the workflow ends it.
    if (handoff.progress !== null) {
      const { status, sessionId, queuePosition, activity } = handoff.info;
      if (status !== "queued" && status !== "running") return;
      handoff.progress({ sessionId, state: status, queuePosition, activity });
      return;
    }
    if (host.closed()) return;
    try {
      host.emit("subagent.updated", { agent: { ...handoff.info } });
    } catch {
      // A session closing under the handoff has nowhere to report it.
    }
  }

  /** For the teammate's chats: when a run of it ended, in its words. */
  static ranLine(entry: RanEntry): string {
    const outcome =
      entry.outcome === "needs-you" ? RUNS.outcome.needsYou : HANDOFFS.outcome[entry.outcome];
    // Milestone 12: a message sent from elsewhere has no teammate to name.
    if (entry.job !== undefined) return JOBS.ranLine(clock(entry.time), entry.job.name, outcome);
    if (entry.from === null) return RUNS.ranLine(clock(entry.time), outcome);
    return HANDOFFS.ranLine(clock(entry.time), entry.from.name, outcome);
  }
}

/** A dawg session's handoffs, from a tool's context; null anywhere else. */
export function handoffsOf(state: ToolContext["state"]): DawgHandoffs | null {
  return state.get<DawgHandoffs | null>(HANDOFFS_STATE_KEY, () => null);
}

function makeDawgListTool(): AnyTool {
  return {
    name: DAWG_LIST,
    description:
      "Lists your teammates: the other dawgs working for the person, each with its handle, name, role, what it is for, what it is doing now, and whether you may hand it work.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    permission() {
      return { kind: "none" };
    },
    execute(_input: Record<string, never>, ctx: ToolContext) {
      const handoffs = handoffsOf(ctx.state);
      if (handoffs === null) return Promise.resolve(text(HANDOFFS.notHere, true));
      return handoffs.list_(ctx);
    },
  };
}

function makeDawgSendTool(): AnyTool {
  return {
    name: DAWG_SEND,
    description:
      "Hands part of the work to a teammate. By default you wait for its answer, which is this call's result. With wait set to false the work goes to the teammate's inbox and the call returns at once: you go on with your own work, and are told when its run ends, with its report. The teammate does it in its own folder, with its own instructions, memory, tools and limits. It sees nothing of this conversation but your message, so give it everything it needs: the goal, what you know, the files or facts involved, and what to send back. The person is asked the first time you hand work to a teammate. Several calls in one reply run one after another, or side by side when the model has room.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: 'The teammate\'s handle, such as "scout" or "@scout". DawgList lists them.',
        },
        message: {
          type: "string",
          description:
            "The work, with everything the teammate needs to do it and what to send back.",
        },
        wait: {
          type: "boolean",
          description:
            "Leave it out to wait for the answer. false: hand the work over and go on; you are told when it ends.",
        },
      },
      required: ["to", "message"],
      additionalProperties: false,
    },
    // Several handoffs of one reply run side by side where there is room: each is a run of its
    // own, whose every call is judged in it.
    readOnly: true,
    permission() {
      return { kind: "none" };
    },
    execute(input: DawgSendInput, ctx: ToolContext) {
      const handoffs = handoffsOf(ctx.state);
      if (handoffs === null) return Promise.resolve(text(HANDOFFS.notHere, true));
      return handoffs.send(input, ctx);
    },
  };
}

/** A row's teammate once its run has left the inbox: no place in it to say. */
function withoutAhead(dawg: NonNullable<SubagentInfo["dawg"]>): NonNullable<SubagentInfo["dawg"]> {
  const { ahead: _ahead, ...rest } = dawg;
  return rest;
}

/**
 * Milestone 14 (second look): why a run could not start or failed, in words the sender's model
 * gets (a tool's result, a wake) and the person reads: the first line, and never a path.
 */
export function plainWhy(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.split("\n", 1)[0]?.trim() ?? "";
  return redactPaths(line === "" ? RUNS.noAnswer : line, []);
}

/**
 * Milestone 14 (second look): a run of a chain's ended, or was never left: it goes from the chain's
 * record, and the record with its last run. What the record held before, or null.
 */
export function releaseRun(
  records: DawgChainRecords,
  chainId: string,
  sessionId: string,
): Promise<ChainState | null> {
  return records.change(chainId, (kept) => {
    if (kept === null) return { next: "unchanged", result: null };
    const runs = kept.runs.filter((run) => run.session !== sessionId);
    return { next: runs.length === 0 ? null : { ...kept, runs }, result: kept };
  });
}
