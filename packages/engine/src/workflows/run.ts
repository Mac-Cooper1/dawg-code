/**
 * One workflow run (Phase 5 spec, "Workflows"; code.claude.com/docs/en/workflows): the script in
 * its interpreter (./sandbox.ts), the agents its `agent()` calls start, and the state people see.
 *
 * - Each `agent()` call becomes a subagent of the session (through a `WorkflowLauncher`, which
 *   the session's SubagentManager provides), so it works under the session's mode and rules and
 *   its permission prompts reach the person as any subagent's do.
 * - At most `concurrency` of the run's agents are started at once (the smaller of the documented
 *   cap and the model's slots, ./manager.ts); the rest wait, shown as pending. A started agent
 *   may still wait for a model slot, shown as queued.
 * - At most `maxAgents` `agent()` calls in a run; the next one ends the run with that limit.
 * - A call's task and options are recorded as it starts, and its reply once the script accepts
 *   it (./records.ts). A relaunch with `resumeFromRunId` goes through the calls in the order they
 *   start: a call whose task and options match the earlier run's call in the same place, and
 *   which completed there, is answered from the record without starting an agent. Recorded
 *   replies are handed back one at a time, in the order the script first received them, whenever
 *   the interpreter has nothing left to do, so the script makes its later calls in the same order
 *   as before. As documented: a call still running when the earlier run was stopped starts over;
 *   a call that failed there runs again, and so does every call after it; the first call that
 *   differs from the earlier run's runs, and so does every call after it.
 * - `workflow.updated` carries the run whole; changes are gathered and sent at most every
 *   `UPDATE_MS`, so a wide fan-out stays a few events a second.
 * - Round 8: an agent that stalls (./stall.ts), or whose reply the model stops sending, starts
 *   over from the same task as a new subagent, and so does one the person restarts; at most six
 *   attempts in all. Each new attempt is recorded as started, so a relaunch starts it over too.
 *   When the last attempt ends the same way, `agent()` throws, and the start of its message says
 *   why, in the documented words.
 * - Round 8: a paused run starts no agent and hands the script nothing, so the script computes
 *   nothing and its compute budget holds; agents already at work carry on, and what they bring
 *   back waits for the resume.
 * - Round 8: the large-workflow warning, once the run schedules more agents than the size
 *   guideline's count (25 unless the person chose a guideline) or its tokens are on course to
 *   pass 1.5 million. Advisory only, and not given while ultracode is on.
 * - Phase 6, milestone 14: `agent()`'s `dawg` hands the step to that dawg: a run of the dawg's
 *   own, under its grants, budgets and confinement (../dawgs/handoffs.ts), which the run waits for
 *   as for any agent. It takes no agent type, worktree, model, effort or schema: the dawg has its
 *   own, and answers in its own words.
 */
import os from "node:os";
import type {
  DawgLabel,
  WorkflowAgent,
  WorkflowAgentState,
  WorkflowPhase,
  WorkflowPlan,
  WorkflowRetryReason,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowSizeGuideline,
} from "@dawg/protocol";
import { createWorkflowSandbox } from "./interpreter.ts";
import { type CallRecord, callKey, type RunWriter, type StoredRun } from "./records.ts";
import type {
  AgentDelivery,
  SandboxFactory,
  SandboxHost,
  SandboxLimits,
  SandboxOutcome,
  WorkflowSandbox,
} from "./sandbox.ts";
import type { ParsedScript } from "./script.ts";
import {
  type AgentPulse,
  clampWindow,
  DEFAULT_STALL_MS,
  MAX_ATTEMPTS,
  realClock,
  STALL_VARIABLE,
  type StallClock,
  StallWatch,
} from "./stall.ts";

/** The documented most `agent()` calls in one run. */
export const MAX_AGENT_CALLS = 1_000;
/** The documented cap on agents at once, before the machine and the model have their say. */
export const DEFAULT_CONCURRENCY_CAP = 16;
export const CONCURRENCY_VARIABLE = "CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS";
/** How often a run's changes are sent, at most. */
export const UPDATE_MS = 500;
/** Agents shown per phase; the rest are counted in `hidden`. */
const SHOWN_PER_PHASE = 40;
/** Distinct phases a run keeps; later titles share the last one. */
const MAX_PHASES = 100;
const MAX_LOGS = 50;
const MAX_LOG_SHOWN = 500;
const MAX_RESULT_SHOWN = 2_000;
/** The documented agent count past which a run is flagged as large, unless a guideline says. */
export const LARGE_AGENT_COUNT = 25;
/** The documented projected token total past which a run is flagged as large. */
export const LARGE_TOKEN_TOTAL = 1_500_000;
/** The agent count each size guideline aims under; null for none. */
export const GUIDELINE_AGENTS: Record<WorkflowSizeGuideline, number | null> = {
  unrestricted: null,
  small: 5,
  medium: 10,
  large: 50,
};

/** The cap in force: the variable when it is set to 1 to 256, else 16 or the machine's CPUs, if fewer. */
export function concurrencyCap(env: Record<string, string | undefined>): {
  cap: number;
  problem: string | null;
} {
  const fallback = Math.max(1, Math.min(DEFAULT_CONCURRENCY_CAP, os.availableParallelism()));
  const raw = (env[CONCURRENCY_VARIABLE] ?? "").trim();
  if (raw === "") return { cap: fallback, problem: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 256) {
    return {
      cap: fallback,
      problem: `${CONCURRENCY_VARIABLE} must be a whole number from 1 to 256, so "${raw.slice(0, 40)}" was ignored.`,
    };
  }
  return { cap: n, problem: null };
}

// ---------------------------------------------------------------------------------------------
// What starts the agents
// ---------------------------------------------------------------------------------------------

