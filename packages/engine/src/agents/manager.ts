/**
 * One session's subagents (Phase 4 spec, "Subagents"): starting them with the `Agent` tool,
 * running their tasks on the model's free slots, reporting their state to clients, sending them
 * more work, and stopping them.
 *
 * - A subagent is a child session (./store.ts, ./open.ts): its own transcript and event log under
 *   the parent's `subagents/` folder, run by an ordinary session runtime given a `SubagentRole`.
 *   Clients replay it with `session.replay`; the parent's log carries `subagent.updated`.
 * - A typed agent starts with a fresh history: its own system prompt and tool subset, the
 *   session-context message, and the task. A fork starts from a copy of the parent's
 *   conversation, with the parent's prefix and tools, so its first request reuses the parent's
 *   prompt cache.
 * - Each task needs a seat (./seats.ts): one per conversation slot of the model. Agents beyond
 *   that wait, shown as queued.
 * - Foreground: the parent's call waits for the agent's final message, which is its result.
 *   Background: the call returns at once; when the agent ends, the parent gets a note with its
 *   result, and a parent that is idle is woken with a turn of its own to act on it.
 * - Permissions: the agent's calls are judged by the parent's rules (and mode, unless its file
 *   sets one; see `agentMode`); its prompts are raised in the parent, labelled with it.
 * - SubagentStart and SubagentStop hooks run from the parent's settings.
 * - Added (round 4): the `Agent` tool's `name`, `model` and `effort`; `SendMessage` by name; the
 *   definitions' own hooks, effort, colour, compaction window and `omitClaudeMd`; custom agents
 *   starting in the background by default; "stopped by you" kept across a resume.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  CompatSource,
  ElicitationResponse,
  ErrorInfo,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  SubagentInfo,
  SubagentLabel,
} from "@dawg/protocol";
import type { Message } from "../contracts/messages.ts";
import { ModelError, type RequestPriority, type RequestWaits } from "../contracts/model.ts";
import type { PermissionQuery, PermissionState } from "../contracts/permissions.ts";
import type { PromptPrefix } from "../contracts/prompt.ts";
import type { AnyTool, ElicitationRequest, ToolContext, ToolOutput } from "../contracts/tools.ts";
import type { SessionHooks } from "../hooks/session-hooks.ts";
import type { WorktreeGuard } from "../hooks/worktree.ts";
import { errorInfoFrom } from "../loop/errors.ts";
import type { Emit } from "../loop/types.ts";
import type { SlotScheduler } from "../model/slots.ts";
import { grantedFrom } from "../permissions/auto/rules.ts";
import { decidePermission, describePermissionRequest } from "../permissions/index.ts";
import type { NotedProjectText } from "../prompt/project-text.ts";
import { RuntimeError } from "../runtime/errors.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { TurnOutcome } from "../runtime/types.ts";
import type { SessionWork } from "../runtime/work.ts";
import type { SessionSkills } from "../skills/session-skills.ts";
import { WorkflowManager } from "../workflows/manager.ts";
import type { AgentOutcome, AgentProgress, WorkflowAgentRequest } from "../workflows/run.ts";
import type { WorkflowPreferences } from "../workflows/settings.ts";
import { makeWorkflowTool } from "../workflows/tool.ts";
import {
  type AgentEnvironment,
  agentEffortChoice,
  agentModelChoice,
  EFFORT_LEVEL_VARIABLE,
  SUBAGENT_EFFORT_VARIABLE,
  SUBAGENT_MODEL_FORCE_VARIABLE,
  SUBAGENT_MODEL_VARIABLE,
} from "./env.ts";
import { agentMcpAccess } from "./mcp.ts";
import { type AgentMemory, loadAgentMemory } from "./memory.ts";
import { subagentSystemText } from "./prompts.ts";
import {
  AgentRegistry,
  type AgentSpec,
  agentMode,
  agentTools,
  FORK_TYPE,
  GENERAL_PURPOSE,
  wantsMcp,
} from "./registry.ts";
import type { SubagentRole } from "./role.ts";
import { type Seat, seatsFor } from "./seats.ts";
import { childPaths, childSessionId } from "./store.ts";
import {
  type AgentWorktree,
  createAgentWorktree,
  finishAgentWorktree,
  WorktreeHeldError,
} from "./worktree.ts";

/** Where the session's tools find its subagents (`ToolContext.state`). */
export const AGENTS_STATE_KEY = "agents.session";

/** Documented for Stop hooks, applied to SubagentStop alike: continuations in a row at most. */
const STOP_HOOK_CAP = 8;
/**
 * Round 8: how a task ends when the model stopped sending its reply and the loop gave up waiting
 * (no data for the client's idle window, or a stream that broke off, twice running). A workflow's
 * agent so ended starts over, as a stalled one does.
 */
const LOST_REPLY: ReadonlySet<string> = new Set([
  errorInfoFrom(new ModelError("timeout", "")).message,
  errorInfoFrom(new ModelError("stream_interrupted", "")).message,
]);

/** What a subagent's child session is opened with. */
export interface OpenChildInput {
  childId: string;
  /** Where the agent works: the parent's directory, or its worktree. */
  cwd: string;
  /** Set to create its transcript; null to open the one it has. */
  create: {
    title: string;
    mode: PermissionMode;
    initialMessages: Message[];
    /** Added (round 4): its own effort level; absent for the parent's. */
    effort?: string | null;
  } | null;
  role: SubagentRole;
  /**
   * Added (Phase 6, milestone 14, second look): its priority, the one of the turn that started it;
   * absent for the parent's.
   */
  priority?: RequestPriority;
}

/** What the parent session lends its subagents. Implemented by the session runtime. */
export interface AgentHost {
  readonly sessionId: string;
  readonly cwd: string;
  readonly projectDir: string;
  /** The parent's side folder: the agents' transcripts go in its `subagents/`. */
  readonly sessionDir: string;
  /** Added (round 3): the engine's data root, where the person's agents keep their memory. */
  readonly storeRoot?: string;
  /** Added (round 5, review): the person's home folder, which a hook's worktree may not be. */
  readonly homeDir?: string;
  /** Added (round 3): whether auto memory is on for the session, so its agents' memory is too. */
  memoryOn?(): Promise<boolean>;
  readonly hooks: SessionHooks;
  readonly emit: Emit;
  now(): number;
  mode(): PermissionMode;
  modeAllowed(mode: PermissionMode): boolean;
  permissionState(): PermissionState;
  canAskPermission(): boolean;
  /** Raises a permission request in the parent, as it is (labelled by the caller). */
  askPermission(
    request: PermissionRequest,
    turnId: string,
    signal: AbortSignal,
  ): Promise<PermissionResponse>;
  allowAlways(rules: readonly string[]): Promise<void>;
  /**
   * Added (round 3, MCP elicitation): raises an MCP server's request for input in the parent,
   * labelled with `agent`, its hooks run on it. Absent: nobody is asked.
   */
  elicit?(
    request: ElicitationRequest,
    turnId: string,
    signal: AbortSignal,
    agent: SubagentLabel,
  ): Promise<ElicitationResponse>;
  activeTurnId(): string | null;
  busy(): boolean;
  closed(): boolean;
  /** Keeps a note for the parent's model until its next safe point. */
  queueNote(text: string): void;
  /** Starts a turn of the parent's own, with `text` as its message. Rejects when it is busy. */
  wake(text: string): Promise<void>;
  subscribe(listener: (event: LoggedEvent) => void): () => void;
  /** The parent's stored events, to rebuild its agents when it opens again. */
  storedEvents(): readonly LoggedEvent[];
  /**
   * Added (Phase 6, milestone 7, review): the events holding the person's messages, for auto mode's
   * check of its agents' calls, where they are not the parent's own: a dawg's member session's are
   * its group chat's, a run's those of the chat that started its chain. Absent: `storedEvents`.
   */
  personEvents?(): readonly { event: string; payload: Record<string, unknown> }[];
  /** Added (round 9, review): the parent's totals, which its agents' work adds to. */
  readonly work?: SessionWork;
  /** Phase 6, milestone 10: the session's priority, which its agents have too. */
  readonly priority?: RequestPriority;
  /**
   * Added (Phase 6, milestone 14, second look): the priority of what a turn started, where it is
   * not the session's: a dawg's turn that a report woke is background work, and so is all it
   * starts, a workflow's steps included, after the turn ends. Absent: `priority`.
   */
  priorityOf?(turnId: string | null): RequestPriority;
  /** Whether project code from this file may take effect (the trust store). */
  allows(source: CompatSource): Promise<boolean>;
  /**
   * Added (round 4): the effort levels the session's model accepts, lowest first as its template
   * lists them; empty when it has none. Absent: none.
   */
  effortLevels?(): readonly string[];
  /**
   * Added (round 5): the subagent model and effort variables (./env.ts), from the engine's
   * environment with the settings' `env` laid over. Absent: none set.
   */
  agentEnvironment?(): AgentEnvironment;
  /**
   * Added (Phase 5, round 7, workflows): the engine's environment with the settings' `env` laid
   * over. Absent: the engine's own.
   */
  environment?(): Record<string, string | undefined>;
  /**
   * Added (Phase 6, milestone 3): why its agents get no worktree here (a dawg's session, whose
   * folders git must not run in outside its sandbox), or null. Absent: they may.
   */
  worktreesOff?(): string | null;
  /** Phase 6, milestone 20: a dawg's session, where no agent's own MCP server starts (./mcp.ts). */
  ofDawg?(): boolean;
  /**
   * Added (Phase 6, milestone 14): a workflow's step handed to a dawg (`agent()`'s `dawg`): a run
   * of the dawg's own, which the workflow waits for (../dawgs/handoffs.ts). Absent: none can be.
   */
  dawgStep?(request: WorkflowAgentRequest): Promise<AgentOutcome>;
  /**
   * Added (sandbox review, 2026-12-17): set while the session's commands are sandboxed, so that git
   * makes and removes its agents' worktrees in a sandbox too (./worktree.ts); `mayLeave`, whether
   * one may run outside it once the person says so. Null, or absent: they are not.
   */
  commandSandbox?(): { mayLeave: boolean } | null;
  /** Added (round 7): whether one definition, by its hash, has the person's consent. */
  allowsDefinition?(source: CompatSource, id: string): Promise<boolean>;
  /** Added (round 7): why the settings turn workflows off (`disableWorkflows`), or null. */
  workflowsOff?(): string | null;
  /** Added (round 8): the size guideline, ultracode and the keyword trigger (../workflows). */
  workflowPreferences?(): WorkflowPreferences;
  /** Added (round 8): records consent for one definition the person made themselves. */
  approveDefinition?(source: CompatSource, id: string): Promise<void>;
  /** The scheduler of the parent's conversation slots, or null when they are not ours. */
  scheduler(): SlotScheduler | null;
  /** What a fork copies: the parent's prefix, tools and view now. */
  forkBasis(): {
    prefix: PromptPrefix;
    tools: readonly AnyTool[];
    toolMap: ReadonlyMap<string, AnyTool>;
    /** The parent's project text, when it is in its notes (`SubagentRole.fork`). */
    projectText?: NotedProjectText | null;
    view: readonly Message[];
  };
  /** The tools a session offers, before the agent tools: what an agent's subset comes from. */
  offeredTools(): readonly AnyTool[];
  skills(): SessionSkills;
  /** A new agent's first message: the session context for its working directory. */
  sessionContext(cwd: string): Promise<Message>;
  /** A note as a message for an agent's history. */
  note(text: string): Message;
  open(input: OpenChildInput): Promise<SessionRuntime>;
  /**
   * Saves an agent's file changes in the parent's checkpoint for `turnId`, the turn that started
   * it (null: the latest), marked with the agent (../checkpoints). Absent: they are not saved there.
   */
  fileChanges?(
    turnId: string | null,
    agent: SubagentLabel,
  ): {
    before(paths: readonly string[]): Promise<void>;
    after(paths: readonly string[]): Promise<void>;
  };
}

