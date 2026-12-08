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
 */
import os from "node:os";
import type {
  WorkflowAgent,
  WorkflowAgentState,
  WorkflowPhase,
  WorkflowPlan,
  WorkflowRun,
  WorkflowRunStatus,
} from "@dawg/protocol";
import { type CallRecord, callKey, type RunWriter, type StoredRun } from "./records.ts";
import {
  type AgentDelivery,
  type SandboxHost,
  type SandboxLimits,
  type SandboxOutcome,
  ScriptSandbox,
} from "./sandbox.ts";
import type { ParsedScript } from "./script.ts";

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
}

export type AgentOutcome =
  | { kind: "completed"; text: string }
  | { kind: "failed"; message: string }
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
  /** Notes for the run from before it started, such as an ignored variable. */
  notes?: string[];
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
  for (const value of [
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
  return {
    label: (label as string | null) ?? (description as string | null),
    agentType: (agentType as string | null) ?? (subagentType as string | null),
    model: model as string | null,
    effort: effort as string | null,
    isolation: isolation as "worktree" | null,
    phase: phase as string | null,
    stallMs: typeof stall === "number" ? stall : null,
    schema: raw.schema ?? null,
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
  #sandbox: ScriptSandbox | null = null;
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
      this.#sandbox = await ScriptSandbox.create({
        host: this.#host(),
        meta: this.#o.parsed.meta,
        args: this.#o.args,
        ...(this.#o.limits === undefined ? {} : { limits: this.#o.limits }),
      });
    } catch (error) {
      return `The workflow interpreter could not start: ${error instanceof Error ? error.message : String(error)}`;
    }
    return this.#sandbox.compile(this.#o.parsed.body);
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
    }
    await this.run();
    return true;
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
      return Promise.resolve({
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
      return Promise.resolve({ error: "agent()'s options could not be read." });
    }
    const options = readOptions(raw);
    if ("problem" in options) return Promise.resolve({ error: options.problem });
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
    };
    this.#calls.push(call);
    this.#phases.get(call.phase)?.calls.push(call);
    this.#touch();

    const record = this.#takeRecord(index, call.key);
    if (record !== null && record.status === "completed" && typeof record.text === "string") {
      const text = record.text;
      call.inputs = { prompt, options: optionsJson };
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
      return Promise.resolve({ error: "A retry was asked for an unknown call." });
    if (this.#ending !== null) return Promise.resolve({ error: this.#ending });
    if (call.agentId === null) {
      // A recorded reply that no longer matches: there is no agent to ask again.
      return Promise.resolve({ call: index, text: null });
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
    if (options.stallMs !== null) {
      once(
        "stallMs",
        "agent()'s stallMs is accepted, but dawg does not restart an agent that stalls: it waits for the agent to finish or be stopped.",
      );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Starting agents
  // -------------------------------------------------------------------------------------------

  #dispatch(): void {
    while (
      this.#ending === null &&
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
    const controller = new AbortController();
    call.controller = controller;
    call.startedAt ??= this.#o.now();
    call.endedAt = null;
    call.error = null;
    if (job.kind === "start" && job.options.schema !== null) {
      this.#schemas.set(call.index, JSON.stringify(job.options.schema, null, 2).slice(0, 20_000));
    }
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
      if (update.queuePosition !== undefined) call.queuePosition = update.queuePosition;
      if (update.activity !== undefined) call.activity = update.activity;
      if (changed) this.#touch();
    };
    let outcome: AgentOutcome;
    try {
      outcome =
        job.kind === "start"
          ? await this.#o.launcher.start({
              runId: this.runId,
              index: call.index,
              label: call.label,
              prompt: job.prompt,
              agentType: job.options.agentType,
              model: job.options.model,
              effort: job.options.effort,
              isolation: job.options.isolation,
              turnId: this.#o.turnId,
              signal: controller.signal,
              progress,
            })
          : await this.#o.launcher.followUp(
              call.agentId ?? "",
              job.prompt,
              controller.signal,
              progress,
            );
    } catch (error) {
      outcome = { kind: "failed", message: error instanceof Error ? error.message : String(error) };
    }
    call.controller = null;
    call.queuePosition = null;
    call.activity = null;
    call.endedAt = this.#o.now();
    const record = (status: CallRecord["status"]) =>
      this.#o.writer.call({
        index: call.index,
        key: call.key,
        status,
        text: null,
        rank: null,
        agentId: call.agentId,
      });
    switch (outcome.kind) {
      case "completed":
        call.state = "completed";
        call.text = outcome.text;
        this.#touch();
        job.resolve({ call: call.index, text: outcome.text });
        return;
      case "failed":
        call.state = "failed";
        call.error = oneLine(outcome.message, 300);
        record("failed");
        this.#log(`Agent "${call.label}" failed, so agent() gave null: ${call.error}`);
        job.resolve({ call: call.index, text: null });
        return;
      case "stopped":
        call.state = "stopped";
        // Stopped with the whole run, it starts over on a relaunch; stopped alone, it failed.
        record(this.#ending !== null ? "stopped" : "failed");
        if (this.#ending === null)
          this.#log(`Agent "${call.label}" was stopped, so agent() gave null.`);
        this.#touch();
        job.resolve({ call: call.index, text: null });
        return;
      case "refused":
        call.state = "failed";
        call.error = oneLine(outcome.message, 300);
        record("failed");
        this.#touch();
        job.resolve({ error: outcome.message });
        return;
    }
  }

  /** Hands back the earliest-received recorded reply, once the interpreter is idle. */
  #releaseSoon(): void {
    if (this.#releaseScheduled) return;
    this.#releaseScheduled = true;
    // After every queued promise job: the interpreter has run all it can, and made every call
    // it was going to make before its next reply.
    setImmediate(() => {
      this.#releaseScheduled = false;
      if (this.#ending !== null || this.#held.length === 0) return;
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
    };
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
    };
  }
}