export interface AgentProgress {
  state?: "queued" | "running";
  agentId?: string;
  sessionId?: string;
  queuePosition?: number | null;
  activity?: string | null;
  /** Round 8: what its session is doing, for the stall watchdog (./stall.ts). */
  pulse?: AgentPulse;
  /** Round 8: tokens its session has used so far, prompt and reply, every task of it included. */
  tokens?: number;
  /** Phase 6, milestone 14: the dawg a step was handed to, once it is known. */
  dawg?: DawgLabel;
}

export type AgentOutcome =
  | { kind: "completed"; text: string }
  /**
   * `lostReply` (round 8): the model stopped sending its reply and dawg gave up waiting on it;
   * the agent starts over, as a stalled one does.
   */
  | { kind: "failed"; message: string; lostReply?: boolean }
  /** Stopped: by the run ending, or by the person stopping that agent alone. */
  | { kind: "stopped" }
  /** It could not be started (an unknown agent type, say): `agent()` throws this. */
  | { kind: "refused"; message: string };

export interface WorkflowAgentRequest {
  runId: string;
  index: number;
  label: string;
  prompt: string;
  agentType: string | null;
  model: string | null;
  effort: string | null;
  isolation: "worktree" | null;
  /** Phase 6, milestone 14: the dawg the step is handed to, by handle; null for a subagent. */
  dawg: string | null;
  turnId: string | null;
  signal: AbortSignal;
  progress(update: AgentProgress): void;
}

export interface WorkflowLauncher {
  /** Starts a subagent for one `agent()` call and resolves when its task ends. */
  start(request: WorkflowAgentRequest): Promise<AgentOutcome>;
  /** Another message to an agent the run started: asking again for a reply its schema takes. */
  followUp(
    agentId: string,
    message: string,
    signal: AbortSignal,
    progress: (update: AgentProgress) => void,
  ): Promise<AgentOutcome>;
}

// ---------------------------------------------------------------------------------------------

export interface WorkflowRunOptions {
  runId: string;
  plan: WorkflowPlan;
  parsed: ParsedScript;
  args: unknown;
  turnId: string | null;
  writer: RunWriter;
  /** The earlier run this one resumes, read from its files. */
  previous: StoredRun | null;
  launcher: WorkflowLauncher;
  concurrency: number;
  maxAgents?: number;
  limits?: Partial<SandboxLimits>;
  /** Round 8: sets up the script's interpreter; ./interpreter.ts's choice when absent. */
  sandbox?: SandboxFactory;
  /** Notes for the run from before it started, such as an ignored variable. */
  notes?: string[];
  /** Round 8: the stall window of agents whose call gives no `stallMs`; ten minutes when absent. */
  stallMs?: number;
  /** Round 8: the stall watchdog's clock; the real one when absent. */
  clock?: StallClock;
  /** Round 8: the size guideline in force when the run started, and whether the person chose it. */
  sizeGuideline?: { value: WorkflowSizeGuideline; chosen: boolean };
  /** Round 8: whether ultracode is on now, which turns the large-workflow warning off. */
  ultracode?: () => boolean;
  now(): number;
  /** The run changed; coalesced. */
  onUpdate(run: WorkflowRun): void;
}

interface Call {
  index: number;
  key: string;
  label: string;
  phase: string | null;
  state: WorkflowAgentState;
  agentId: string | null;
  sessionId: string | null;
  queuePosition: number | null;
  replayed: boolean;
  activity: string | null;
  /** The latest reply in full. */
  text: string | null;
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  controller: AbortController | null;
  /** A replayed call's task and options, kept until its record is written. */
  inputs: { prompt: string; options: string } | null;
  /** Round 8: its own task, for a new attempt; null for a replayed call. */
  task: { prompt: string; optionsJson: string; options: Options } | null;
  /** Round 8: the attempt it is on, from 1. */
  attempt: number;
  /** Round 8: why the latest attempt began; null on the first. */
  retryReason: WorkflowRetryReason | null;
  /** Round 8: how each attempt that was given up on ended, in order. */
  endings: WorkflowRetryReason[];
  /** Round 8: set to end the current attempt and start another. */
  restart: WorkflowRetryReason | null;
  /** Phase 6, milestone 14: the dawg its step was handed to, once known. */
  dawg: DawgLabel | null;
}

interface Options {
  label: string | null;
  agentType: string | null;
  model: string | null;
  effort: string | null;
  isolation: "worktree" | null;
  phase: string | null;
  stallMs: number | null;
  schema: unknown;
  /** Phase 6, milestone 14: the dawg the step is handed to, by handle. */
  dawg: string | null;
}

interface Job {
  call: Call;
  /** The first task, or a follow-up message for the same agent. */
  kind: "start" | "followUp";
  prompt: string;
  options: Options;
  resolve(delivery: AgentDelivery): void;
}