interface Task {
  controller: AbortController;
  done: Promise<TaskResult>;
}

/** For what call an agent's worktree is made, should the person have to be asked about it. */
interface WorktreeAsking {
  toolCallId: string;
  /** The turn the card belongs to when the session is in none. */
  turnId?: string;
  prompt: string;
  signal: AbortSignal;
}

interface Agent {
  info: SubagentInfo;
  /** Null for a fork. */
  spec: AgentSpec | null;
  /** Where it works. */
  cwd: string;
  worktree: AgentWorktree | null;
  /** Its project code (grants, a looser mode) may take effect. */
  approved: boolean;
  runtime: SessionRuntime | null;
  task: Task | null;
  /** SubagentStop continuations in a row this task. */
  stopRuns: number;
  /** Added (round 3): its own memory as first loaded, kept for its later tasks; undefined until then. */
  memory?: AgentMemory | null;
  /** Added (round 5): its current task came from the person (`subagent.send`), not the model. */
  fromPerson?: boolean;
  /** Added (round 7): told each change of its state, for the workflow run it belongs to. */
  watch?: (info: SubagentInfo) => void;
  /** Phase 6, milestone 10: told of its wait for a seat, when a hook's time limit is on it. */
  waits?: RequestWaits;
}

type TaskResult =
  | { kind: "completed"; text: string; partial: boolean }
  | { kind: "failed"; error: ErrorInfo }
  | { kind: "stopped" };

export interface AgentInput {
  description: string;
  prompt: string;
  subagent_type?: string;
  run_in_background?: boolean;
  isolation?: "worktree";
  /** Added (round 4): a name `SendMessage` reaches it by, as well as its id. */
  name?: string;
  /** Added (round 4): a model alias for this agent; mapped to the session's model (principle 4). */
  model?: string;
  /** Added (round 4): its effort level, mapped onto the model's levels. */
  effort?: string;
}

/** The model aliases the `Agent` tool's `model` takes, as documented (not full ids or `inherit`). */
export const MODEL_ALIASES: readonly string[] = ["sonnet", "opus", "haiku", "fable"];

/** The documented effort levels, lowest first. */
export const EFFORT_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Added (round 4): a documented effort level as one the model accepts: the level itself when the
 * model has it, else the highest it has below it, else the lowest it has above it. Levels the
 * model lists that are not documented ones are never chosen. Null when it has none to choose.
 */
export function mapEffort(level: string, levels: readonly string[]): string | null {
  const rank = EFFORT_LEVELS.indexOf(level);
  if (rank < 0) return null;
  if (levels.includes(level)) return level;
  const known = EFFORT_LEVELS.filter((l) => levels.includes(l));
  const below = known.filter((l) => EFFORT_LEVELS.indexOf(l) < rank);
  if (below.length > 0) return below[below.length - 1] ?? null;
  return known[0] ?? null;
}

/** Why a name the model gave an agent cannot be used, or null when it can. */
function nameProblem(name: string): string | null {
  if (/^agent-\d+$/.test(name)) {
    return `"${name}" looks like an agent id, so it cannot be a name: give the agent a name of words, such as "reviewer".`;
  }
  if (name.length > 64 || /[\r\n]/.test(name)) {
    return "An agent's name must be one line of at most 64 characters.";
  }
  return null;
}

export interface SendMessageInput {
  to: string;
  message: string;
}

function text(content: string, isError = false): ToolOutput {
  return { content: [{ type: "text", text: content }], ...(isError ? { isError: true } : {}) };
}

/** Added (round 4): the notes about a call's `model` and `effort`, as a line for the model. */
function notesLine(notes: readonly string[]): string {
  return notes.length === 0 ? "" : `\n\nNotes: ${notes.join(" ")}`;
}

/** A result with the call's notes after it. */
function withNotes(output: ToolOutput, notes: readonly string[]): ToolOutput {
  if (notes.length === 0) return output;
  return {
    ...output,
    content: [...output.content, { type: "text", text: notesLine(notes).trim() }],
  };
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One line for people about a tool call an agent made: "Read src/app.ts". */
export function activityOf(toolName: string, input: unknown, cwd: string): string {
  const fields = (input ?? {}) as Record<string, unknown>;
  const pick = (key: string) => (typeof fields[key] === "string" ? (fields[key] as string) : null);
  const file = pick("file_path") ?? pick("path") ?? pick("notebook_path");
  if (file !== null) {
    const rel = path.isAbsolute(file) ? path.relative(cwd, file) : file;
    const shown = rel === "" || rel.startsWith("..") ? file : rel;
    return `${toolName} ${oneLine(shown, 80)}`;
  }
  const target = pick("command") ?? pick("pattern") ?? pick("url") ?? pick("query");
  return target === null ? toolName : `${toolName} ${oneLine(target, 80)}`;
}

const FORK_DIRECTIVE = (task: string) =>
  `You are a fork of the conversation above: a copy of the agent that wrote it, started to do one task on your own. That agent carries on without you and sees only your final message. Do only this task; do not continue its other work.\n\nYour task:\n\n${task}`;

export class SubagentManager {
  readonly registry: AgentRegistry;
  readonly #agents = new Map<string, Agent>();
  /**
   * Added (round 4): the agent each name reached when the model last used it to send a message,
   * so a name a newer agent took since is refused rather than misrouted (as documented). Kept
   * while the session is open.
   */
  readonly #reached = new Map<string, string>();
  #host: AgentHost | null = null;
  #next = 1;
  #closing = false;
  #stopEvents: (() => void) | null = null;
  readonly #agentTool: AnyTool;
  readonly #sendTool: AnyTool;
  /** Added (Phase 5, round 7): the session's workflows, whose agents are this session's subagents. */
  readonly workflows: WorkflowManager;
  readonly #workflowTool: AnyTool;

  constructor(registry: AgentRegistry, workflows: WorkflowManager = new WorkflowManager()) {
    this.registry = registry;
    this.#agentTool = makeAgentTool(this);
    this.#sendTool = makeSendMessageTool(this);
    this.workflows = workflows;
    this.#workflowTool = makeWorkflowTool(workflows);
  }

  static async load(input: {
    homeDir: string;
    cwd: string;
    projectDir: string;
    /** Added (round 4): the session's own agents (`--agents`). */
    sessionAgents?: Parameters<typeof AgentRegistry.load>[0]["sessionAgents"];
    /** Added (round 5): the agents of the plugins in force (../plugins). */
    plugins?: Parameters<typeof AgentRegistry.load>[0]["plugins"];
    /**
     * Added (round 7 follow-up): the workflows of the plugins in force, and every plugin folder,
     * whose other files never run as workflows (../workflows/manager.ts).
     */
    pluginWorkflows?: Parameters<typeof WorkflowManager.load>[0]["plugins"];
    pluginFolders?: readonly string[];
    /**
     * Added (Phase 6, milestone 3, review): a dawg's session, whose folders its commands write.
     * Its workflows are the person's saved ones and those written in the call: none is read from
     * its folders, or from a file it names, by the engine.
     */
    confined?: boolean;
  }): Promise<SubagentManager> {
    // Round 7: the saved workflows, which the Workflow tool's description lists.
    const [registry, workflows] = await Promise.all([
      AgentRegistry.load(input),
      WorkflowManager.load({
        homeDir: input.homeDir,
        cwd: input.confined === true ? input.homeDir : input.cwd,
        projectDir: input.confined === true ? input.homeDir : input.projectDir,
        ...(input.confined === true ? { scriptFiles: false } : {}),
        ...(input.pluginWorkflows === undefined ? {} : { plugins: input.pluginWorkflows }),
        ...(input.pluginFolders === undefined ? {} : { pluginFolders: input.pluginFolders }),
      }),
    ]);
    return new SubagentManager(registry, workflows);
  }

  /**
   * The session's `Agent` and `SendMessage` tools, whose descriptions list its agents, and (round
   * 7) the `Workflow` tool.
   */
  get tools(): readonly AnyTool[] {
    return [this.#agentTool, this.#sendTool, this.#workflowTool];
  }

  get sessionId(): string | null {
    return this.#host?.sessionId ?? null;
  }

  /**
   * Lends the manager its session. Rebuilds the agents earlier runs started from the stored
   * events: one left queued or running when the session stopped is reported stopped.
   */
  bind(host: AgentHost): void {
    this.#host = host;
    const latest = new Map<string, SubagentInfo>();
    for (const event of host.storedEvents()) {
      if (event.event !== "subagent.updated") continue;
      const info = (event.payload as unknown as { agent: SubagentInfo }).agent;
      // Phase 6, milestone 6: a handoff to a teammate is no subagent (../dawgs/handoffs.ts).
      if (info.dawg !== undefined) continue;
      latest.set(info.agentId, info);
    }
    for (const info of latest.values()) {
      const number = Number(/^agent-(\d+)$/.exec(info.agentId)?.[1] ?? 0);
      this.#next = Math.max(this.#next, number + 1);
      const agent: Agent = {
        info,
        spec: info.fork ? null : (this.registry.find(info.agentType) ?? null),
        cwd: host.cwd,
        worktree: null,
        approved: false,
        runtime: null,
        task: null,
        stopRuns: 0,
      };
      this.#agents.set(info.agentId, agent);
      if (info.status === "queued" || info.status === "running") {
        this.#update(agent, {
          status: "stopped",
          queuePosition: null,
          endedAt: host.now(),
          activity: null,
        });
      }
    }
    // A main conversation holds a seat while its turn runs (./seats.ts).
    const seats = seatsFor(host.scheduler());
    this.#stopEvents = host.subscribe((event) => {
      if (event.event !== "turn.started" && event.event !== "turn.finished") return;
      const turnId = typeof event.payload.turnId === "string" ? event.payload.turnId : null;
      const priority = host.priorityOf?.(turnId) ?? host.priority;
      seats?.setActive(host.sessionId, event.event === "turn.started", priority);
    });
    // Round 7: the session's workflows start their agents here (../workflows).
    this.workflows.bind(
      {
        sessionId: host.sessionId,
        sessionDir: host.sessionDir,
        cwd: host.cwd,
        projectDir: host.projectDir,
        emit: host.emit,
        now: () => host.now(),
        activeTurnId: () => host.activeTurnId(),
        closed: () => host.closed(),
        busy: () => host.busy(),
        queueNote: (text) => host.queueNote(text),
        wake: (text) => host.wake(text),
        storedEvents: () => host.storedEvents(),
        environment: () => host.environment?.() ?? { ...process.env },
        slots: () => host.scheduler()?.slots.length ?? null,
        allows: (source) => host.allows(source),
        ...(host.allowsDefinition === undefined
          ? {}
          : {
              allowsDefinition: (source: CompatSource, id: string) =>
                host.allowsDefinition?.(source, id) ?? Promise.resolve(false),
            }),
        workflowsOff: () => host.workflowsOff?.() ?? null,
        // Round 8: what shapes the workflows the model writes, and consent for one it saved.
        preferences: () => host.workflowPreferences?.(),
        ...(host.approveDefinition === undefined
          ? {}
          : {
              approveDefinition: (source: CompatSource, id: string) =>
                host.approveDefinition?.(source, id) ?? Promise.resolve(),
            }),
      },
      {
        start: (request) => this.#startWorkflowAgent(request),
        followUp: (agentId, message, signal, progress) =>
          this.#followUpWorkflowAgent(agentId, message, signal, progress),
      },
    );
  }

  #requireHost(): AgentHost {
    if (this.#host === null) throw new Error("The subagents are not bound to a session.");
    return this.#host;
  }

  /** Every agent of the session, oldest first. */
  list(): SubagentInfo[] {
    return [...this.#agents.values()].map((agent) => ({ ...agent.info }));
  }

  /** The live runtime of an agent's session, for replaying it while it works. */
  runtimeOf(childSessionId: string): SessionRuntime | undefined {
    for (const agent of this.#agents.values()) {
      if (agent.info.sessionId === childSessionId && agent.runtime !== null) return agent.runtime;
    }
    return undefined;
  }

  /** Whether a rule in force names an agent type (`Agent(Explore)`), so calls are judged by it. */
  ruleNamesAgents(): boolean {
    const host = this.#host;
    if (host === null) return false;
    const { rules } = host.permissionState();
    return [...rules.allow, ...rules.ask, ...rules.deny].some((r) => r.rule.startsWith("Agent("));
  }

  /** Whether an agent is running or waiting for a slot. */
  get running(): number {
    let count = 0;
    for (const agent of this.#agents.values()) if (agent.task !== null) count += 1;
    return count;
  }

  // -------------------------------------------------------------------------------------------
  // Starting
  // -------------------------------------------------------------------------------------------

  /** The `Agent` tool: starts an agent on a task. */
  async start(
    input: AgentInput,
    ctx: ToolContext,
    from: { skill?: string } = {},
  ): Promise<ToolOutput> {
    const host = this.#requireHost();
    if (ctx.sessionId !== host.sessionId) {
      return text(
        "A subagent cannot start agents of its own. Do the work yourself, or report back what needs another agent.",
        true,
      );
    }
    if (this.#closing || host.closed()) return text("The session is closing.", true);
    const type = (input.subagent_type ?? "").trim() || GENERAL_PURPOSE;
    const fork = type === FORK_TYPE;
    const spec = fork ? null : this.registry.find(type);
    if (!fork && spec === undefined) {
      const known = [...this.registry.names, FORK_TYPE].map((n) => `"${n}"`).join(", ");
      return text(`There is no agent type "${type}". Use one of: ${known}.`, true);
    }
    const description = oneLine(input.description, 120) || oneLine(input.prompt, 60);
    const memory = !fork && spec !== undefined ? await this.#memoryFor(spec) : null;
    if (!fork && spec !== undefined && spec !== null) {
      const tools = agentTools(spec, host.offeredTools(), { memory: memory !== null });
      // MCP tools join when its session decides them, so a list of only those is fine.
      if (tools.length === 0 && !wantsMcp(spec)) {
        return text(
          `The ${spec.name} agent would have no tools: none of the tools its file lists (${(spec.tools ?? []).join(", ")}) is available to subagents. Fix its tools field, or use another agent.`,
          true,
        );
      }
    }
    // Added (round 4): a name, unique among the agents still working.
    const name = (input.name ?? "").trim() || null;
    if (name !== null) {
      const problem = nameProblem(name);
      if (problem !== null) return text(problem, true);
      const holder = this.#holderOf(name);
      if (holder !== undefined && holder.task !== null) {
        return text(
          `The name "${name}" belongs to ${holder.info.agentId}, which is still working: names are unique among the agents still working. Give this agent another name, or wait for ${holder.info.agentId} and send it more with SendMessage.`,
          true,
        );
      }
    }
    const notes = [...this.#modelNotes(input.model, spec ?? null)];
    const effort = this.#effortOf(input.effort, spec ?? null, notes, fork);
    // Custom agents start in the background unless the call asks to wait, as documented; a
    // definition's `background: true` always does, and `false` waits unless the call asks not to.
    const background =
      spec?.background === true || (input.run_in_background ?? spec?.startsInBackground === true);
    const isolation = input.isolation ?? spec?.isolation ?? null;
    // Consent is asked of the trust store only for what needs it: a project file's power, and
    // the servers and hooks of an agent file that is not the person's own (./mcp.ts).
    const approved =
      spec !== undefined &&
      spec !== null &&
      (spec.projectCode || spec.serversNeedConsent === true || spec.hooksNeedConsent === true) &&
      spec.source !== null
        ? await host.allows(spec.source).catch(() => false)
        : true;

    const number = this.#next;
    this.#next += 1;
    const agentId = `agent-${number}`;
    const childId = childSessionId(host.sessionId, number);
    const turnId = host.activeTurnId();
    const now = host.now();
    const agent: Agent = {
      info: {
        agentId,
        sessionId: childId,
        agentType: fork ? FORK_TYPE : (spec as AgentSpec).name,
        description,
        toolCallId: ctx.toolCallId,
        turnId,
        fork,
        background,
        status: "queued",
        queuePosition: null,
        worktree: null,
        startedAt: now,
        endedAt: null,
        toolUses: 0,
        activity: from.skill === undefined ? null : `Running the ${from.skill} skill`,
        result: null,
        error: null,
        ...(name === null ? {} : { name }),
        ...((spec?.color ?? null) === null ? {} : { color: spec?.color ?? null }),
      },
      spec: spec ?? null,
      cwd: host.cwd,
      worktree: null,
      approved,
      runtime: null,
      task: null,
      stopRuns: 0,
      memory,
    };
    this.#agents.set(agentId, agent);

    // Its own git worktree, when asked for (./worktree.ts says why the engine makes it).
    if (isolation === "worktree") {
      try {
        agent.worktree = await this.#makeWorktree(agent, `agent-${shortId(childId)}`, {
          toolCallId: ctx.toolCallId,
          prompt: input.prompt,
          signal: ctx.signal,
        });
        agent.cwd = agent.worktree.cwd;
        agent.info.worktree = { path: agent.worktree.path, branch: agent.worktree.branch };
      } catch (error) {
        this.#agents.delete(agentId);
        return text(
          `Could not start the agent in a worktree: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
    }

    // Its transcript exists from now on, so a client can open it while it waits.
    try {
      const initial = await this.#initialMessages(agent, ctx.signal);
      agent.runtime = await host.open({
        childId,
        cwd: agent.cwd,
        create: {
          title: description,
          mode: this.#modeOf(agent),
          initialMessages: initial,
          ...(effort === null ? {} : { effort }),
        },
        role: this.#role(agent),
        ...this.#priorityOf(agent),
      });
    } catch (error) {
      this.#agents.delete(agentId);
      if (agent.worktree !== null) await this.#finishWorktree(agent.worktree).catch(() => {});
      return text(
        `Could not start the agent: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
    this.#emit(agent);

    const prompt = fork ? FORK_DIRECTIVE(input.prompt) : input.prompt;
    if (background) {
      this.#launch(agent, prompt, null);
      return text(
        `Started ${agentId} (${agent.info.agentType}${name === null ? "" : `, named "${name}"`}) in the background. A note will tell you when it finishes, with its final message. Carry on with other work meanwhile; do not wait for it or check on it.${this.#worktreeLine(agent)}${notesLine(notes)}`,
      );
    }
    const result = await this.#foreground(agent, prompt, ctx.signal);
    return withNotes(this.#resultOutput(agent, result), notes);
  }

  /**
   * Added (round 4): the agent that holds a name now: the newest given it. Names are unique among
   * agents still working, so an older holder has finished.
   */
  #holderOf(name: string): Agent | undefined {
    let found: Agent | undefined;
    for (const agent of this.#agents.values()) if (agent.info.name === name) found = agent;
    return found;
  }

  /**
   * Makes an agent's worktree. One the sandbox held back (./worktree.ts) is made outside it when the
   * person says so, on the card a command that asks to leave the sandbox gets; where nobody can be
   * asked, or they say no, this throws the same words (a `WorktreeHeldError`).
   */
  async #makeWorktree(
    agent: Agent,
    name: string,
    asking: WorktreeAsking | null,
  ): Promise<AgentWorktree> {
    const host = this.#requireHost();
    // Phase 6, milestone 3: a dawg's session makes none (git would run in its folders).
    const off = host.worktreesOff?.() ?? null;
    if (off !== null) throw new Error(off);
    const make = (confined: boolean) =>
      createAgentWorktree(host.cwd, name, host.hooks, this.#worktreeGuard(), confined);
    const sandbox = host.commandSandbox?.() ?? null;
    try {
      return await make(sandbox !== null);
    } catch (error) {
      if (!(error instanceof WorktreeHeldError)) throw error;
      const no = await this.#leaveSandbox(agent, error.message, sandbox?.mayLeave === true, asking);
      if (no !== null) throw new WorktreeHeldError(`${error.message} ${no}`);
      return await make(false);
    }
  }

  /** Asks to make an agent's worktree outside the sandbox: null for yes, else why not. */
  async #leaveSandbox(
    agent: Agent,
    why: string,
    mayLeave: boolean,
    asking: WorktreeAsking | null,
  ): Promise<string | null> {
    const host = this.#requireHost();
    if (!mayLeave) return "The settings allow nothing outside the sandbox.";
    const mode = host.mode();
    if (mode === "bypassPermissions") return null;
    const turnId = host.activeTurnId() ?? asking?.turnId ?? agent.info.turnId;
    if (asking === null || turnId === null || mode === "dontAsk" || !host.canAskPermission()) {
      return "Making it outside the sandbox needs a yes, and no one can be asked here.";
    }
    const answer = await host.askPermission(
      {
        requestId: randomUUID(),
        toolCallId: asking.toolCallId,
        toolName: "Agent",
        input: {
          subagent_type: agent.info.agentType,
          description: agent.info.description,
          prompt: asking.prompt,
          isolation: "worktree",
        },
        title: "Make the agent's worktree outside the sandbox",
        reason: `${why} Outside it, the repository's filters and hooks run with full access.`,
        suggestions: [],
        sandbox: { placement: "outside", reason: "retry", blocked: [] },
        onceOnly: true,
      },
      turnId,
      asking.signal,
    );
    if (answer.behavior === "allow") return null;
    const said = answer.message?.trim() ?? "";
    return `The person did not allow making it outside the sandbox.${said === "" ? "" : ` They said: ${said}`}`;
  }

  #finishWorktree(worktree: AgentWorktree) {
    return finishAgentWorktree(worktree, (this.#host?.commandSandbox?.() ?? null) !== null);
  }

  /** The variables of ./env.ts in force now; none set without a host that reads them. */
  #environment(): AgentEnvironment {
    return (
      this.#host?.agentEnvironment?.() ?? {
        subagentModel: null,
        forceSubagentModel: false,
        effortLevel: null,
        subagentEffort: null,
        problems: [],
      }
    );
  }

  /**
   * Added (round 4): what the call's `model` comes to: the session's model, said in a note.
   * Round 5: by the documented order with `CLAUDE_CODE_SUBAGENT_MODEL` and its force switch.
   */
  #modelNotes(model: string | undefined, spec: AgentSpec | null): string[] {
    const asked = (model ?? "").trim();
    const own = spec?.model ?? null;
    const env = this.#environment();
    const notes: string[] = [...env.problems.filter((p) => p.includes("SUBAGENT_MODEL"))];
    const alias = MODEL_ALIASES.includes(asked.toLowerCase()) ? asked : null;
    if (asked !== "" && alias === null) {
      notes.push(
        `model “${asked}” is not one of the aliases the Agent tool takes (${MODEL_ALIASES.join(", ")}), so it was ignored: the agent runs on the session's model.`,
      );
    }
    const choice = agentModelChoice({
      call: alias,
      definition: own ?? (spec?.modelInherit === true ? "inherit" : null),
      env,
    });
    if (env.forceSubagentModel && (alias !== null || own !== null)) {
      notes.push(
        `${SUBAGENT_MODEL_FORCE_VARIABLE} is on, so ${choice.name === null ? "the main conversation's model" : `${SUBAGENT_MODEL_VARIABLE} “${choice.name}”`} takes the place of ${alias !== null ? `the call's “${alias}”` : `the definition's “${own}”`}.`,
      );
    }
    if (choice.from === "call") {
      notes.push(
        `model “${asked}” is mapped to the session's model: model names are mapped, not obeyed${own === null ? "" : `. It takes the place of the definition's “${own}”`}.`,
      );
    } else if (choice.from === "environment" && choice.name !== null) {
      notes.push(
        `${SUBAGENT_MODEL_VARIABLE} “${choice.name}” is mapped to the session's model: model names are mapped, not obeyed.`,
      );
    }
    return notes;
  }

  /**
   * Added (round 4): the effort level the agent runs at: the call's, else its definition's,
   * mapped onto the model's levels; null for the parent's. What was changed or could not be
   * honoured goes in `notes`; nothing fails. Round 5: `CLAUDE_CODE_EFFORT_LEVEL` wins over both
   * (it sets every request's effort, ../runtime/session.ts), and `CLAUDE_CODE_SUBAGENT_EFFORT`
   * comes after them, except for a fork.
   */
  #effortOf(
    asked: string | undefined,
    spec: AgentSpec | null,
    notes: string[],
    fork = false,
  ): string | null {
    const own = spec?.effort ?? null;
    const call = (asked ?? "").trim().toLowerCase();
    if (call !== "" && !EFFORT_LEVELS.includes(call)) {
      notes.push(
        `effort “${asked}” is not ${EFFORT_LEVELS.slice(0, -1).join(", ")} or ${EFFORT_LEVELS.at(-1)}, so ${own === null ? "the session's effort applies" : `the definition's “${own}” applies`}.`,
      );
    }
    const env = this.#environment();
    for (const problem of env.problems) {
      if (problem.includes(EFFORT_LEVEL_VARIABLE) || problem.includes(SUBAGENT_EFFORT_VARIABLE)) {
        notes.push(problem);
      }
    }
    const choice = agentEffortChoice({
      call: call !== "" && EFFORT_LEVELS.includes(call) ? call : null,
      definition: own,
      fork,
      env,
    });
    if (choice.from === "environment") {
      // Every request's effort comes from the variable, so the agent's own is not used.
      if (call !== "" || own !== null) {
        notes.push(
          `effort ${call !== "" ? `“${call}” (the call's)` : `“${own}” (the definition's)`} gives way to ${EFFORT_LEVEL_VARIABLE}, which sets the effort of every request.`,
        );
      }
      return null;
    }
    const level = choice.level;
    if (level === null) return null;
    const from =
      choice.from === "call"
        ? "the call's"
        : choice.from === "definition"
          ? "the definition's"
          : SUBAGENT_EFFORT_VARIABLE;
    const levels = this.#requireHost().effortLevels?.() ?? [];
    const mapped = mapEffort(level, levels);
    if (mapped === null) {
      notes.push(
        `effort “${level}” (${from}) was accepted, but the session's model has no effort levels to map it to, so it runs at the model's default.`,
      );
      return null;
    }
    if (mapped !== level) {
      notes.push(
        `effort “${level}” (${from}) is mapped to “${mapped}”, the nearest level the session's model has.`,
      );
    }
    return mapped;
  }

  /** The `SendMessage` tool: another task for an agent that has finished. */
  async send(input: SendMessageInput, ctx: ToolContext): Promise<ToolOutput> {
    const host = this.#requireHost();
    if (ctx.sessionId !== host.sessionId) {
      return text("A subagent cannot send messages to other agents.", true);
    }
    const to = input.to.trim();
    let agent = this.#agents.get(to);
    let byName = false;
    if (agent === undefined) {
      // Added (round 4): by name. A name is checked against the agent it reached before, so a
      // name a newer agent took is refused rather than misrouted (as documented).
      const holder = this.#holderOf(to);
      const earlier = this.#reached.get(to);
      if (holder !== undefined && earlier !== undefined && earlier !== holder.info.agentId) {
        return text(
          `The name "${to}" now reaches ${holder.info.agentId}, a newer agent, not ${earlier}, which it reached earlier. Nothing was sent. Use an id instead: "${holder.info.agentId}" for the newer agent, "${earlier}" for the earlier one.`,
          true,
        );
      }
      agent = holder;
      byName = holder !== undefined;
    }
    if (agent === undefined) {
      const known = [...this.#agents.values()].map((a) =>
        a.info.name == null ? a.info.agentId : `${a.info.agentId} ("${a.info.name}")`,
      );
      return text(
        known.length === 0
          ? `There is no agent "${input.to}": this session has not started any.`
          : `There is no agent "${input.to}". This session's agents: ${known.join(", ")}.`,
        true,
      );
    }
    if (agent.task !== null) {
      return text(
        `${agent.info.agentId} is still working. A note will tell you when it finishes; send it more then.`,
        true,
      );
    }
    if (agent.info.stoppedByPerson === true) {
      return text(
        `${agent.info.agentId} was stopped by the user, so it takes no more messages. Start a new agent if the work still needs doing.`,
        true,
      );
    }
    // The name now reaches this agent: by name, or by id when it holds its name.
    const ownName = agent.info.name ?? null;
    if (byName) this.#reached.set(to, agent.info.agentId);
    else if (ownName !== null && this.#holderOf(ownName) === agent) {
      this.#reached.set(ownName, agent.info.agentId);
    }
    const problem = await this.#reopen(agent, {
      toolCallId: ctx.toolCallId,
      prompt: input.message,
      signal: ctx.signal,
    });
    if (problem !== null) return text(problem, true);
    agent.fromPerson = false;
    this.#update(agent, {
      toolCallId: ctx.toolCallId,
      turnId: host.activeTurnId(),
      background: false,
      status: "queued",
      endedAt: null,
      result: null,
      error: null,
      activity: null,
    });
    const result = await this.#foreground(agent, input.message, ctx.signal);
    return this.#resultOutput(agent, result);
  }

  /**
   * Opens a finished agent's session again for another task, in its worktree when it had one.
   * Resolves with why it cannot, or null.
   */
  async #reopen(agent: Agent, asking: WorktreeAsking | null = null): Promise<string | null> {
    const host = this.#requireHost();
    if (agent.memory === undefined && agent.spec !== null) {
      agent.memory = await this.#memoryFor(agent.spec);
    }
    if (agent.spec === null && !agent.info.fork) {
      return `${agent.info.agentId} cannot be sent more: its agent type "${agent.info.agentType}" is no longer defined.`;
    }
    if (agent.worktree === null && agent.info.worktree !== null) {
      // Its worktree was removed when it had nothing in it; it works in a fresh one.
      try {
        const name = path.basename(agent.info.worktree.path);
        agent.worktree = await this.#makeWorktree(agent, name, asking);
        agent.cwd = agent.worktree.cwd;
      } catch (error) {
        // Sandbox review: one the sandbox held is said, not worked around in the parent's checkout.
        if (error instanceof WorktreeHeldError) return error.message;
        agent.info.worktree = null;
        agent.cwd = host.cwd;
      }
    }
    try {
      agent.runtime = await host.open({
        childId: agent.info.sessionId,
        cwd: agent.cwd,
        create: null,
        role: this.#role(agent),
        ...this.#priorityOf(agent),
      });
    } catch (error) {
      return `Could not reopen ${agent.info.agentId}: ${error instanceof Error ? error.message : String(error)}`;
    }
    return null;
  }

  /**
   * Added (round 5): the person's message to an agent that has finished, failed or been stopped,
   * typed into its transcript (`subagent.send`; the subagents docs: "type a message into a
   * stopped or completed subagent's transcript to resume it"). It goes to the agent as the
   * model's SendMessage would, and resumes even an agent the person stopped, since the person
   * asks for it; the model's SendMessage to that agent stays refused. The task runs in the
   * background, and the main conversation hears when it ends, as for a background agent.
   * Throws a RuntimeError: InvalidParams for an unknown agent, InvalidState while it works or when
   * it cannot be resumed.
   */
  async sendFromPerson(agentId: string, message: string): Promise<SubagentInfo> {
    const host = this.#requireHost();
    const agent = this.#agents.get(agentId);
    if (agent === undefined) {
      throw new RuntimeError("InvalidParams", `There is no agent ${agentId} in this session.`);
    }
    if (this.#closing || host.closed()) {
      throw new RuntimeError("InvalidState", "The session is closing.");
    }
    if (agent.task !== null) {
      throw new RuntimeError(
        "InvalidState",
        `${agentId} is still working. Send it more once it finishes, or stop it first.`,
      );
    }
    if (agent.info.agentType === "hook" && (agent.spec?.source ?? null) === null) {
      throw new RuntimeError(
        "InvalidState",
        `${agentId} checked a hook's condition; it cannot be sent more.`,
      );
    }
    const problem = await this.#reopen(agent);
    if (problem !== null) throw new RuntimeError("InvalidState", problem);
    agent.fromPerson = true;
    this.#update(agent, {
      toolCallId: null,
      turnId: host.activeTurnId(),
      background: true,
      status: "queued",
      endedAt: null,
      result: null,
      error: null,
      activity: null,
      // The person resumed it: the model may send it more again.
      stoppedByPerson: false,
    });
    this.#launch(agent, message, null);
    return { ...agent.info };
  }

  /** Stops a queued or running agent. False when it had ended. */
  async stop(agentId: string): Promise<boolean> {
    const agent = this.#agents.get(agentId);
    if (agent === undefined) throw new Error(`There is no agent ${agentId} in this session.`);
    const task = agent.task;
    if (task === null) return false;
    // Only the person stops an agent this way (the Tasks pane); as documented, it then takes no
    // more messages from the model. Kept in its state, so a resumed session still refuses.
    this.#update(agent, { stoppedByPerson: true });
    task.controller.abort();
    await task.done;
    return true;
  }

  /** Stops every agent and waits for them, before the session closes. */
  async close(): Promise<void> {
    // Round 7: the workflows first, so no run starts another agent while these stop.
    await this.workflows.close().catch(() => {});
    this.#closing = true;
    const tasks = [...this.#agents.values()].flatMap((agent) =>
      agent.task === null ? [] : [agent.task],
    );
    for (const task of tasks) task.controller.abort();
    await Promise.all(tasks.map((task) => task.done.catch(() => {})));
    await Promise.all(
      [...this.#agents.values()].map(async (agent) => {
        const runtime = agent.runtime;
        agent.runtime = null;
        await runtime?.close().catch(() => {});
      }),
    );
    this.#stopEvents?.();
    this.#stopEvents = null;
  }

  // -------------------------------------------------------------------------------------------
  // Added (Phase 4, hooks): an agent hook's check
  // -------------------------------------------------------------------------------------------

  /**
   * An `agent` hook's check (../hooks/agent.ts): a subagent that only reads (Read, Grep, Glob),
   * with a turn limit, started like any other agent (its own transcript, a model slot, shown in
   * the list) while the hook waits. It fires no SubagentStart or SubagentStop hooks, so a hook
   * cannot start itself again. Resolves with its final message, or with why it could not run.
   */
  async check(task: {
    description: string;
    prompt: string;
    maxTurns: number;
    turnId: string | null;
    toolCallId: string | null;
    signal: AbortSignal;
    /** Phase 6, milestone 10: told of the agent's waits for the model (../hooks/agent.ts). */
    waits?: RequestWaits;
  }): Promise<{ text: string } | { error: string }> {
    const host = this.#host;
    if (host === null || this.#closing || host.closed())
      return { error: "The session is closing." };
    const spec = hookCheckSpec(task.maxTurns);
    const number = this.#next;
    this.#next += 1;
    const agentId = `agent-${number}`;
    const childId = childSessionId(host.sessionId, number);
    const agent: Agent = {
      info: {
        agentId,
        sessionId: childId,
        agentType: spec.name,
        description: oneLine(task.description, 120),
        toolCallId: task.toolCallId,
        turnId: task.turnId,
        fork: false,
        background: false,
        status: "queued",
        queuePosition: null,
        worktree: null,
        startedAt: host.now(),
        endedAt: null,
        toolUses: 0,
        activity: null,
        result: null,
        error: null,
      },
      spec,
      cwd: host.cwd,
      worktree: null,
      approved: true,
      runtime: null,
      task: null,
      stopRuns: 0,
      ...(task.waits === undefined ? {} : { waits: task.waits }),
    };
    this.#agents.set(agentId, agent);
    try {
      agent.runtime = await host.open({
        childId,
        cwd: agent.cwd,
        create: {
          title: agent.info.description,
          mode: this.#modeOf(agent),
          initialMessages: [await host.sessionContext(agent.cwd)],
        },
        role: {
          ...this.#role(agent),
          onStop: async () => null,
          ...(task.waits === undefined ? {} : { waits: task.waits }),
        },
        ...this.#priorityOf(agent),
      });
    } catch (error) {
      this.#agents.delete(agentId);
      return {
        error: `The agent could not start: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    this.#emit(agent);
    const result = await this.#foreground(agent, task.prompt, task.signal);
    switch (result.kind) {
      case "completed":
        return { text: result.text };
      case "failed":
        return { error: `The agent failed: ${result.error.message}` };
      case "stopped":
        return { error: "The agent was stopped before it answered." };
    }
  }

  // -------------------------------------------------------------------------------------------
  // Added (Phase 5, round 7): a workflow's agents
  // -------------------------------------------------------------------------------------------

  /**
   * One `agent()` call of a workflow run (../workflows/run.ts): a subagent like any other, of the
   * type the call names (general-purpose by default), in its own worktree when the call asks,
   * judged by the session's mode and rules, its prompts raised in the parent. It is not a
   * background agent of the conversation's: the run hears when it ends, not the model.
   */
  async #startWorkflowAgent(request: WorkflowAgentRequest): Promise<AgentOutcome> {
    const host = this.#host;
    if (host === null || this.#closing || host.closed()) {
      return { kind: "refused", message: "The session is closing." };
    }
    if (request.signal.aborted) return { kind: "stopped" };
    // Phase 6, milestone 14: a step handed to a dawg is a run of the dawg's, not a subagent.
    if (request.dawg !== null) {
      return (
        host.dawgStep?.(request) ??
        Promise.resolve({
          kind: "refused" as const,
          message: "No dawg can be handed a step of a workflow here.",
        })
      );
    }
    const type = request.agentType ?? GENERAL_PURPOSE;
    if (type === FORK_TYPE) {
      return {
        kind: "refused",
        message:
          "A workflow's agent cannot be a fork: give it a task that says everything it needs.",
      };
    }
    const spec = this.registry.find(type);
    if (spec === undefined) {
      const known = this.registry.names.map((n) => `"${n}"`).join(", ");
      return {
        kind: "refused",
        message: `There is no agent type "${type}". Use one of: ${known}.`,
      };
    }
    // Review (round 7): the Agent tool's own rules hold for a workflow's agents too.
    const refusal = await this.#workflowAgentRules(host, request, spec);
    if (request.signal.aborted) return { kind: "stopped" };
    if (refusal !== null) return { kind: "failed", message: refusal };
    const memory = await this.#memoryFor(spec);
    const tools = agentTools(spec, host.offeredTools(), { memory: memory !== null });
    if (tools.length === 0 && !wantsMcp(spec)) {
      return {
        kind: "refused",
        message: `The ${spec.name} agent would have no tools: none of the tools its file lists is available to subagents.`,
      };
    }
    // The session has one model: the run notes that a model option is mapped to it (../workflows).
    const effort = this.#effortOf(request.effort ?? undefined, spec, []);
    const approved =
      (spec.projectCode || spec.serversNeedConsent === true || spec.hooksNeedConsent === true) &&
      spec.source !== null
        ? await host.allows(spec.source).catch(() => false)
        : true;
    const number = this.#next;
    this.#next += 1;
    const agentId = `agent-${number}`;
    const childId = childSessionId(host.sessionId, number);
    const agent: Agent = {
      info: {
        agentId,
        sessionId: childId,
        agentType: spec.name,
        description: oneLine(request.label, 120),
        toolCallId: null,
        turnId: request.turnId,
        fork: false,
        background: false,
        status: "queued",
        queuePosition: null,
        worktree: null,
        startedAt: host.now(),
        endedAt: null,
        toolUses: 0,
        activity: null,
        result: null,
        error: null,
        workflowRunId: request.runId,
        ...((spec.color ?? null) === null ? {} : { color: spec.color ?? null }),
      },
      spec,
      cwd: host.cwd,
      worktree: null,
      approved,
      runtime: null,
      task: null,
      stopRuns: 0,
      memory,
    };
    this.#agents.set(agentId, agent);
    // The call's isolation, else the definition's, as for the Agent tool.
    const isolation = request.isolation ?? spec.isolation ?? null;
    if (isolation === "worktree") {
      try {
        agent.worktree = await this.#makeWorktree(agent, `agent-${shortId(childId)}`, {
          toolCallId: `${request.runId}-agent-${request.index}`,
          turnId: request.turnId ?? request.runId,
          prompt: request.prompt,
          signal: request.signal,
        });
        agent.cwd = agent.worktree.cwd;
        agent.info.worktree = { path: agent.worktree.path, branch: agent.worktree.branch };
      } catch (error) {
        this.#agents.delete(agentId);
        return {
          kind: "failed",
          message: `Could not start the agent in a worktree: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    try {
      const initial = await this.#initialMessages(agent, request.signal);
      agent.runtime = await host.open({
        childId,
        cwd: agent.cwd,
        create: {
          title: agent.info.description,
          mode: this.#modeOf(agent),
          initialMessages: initial,
          ...(effort === null ? {} : { effort }),
        },
        role: this.#role(agent),
        ...this.#priorityOf(agent),
      });
    } catch (error) {
      this.#agents.delete(agentId);
      if (agent.worktree !== null) await this.#finishWorktree(agent.worktree).catch(() => {});
      return {
        kind: "failed",
        message: `Could not start the agent: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return this.#workflowTask(agent, request.prompt, request.signal, request.progress);
  }

  /**
   * Review (round 7): the Agent tool's permission decision for a workflow's agent, made before it
   * starts. A deny rule refuses it; an ask rule asks the person, here and now; anything else is
   * covered by the approval of the workflow's plan. Returns why it may not start, or null.
   */
  async #workflowAgentRules(
    host: AgentHost,
    request: WorkflowAgentRequest,
    spec: AgentSpec,
  ): Promise<string | null> {
    const state = host.permissionState();
    const names = [...new Set([request.agentType ?? GENERAL_PURPOSE, spec.name])];
    let asking: { query: PermissionQuery; decision: ReturnType<typeof decidePermission> } | null =
      null;
    for (const name of names) {
      const query: PermissionQuery = {
        toolName: "Agent",
        subject: { kind: "other", specifier: name },
      };
      const decision = decidePermission(query, state);
      const reason = decision.reason;
      // In dontAsk mode an ask comes back as a deny; only a rule's verdict counts here.
      if (reason.type !== "rule") continue;
      if (reason.list === "deny") {
        return `The workflow's agent was refused: the deny rule ${reason.rule.rule} blocks the ${spec.name} agent.`;
      }
      if (reason.list === "ask") asking ??= { query, decision };
    }
    if (asking === null) return null;
    const wording = { cwd: state.cwd, homeDir: state.homeDir };
    if (!host.canAskPermission() || asking.decision.behavior === "deny") {
      return `The workflow's agent was refused: a rule asks before the ${spec.name} agent starts, and no one can answer in this session.`;
    }
    const described = describePermissionRequest(asking.query, asking.decision, wording);
    const permission: PermissionRequest = {
      requestId: randomUUID(),
      toolCallId: `${request.runId}-agent-${request.index}`,
      toolName: "Agent",
      input: {
        subagent_type: spec.name,
        description: oneLine(request.label, 120),
        prompt: request.prompt,
      },
      title: `Start the ${spec.name} agent for workflow ${request.runId}`,
      reason: described.reason,
      suggestions: [],
    };
    let answer: PermissionResponse;
    try {
      answer = await host.askPermission(
        permission,
        request.turnId ?? host.activeTurnId() ?? request.runId,
        request.signal,
      );
    } catch (error) {
      return `The workflow's agent was refused: the permission request failed (${error instanceof Error ? error.message : String(error)}).`;
    }
    if (answer.behavior === "deny") {
      const said = answer.message?.trim() ?? "";
      return `The person did not allow the ${spec.name} agent to start.${said === "" ? "" : ` They said: ${said}`}`;
    }
    return null;
  }

  /** Another message to a workflow's agent that has finished: a reply its schema can take. */
  async #followUpWorkflowAgent(
    agentId: string,
    message: string,
    signal: AbortSignal,
    progress: (update: AgentProgress) => void,
  ): Promise<AgentOutcome> {
    const host = this.#host;
    const agent = this.#agents.get(agentId);
    if (host === null || this.#closing || host.closed()) {
      return { kind: "refused", message: "The session is closing." };
    }
    if (agent === undefined || agent.info.workflowRunId === undefined) {
      return { kind: "failed", message: `There is no workflow agent ${agentId} in this session.` };
    }
    if (agent.task !== null) return { kind: "failed", message: `${agentId} is still working.` };
    if (signal.aborted) return { kind: "stopped" };
    const problem = await this.#reopen(agent, {
      toolCallId: agent.info.toolCallId ?? agentId,
      prompt: message,
      signal,
    });
    if (problem !== null) return { kind: "failed", message: problem };
    this.#update(agent, {
      status: "queued",
      endedAt: null,
      result: null,
      error: null,
      activity: null,
    });
    return this.#workflowTask(agent, message, signal, progress);
  }

  /** Runs one task of a workflow's agent and tells the run how it goes. */
  async #workflowTask(
    agent: Agent,
    prompt: string,
    signal: AbortSignal,
    progress: (update: AgentProgress) => void,
  ): Promise<AgentOutcome> {
    agent.watch = (info) => {
      progress({
        ...(info.status === "queued" || info.status === "running" ? { state: info.status } : {}),
        queuePosition: info.status === "queued" ? info.queuePosition : null,
        activity: info.activity,
      });
    };
    progress({ agentId: agent.info.agentId, sessionId: agent.info.sessionId, state: "queued" });
    // Round 8: what its session does, for the run's stall watchdog, and the tokens it uses.
    const unwatch = this.#watchWorkflowAgent(agent, progress);
    this.#emit(agent);
    let result: TaskResult;
    try {
      result = await this.#launch(agent, prompt, signal).done;
    } finally {
      unwatch();
      agent.watch = undefined;
    }
    switch (result.kind) {
      case "completed":
        return { kind: "completed", text: result.text };
      case "failed":
        return {
          kind: "failed",
          message: result.error.message,
          ...(LOST_REPLY.has(result.error.message) ? { lostReply: true } : {}),
        };
      case "stopped":
        return { kind: "stopped" };
    }
  }

  /**
   * Round 8: tells a workflow's run what its agent's session is doing: a request going out, a
   * reply arriving (a tool call's arguments too), its tool calls and compactions starting and
   * ending (./../workflows/stall.ts), and the tokens it has used. Returns what stops it.
   */
  #watchWorkflowAgent(agent: Agent, progress: (update: AgentProgress) => void): () => void {
    const runtime = agent.runtime;
    if (runtime === null) return () => {};
    const unstream = runtime.watchStream((kind) => progress({ pulse: { kind } }));
    const unsubscribe = runtime.subscribe((event) => {
      const payload = event.payload as Record<string, unknown>;
      switch (event.event) {
        case "tool.started":
        case "tool.finished":
          if (typeof payload.toolCallId === "string") {
            progress({
              pulse: {
                kind: "tool",
                id: payload.toolCallId,
                running: event.event === "tool.started",
              },
            });
          }
          break;
        case "compaction.started":
        case "compaction.finished":
          progress({
            pulse: { kind: "compaction", running: event.event === "compaction.started" },
          });
          break;
        case "usage.updated": {
          const totals = (payload.usage as { totals?: Record<string, unknown> } | undefined)
            ?.totals;
          const prompt = totals?.promptTokens;
          const completion = totals?.completionTokens;
          if (typeof prompt === "number" && typeof completion === "number") {
            progress({ tokens: prompt + completion });
          }
          break;
        }
      }
    });
    return () => {
      unstream();
      unsubscribe();
    };
  }

  // -------------------------------------------------------------------------------------------
  // Running a task
  // -------------------------------------------------------------------------------------------

  /** Runs a task while the parent's call waits: the parent lends its seat meanwhile. */
  async #foreground(agent: Agent, prompt: string, signal: AbortSignal): Promise<TaskResult> {
    const host = this.#requireHost();
    const giveBack = seatsFor(host.scheduler())?.lend(host.sessionId);
    try {
      const task = this.#launch(agent, prompt, signal);
      return await task.done;
    } finally {
      giveBack?.();
    }
  }

  /**
   * Phase 6, milestone 14 (second look): an agent's priority is that of the turn that started it,
   * a workflow's step that of the turn that started the workflow (`info.turnId`).
   */
  #priorityOf(agent: Agent): { priority?: RequestPriority } {
    const host = this.#requireHost();
    const priority = host.priorityOf?.(agent.info.turnId) ?? host.priority;
    return priority === undefined ? {} : { priority };
  }

  #launch(agent: Agent, prompt: string, outer: AbortSignal | null): Task {
    const controller = new AbortController();
    const forward = () => controller.abort();
    if (outer !== null) {
      if (outer.aborted) controller.abort();
      else outer.addEventListener("abort", forward, { once: true });
    }
    const task: Task = {
      controller,
      done: this.#run(agent, prompt, controller.signal).finally(() => {
        outer?.removeEventListener("abort", forward);
      }),
    };
    agent.task = task;
    if (agent.info.background) {
      void task.done.then((result) => this.#announce(agent, result));
    }
    return task;
  }

  async #run(agent: Agent, prompt: string, signal: AbortSignal): Promise<TaskResult> {
    const host = this.#requireHost();
    let seat: Seat | null = null;
    let result: TaskResult;
    try {
      const seats = seatsFor(host.scheduler());
      if (seats !== null) {
        const waited = agent.waits?.waiting();
        try {
          seat = await seats.admit({
            owner: agent.info.sessionId,
            signal,
            onQueue: (position) =>
              this.#update(agent, { status: "queued", queuePosition: position }),
            ...this.#priorityOf(agent),
          });
        } finally {
          waited?.();
        }
      }
      result = await this.#work(agent, prompt, signal);
    } catch (error) {
      result = signal.aborted
        ? { kind: "stopped" }
        : {
            kind: "failed",
            error: {
              kind: "other",
              message: error instanceof Error ? error.message : String(error),
              detail: null,
              retryable: false,
            },
          };
    } finally {
      seat?.release();
    }
    // Between tasks the agent's session is closed; another task opens it again.
    const runtime = agent.runtime;
    agent.runtime = null;
    await runtime?.close().catch(() => {});
    let worktreeNote = "";
    if (agent.worktree !== null) {
      const finished = await this.#finishWorktree(agent.worktree);
      if (!finished.kept) agent.worktree = null;
      worktreeNote = finished.kept
        ? `Its worktree ${agent.info.worktree?.path}${agent.info.worktree?.branch ? ` (branch ${agent.info.worktree.branch})` : ""} holds ${finished.summary}.`
        : "Its worktree had no changes and was removed.";
    }
    agent.task = null;
    const now = host.now();
    switch (result.kind) {
      case "completed":
        this.#update(agent, {
          status: "completed",
          endedAt: now,
          result: result.text,
          activity: worktreeNote === "" ? null : worktreeNote,
          queuePosition: null,
        });
        break;
      case "failed":
        this.#update(agent, {
          status: "failed",
          endedAt: now,
          error: result.error,
          activity: null,
          queuePosition: null,
        });
        break;
      case "stopped":
        this.#update(agent, {
          status: "stopped",
          endedAt: now,
          activity: null,
          queuePosition: null,
        });
        break;
    }
    return result;
  }

  async #work(agent: Agent, prompt: string, signal: AbortSignal): Promise<TaskResult> {
    const runtime = agent.runtime;
    if (runtime === null) throw new Error("The agent's session is not open.");
    if (signal.aborted) return { kind: "stopped" };
    agent.stopRuns = 0;
    this.#update(agent, { status: "running", queuePosition: null });
    const stop = runtime.subscribe((event) => {
      if (event.event !== "tool.started") return;
      const payload = event.payload as unknown as { toolName: string; input: unknown };
      this.#update(agent, {
        toolUses: agent.info.toolUses + 1,
        activity: activityOf(payload.toolName, payload.input, agent.cwd),
      });
    });
    const onAbort = () => runtime.interrupt();
    signal.addEventListener("abort", onAbort, { once: true });
    let outcome: TurnOutcome;
    try {
      outcome = await runtime.run({ content: [{ type: "text", text: prompt }] });
    } finally {
      signal.removeEventListener("abort", onAbort);
      stop();
    }
    if (signal.aborted || outcome.stopReason === "interrupted") return { kind: "stopped" };
    if (outcome.stopReason === "error") {
      return {
        kind: "failed",
        error: outcome.error ?? {
          kind: "other",
          message: "The agent's task failed.",
          detail: null,
          retryable: false,
        },
      };
    }
    const final = outcome.finalText?.trim() ?? "";
    return {
      kind: "completed",
      text: final === "" ? "The agent finished without a final message." : final,
      partial: outcome.stopReason === "turn_limit",
    };
  }

  /** A background agent ended: the parent hears of it, and an idle parent wakes to act on it. */
  #announce(agent: Agent, result: TaskResult): void {
    const host = this.#host;
    if (host === null || this.#closing || host.closed()) return;
    const { agentId, agentType, description } = agent.info;
    const named = agent.info.name == null ? "" : `, named "${agent.info.name}"`;
    const who = `${agentId} (${agentType}${named}: ${description})`;
    // Round 5: a task the person gave it themselves, in its transcript.
    const asked = agent.fromPerson === true ? ", which the user sent a message to," : "";
    let note: string;
    switch (result.kind) {
      case "completed":
        note = `Background agent ${who}${asked} finished${result.partial ? " at its turn limit" : ""}. Its final message:\n\n${result.text}`;
        break;
      case "failed":
        note = `Background agent ${who} failed: ${result.error.message}`;
        break;
      case "stopped":
        note = `Background agent ${who} was stopped before it finished.`;
        break;
    }
    const worktree = this.#worktreeLine(agent);
    host.queueNote(`${note}${worktree}`);
    if (result.kind === "stopped" || host.busy()) return;
    void host
      .wake(`Background agent ${agentId} ${result.kind === "failed" ? "failed" : "finished"}.`)
      .catch(() => {
        // Busy after all: the note waits for the turn's next safe point.
      });
  }

  #resultOutput(agent: Agent, result: TaskResult): ToolOutput {
    const id = agent.info.agentId;
    switch (result.kind) {
      case "completed": {
        const name = agent.info.name ?? null;
        const to = name === null ? `to: "${id}"` : `to: "${name}" (or "${id}")`;
        return text(
          `${result.text}\n\n[${id}${result.partial ? " stopped at its turn limit" : " finished"}. To give it more work with its history, use SendMessage with ${to}.${this.#worktreeLine(agent)}]`,
        );
      }
      case "failed":
        return text(`${id} failed: ${result.error.message}${this.#worktreeLine(agent)}`, true);
      case "stopped":
        return text(`${id} was stopped before it finished.`, true);
    }
  }

  #worktreeLine(agent: Agent): string {
    const wt = agent.info.worktree;
    if (wt === null) return "";
    if (agent.worktree === null && agent.task === null && agent.info.status !== "queued") {
      return " Its worktree had no changes and was removed.";
    }
    return ` It works in the git worktree ${wt.path}${wt.branch === "" ? "" : ` on branch ${wt.branch}`}; its changes stay there until someone merges them.`;
  }

  // -------------------------------------------------------------------------------------------
  // Its session
  // -------------------------------------------------------------------------------------------

  /** The mode a new agent's session starts in (its calls are judged by `role.mode()`). */
  #modeOf(agent: Agent): PermissionMode {
    const host = this.#requireHost();
    if (agent.spec === null) return host.mode();
    return agentMode({
      parent: host.mode(),
      spec: agent.spec,
      approved: agent.approved,
      allowed: (mode) => host.modeAllowed(mode),
    });
  }

  /** A new agent's history before its task: session context, SubagentStart context, skills. */
  async #initialMessages(agent: Agent, signal: AbortSignal): Promise<Message[]> {
    const host = this.#requireHost();
    const out: Message[] = [];
    if (agent.info.fork) {
      // The parent's conversation as it is, with a result for each call still running (this
      // one among them), so the copy is valid for chat templates.
      const { view } = host.forkBasis();
      out.push(...view);
      const answered = new Set(view.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : [])));
      const last = [...view].reverse().find((m) => m.role === "assistant");
      if (last !== undefined && last.role === "assistant") {
        for (const call of last.toolCalls) {
          if (answered.has(call.id)) continue;
          out.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: [
              {
                type: "text",
                text:
                  call.id === agent.info.toolCallId
                    ? "This call started you, the fork. Your task follows."
                    : "This call's result goes to the agent you were copied from, not to you.",
              },
            ],
            isError: false,
          });
        }
      }
    } else {
      out.push(await host.sessionContext(agent.cwd));
      // Servers of its own that cannot start, and why, so it does not look for their tools.
      const left = this.#mcpOf(agent)?.notes ?? [];
      if (left.length > 0) out.push(host.note(left.join("\n")));
    }
    const hookContext = await host.hooks
      .subagentStart({
        agentId: agent.info.agentId,
        agentType: agent.info.agentType,
        turnId: host.activeTurnId(),
        signal,
      })
      .catch(() => [] as string[]);
    for (const context of hookContext) {
      out.push(host.note(`A SubagentStart hook added this context:\n\n${context}`));
    }
    // Skills its file names are loaded in full before it starts.
    const skills = host.skills();
    for (const name of agent.spec?.skills ?? []) {
      const skill = skills.find(name);
      if (skill === undefined) {
        out.push(host.note(`The skill "${name}" this agent should start with is not available.`));
        continue;
      }
      const rendered = await skills.render(skill, "", signal).catch(() => null);
      if (rendered === null || !rendered.ok) {
        out.push(
          host.note(
            `The skill "${name}" could not be loaded${rendered?.ok === false ? `: ${rendered.message}` : "."}`,
          ),
        );
        continue;
      }
      out.push(host.note(skills.toolResultText(skill, rendered.body)));
    }
    return out;
  }

  /** Round 5 (review): the folders a WorktreeCreate hook's worktree may not be. */
  #worktreeGuard(): WorktreeGuard {
    const host = this.#requireHost();
    return {
      projectDir: host.projectDir,
      ...(host.homeDir === undefined ? {} : { homeDir: host.homeDir }),
      ...(host.storeRoot === undefined ? {} : { storeRoot: host.storeRoot }),
    };
  }

  /** An agent type's own memory, when its file sets `memory` and auto memory is on (./memory.ts). */
  async #memoryFor(spec: AgentSpec | null): Promise<AgentMemory | null> {
    const host = this.#requireHost();
    if (spec === null || (spec.memory ?? null) === null || host.storeRoot === undefined) {
      return null;
    }
    const on = (await host.memoryOn?.().catch(() => false)) ?? false;
    if (!on) return null;
    const loaded = await loadAgentMemory({
      scope: spec.memory as NonNullable<AgentSpec["memory"]>,
      agentName: spec.name,
      storeRoot: host.storeRoot,
      projectDir: host.projectDir,
    }).catch(() => null);
    // Round 5 (review): a memory folder that leads somewhere else is not used; the person is told.
    if (loaded?.problem != null) {
      host.emit("error", {
        turnId: host.activeTurnId(),
        error: { kind: "other", message: loaded.problem, detail: null, retryable: false },
      });
    }
    return loaded?.memory ?? null;
  }

  /** What a typed agent may use of the session's MCP servers (./mcp.ts); none for a read-only one. */
  #mcpOf(agent: Agent) {
    const spec = agent.spec;
    if (spec === null || spec.readOnly) return null;
    return agentMcpAccess({
      tools: spec.tools,
      disallowedTools: spec.disallowedTools,
      mcpServers: spec.mcpServers ?? [],
      inlineAllowed: agent.approved || spec.serversNeedConsent !== true,
      fromProject: spec.source !== null && spec.source.scope !== "user",
      ofDawg: this.#requireHost().ofDawg?.() === true,
    });
  }

  #role(agent: Agent): SubagentRole {
    const host = this.#requireHost();
    const label: SubagentLabel = {
      agentId: agent.info.agentId,
      sessionId: agent.info.sessionId,
      agentType: agent.info.agentType,
      description: agent.info.description,
    };
    const spec = agent.spec;
    // Round 9 review: a project's agent grants as a project's rules do: in auto mode they do
    // not let a call skip the check.
    const from = spec === null ? null : grantedFrom(spec.source, { agent: spec.name });
    const grants =
      spec !== null && from !== null && (agent.approved || !spec.projectCode)
        ? spec.grants.map((rule) => ({ rule, from }))
        : [];
    const fork = agent.info.fork ? host.forkBasis() : null;
    const memory = agent.memory ?? null;
    const elicit = host.elicit;
    // Added (round 4): its definition's hooks run once the person approved them, where needed.
    const ownHooks =
      spec !== null && (agent.approved || spec.hooksNeedConsent !== true) ? (spec.hooks ?? []) : [];
    return {
      label,
      systemText: spec === null ? null : subagentSystemText(spec.prompt),
      fork:
        fork === null
          ? null
          : {
              prefix: fork.prefix,
              tools: fork.tools,
              toolMap: fork.toolMap,
              projectText: fork.projectText ?? null,
            },
      tools: (offered) =>
        spec === null ? offered : agentTools(spec, offered, { memory: memory !== null }),
      memory,
      mcp: this.#mcpOf(agent),
      mode: () =>
        spec === null
          ? host.mode()
          : agentMode({
              parent: host.mode(),
              spec,
              approved: agent.approved,
              allowed: (mode) => host.modeAllowed(mode),
            }),
      rules: () => {
        const rules = host.permissionState().rules;
        return grants.length === 0 ? rules : { ...rules, allow: [...grants, ...rules.allow] };
      },
      projectDirectories: () => host.permissionState().projectDirectories,
      canAskPermission: () => host.canAskPermission(),
      // Round 7: auto mode judges its calls against what the person asked the parent.
      personEvents: () => host.personEvents?.() ?? host.storedEvents(),
      // Round 9 (review): its request time and edits count in the parent's totals too.
      ...(host.work === undefined ? {} : { work: host.work }),
      askPermission: (request, turnId, signal) => {
        // A read-only agent's shell runs only what changes nothing: in plan mode anything else
        // would ask, so it is refused here instead of troubling the person.
        if (spec?.readOnly === true && !READ_TOOLS.has(request.toolName)) {
          return Promise.resolve({
            behavior: "deny" as const,
            message: `The ${spec.name} agent only reads: this call could change something, so it was not run. Use a command that only reads, or report what needs doing.`,
          });
        }
        return host.askPermission({ ...request, agent: label }, turnId, signal);
      },
      // A server's request for input during its call goes to the parent, labelled with it.
      ...(elicit === undefined
        ? {}
        : {
            elicit: (request: ElicitationRequest, turnId: string, signal: AbortSignal) =>
              elicit.call(host, request, turnId, signal, label),
          }),
      allowAlways: (rules) => host.allowAlways(rules),
      maxTurns: spec?.maxTurns ?? null,
      // Added (round 4): its definition's own hooks, its compaction window and instructions.
      hooks: ownHooks.filter((hook) => hook.event !== "SubagentStop"),
      autoCompactWindow: spec?.autoCompactWindow ?? null,
      omitClaudeMd: spec?.omitClaudeMd === true,
      onStop: async (turn) => {
        if (agent.stopRuns >= STOP_HOOK_CAP) return null;
        const note = await host.hooks
          .subagentStop({
            agentId: agent.info.agentId,
            agentType: agent.info.agentType,
            transcriptPath: childPaths(host.sessionDir, agent.info.sessionId).file,
            lastMessage: turn.lastText,
            stopHookActive: agent.stopRuns > 0,
            turnId: host.activeTurnId(),
            signal: turn.signal,
            // Its definition's Stop hooks run as SubagentStop, as documented.
            agentHooks: ownHooks.filter((hook) => hook.event === "SubagentStop"),
          })
          .catch(() => null);
        if (note !== null) agent.stopRuns += 1;
        return note;
      },
      preferSlotOf: agent.info.fork ? host.sessionId : null,
      // Its edits count in the checkpoint of the parent's turn that started it (or sent it its
      // latest task), read when each change is made.
      ...(host.fileChanges === undefined
        ? {}
        : {
            fileChanges: {
              before: (paths: readonly string[]) =>
                host.fileChanges?.(agent.info.turnId, label).before(paths) ?? Promise.resolve(),
              after: (paths: readonly string[]) =>
                host.fileChanges?.(agent.info.turnId, label).after(paths) ?? Promise.resolve(),
            },
          }),
    };
  }

  // -------------------------------------------------------------------------------------------

  #update(agent: Agent, changes: Partial<SubagentInfo>): void {
    agent.info = { ...agent.info, ...changes };
    this.#emit(agent);
    try {
      agent.watch?.(agent.info);
    } catch {
      // A run that stopped listening has nothing to learn.
    }
  }

  #emit(agent: Agent): void {
    const host = this.#host;
    if (host === null || host.closed()) return;
    try {
      host.emit("subagent.updated", { agent: { ...agent.info } });
    } catch {
      // A session closing under the agent has nowhere to report it.
    }
  }
}