interface Held {
  rank: number;
  index: number;
  text: string;
  deliver(): void;
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function count(n: number): string {
  return n.toLocaleString("en-US");
}

const ENDING_WORDS: Record<WorkflowRetryReason, string> = {
  stalled: "stalled",
  lost_reply: "lost its reply",
  restarted: "restarted by the person",
};

/**
 * Why `agent()` throws once its last attempt ended as the others did. The start of each is the
 * documented one, so a script can tell them apart; the rest is dawg's.
 */
export function abandonedMessage(endings: readonly WorkflowRetryReason[]): string {
  const n = endings.length;
  if (endings.every((e) => e === "stalled")) {
    return `agent stalled on all ${n} attempts: nothing came from it for its whole stall window each time. If its work keeps it quiet that long, give it a longer stallMs or set ${STALL_VARIABLE}.`;
  }
  if (endings.every((e) => e === "lost_reply")) {
    return `agent lost its reply on all ${n} attempts: the model stopped sending its reply each time and dawg gave up waiting. A longer stall window does not help; look at the model server.`;
  }
  return `agent abandoned after ${n} attempts: ${endings.map((e) => ENDING_WORDS[e]).join(", ")}.`;
}

/** The documented `agent()` options, the only ones that cross from the script. */
const AGENT_OPTIONS = new Set([
  "label",
  "schema",
  "model",
  "effort",
  "agentType",
  "subagent_type",
  "isolation",
  "stallMs",
  "phase",
  "description",
  // Phase 6, milestone 14.
  "dawg",
]);

/**
 * Reads the options the prelude already checked by name; the host checks their names again
 * (review, round 7: a script must not slip in others), then their values.
 */
function readOptions(raw: Record<string, unknown>): Options | { problem: string } {
  for (const key of Object.keys(raw)) {
    if (!AGENT_OPTIONS.has(key)) {
      return { problem: `agent() has no option "${key.slice(0, 60)}".` };
    }
  }
  const text = (key: string, max: number): string | null | { problem: string } => {
    const value = raw[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") return { problem: `agent()'s ${key} must be a string.` };
    const trimmed = value.trim();
    if (trimmed.length > max)
      return { problem: `agent()'s ${key} is longer than ${max} characters.` };
    return trimmed === "" ? null : trimmed;
  };
  const label = text("label", 200);
  const description = text("description", 200);
  const agentType = text("agentType", 100);
  const subagentType = text("subagent_type", 100);
  const model = text("model", 100);
  const effort = text("effort", 20);
  const isolation = text("isolation", 20);
  const phase = text("phase", 120);
  // A handle, with or without its @, or an id: a handle is at most 32 characters.
  const dawg = text("dawg", 64);
  for (const value of [
    dawg,
    label,
    description,
    agentType,
    subagentType,
    model,
    effort,
    isolation,
    phase,
  ]) {
    if (value !== null && typeof value === "object") return value;
  }
  if (isolation !== null && isolation !== "worktree") {
    return {
      problem: `agent()'s isolation takes "worktree" (its own git worktree) only, not "${isolation as string}".`,
    };
  }
  const stall = raw.stallMs;
  if (stall !== undefined && stall !== null && (typeof stall !== "number" || !(stall > 0))) {
    return { problem: "agent()'s stallMs must be a number of milliseconds above 0." };
  }
  // Phase 6, milestone 14: a dawg works as itself, with its own tools, folder, model and words.
  if (dawg !== null) {
    const own = [
      ["agentType", agentType ?? subagentType],
      ["isolation", isolation],
      ["model", model],
      ["effort", effort],
      ["schema", raw.schema ?? null],
    ].find(([, value]) => value !== null);
    if (own !== undefined) {
      return {
        problem: `agent()'s dawg takes no ${own[0] as string}: the dawg works as itself, with its own tools, folder, model and words.`,
      };
    }
  }
  return {
    label: (label as string | null) ?? (description as string | null),
    agentType: (agentType as string | null) ?? (subagentType as string | null),
    model: model as string | null,
    effort: effort as string | null,
    isolation: isolation as "worktree" | null,
    phase: phase as string | null,
    stallMs: typeof stall === "number" ? stall : null,
    schema: raw.schema ?? null,
    dawg: dawg as string | null,
  };
}

/** What makes two calls the same one: the task and every option that changes the reply. */
function keyOf(prompt: string, raw: Record<string, unknown>): string {
  const { label: _label, description: _description, phase: _phase, ...rest } = raw;
  return callKey(prompt, rest);
}

export class WorkflowRunner {
  readonly runId: string;
  readonly #o: WorkflowRunOptions;
  readonly #maxAgents: number;
  #sandbox: WorkflowSandbox | null = null;
  readonly #calls: Call[] = [];
  readonly #phases = new Map<string | null, { declared: boolean; calls: Call[] }>();
  #currentPhase: string | null = null;
  readonly #logs: string[] = [];
  readonly #notes: string[];
  #status: WorkflowRunStatus = "running";
  #result: string | null = null;
  #fullResult: string | null = null;
  #error: string | null = null;
  readonly #startedAt: number;
  #endedAt: number | null = null;

  readonly #pending: Job[] = [];
  #active = 0;
  readonly #live = new Set<Promise<void>>();
  readonly #held: Held[] = [];
  #releaseScheduled = false;
  /** The earlier run's records, by the order its calls started. */
  readonly #records: ReadonlyMap<number, CallRecord>;
  #replaying: boolean;
  #nextRank = 0;
  /** Why the run is ending, once it is: no agent starts after that. */
  #ending: string | null = null;
  #stopping = false;
  #limitHit: string | null = null;
  readonly #noted = new Set<string>();
  /** Round 8: the person paused the run. */
  #paused = false;
  /** Round 8: answers for the script, and new attempts, waiting for the resume. */
  readonly #waiting: Array<() => void> = [];
  /**
   * Review (round 8): replies that came while the run was paused and the script has not taken
   * yet, by call, in the order they came. Recorded if the run ends first, so a relaunch replays
   * them rather than running their agents again.
   */
  readonly #untaken = new Map<number, string>();
  /** Round 8: tokens each of the run's subagents has used, by agent id, with its call. */
  readonly #tokens = new Map<string, { index: number; tokens: number }>();
  /** Round 8: the large-workflow warning, once given; it stays. */
  #warning: string | null = null;

  #timer: ReturnType<typeof setTimeout> | null = null;
  #ended: Promise<void> | null = null;

  constructor(options: WorkflowRunOptions) {
    this.#o = options;
    this.runId = options.runId;
    this.#maxAgents = options.maxAgents ?? MAX_AGENT_CALLS;
    this.#notes = [...(options.notes ?? [])];
    this.#startedAt = options.now();
    for (const phase of options.parsed.meta.phases) {
      this.#phases.set(phase.title, { declared: true, calls: [] });
    }
    for (const key of options.parsed.ignoredMetaKeys) {
      this.#notes.push(`meta.${key} is not used by dawg and was ignored.`);
    }
    this.#replaying = options.previous !== null;
    this.#records = options.previous?.calls ?? new Map();
  }

  get status(): WorkflowRunStatus {
    return this.#status;
  }

  get name(): string {
    return this.#o.plan.name;
  }

  /** What the script returned, as JSON, once it has. */
  get fullResult(): string | null {
    return this.#fullResult;
  }

  /** Agents of the run that are working now. */
  get working(): number {
    return this.#calls.filter((c) => c.state === "queued" || c.state === "running").length;
  }

  /**
   * Sets up the interpreter and compiles the script. Resolves with why it cannot run (a syntax
   * error, say), or null; nothing of the script has run either way.
   */
  async prepare(): Promise<string | null> {
    try {
      this.#sandbox = await (this.#o.sandbox ?? createWorkflowSandbox)({
        host: this.#host(),
        meta: this.#o.parsed.meta,
        args: this.#o.args,
        ...(this.#o.limits === undefined ? {} : { limits: this.#o.limits }),
      });
    } catch (error) {
      return `The workflow interpreter could not start: ${error instanceof Error ? error.message : String(error)}`;
    }
    // Review (round 8): whatever stops the script from running drops its interpreter (and the
    // worker thread it runs on), which nothing else would do for a run that never starts.
    let problem: string | null;
    try {
      problem = await this.#sandbox.compile(this.#o.parsed.body);
    } catch (error) {
      problem = `The workflow interpreter failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (problem !== null) this.#sandbox.stop(problem);
    return problem;
  }

  /** Runs the prepared script to its end; resolves once every agent of it has stopped. */
  run(): Promise<void> {
    this.#ended ??= this.#run();
    return this.#ended;
  }

  async #run(): Promise<void> {
    this.#flush();
    const sandbox = this.#sandbox;
    let outcome: SandboxOutcome;
    if (sandbox === null) {
      outcome = { ok: false, message: "The script was not prepared.", limit: false };
    } else if (this.#ending !== null) {
      outcome = { ok: false, message: this.#ending, limit: false };
    } else {
      outcome = await sandbox.run();
    }
    await this.#finish(outcome);
  }

  /** Stops the run and its agents (the person, the model, or the session closing). */
  async stop(reason: string): Promise<boolean> {
    if (this.#status !== "running") return false;
    if (this.#ending === null) {
      this.#stopping = true;
      this.#ending = reason;
      if (this.#sandbox !== null) this.#sandbox.stop(reason);
      this.#unpause();
    }
    await this.run();
    return true;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /**
   * Round 8: pauses the run. No agent starts and the script is handed nothing until the resume,
   * so it computes nothing; agents already working carry on.
   */
  pause(): { paused: boolean; reason: string | null } {
    if (this.#status !== "running" || this.#ending !== null) {
      return { paused: false, reason: "That workflow has already ended." };
    }
    if (!this.#paused) {
      this.#paused = true;
      this.#flush();
    }
    return { paused: true, reason: null };
  }

  /** Round 8: resumes a paused run: what waited goes on, in the order it came. */
  resume(): { resumed: boolean; reason: string | null } {
    if (this.#status !== "running" || this.#ending !== null) {
      return { resumed: false, reason: "That workflow has already ended." };
    }
    if (this.#paused) {
      this.#unpause();
      this.#flush();
      this.#dispatch();
      this.#releaseSoon();
    }
    return { resumed: true, reason: null };
  }

  #unpause(): void {
    // Ending while paused: the script takes nothing more, so what came meanwhile is recorded.
    if (this.#ending !== null) this.#recordUntaken();
    this.#paused = false;
    for (const go of this.#waiting.splice(0)) go();
  }

  /**
   * Records each reply that came while paused and was never handed to the script, as completed,
   * after every reply the script took. A call with a schema is left out: its reply has not been
   * checked against the schema yet, so it starts over on a relaunch, as one still running does.
   */
  #recordUntaken(): void {
    for (const [index, text] of this.#untaken) {
      const call = this.#calls[index];
      if (call === undefined || this.#schemas.has(index)) continue;
      this.#o.writer.call({
        index,
        key: call.key,
        status: "completed",
        text,
        rank: this.#nextRank,
        agentId: call.agentId,
        ...(call.attempt > 1 ? { attempt: call.attempt } : {}),
      });
      this.#nextRank += 1;
    }
    this.#untaken.clear();
  }

  /** Resolves at once, or at the resume (or the run's end) while the run is paused. */
  #unpaused(): Promise<void> {
    if (!this.#paused) return Promise.resolve();
    return new Promise<void>((resolve) => this.#waiting.push(resolve));
  }

  /** Hands the script an answer now, or at the resume while the run is paused. */
  #answer(resolve: (delivery: AgentDelivery) => void, delivery: AgentDelivery): void {
    if (!this.#paused) {
      resolve(delivery);
      return;
    }
    const reply = "text" in delivery && delivery.text !== null ? delivery : null;
    if (reply !== null) this.#untaken.set(reply.call, reply.text as string);
    this.#waiting.push(() => {
      if (reply !== null) this.#untaken.delete(reply.call);
      resolve(delivery);
    });
  }

  /** An answer to a call the script just made: it waits for the resume too. */
  #answerNow(delivery: AgentDelivery): Promise<AgentDelivery> {
    return new Promise<AgentDelivery>((resolve) => this.#answer(resolve, delivery));
  }

  /**
   * Round 8: stops one running agent and starts it again on the same task, as one of its
   * attempts (the person's Restart, `/workflows restart`).
   */
  restartAgent(index: number): { restarted: boolean; reason: string | null } {
    if (this.#status !== "running" || this.#ending !== null) {
      return { restarted: false, reason: "That workflow has already ended." };
    }
    const call = this.#calls[index];
    if (call === undefined) {
      return { restarted: false, reason: `That workflow has no agent ${index + 1}.` };
    }
    if (call.restart !== null) return { restarted: true, reason: null };
    if (call.state !== "running" || call.controller === null || call.task === null) {
      return {
        restarted: false,
        reason: `Only a running agent can be restarted, and "${oneLine(call.label, 60)}" is ${call.state}.`,
      };
    }
    if (call.attempt >= MAX_ATTEMPTS) {
      return {
        restarted: false,
        reason: `"${oneLine(call.label, 60)}" is on its last attempt (${MAX_ATTEMPTS} of ${MAX_ATTEMPTS}), so it cannot start over again.`,
      };
    }
    call.restart = "restarted";
    call.controller.abort();
    return { restarted: true, reason: null };
  }

  // -------------------------------------------------------------------------------------------
  // The script's side
  // -------------------------------------------------------------------------------------------

  #host(): SandboxHost {
    return {
      agent: (prompt, optionsJson) => this.#agent(prompt, optionsJson),
      retry: (call, feedback) => this.#retry(call, feedback),
      done: (call, ok, detail) => this.#done(call, ok, detail),
      phase: (title) => this.#phase(title),
      log: (text) => this.#log(text),
      note: (text) => this.#log(text),
    };
  }

  #agent(prompt: string, optionsJson: string): Promise<AgentDelivery> {
    if (this.#ending !== null) return Promise.resolve({ error: this.#ending });
    const limits = this.#sandbox?.limits;
    if (
      limits !== undefined &&
      (prompt.length > limits.maxPromptChars || optionsJson.length > limits.maxOptionsChars)
    ) {
      return this.#answerNow({
        error: "agent() was given more than a workflow may pass to an agent.",
      });
    }
    let raw: Record<string, unknown>;
    try {
      const parsed = JSON.parse(optionsJson) as unknown;
      raw =
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
    } catch {
      return this.#answerNow({ error: "agent()'s options could not be read." });
    }
    const options = readOptions(raw);
    if ("problem" in options) return this.#answerNow({ error: options.problem });
    if (this.#calls.length >= this.#maxAgents) {
      const message = `The script called agent() more than ${count(this.#maxAgents)} times; a workflow run may start at most ${count(this.#maxAgents)} agents, so the run was ended.`;
      this.#breakLimit(message);
      return Promise.resolve({ error: message });
    }
    this.#noteOptions(options);
    const index = this.#calls.length;
    const call: Call = {
      index,
      key: keyOf(prompt, raw),
      label: options.label ?? oneLine(prompt.split("\n", 1)[0] ?? prompt, 60),
      phase: this.#phaseFor(options.phase ?? this.#currentPhase),
      state: "pending",
      agentId: null,
      sessionId: null,
      queuePosition: null,
      replayed: false,
      activity: null,
      text: null,
      error: null,
      startedAt: null,
      endedAt: null,
      controller: null,
      inputs: null,
      task: { prompt, optionsJson, options },
      attempt: 1,
      retryReason: null,
      endings: [],
      restart: null,
      dawg: null,
    };
    this.#calls.push(call);
    this.#phases.get(call.phase)?.calls.push(call);
    this.#checkLarge();
    this.#touch();

    const record = this.#takeRecord(index, call.key);
    if (record !== null && record.status === "completed" && typeof record.text === "string") {
      const text = record.text;
      call.inputs = { prompt, options: optionsJson };
      call.task = null;
      return new Promise<AgentDelivery>((resolve) => {
        this.#held.push({
          rank: record.rank ?? Number.MAX_SAFE_INTEGER,
          index,
          text,
          deliver: () => {
            const now = this.#o.now();
            Object.assign(call, {
              state: "completed",
              replayed: true,
              text,
              startedAt: now,
              endedAt: now,
            });
            this.#touch();
            resolve({ call: index, text });
          },
        });
        this.#releaseSoon();
      });
    }
    this.#o.writer.call({
      index,
      key: call.key,
      status: "started",
      text: null,
      rank: null,
      label: call.label,
      prompt,
      options: optionsJson,
    });
    return new Promise<AgentDelivery>((resolve) => {
      this.#pending.push({ call, kind: "start", prompt, options, resolve });
      this.#dispatch();
    });
  }

  /**
   * The earlier run's record of the call that started in this place, while the relaunch still
   * replays: calls are matched by the order they start, as documented.
   */
  #takeRecord(index: number, key: string): CallRecord | null {
    if (!this.#replaying) return null;
    const record = this.#records.get(index) ?? null;
    if (record === null || record.key !== key) {
      // A call the earlier run did not make in this place: it and every call after it run.
      this.#replaying = false;
      return null;
    }
    if (record.status === "failed") {
      this.#replaying = false;
      return null;
    }
    // Completed: replayed. Started or stopped: it starts over, and replaying carries on.
    return record;
  }

  #retry(index: number, feedback: string): Promise<AgentDelivery> {
    const call = this.#calls[index];
    if (call === undefined)
      return this.#answerNow({ error: "A retry was asked for an unknown call." });
    if (this.#ending !== null) return Promise.resolve({ error: this.#ending });
    if (call.agentId === null) {
      // A recorded reply that no longer matches: there is no agent to ask again.
      return this.#answerNow({ call: index, text: null });
    }
    const schema = this.#schemaText(index);
    const message = [
      `Your last reply could not be used: ${feedback}.`,
      "Reply again with only the JSON value, and nothing before or after it, so that it matches this JSON Schema:",
      schema,
    ].join("\n\n");
    return new Promise<AgentDelivery>((resolve) => {
      // A retry goes first: its agent already holds the run's attention.
      this.#pending.unshift({
        call,
        kind: "followUp",
        prompt: message,
        options: {
          label: null,
          agentType: null,
          model: null,
          effort: null,
          isolation: null,
          phase: null,
          stallMs: null,
          schema: null,
          dawg: null,
        },
        resolve,
      });
      this.#dispatch();
    });
  }

  /** The schema a call asked for, as JSON for the agent; kept from its options. */
  readonly #schemas = new Map<number, string>();

  #schemaText(index: number): string {
    return this.#schemas.get(index) ?? "{}";
  }

  #done(index: number, ok: boolean, detail: string): void {
    const call = this.#calls[index];
    if (call === undefined) return;
    if (ok) {
      const rank = this.#nextRank;
      this.#nextRank += 1;
      if (call.state !== "completed") call.state = "completed";
      this.#o.writer.call({
        index,
        key: call.key,
        status: "completed",
        text: call.text,
        rank,
        agentId: call.agentId,
        ...(call.inputs === null
          ? {}
          : { label: call.label, prompt: call.inputs.prompt, options: call.inputs.options }),
      });
      call.inputs = null;
    } else {
      call.state = "failed";
      call.error = `Its reply never matched its schema: ${oneLine(detail, 300)}`;
      this.#o.writer.call({
        index,
        key: call.key,
        status: "failed",
        text: null,
        rank: null,
        agentId: call.agentId,
      });
    }
    this.#touch();
  }

  #phase(title: string): void {
    this.#currentPhase = this.#phaseFor(title);
    this.#touch();
  }

  /** The phase a title files under, made when it is new. */
  #phaseFor(title: string | null): string | null {
    if (this.#phases.has(title)) return title;
    if (this.#phases.size >= MAX_PHASES) {
      return [...this.#phases.keys()].at(-1) ?? null;
    }
    this.#phases.set(title, { declared: false, calls: [] });
    return title;
  }

  #log(text: string): void {
    this.#logs.push(text);
    if (this.#logs.length > MAX_LOGS) this.#logs.splice(0, this.#logs.length - MAX_LOGS);
    this.#touch();
  }

  /** Options dawg takes but cannot apply here, each said once in the run's notes. */
  #noteOptions(options: Options): void {
    const once = (key: string, note: string) => {
      if (this.#noted.has(key)) return;
      this.#noted.add(key);
      this.#notes.push(note);
      this.#touch();
    };
    if (options.model !== null) {
      once(
        "model",
        "agent()'s model is mapped to the session's model, as for any subagent: every agent of the run uses the model the session runs.",
      );
    }
    if (options.stallMs !== null && options.stallMs < 1_000) {
      once(
        "stallMs",
        "agent()'s stallMs is at least a second in dawg, so a shorter one was raised to a second.",
      );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Starting agents
  // -------------------------------------------------------------------------------------------

  #dispatch(): void {
    while (
      this.#ending === null &&
      !this.#paused &&
      this.#active < this.#o.concurrency &&
      this.#pending.length > 0
    ) {
      const job = this.#pending.shift() as Job;
      this.#active += 1;
      const work = this.#launch(job).finally(() => {
        this.#active -= 1;
        this.#live.delete(work);
        this.#dispatch();
      });
      this.#live.add(work);
    }
  }

  async #launch(job: Job): Promise<void> {
    const { call } = job;
    let kind = job.kind;
    let prompt = job.prompt;
    if (job.kind === "start" && job.options.schema !== null) {
      this.#schemas.set(call.index, JSON.stringify(job.options.schema, null, 2).slice(0, 20_000));
    }
    const record = (status: CallRecord["status"]) =>
      this.#o.writer.call({
        index: call.index,
        key: call.key,
        status,
        text: null,
        rank: null,
        agentId: call.agentId,
        ...(call.attempt > 1 ? { attempt: call.attempt } : {}),
      });
    // Round 8: one pass per attempt; a stalled, lost or restarted attempt goes round again.
    while (true) {
      const outcome = await this.#attempt(call, kind, prompt, job.options);
      call.controller = null;
      call.queuePosition = null;
      call.activity = null;
      call.endedAt = this.#o.now();
      // A reply that came in after all wins over a restart asked for at the same moment.
      const again: WorkflowRetryReason | null =
        this.#ending !== null || outcome.kind === "completed" || outcome.kind === "refused"
          ? null
          : call.restart !== null
            ? call.restart
            : outcome.kind === "failed" && outcome.lostReply === true
              ? "lost_reply"
              : null;
      call.restart = null;
      if (again !== null) {
        call.endings.push(again);
        if (call.attempt >= MAX_ATTEMPTS || call.task === null) {
          const message = abandonedMessage(call.endings);
          call.state = "failed";
          call.error = oneLine(message, 300);
          record("failed");
          this.#touch();
          this.#answer(job.resolve, { error: message });
          return;
        }
        // A new subagent on the call's own task: a follow-up's agent is gone with its attempt.
        call.attempt += 1;
        call.retryReason = again;
        call.state = "pending";
        call.agentId = null;
        call.sessionId = null;
        call.startedAt = null;
        call.endedAt = null;
        kind = "start";
        prompt = call.task.prompt;
        this.#o.writer.call({
          index: call.index,
          key: call.key,
          status: "started",
          text: null,
          rank: null,
          label: call.label,
          prompt: call.task.prompt,
          options: call.task.optionsJson,
          attempt: call.attempt,
        });
        this.#touch();
        // Paused: the new attempt waits for the resume, as any agent does.
        await this.#unpaused();
        if (this.#ending !== null) {
          call.state = "stopped";
          call.endedAt = this.#o.now();
          record("stopped");
          this.#touch();
          job.resolve({ call: call.index, text: null });
          return;
        }
        continue;
      }
      switch (outcome.kind) {
        case "completed":
          call.state = "completed";
          call.text = outcome.text;
          this.#touch();
          this.#answer(job.resolve, { call: call.index, text: outcome.text });
          return;
        case "failed":
          call.state = "failed";
          call.error = oneLine(outcome.message, 300);
          record("failed");
          this.#log(`Agent "${call.label}" failed, so agent() gave null: ${call.error}`);
          this.#answer(job.resolve, { call: call.index, text: null });
          return;
        case "stopped":
          call.state = "stopped";
          // Stopped with the whole run, it starts over on a relaunch; stopped alone, it failed.
          record(this.#ending !== null ? "stopped" : "failed");
          if (this.#ending === null)
            this.#log(`Agent "${call.label}" was stopped, so agent() gave null.`);
          this.#touch();
          this.#answer(job.resolve, { call: call.index, text: null });
          return;
        case "refused":
          call.state = "failed";
          call.error = oneLine(outcome.message, 300);
          record("failed");
          this.#touch();
          this.#answer(job.resolve, { error: outcome.message });
          return;
      }
    }
  }

  /** One attempt of a call: its subagent's task, under a stall watchdog. */
  async #attempt(
    call: Call,
    kind: Job["kind"],
    prompt: string,
    options: Options,
  ): Promise<AgentOutcome> {
    const controller = new AbortController();
    call.controller = controller;
    call.startedAt ??= this.#o.now();
    call.endedAt = null;
    call.error = null;
    const windowMs = clampWindow(options.stallMs ?? this.#o.stallMs ?? DEFAULT_STALL_MS);
    const watch = new StallWatch(windowMs, this.#o.clock ?? realClock, () => {
      if (call.restart !== null || controller.signal.aborted) return;
      call.restart = "stalled";
      controller.abort();
    });
    const progress = (update: AgentProgress) => {
      // Only a change of state is sent at once: an agent's activity and place in line reach
      // clients through its own `subagent.updated`, and ride along with the next change here.
      let changed = false;
      if (update.agentId !== undefined && update.agentId !== call.agentId) {
        call.agentId = update.agentId;
        changed = true;
      }
      if (update.sessionId !== undefined) call.sessionId = update.sessionId;
      if (update.state !== undefined && update.state !== call.state) {
        call.state = update.state;
        changed = true;
      }
      if (update.state !== undefined) watch.running(update.state === "running");
      if (update.queuePosition !== undefined) call.queuePosition = update.queuePosition;
      if (update.dawg !== undefined) call.dawg = update.dawg;
      if (update.activity !== undefined) call.activity = update.activity;
      if (update.pulse !== undefined) watch.pulse(update.pulse);
      if (update.tokens !== undefined && call.agentId !== null) {
        this.#tokens.set(call.agentId, { index: call.index, tokens: update.tokens });
        this.#checkLarge();
      }
      if (changed) this.#touch();
    };
    try {
      return kind === "start"
        ? await this.#o.launcher.start({
            runId: this.runId,
            index: call.index,
            label: call.label,
            prompt,
            agentType: options.agentType,
            model: options.model,
            effort: options.effort,
            isolation: options.isolation,
            dawg: options.dawg,
            turnId: this.#o.turnId,
            signal: controller.signal,
            progress,
          })
        : await this.#o.launcher.followUp(call.agentId ?? "", prompt, controller.signal, progress);
    } catch (error) {
      return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
    } finally {
      watch.stop();
    }
  }

  /** Hands back the earliest-received recorded reply, once the interpreter is idle. */
  #releaseSoon(): void {
    if (this.#releaseScheduled) return;
    this.#releaseScheduled = true;
    // Once the interpreter has run all it can, and every call it makes before its next reply
    // has arrived. An immediate alone is not enough on a worker thread: its calls can take
    // several turns of the loop to arrive, so on a busy machine a later reply went back before
    // an earlier call was made, and the calls after it no longer matched the records.
    const settled =
      this.#sandbox?.settled() ?? new Promise<void>((resolve) => setImmediate(resolve));
    void settled.then(() => {
      this.#releaseScheduled = false;
      // Paused: recorded replies wait too; the resume releases them.
      if (this.#ending !== null || this.#paused || this.#held.length === 0) return;
      let best = 0;
      for (let i = 1; i < this.#held.length; i += 1) {
        const a = this.#held[i] as Held;
        const b = this.#held[best] as Held;
        if (a.rank < b.rank || (a.rank === b.rank && a.index < b.index)) best = i;
      }
      const [next] = this.#held.splice(best, 1);
      next?.deliver();
      if (this.#held.length > 0) this.#releaseSoon();
    });
  }

  #breakLimit(message: string): void {
    if (this.#ending !== null) return;
    this.#limitHit = message;
    this.#ending = message;
    this.#sandbox?.stop(message);
  }

  // -------------------------------------------------------------------------------------------
  // Ending
  // -------------------------------------------------------------------------------------------

  async #finish(outcome: SandboxOutcome): Promise<void> {
    if (this.#ending === null) this.#ending = outcome.ok ? "The run has ended." : outcome.message;
    // Nothing waits for a resume any more.
    this.#unpause();
    // Calls that never started, and recorded replies not handed back, end with the run.
    const now = this.#o.now();
    for (const job of this.#pending.splice(0)) {
      if (job.call.state === "pending") {
        job.call.state = "stopped";
        job.call.endedAt = now;
      }
    }
    // A recorded reply not handed back yet stays recorded, in its order, for the next relaunch.
    for (const held of this.#held.splice(0).sort((a, b) => a.rank - b.rank || a.index - b.index)) {
      const call = this.#calls[held.index];
      if (call === undefined) continue;
      if (call.state === "pending") {
        call.state = "stopped";
        call.endedAt = now;
      }
      this.#o.writer.call({
        index: call.index,
        key: call.key,
        status: "completed",
        text: held.text,
        rank: this.#nextRank,
        ...(call.inputs === null
          ? {}
          : { label: call.label, prompt: call.inputs.prompt, options: call.inputs.options }),
      });
      this.#nextRank += 1;
    }
    // Every agent still working is stopped, and waited for.
    for (const call of this.#calls) call.controller?.abort();
    await Promise.all([...this.#live].map((work) => work.catch(() => {})));

    if (this.#limitHit !== null) {
      this.#status = "failed";
      this.#error = this.#limitHit;
    } else if (this.#stopping) {
      this.#status = "stopped";
      this.#error = this.#ending;
    } else if (outcome.ok) {
      this.#status = "completed";
      this.#fullResult = outcome.json;
      this.#result =
        outcome.json.length > MAX_RESULT_SHOWN
          ? `${outcome.json.slice(0, MAX_RESULT_SHOWN - 1)}…`
          : outcome.json;
    } else {
      this.#status = "failed";
      this.#error = outcome.message;
    }
    this.#endedAt = this.#o.now();
    await this.#o.writer.flush();
    if (this.#o.writer.problem !== null) {
      this.#notes.push(
        `Part of the run's record could not be written, so a relaunch may start some agents again: ${this.#o.writer.problem}`,
      );
    }
    this.#flush();
  }

  // -------------------------------------------------------------------------------------------
  // What people see
  // -------------------------------------------------------------------------------------------

  #touch(): void {
    if (this.#timer !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#flush();
    }, UPDATE_MS);
    this.#timer.unref?.();
  }

  #flush(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    try {
      this.#o.onUpdate(this.snapshot());
    } catch {
      // A session closing under the run has nowhere to report it.
    }
  }

  snapshot(): WorkflowRun {
    return {
      runId: this.runId,
      name: this.#o.plan.name,
      description: this.#o.plan.description,
      status: this.#status,
      phases: [...this.#phases.entries()].map(([title, phase]) => this.#phaseView(title, phase)),
      logs: this.#logs.map((line) =>
        line.length > MAX_LOG_SHOWN ? `${line.slice(0, MAX_LOG_SHOWN - 1)}…` : line,
      ),
      agentCount: this.#calls.length,
      result: this.#result,
      error: this.#error,
      startedAt: this.#startedAt,
      endedAt: this.#endedAt,
      turnId: this.#o.turnId,
      scriptPath: this.#o.writer.scriptPath,
      resumedFrom: this.#o.plan.resumeFrom,
      notes: [...this.#notes],
      ...(this.#paused && this.#status === "running" ? { paused: true } : {}),
      ...(this.#warning === null || this.#o.ultracode?.() === true
        ? {}
        : { warning: this.#warning }),
      ...(this.#o.sizeGuideline === undefined
        ? {}
        : { sizeGuideline: this.#o.sizeGuideline.value }),
      ...(this.#tokens.size === 0 ? {} : { tokens: this.tokens }),
    };
  }

  /** Round 8: tokens the run's agents have used so far, every attempt included. */
  get tokens(): number {
    let total = 0;
    for (const { tokens } of this.#tokens.values()) total += tokens;
    return total;
  }

  /**
   * Round 8: the tokens the run is on course to use: what it has used, and for each call not
   * finished yet, what a finished call has used on average. Null until a call has finished.
   */
  projectedTokens(): number | null {
    const byCall = new Map<number, number>();
    for (const { index, tokens } of this.#tokens.values()) {
      byCall.set(index, (byCall.get(index) ?? 0) + tokens);
    }
    let finished = 0;
    let finishedTokens = 0;
    let unfinished = 0;
    for (const call of this.#calls) {
      if (call.replayed) continue;
      if (call.state === "completed" || call.state === "failed") {
        finished += 1;
        finishedTokens += byCall.get(call.index) ?? 0;
      } else if (call.state !== "stopped") {
        unfinished += 1;
      }
    }
    if (finished === 0) return null;
    return this.tokens + Math.round((finishedTokens / finished) * unfinished);
  }

  /** Round 8: gives the large-workflow warning once the run passes either documented mark. */
  #checkLarge(): void {
    if (this.#warning !== null) return;
    const guideline = this.#o.sizeGuideline;
    const chosen = guideline?.chosen ? GUIDELINE_AGENTS[guideline.value] : null;
    const most = chosen ?? LARGE_AGENT_COUNT;
    const stop = `It carries on; stop it from the Tasks pane or with /workflows stop ${this.runId} if that is more than you meant.`;
    if (this.#calls.length > most) {
      this.#warning = `Large workflow: it has scheduled ${count(this.#calls.length)} agents, more than the ${most} ${chosen === null ? "dawg flags runs at" : `of the ${guideline?.value} size guideline`}. ${stop}`;
    } else {
      const projected = this.projectedTokens();
      if (projected === null || projected <= LARGE_TOKEN_TOTAL) return;
      this.#warning = `Large workflow: it is on course to use about ${(projected / 1_000_000).toFixed(1)} million tokens, more than 1.5 million. ${stop}`;
    }
    this.#touch();
  }

  #phaseView(title: string | null, phase: { declared: boolean; calls: Call[] }): WorkflowPhase {
    const counts = { pending: 0, queued: 0, running: 0, completed: 0, failed: 0, stopped: 0 };
    for (const call of phase.calls) counts[call.state] += 1;
    // Working agents first, then the latest ended, then the earliest waiting.
    const order = (call: Call): number =>
      call.state === "running" || call.state === "queued"
        ? 0
        : call.state === "failed" || call.state === "stopped"
          ? 1
          : call.state === "completed"
            ? 2
            : 3;
    const ranked = [...phase.calls].sort((a, b) => {
      const d = order(a) - order(b);
      if (d !== 0) return d;
      return order(a) === 3 ? a.index - b.index : b.index - a.index;
    });
    const shown = ranked.slice(0, SHOWN_PER_PHASE).sort((a, b) => a.index - b.index);
    return {
      title,
      declared: phase.declared,
      counts,
      agents: shown.map((call) => this.#agentView(call)),
      hidden: phase.calls.length - shown.length,
    };
  }

  #agentView(call: Call): WorkflowAgent {
    return {
      index: call.index,
      label: call.label,
      phase: call.phase,
      state: call.state,
      agentId: call.agentId,
      sessionId: call.sessionId,
      queuePosition: call.state === "queued" ? call.queuePosition : null,
      replayed: call.replayed,
      activity: call.state === "running" ? call.activity : null,
      result: call.state === "completed" && call.text !== null ? oneLine(call.text, 200) : null,
      error: call.error,
      startedAt: call.startedAt,
      endedAt: call.endedAt,
      ...(call.attempt > 1 ? { attempt: call.attempt } : {}),
      ...(call.retryReason === null ? {} : { retryReason: call.retryReason }),
      ...(call.dawg === null ? {} : { dawg: call.dawg }),
    };
  }
}