/** An agent hook's subagent: it reads, with a turn limit, and answers with the hook's verdict. */
function hookCheckSpec(maxTurns: number): AgentSpec {
  return {
    name: "hook",
    description: "Checks a condition for an agent hook in the settings.",
    prompt:
      "You check one condition for a hook the user set up in their settings, before the main agent goes on. Look only at what you need with Read, Grep and Glob; change nothing. Then give your verdict exactly as the instructions ask.",
    tools: ["Read", "Grep", "Glob"],
    disallowedTools: [],
    grants: [],
    permissionMode: "plan",
    readOnly: true,
    maxTurns,
    skills: [],
    background: false,
    isolation: null,
    source: null,
    projectCode: false,
  };
}

/** Tools whose permission prompts a read-only agent may still raise: reading outside the project. */
const READ_TOOLS: ReadonlySet<string> = new Set(["Read", "Glob", "Grep"]);

function shortId(childId: string): string {
  const parts = childId.split("-");
  const head = (parts[0] ?? childId).slice(0, 8);
  return `${head}-${parts[parts.length - 1] ?? "0"}`;
}

// ---------------------------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------------------------

function agentToolDescription(registry: AgentRegistry): string {
  const lines = registry.specs.map(
    (spec) =>
      `- ${spec.name}${spec.background || spec.startsInBackground === true ? " (background)" : ""}: ${oneLine(spec.description, 400)}`,
  );
  lines.push(
    `- ${FORK_TYPE}: a copy of you with this whole conversation so far, for a side task that needs everything you know. It shares your prompt cache, so it starts quickly.`,
  );
  return [
    "Starts a subagent: another agent with its own context window that works on one task with its own tools and returns its final message as this call's result. Only that message comes back; its tool calls stay out of your context.",
    "",
    "Use one for a broad search, or for a self-contained piece of work whose details you do not need to keep. Look up a known file or symbol yourself instead. A subagent sees nothing of this conversation (except a fork), so the prompt must hold everything it needs: the goal, what you already know, the files involved, and what to report back. Several Agent calls in one reply run at the same time when the model has room; the rest wait their turn.",
    "",
    "Agent types (subagent_type):",
    ...lines,
    "",
    "With run_in_background the call returns at once, and a note tells you when the agent finishes, with its final message. Agent types marked (background) start that way unless you pass run_in_background: false. To give a finished agent more work, use SendMessage with its id, or with the name you gave it.",
  ].join("\n");
}

function makeAgentTool(manager: SubagentManager): AnyTool {
  const types = [...manager.registry.names, FORK_TYPE];
  return {
    name: "Agent",
    description: agentToolDescription(manager.registry),
    inputSchema: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description: "A short description of the task, three to five words, shown to the user.",
        },
        prompt: {
          type: "string",
          description:
            "The task, with everything the agent needs to do it and what to report back.",
        },
        subagent_type: {
          type: "string",
          enum: types,
          description: `Which agent to start. Default ${GENERAL_PURPOSE}.`,
        },
        run_in_background: {
          type: "boolean",
          description:
            "true to return at once and let the agent work while you carry on; a note brings its result.",
        },
        isolation: {
          type: "string",
          enum: ["worktree"],
          description:
            "worktree: the agent works in a new git worktree, so its file changes stay apart from the user's checkout.",
        },
        name: {
          type: "string",
          description:
            'A short name for the agent, such as "reviewer", so you can send it more work with SendMessage by name as well as by id. Unique among the agents still working.',
        },
        model: {
          type: "string",
          // Not an enum: a model that names another model is told so in the result, not refused.
          description: `A model alias for this agent (${MODEL_ALIASES.join(", ")}), over its definition's. The session has one model, so this is noted rather than obeyed.`,
        },
        effort: {
          type: "string",
          description: `How hard the agent thinks (${EFFORT_LEVELS.join(", ")}), over its definition's; mapped onto the levels the model has.`,
        },
      },
      required: ["description", "prompt"],
      additionalProperties: false,
    },
    // Several agents of one reply run side by side: each works in its own session, where every
    // call it makes is judged on its own.
    readOnly: true,
    permission(input: AgentInput) {
      if (!manager.ruleNamesAgents()) return { kind: "none" };
      return { kind: "other", specifier: (input.subagent_type ?? "").trim() || GENERAL_PURPOSE };
    },
    execute(input: AgentInput, ctx: ToolContext) {
      return manager.start(input, ctx);
    },
  };
}

function makeSendMessageTool(manager: SubagentManager): AnyTool {
  return {
    name: "SendMessage",
    description:
      'Sends another message to a subagent you started earlier, by its id ("agent-1") or the name you gave it. It carries on with its whole history, and its reply is this call\'s result. Only an agent that has finished can be sent a message: one still working reports back when it ends.',
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: 'The agent\'s id, for example "agent-1", or the name you gave it.',
        },
        message: {
          type: "string",
          description: "What to tell or ask it, with everything new it needs.",
        },
      },
      required: ["to", "message"],
      additionalProperties: false,
    },
    readOnly: false,
    permission() {
      return { kind: "none" };
    },
    execute(input: SendMessageInput, ctx: ToolContext) {
      return manager.send(input, ctx);
    },
  };
}

/** The session's subagents, from a tool's context; null in a subagent's own session. */
export function agentsOf(state: ToolContext["state"]): SubagentManager | null {
  return state.get<SubagentManager | null>(AGENTS_STATE_KEY, () => null);
}

/** A forked skill (`context: fork`) run as a subagent through the `Skill` tool. */
export async function runSkillAsAgent(input: {
  manager: SubagentManager;
  skill: { name: string; agent?: string | null };
  body: string;
  ctx: ToolContext;
}): Promise<ToolOutput> {
  const result = await input.manager.start(
    {
      description: `Skill ${input.skill.name}`,
      prompt: input.body,
      subagent_type: input.skill.agent ?? GENERAL_PURPOSE,
      // The skill's result is the agent's final message, so it never starts in the background.
      run_in_background: false,
    },
    input.ctx,
    { skill: input.skill.name },
  );
  return result;
}
