/**
 * One open session: its history, its state, its events, and the turn running in it.
 *
 * Everything that enters the model's view is appended to the transcript as it happens, so a
 * crash loses nothing that was complete. The static prefix is built once per session and again
 * only after compaction; later facts are appended as notes at safe points (see `#flushNotes`).
 * A new session has its prefix read by the model while the person still types (`readStartEarly`).
 * The runtime is the turn loop's host and implements the `SessionServices` the interactive tools
 * use. See README.md in this folder for the public API.
 */
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  addPermissionRules,
  CONSENT_FILE,
  claudePluginsDir,
  INSTALLED_FILE,
  type InstructionFile,
  type InstructionSet,
  loadInstructions,
  localSettingsPath,
  MARKETPLACES_FILE,
  type OutputStyleFolder,
  type PermissionRule,
  type PluginComponents,
  pluginStoreDir,
  renderInstructions,
  type Settings,
  type SettingsFileRef,
} from "@dawg/compat";
import type { Endpoint } from "@dawg/models";
import {
  type BackgroundTask,
  type Checkpoint,
  type ClientCapabilities,
  type CompatSource,
  type ContentPart,
  type ContextBreakdown,
  type DawgLabel,
  type DawgRun,
  type Effort,
  type ElicitationResponse,
  type ErrorInfo,
  elicitationIssues,
  type ModelInfo,
  onlyThePersonCard,
  type PendingRequest,
  type PermissionMode,
  type PermissionRequest,
  type PermissionResponse,
  type PlanResponse,
  type Prompt,
  type PromptInput,
  PromptSchema,
  type SessionSnapshot as ProtocolSnapshot,
  type SessionSummary as ProtocolSummary,
  type QuestionResponse,
  type SessionStatus,
  type SubagentLabel,
  type TaskItem,
  type ToolDisplay,
  type TurnGroup,
  type TurnOrigin,
} from "@dawg/protocol";
import { readAgentEnvironment } from "../agents/env.ts";
import {
  AGENTS_STATE_KEY,
  type AgentHost,
  openChildRuntime,
  SubagentManager,
  type SubagentRole,
  stillAgentMemory,
} from "../agents/index.ts";
import type { MainAgent } from "../agents/main-agent.ts";
import { mapEffort } from "../agents/manager.ts";
import {
  CheckpointStore,
  type Present,
  PutBackFailed,
  type RestoreOutcome,
} from "../checkpoints/index.ts";
import type { WorkflowCommandCall } from "../commands/types.ts";
import { partialSummaryNote } from "../context/summary.ts";
import type { ClientAccess } from "../contracts/client-access.ts";
import type { Message } from "../contracts/messages.ts";
import type { ModelClient, ModelReply, ModelRequest, RequestPriority } from "../contracts/model.ts";
import type { PermissionState } from "../contracts/permissions.ts";
import type { PreviewAccess } from "../contracts/preview.ts";
import type { ModelProfile, PromptPrefix, SystemNote } from "../contracts/prompt.ts";
import type {
  AnyTool,
  ElicitationRequest,
  SessionServices,
  SessionStateBag,
  ToolContext,
  ToolProbeContext,
} from "../contracts/tools.ts";
import type { UtilityModel } from "../contracts/web.ts";
import { refuseDawgFolders } from "../dawgs/coding-refused.ts";
import { ConfinedSession } from "../dawgs/confined-session.ts";
import type { SessionConfinement } from "../dawgs/confinement.ts";
import type { DawgMemberLink } from "../dawgs/group-member.ts";
import {
  type AskTarget,
  type CarriedChain,
  type Chain,
  DawgHandoffs,
  type DawgRunLink,
  HANDOFF_WAIT_MS,
  HANDOFFS_STATE_KEY,
  type HandoffTeam,
  waitedMinutes,
  waitLimit,
} from "../dawgs/handoffs.ts";
import { setJobPlace } from "../dawgs/job-tool.ts";
import { chatInstructions, chatSkills, readThrough } from "../dawgs/parts.ts";
import { askThePerson, PROPOSAL_TOOLS, setProposalPlace } from "../dawgs/proposals.ts";
import { DAWG_MCP_TOOLS, type DawgRole } from "../dawgs/role.ts";
import { isUnattended, ownRunLink, type UnattendedRun } from "../dawgs/unattended.ts";
import { CHAT, GRANTS, HANDOFFS, NO_WAIT } from "../dawgs/words.ts";
import type { HookAgents } from "../hooks/agent.ts";
import { ifRuleMatches } from "../hooks/if-rule.ts";
import { instructionLoads } from "../hooks/instructions.ts";
import type { HookMcp } from "../hooks/mcp-tool.ts";
import {
  type RuleEdit,
  RuleOverlay,
  ruleEditOf,
  saveLocalEdit,
} from "../hooks/permission-updates.ts";
import {
  type HookEffects,
  type HookElicitation,
  type HookModelSwitch,
  SessionHooks,
} from "../hooks/session-hooks.ts";
import { toolResponse } from "../hooks/tool-response.ts";
import { errorInfo, errorInfoFrom } from "../loop/errors.ts";
import type {
  ExecutedCall,
  HookedCall,
  PermissionHookVerdict,
  ToolHookVerdict,
} from "../loop/executor.ts";
import {
  type ResumedBatch,
  type RoomCheck,
  type RoomResult,
  runTurn,
  type SeededCall,
  type TurnHost,
} from "../loop/turn.ts";
import type { Emit, LoopResult } from "../loop/types.ts";
import { pluginCode } from "../lsp/plugin-code.ts";
import { SessionLanguageServers } from "../lsp/session-servers.ts";
import {
  MCP_STATE_KEY,
  type McpDecision,
  type McpDecisionInput,
  mcpToolName,
  SessionMcp,
} from "../mcp/index.ts";
import {
  autoMemoryEnabled,
  loadMemoryIndex,
  type MemoryIndex,
  memoryDirectory,
  renderMemoryGuidance,
  renderMemoryPrompt,
} from "../memory/index.ts";
import {
  gatedClient,
  wholeReplyClient,
  withPriority,
  withTurnPriority,
} from "../model/background.ts";
import { limitWithoutWaits, type TimeLimit } from "../model/deadline.ts";
import { EarlyRead, earlyStartEnabled } from "../model/early.ts";
import { scheduledClient } from "../model/slots.ts";
import { savedStartClient, withConversation } from "../model/starts.ts";
import {
  DEFAULT_SESSION_STYLE,
  loadSessionStyle,
  type SessionOutputStyle,
  stylePrefixInput,
} from "../output-styles/session-style.ts";
import {
  type AutoModeJudge,
  autoModeJudge,
  autoModeRefusal,
  autoModeSandboxProblem,
  grantedFrom,
  memoryFilesForCheck,
  resolveAutoModeLists,
} from "../permissions/auto/index.ts";
import { readDeniedBy } from "../permissions/index.ts";
import { AutoVerify } from "../preview/auto-verify.ts";
import { PREVIEW_TOOL_NAMES, previewElements } from "../preview/tools.ts";
import { toToolSchema } from "../prompt/assembler.ts";
import {
  chooseProjectText,
  knownProjectText,
  type NotedProjectText,
  type ProjectTextPlacement,
  projectTextIn,
  renderProjectText,
  withProjectText,
} from "../prompt/project-text.ts";
import {
  choosePromptSet,
  getPromptSet,
  leavesOut,
  type PromptSet,
  type PromptSetId,
  toolsInSet,
} from "../prompt/sets.ts";
import { PullRequestTracker } from "../pull-request/tracker.ts";
import { trafficOffInSettings } from "../pull-request/traffic.ts";
import { readInside } from "../sandbox/inside.ts";
import { getSessionSandbox, SANDBOX_STATE_KEY, SessionSandbox } from "../sandbox/session.ts";
import { stricterMode } from "../schedule/durable.ts";
import { readLoopPrompt } from "../schedule/loop-prompt.ts";
import {
  ScheduleRunner,
  schedulesFromEvents,
  setScheduleRunner,
  switchOn,
} from "../schedule/runner.ts";
import type { SessionRecord, SessionStore, SessionWriter, StateChanges } from "../session/index.ts";
import {
  SessionSkills,
  SKILLS_STATE_KEY,
  type SkillPromptOptions,
  skillTool,
  withSkillsReattached,
} from "../skills/index.ts";
import { type StatusLineRunner, startStatusLine } from "../status-line/session.ts";
import { type OutputTurn, plainPrefix, type StructuredOutput } from "../structured-output/index.ts";
import {
  type BackgroundTaskInfo,
  ENV_FILES_STATE_KEY,
  getBackgroundTasks,
  getShellState,
  PLUGIN_BIN_STATE_KEY,
  readOutputPage,
} from "../tools/bash/index.ts";
import { fileTracker } from "../tools/files/index.ts";
import { NoOneToAskError, RequestDismissedError } from "../tools/interactive/index.ts";
import { LSP_TOOL_NAME } from "../tools/lsp/index.ts";
import { getMonitorHub, monitorCaution, monitorOutputText } from "../tools/monitor/hub.ts";
import { workflowCommandInfos, workflowCommandNote } from "../workflows/commands.ts";
import type { PluginWorkflowSource } from "../workflows/manager.ts";
import { filesSignature } from "../workflows/refresh.ts";
import type { AgentOutcome, WorkflowAgentRequest } from "../workflows/run.ts";
import { WORKFLOW_RUNS_STATE_KEY } from "../workflows/runs.ts";
import {
  workflowPreferences,
  workflowsOff,
  workflowsOffByEnvironment,
} from "../workflows/settings.ts";
import { WORKFLOW_TOOL_NAME } from "../workflows/tool.ts";
import { personWords } from "../workflows/ultracode.ts";
import { backgroundFromEvents, toBackgroundTask } from "./background.ts";
import type { EngineContext } from "./context.ts";
import { RuntimeError } from "./errors.ts";
import { closeUnfinished, type EventLog, type LoggedEvent, type ReplayPage } from "./event-log.ts";
import { knownDate, knownMode, localDate } from "./known.ts";
import { type ChangedSettingsFile, SettingsReloader } from "./settings-reload.ts";
import { readSidecar, type Sidecar, writeSidecar } from "./sidecar.ts";
import { generateTitle } from "./title.ts";
import {
  callIds,
  danglingCalls,
  firstPromptText,
  modeBeforePlan,
  promptSeqOf,
  touchedSinceCompaction,
  turnIdFor,
  usageFromRecords,
  viewIndexOfRecord,
} from "./transcript.ts";
import type { CompactionOutcome, ModelConnection, TurnOutcome } from "./types.ts";
import { UsageTracker } from "./usage.ts";
import { findWaitingTurn, requestCallId, requestIdOf, type WaitingTurn } from "./waiting-turn.ts";
import { SessionWork, timedClient } from "./work.ts";

/**
 * Within a turn, history is compacted only when the next reply might not fit: when less than
 * this share of the window (at least MIN_REPLY_RESERVE tokens, at most the profile's reply
 * ceiling) is left. At the start of a turn the profile's lower threshold applies instead.
 */
const REPLY_RESERVE_SHARE = 0.25;
/** Phase 6, milestone 14 (second look): how many woken turns' priority is kept. */
const BACKGROUND_TURNS = 64;
const MIN_REPLY_RESERVE = 4096;
/** Kept between the predicted prompt and the reply limit, for estimation error. */
const OUTPUT_MARGIN_SHARE = 0.02;
const OUTPUT_MARGIN_TOKENS = 256;
/** The smallest reply limit asked for, even when the window is nearly full. */
const MIN_OUTPUT_TOKENS = 1024;
/** History must grow by this share of the window after a compaction before another one. */
const MIN_GROWTH_BEFORE_RECOMPACTION = 0.1;
/** History smaller than this share of the window is not worth compacting automatically. */
const MIN_HISTORY_SHARE = 0.1;

/** How long the first prompt waits for SessionStart hooks before it goes ahead without them. */
const SESSION_START_WAIT_MS = 10_000;
/** How long a prompt waits for PostModelSwitch hooks (reference: "within five seconds"). */
const MODEL_SWITCH_WAIT_MS = 5_000;
/** How long a model's cache counts as warm after its last request, for PreModelSwitch hooks. */
const CACHE_WARM_MS = 5 * 60_000;

/** Resolves when `promise` settles or `ms` pass, whichever is first. Never rejects. */
function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

/** The summary a trim writes in its compact record; it marks the record as a trim on resume. */
export const TRIM_SUMMARY = "The largest tool result was shortened to fit the context window.";

export interface RuntimeInit {
  ctx: EngineContext;
  writer: SessionWriter;
  /** The transcript as it was when the session was opened. */
  records: readonly SessionRecord[];
  log: EventLog;
  settings: Settings;
  /**
   * What the settings files looked like just before `settings` was loaded (`settingsStamp`), so
   * the first turn reloads only if they changed since. Left out, the first turn reloads them.
   */
  settingsStamp?: string | null;
  instructions: InstructionSet;
  connection: ModelConnection;
  capabilities: ClientCapabilities;
  /** Phase 6, milestone 10: whose work it is, a subagent's its parent's. Default "foreground". */
  priority?: RequestPriority;
  /** The session's side folder (tool results, events, runtime.json). */
  sessionDir: string;
  sidecar: Sidecar | null;
  /** The session's skills and custom commands; loaded from its folders when left out. */
  skills?: SessionSkills;
  /**
   * Why the session opened, for SessionStart hooks (`source`): new, resumed, `/clear`, forked.
   * Default "resume".
   */
  startSource?: "startup" | "resume" | "clear" | "fork";
  /** The session's file history (../checkpoints); opened from `sessionDir` when left out. */
  checkpoints?: CheckpointStore;
  /** MEMORY.md as the session opened (../memory); null when auto memory is off. */
  memory?: MemoryIndex | null;
  /** The session's own MCP servers (an `mcpServers` object), over every other definition. */
  mcpServers?: Readonly<Record<string, unknown>>;
  /** Added (round 3): only `mcpServers`, none of the project's or the person's. */
  strictMcpConfig?: boolean;
  /** Set when this session is a subagent of another (../agents): what makes it one. */
  subagent?: SubagentRole;
  /**
   * What a main coding session starts with (../prompt/sets.ts): chosen by `start`, and fixed while
   * the session is open. Absent for a dawg's sessions and subagents, which have no set.
   */
  promptSet?: PromptSetId;
  /**
   * Where a main coding session has the project's own text (../prompt/project-text.ts): chosen by
   * `start` with the set, and fixed as it is. Absent: in the system message, as in every other
   * session (a fork has its parent's, from its role).
   */
  projectText?: ProjectTextPlacement;
  /** A main session's subagents; loaded from its folders when left out. */
  agents?: SubagentManager;
  /** Added (round 5): the output style (../output-styles); read from its folders when left out. */
  outputStyle?: SessionOutputStyle;
  /**
   * Added (round 5): the agent a main session runs as (`--agent`, the `agent` setting,
   * ../agents/main-agent.ts). Ignored for a subagent.
   */
  mainAgent?: MainAgent;
  /** Added (round 5): notices for the person once the session opens (an agent no longer defined). */
  startNotices?: readonly string[];
  /** Added (round 5): what the plugins in force supply (../plugins); read when left out. */
  pluginParts?: PluginComponents;
  /**
   * Added (round 6): the project's language servers as this session sees them (../lsp); opened
   * from the engine's when left out, none when it has none.
   */
  languageServers?: SessionLanguageServers | null;
  /**
   * Added (round 7 follow-up): structured output (../structured-output): the StructuredOutput
   * tool, and an answer owed by every turn. Ignored for a subagent.
   */
  output?: StructuredOutput;
  /**
   * Added (round 9): the page its preview tools act on (../preview). A subagent is handed its
   * parent's; a main session makes its own when its client has a preview. Absent: no preview tools.
   */
  preview?: PreviewAccess;
  /**
   * Added (Phase 6, milestone 2): the dawg whose chat this is (../dawgs/role.ts). With it come the
   * skills, the memory and the output style to use, and a context whose store is the dawg's chats
   * and which has nothing a chat does without (../dawgs/chats.ts). Never with `subagent`.
   */
  dawg?: DawgRole;
  /**
   * Added (Phase 6, milestone 3): the confinement of the dawg whose chat started this session (a
   * subagent's, at any depth: ../dawgs/confined-session.ts). A chat's comes with `dawg`.
   */
  confinement?: SessionConfinement;
  /**
   * Added (Phase 6, milestone 6): what a dawg's session's handoffs are given of the engine
   * (../dawgs/handoffs.ts). With it, a chat or a run is offered DawgList and DawgSend.
   */
  team?: HandoffTeam;
  /**
   * Added (Phase 6, milestone 6): this session is a dawg's run for a teammate's handoff: where its
   * asks go (the chat that started the chain), and the chain it is part of. Comes with `dawg`.
   */
  run?: DawgRunLink;
  /**
   * Added (Phase 6, milestone 7): this session is a dawg's member session in a group chat
   * (../dawgs/group-chat.ts): the group chat it speaks in, and where the person's own messages are
   * read for auto mode's check. Comes with `dawg`.
   */
  member?: DawgMemberLink;
  /**
   * Added (Phase 6, milestone 12): this session is a dawg's run that the runner holds, with nobody
   * there (../dawgs/unattended.ts): the first of its own chain, whose asks it raises itself and
   * waits on within its limit. Comes with `dawg`, never with `run`.
   */
  unattended?: UnattendedRun;
}

interface PendingEntry {
  ask: PendingRequest;
  requestId: string;
  resolve(response: unknown): void;
}

/**
 * A request brought back when the session opened (see waiting-turn.ts). The person answers it on
 * the card as usual; the call that asked it takes the answer when the turn carries on.
 */
interface RestoredAsk {
  ask: PendingRequest;
  requestId: string;
  /** Resolves with the person's answer. */
  answer: Promise<unknown>;
  settle(response: unknown): void;
}

/** Phase 6, milestone 12: the answer a run nobody watches gives itself when its wait is over. */
const NOBODY_ANSWERED = Symbol("nobody answered");

/** A turn that waited on the person when the session stopped, brought back with it. */
interface RestoredTurn {
  waiting: WaitingTurn;
  /** True once it runs again: answered, or stopped. */
  running: boolean;
  /** Ends the session's busy state once the turn is over. */
  release(): void;
}

type Busy =
  | {
      kind: "turn";
      turnId: string | null;
      controller: AbortController;
      done: Promise<void>;
      /** Sequence number of the turn's prompt record, once written. */
      promptSeq: number | null;
    }
  | { kind: "compaction"; controller: AbortController; done: Promise<void> };

function createStateBag(): SessionStateBag {
  const values = new Map<string, unknown>();
  return {
    get<T>(key: string, create: () => T): T {
      if (!values.has(key)) values.set(key, create());
      return values.get(key) as T;
    },
  };
}

/**
 * What a turn waits on, as the side file keeps it: an MCP server's request for input is left out,
 * since it goes with the process and the turn cannot carry on after it (waiting-turn.ts).
 */
function waitingKind(kind: PendingRequest["kind"] | undefined): Sidecar["waitingOn"] {
  return kind === undefined || kind === "elicitation" ? null : kind;
}

function abortError(): Error {
  const error = new Error("The turn was interrupted.");
  error.name = "AbortError";
  return error;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * What a main coding session starts with, from the engine's options, the environment and the model
 * it opens with (../prompt): its prompt set, and where it has the project's own text. `problems`
 * are sentences for the person about values that were ignored.
 */
export function chooseStart(
  ctx: EngineContext,
  { settings, connection }: Pick<RuntimeInit, "settings" | "connection">,
): { set: PromptSet; projectText: ProjectTextPlacement; problems: string[] } {
  const profile = ctx.profileFor(connection.client.endpoint);
  const environments = [process.env, settings.env];
  const set = choosePromptSet({ option: ctx.promptSet, environments, profile: profile.promptSet });
  const projectText = chooseProjectText({
    option: ctx.projectText,
    environments,
    profile: profile.projectText,
  });
  return {
    set: getPromptSet(set.id),
    projectText: projectText.id,
    problems: [set.problem, projectText.problem].filter((problem) => problem !== null),
  };
}

export class SessionRuntime {
  readonly id: string;
  /** The session's primary working directory (absolute). */
  readonly cwd: string;
  readonly projectDir: string;
  /**
   * Phase 6, milestone 10: "background" for a session that works while nobody watches. Every
   * request it makes, and everything it starts makes, has it; it never changes.
   */
  readonly priority: RequestPriority;

  readonly #ctx: EngineContext;
  readonly #writer: SessionWriter;
  readonly #log: EventLog;
  readonly #sessionDir: string;
  readonly #bag: SessionStateBag = createStateBag();
  /** Reloaded at the start of a turn when a file changed (see settings-reload.ts). */
  #settings: Settings;
  readonly #settingsReloader: SettingsReloader;
  #rules: PermissionState["rules"];
  /** "Always allow" rules that could not be saved: they hold for this session whatever the files say. */
  #unsavedAllow: PermissionRule[] = [];
  /** Added (Phase 4, round 4): PermissionRequest hooks' rule changes, laid over each reload. */
  readonly #ruleOverlay = new RuleOverlay();
  /** The shell's directory after the last tool batch, for CwdChanged hooks; null before one. */
  #shellCwd: string | null = null;
  #instructions: InstructionSet;
  /** Review (Phase 6, milestone 3): stops the calls when a dawg's grant is taken back. */
  #unwatch: (() => void) | null = null;
  /** The instruction files as rendered into the prefix, for the context breakdown. */
  #instructionsText: string;
  /**
   * The project's text when the session has it in its notes, and so not in the prefix
   * (../prompt/project-text.ts); null where it is in the prefix. The model is given it again when
   * the copy it goes by is another (`#tellProjectText`).
   */
  #projectText: NotedProjectText | null = null;
  #prefix: PromptPrefix;
  /**
   * The tools this session offers, decided once when it opens (`ToolDefinition.offered`): the
   * tool list is part of the cached prefix.
   */
  #tools: readonly AnyTool[];
  /** What a main coding session starts with (../prompt/sets.ts); null in every other session. */
  readonly #promptSet: PromptSet | null;
  /** The tools calls are run with: the engine's, and Skill when this session offers it. */
  #toolMap: ReadonlyMap<string, AnyTool>;
  /**
   * The session's MCP servers (../mcp). Their tools join the list once, before the first
   * request (`#settleMcp`), and the list never changes after that.
   */
  #mcp: SessionMcp;
  /** The prefix's MCP segment, fixed once decided. */
  #mcpSegment = "";
  #mcpSettled = false;
  /** The session's own MCP servers and strictness, which its subagents share (../agents). */
  readonly #ownMcp: { servers?: Readonly<Record<string, unknown>>; strict: boolean };
  /** Set when this session is a subagent (../agents). */
  readonly #role: SubagentRole | null;
  /** Round 7: the session said its auto mode lost the sandbox, until the sandbox is back. */
  #autoModeFallbackSaid = false;
  /** A main session's subagents (../agents); null in a subagent. */
  #agents: SubagentManager | null = null;
  /** Added (round 5): the agent a main session runs as; null for dawg itself and in a subagent. */
  readonly #mainAgent: MainAgent | null;
  /** Phase 6: the dawg whose chat this is (../dawgs/role.ts); null for every other session. */
  readonly #dawg: DawgRole | null;
  /** Phase 6: what a chat's tools are taken from, each time its dawg is read again. */
  #dawgOffer: { base: readonly AnyTool[]; agents: readonly AnyTool[] } = { base: [], agents: [] };
  /** Phase 6, milestone 3: what confines a dawg's session and all it starts; null for others. */
  readonly #confined: ConfinedSession | null;
  /** Phase 6, milestone 6: what a dawg's chat or run hands work to teammates with; null elsewhere. */
  readonly #team: HandoffTeam | null;
  #handoffs: DawgHandoffs | null = null;
  /** Phase 6, milestone 6: set when this session is a run for a teammate's handoff. */
  readonly #run: DawgRunLink | null;
  /** Phase 6, milestone 7: a member session's group chat; null for every other session. */
  readonly #member: DawgMemberLink | null;
  /** Phase 6, milestone 7: the turn about to run holds a teammate's lines. */
  #groupLinesFromTeammates = false;
  /** Phase 6, milestone 12 (review): asks of this run waiting on the person, and who hears of it. */
  #asking = 0;
  readonly #askingListeners = new Set<() => void>();
  /** Phase 6, milestone 12 (second look): its subagents waiting on the person, by session. */
  readonly #childrenAsking = new Map<string, number>();
  /** Phase 6, milestone 12: what the runner gave a run it holds; null for every other session. */
  readonly #unattended: UnattendedRun | null;
  /** Phase 6, milestone 12 (review): project code held back for want of consent. */
  readonly #heldBack = new Set<string>();
  /** Added (round 5): its `initialPrompt`, until the first turn of a new session takes it. */
  #initialPrompt: string | null = null;
  /** The tools a subagent's subset is taken from: those offered before the agent tools. */
  #baseTools: readonly AnyTool[] = [];
  /** Skills and custom commands (../skills), read when the session opened. */
  readonly #skills: SessionSkills;
  /** The session's hooks (../hooks): tier 1 events, reloaded with the settings. */
  readonly #hooks: SessionHooks;
  /** Files as they were before each prompt, for rewinding them (../checkpoints). */
  readonly #checkpoints: CheckpointStore;
  /** The project's memory as the session opened, or null when auto memory is off (../memory). */
  #memory: MemoryIndex | null;
  /**
   * The memory segment of the prefix: fixed for the session's life, so the cache holds. (Phase 6:
   * a dawg's chat loads its memory again when it is shortened.)
   */
  #memoryPrompt: string;
  #checkpointErrorShown = false;
  /** SessionStart hooks, started when the session opened; the first prompt waits for them. */
  #sessionStart: Promise<void> = Promise.resolve();
  /** PostModelSwitch hooks of the last switch; the next prompt waits a little for them. */
  #modelSwitchHooks: Promise<void> = Promise.resolve();
  /** What they added, for the next request; only the last switch's count. */
  #modelSwitchNotes: string[] = [];
  #modelSwitches = 0;
  /** Fires the idle Notification hooks a while after a turn ends, unless another starts. */
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** A hook said `continue: false` this turn: it ends at the next safe point. */
  #hookStop = false;
  #connection: ModelConnection;
  /** The conversation its requests go on with (`EngineContext.conversations`). */
  #conversation = "";
  /** Where conversation requests go: the connection's client, behind its pool's scheduler. */
  #client!: ModelClient;
  /** Where titles go, likewise. */
  #utility!: { client: ModelClient; slot?: number };
  #profile: ModelProfile;
  #capabilities: ClientCapabilities;

  #mode: PermissionMode;
  /** Round 5 (review): the mode is still the one the agent gave the session. */
  #modeFromAgent = false;
  /** Round 5 (review): a project's settings file named the agent. */
  #agentFromProject = false;
  #modeBeforePlan: PermissionMode;
  /**
   * Phase 6, milestone 19: the mode a program gave this chat with a dawg, for this session alone
   * (`takeOwnMode`), and the one it had given before it asked for plan mode.
   */
  #ownMode: PermissionMode | null = null;
  #ownBeforePlan: PermissionMode | null = null;
  /** Milestone 19: a plan of this chat alone ended in this turn; the dawg's mode is back at the next. */
  #planEnded = false;
  #model: string | null;
  #effort: Effort | null;
  #title: string | null;
  #archived: boolean;
  #tasks: TaskItem[];
  /** Background commands of this run and earlier ones, latest state, oldest first. */
  #background = new Map<string, BackgroundTask>();
  /** Output files of background commands from earlier runs, which the registry does not know. */
  #backgroundPaths = new Map<string, string>();
  #dirs: string[];
  /**
   * Round 7 review: folders the person added with `/add-dir`, theirs even if a project's settings
   * also name them. Round 9: and the ones the session was created with (the app, the library),
   * kept with the session so a resume still knows them.
   */
  #addedByPerson: Set<string>;
  #forkPoint: Sidecar["forkPoint"];

  #status: SessionStatus = "idle";
  #waitingOn: string | null = null;
  /** The running request's place in line for the model (1 = next); null when not waiting. */
  #queuePosition: number | null = null;
  #statusQueuePosition: number | null = null;
  /**
   * The start of the running request, or of a new session's first one to come, is being read for
   * the first time (../model/starts.ts, ../model/early.ts).
   */
  #readingStart = false;
  #statusReadingStart = false;
  #statusMessage: string | null = null;
  /** Its start being prepared before its first turn (../model/early.ts); null when it is not. */
  #early: EarlyRead | null = null;
  /** Resolves when that, and every one before it, is over and holds no slot. */
  #earlyOver: Promise<unknown> = Promise.resolve();
  /** A session made new, until its first turn: its start may be read early. */
  #beforeFirstTurn = false;
  #busy: Busy | null = null;
  #pending = new Map<string, PendingEntry>();
  /** A turn brought back waiting on the person, until it is over. */
  #restoredTurn: RestoredTurn | null = null;
  /** Its requests not yet taken by the calls that asked them, by tool call id. */
  #restoredAsks = new Map<string, RestoredAsk>();
  /**
   * While a turn that waits on the person is let go on close: nothing it does on the way out is
   * recorded, so the next open finds it still waiting.
   */
  #frozen = false;
  /** What the turn waits on while it is kept for the next open (runtime.json). */
  #suspendedOn: PendingRequest["kind"] | null = null;
  /** Subagents' requests for input waiting here: an interrupt of this session's turn stops them. */
  readonly #agentAsks = new Set<AbortController>();
  #lastOutcome: TurnOutcome | null = null;
  /** Added (round 7 follow-up): the session's structured output, and the running turn's answer. */
  readonly #output: StructuredOutput | null;
  #outputTurn: OutputTurn | null = null;
  #lastTurnFailed: boolean;
  #closed = false;
  #closing: Promise<void> | null = null;
  /**
   * Added (round 5): the output style in the prefix, settled when the session opens and at each
   * compaction (../output-styles).
   */
  #style: SessionOutputStyle;
  /**
   * Round 5: the output style folders of the session's plugins, so a compaction, `/output-style`
   * and the style listing see the styles it opened with.
   */
  readonly #styleFolders: readonly OutputStyleFolder[];
  /** Round 9: the plugins' bin/ folders the Bash tool's PATH ends with. */
  #pluginBins: readonly string[] = [];
  /** Added (round 5): a main session's status line (../status-line); null in a subagent. */
  #statusLine: StatusLineRunner | null = null;
  /**
   * Added (round 6): a main session's scheduled prompts, loops and monitors' idle turns
   * (../schedule); null in a subagent.
   */
  #schedules: ScheduleRunner | null = null;
  /** Added (round 6): the session's language servers (../lsp), for the file tools and LSP. */
  #lsp: SessionLanguageServers | null = null;
  /**
   * Added (round 9): the LSP tool when this session's own choice of tools keeps it, so consent
   * given or taken back while it is open adds or removes it (`#offerLsp`); null otherwise.
   */
  #lspTool: AnyTool | null = null;
  /** Added (round 6): a main session's pull request and checks (../pull-request); else null. */
  #pullRequest: PullRequestTracker | null = null;
  /** Added (round 9): the session's preview page (../preview); null without preview tools. */
  #preview: PreviewAccess | null = null;
  /** Added (round 9): a main session's check of its edits in the preview (`autoVerify`). */
  #autoVerify: AutoVerify | null = null;
  /** Added (round 8): where the file tools and Bash work when not here (`setClientAccess`). */
  #clientAccess: ClientAccess | null = null;

  /** What the model was last told, read back from the view (see known.ts). */
  #knownMode: PermissionMode;
  /** The copy of the project's text it goes by; only followed with `#projectText`. */
  #knownProjectText = "";
  #knownDate: string;
  readonly #startDate: string;
  #planApprovedInto: PermissionMode | null = null;
  /** Notes waiting for a safe point. */
  #queuedNotes: SystemNote[] = [];
  /**
   * Phase 6, milestone 14 (review): a queued note holds text from outside (a teammate's report, a
   * background subagent's or a workflow's result), which marks the turn it enters.
   */
  #outsideQueued = false;
  /** Phase 6, milestone 14 (review): the next turn starts holding text from outside. */
  #outsideAtStart = false;
  /** Phase 6, milestone 14 (review): the turn at work's own priority, where it is not the session's. */
  #turnPriority: RequestPriority | null = null;
  /**
   * Phase 6, milestone 14 (second look): the latest turns that ran as background work, so that
   * what they started (subagents, handoffs, a workflow's steps) is too, after they end.
   */
  #backgroundTurns: string[] = [];

  #usage: UsageTracker;
  /** Where the last request's reported size applies: later messages are estimated. */
  #usageMark: { generation: number; viewLength: number; promptTokens: number } | null = null;
  #viewGeneration = 0;
  #autoCompactionFailedIn: string | null = null;
  /** Predicted prompt size of the next request, from the latest room check; null when unknown. */
  #nextPromptTokens: number | null = null;
  /** Context size right after the latest compaction or trim. */
  #compactedTo: number | null = null;
  /** Estimated tokens of each message, which never changes once it is in history. */
  readonly #messageTokens = new WeakMap<Message, { whole: number; projectText: number }>();
  /** Estimated tokens of the prefix's parts, for the prefix they were measured on. */
  #prefixTokens: {
    prefix: PromptPrefix;
    parts: Omit<ContextBreakdown, "messages">;
  } | null = null;
  #callIds: Set<string>;

  #firstPrompt: string | null;
  #titleStarted = false;
  #titleJob: { controller: AbortController; done: Promise<void> } | null = null;

  readonly #emit: Emit;
  /** Round 9 (review): API time and edited lines, a subagent's passed on to its parent's. */
  readonly #work: SessionWork;
  /**
   * Phase 6, milestone 10: how a background session keeps the time limits of hooks and checks that
   * ask the model: their own waits for the model are not their time. Null: limits are just time.
   */
  readonly #modelLimit: TimeLimit | null;

  private constructor(init: RuntimeInit) {
    const { ctx, writer, records } = init;
    const snapshot = writer.snapshot;
    this.#ctx = ctx;
    this.#writer = writer;
    this.#log = init.log;
    this.#sessionDir = init.sessionDir;
    this.id = writer.sessionId;
    this.#dawg = init.dawg ?? null;
    // Phase 6, milestone 6: a dawg's chats and runs hand work to teammates; nothing else does.
    this.#team =
      init.dawg !== undefined && init.subagent === undefined ? (init.team ?? null) : null;
    this.#run = init.dawg !== undefined ? (init.run ?? this.#ownRun(init.unattended)) : null;
    this.#unattended =
      init.dawg !== undefined && init.run === undefined ? (init.unattended ?? null) : null;
    this.#member = init.dawg !== undefined ? (init.member ?? null) : null;
    // Phase 6, milestone 3: a chat's confinement is its dawg's; a subagent's comes from its parent.
    const confinement = init.dawg?.confinement ?? init.confinement;
    this.#confined = confinement === undefined ? null : new ConfinedSession(confinement);
    this.#unwatch = confinement?.watch?.(() => this.#confinementNarrowed()) ?? null;
    // Phase 6: a chat works in its dawg's home as it is now, wherever the data root was before.
    this.cwd = this.#dawg?.home ?? snapshot.meta.cwd;
    this.projectDir = init.sidecar?.projectDir ?? this.cwd;
    this.#settings = init.settings;
    this.#role = init.subagent ?? null;
    this.priority = init.priority ?? "foreground";
    this.#work = new SessionWork(init.subagent?.work ?? null);
    this.#modelLimit =
      this.priority === "foreground"
        ? null
        : limitWithoutWaits(ctx.gates.clock, init.subagent?.waits);
    this.#mainAgent = init.subagent === undefined ? (init.mainAgent ?? null) : null;
    const mainAgent = this.#mainAgent;
    this.#settingsReloader = new SettingsReloader(
      {
        projectDir: this.cwd,
        // A worktree session's personal settings are its project's (see engine.ts).
        localDir: this.projectDir,
        homeDir: ctx.homeDir,
        ...(ctx.settingsFlags === undefined ? {} : { flags: ctx.settingsFlags }),
      },
      init.settingsStamp ?? null,
    );
    this.#hooks = new SessionHooks({
      sessionId: this.id,
      cwd: this.cwd,
      projectDir: this.projectDir,
      homeDir: ctx.homeDir,
      // The transcript sits beside the side folder: `<id>.jsonl` next to `<id>/`.
      transcriptPath: `${init.sessionDir}.jsonl`,
      trust: ctx.trust,
      env: () => this.#settings.env,
      mode: () => this.#mode,
      emit: (event, fields) => this.#emit(event, fields),
      queueNote: (text) => this.#queuedNotes.push({ type: "text", text }),
      now: ctx.clock,
      // What http, prompt, agent and mcp_tool handlers run on, read when a hook runs.
      services: {
        model: () => this.#utilityModel(),
        agents: () => this.#hookAgents(),
        mcp: () => this.#hookMcp(),
        ...(this.#modelLimit === null ? {} : { modelLimit: this.#modelLimit }),
      },
      // Phase 6, milestone 3 (review): a dawg's command hooks run in its sandbox, with the
      // person's HOME, so `~` never names a file the dawg wrote; and (second review) they only
      // make things stricter.
      ...(this.#confined === null
        ? {}
        : {
            stricterOnly: true,
            wrap: async (hook: {
              script: string;
              cwd: string;
              env: NodeJS.ProcessEnv;
              signal?: AbortSignal;
            }) => {
              const sandbox = getSessionSandbox(this.#bag);
              const available = sandbox?.host.availability();
              if (sandbox === null || available?.available !== true) {
                throw new Error(
                  `${available?.reason ?? "The sandbox cannot run here."} A dawg's hooks run only in its sandbox.`,
                );
              }
              await sandbox.host.start();
              return sandbox.wrap({
                script: hook.script,
                commandText: hook.script,
                shell: "/bin/bash",
                cwd: hook.cwd,
                workingDirectories: [this.cwd, ...this.#dirs],
                env: hook.env,
                home: ctx.homeDir,
                ...(hook.signal === undefined ? {} : { signal: hook.signal }),
              });
            },
          }),
      ...(this.#role === null
        ? {}
        : {
            subagent: {
              agentId: this.#role.label.agentId,
              agentType: this.#role.label.agentType,
            },
            // Added (round 4): its agent file's own hooks run while it works (../agents).
            ...(this.#role.hooks === undefined ? {} : { agentHooks: this.#role.hooks }),
          }),
      // Added (round 5): a main session watches files for FileChanged hooks and keeps
      // CLAUDE_ENV_FILE files beside its transcript; an agent it runs as adds its hooks.
      ...(this.#role === null
        ? { envDir: path.join(init.sessionDir, "hook-env"), watchFiles: true }
        : {}),
      ...(mainAgent === null ? {} : { agentType: mainAgent.name, agentHooks: mainAgent.hooks }),
      // Added (round 5): the hooks of the plugins in force, already approved (../plugins).
      ...(init.pluginParts === undefined ? {} : { pluginHooks: init.pluginParts.hooks }),
      // Added (round 7 follow-up): the embedding program's own callbacks.
      ...(ctx.callbackHooks === undefined ? {} : { callbackHooks: ctx.callbackHooks }),
      // Added (round 8): Stop's and SubagentStop's `session_crons`, a main session's schedules.
      sessionCrons: () => this.#schedules?.sessionCrons() ?? null,
    });
    // Round 5: Bash sources what SessionStart, CwdChanged and FileChanged hooks wrote.
    this.#bag.get(ENV_FILES_STATE_KEY, () => () => this.#hooks.envFiles());
    // Round 9: and puts the plugins' bin/ folders on the PATH, after the person's own.
    this.#pluginBins = init.pluginParts?.binDirs ?? [];
    this.#bag.get(PLUGIN_BIN_STATE_KEY, () => () => this.#pluginBins);
    this.#rules = {
      allow: [...init.settings.permissions.allow],
      ask: [...init.settings.permissions.ask],
      deny: [...init.settings.permissions.deny],
    };
    // Phase 6, milestone 3 (review): a dawg's instruction files are read in its sandbox.
    this.#instructions =
      this.#confined === null
        ? init.instructions
        : readThrough(init.instructions, (file) => this.#readConfined(file));
    this.#instructionsText = renderInstructions(init.instructions.files);
    const services = ctx.services();
    this.#promptSet = init.promptSet === undefined ? null : getPromptSet(init.promptSet);
    const set = this.#promptSet ?? getPromptSet("full");
    this.#tools = toolsInSet(
      set,
      ctx.tools.filter((t) => t.offered === undefined || t.offered(services)),
    );
    // Round 6: the language servers (../lsp); LSP is offered only when one of them could run.
    this.#lsp = init.languageServers ?? null;
    const lspTool = this.#tools.find((t) => t.name === LSP_TOOL_NAME) ?? null;
    if (this.#lsp?.offersTool !== true) {
      this.#tools = this.#tools.filter((t) => t.name !== LSP_TOOL_NAME);
    }
    // Round 9: the preview tools (../preview), only where a window can act on the page.
    this.#preview =
      init.preview ??
      // Phase 6, milestone 3: none for a dawg: its page would load outside its sandbox.
      (init.subagent === undefined &&
      init.capabilities.preview === true &&
      this.#confined === null &&
      set.preview
        ? ctx.preview.access(this.id, (fields) => this.#emit("preview.requested", fields))
        : null);
    if (this.#preview === null) {
      this.#tools = this.#tools.filter((t) => !PREVIEW_TOOL_NAMES.has(t.name));
    } else if (init.subagent === undefined) {
      this.#autoVerify = new AutoVerify(this.#preview, {
        vision: () => this.#connection.client.endpoint.capabilities.vision,
      });
    }
    // Skills (../skills): the Skill tool when the agent may load one, and their listing.
    this.#skills = init.skills ?? new SessionSkills([], null);
    if (!set.skills) this.#skills.hideFromModel();
    this.#bindSkills();
    // The sandbox (../sandbox) reads the settings and rules in force at each call.
    this.#bag.get(
      SANDBOX_STATE_KEY,
      () =>
        new SessionSandbox({
          host: ctx.sandbox,
          settings: () => this.#settings.sandbox,
          // Phase 6, milestone 3: a dawg's own deny rules close what they name to its commands too.
          rules: () => this.#confined?.now.rules(this.#rules) ?? this.#rules,
          homeDir: ctx.homeDir,
          // Phase 6: the dawgs' records under it stay closed to every command.
          dataRoot: ctx.storeRoot,
          // Hosts a project's files list wait for the person's approval, like its hooks.
          allows: (source) => ctx.trust.allows(source, this.projectDir),
          // Phase 6, milestone 3: what a dawg's commands touch is its confinement's to say.
          confined: () =>
            this.#confined?.commands(this.#settings.sandbox, this.#ownOutput()) ?? null,
        }),
    );
    this.#toolMap = ctx.toolMap;
    const dawgBase = this.#tools;
    if (this.#skills.offersTool && !this.#tools.some((t) => t.name === skillTool.name)) {
      this.#tools = [...this.#tools, skillTool];
      this.#toolMap = new Map([...ctx.toolMap, [skillTool.name, skillTool]]);
    }
    // Subagents (../agents): a subagent gets its role's tools, and the MCP tools its role allows
    // once they are decided (a fork its parent's exactly); a main session gets the Agent and
    // SendMessage tools.
    this.#baseTools = this.#tools;
    this.#ownMcp = {
      ...(init.mcpServers === undefined ? {} : { servers: init.mcpServers }),
      strict: init.strictMcpConfig === true,
    };
    const role = this.#role;
    if (role !== null) {
      this.#mcpSettled = role.fork !== null || (role.mcp ?? null) === null;
      if (role.fork !== null) {
        this.#tools = role.fork.tools;
        this.#toolMap = role.fork.toolMap;
      } else {
        this.#tools = role.tools(this.#tools);
        this.#toolMap = new Map(this.#tools.map((t) => [t.name, t] as const));
      }
    } else {
      // Round 5: an agent the session runs as narrows its tools, and may leave out the agent
      // tools (../agents/main-agent.ts).
      if (mainAgent !== null) {
        this.#tools = mainAgent.tools(this.#tools);
        this.#toolMap = new Map(this.#tools.map((t) => [t.name, t] as const));
      }
      if (init.agents !== undefined && (mainAgent === null || mainAgent.spawns)) {
        const agents = init.agents;
        this.#agents = agents;
        this.#bag.get(AGENTS_STATE_KEY, () => agents);
        // Round 7 follow-up: TaskStop stops a workflow run by its id (../workflows/runs.ts).
        this.#bag.get(WORKFLOW_RUNS_STATE_KEY, () => agents.workflows);
        // Round 7 review: a session that opens with workflows off is not offered the tool.
        const off =
          workflowsOffByEnvironment(process.env, init.settings.env) ??
          workflowsOff(init.settings.files);
        const offered = toolsInSet(set, agents.tools).filter(
          (t) => off === null || t.name !== WORKFLOW_TOOL_NAME,
        );
        this.#tools = [...this.#tools, ...offered];
        this.#toolMap = new Map([...this.#toolMap, ...offered.map((t) => [t.name, t] as const)]);
        // Round 8: workflows saved or added while it is open reach its clients' command lists.
        agents.workflows.onChange(() => {
          if (!this.#toolMap.has(WORKFLOW_TOOL_NAME) || this.#closed) return;
          this.#emit("workflowCommands.updated", {
            commands: workflowCommandInfos(agents.workflows),
          });
        });
      }
    }
    // Round 9: a main session follows consent for its language servers while it is open; a
    // subagent keeps what it opened with (a server no longer allowed still answers nothing).
    // Phase 6: nor does a dawg's chat, whose prompt keeps the tools it was made with.
    const dawg = this.#dawg;
    if (
      role === null &&
      dawg === null &&
      lspTool !== null &&
      (mainAgent?.tools([lspTool]).length ?? 1) > 0
    ) {
      this.#lspTool = lspTool;
      this.#lsp?.onOfferChange((offers) => this.#offerLsp(offers));
    }
    // Phase 6: a chat has the tools of its dawg's list, for itself and for what it starts; its
    // MCP servers come later.
    if (dawg !== null) {
      this.#mcpSettled = true;
      this.#dawgOffer = { base: dawgBase, agents: this.#tools.slice(this.#baseTools.length) };
      this.#takeDawgTools(dawg);
      // Milestone 9: what its proposals need, for the chat's own tools and nothing it starts.
      if (role === null && dawg.proposals !== null) {
        setProposalPlace(this.#bag, { ...dawg.proposals, dawgId: dawg.id });
      }
      // Milestone 15: and a job it asks for, only in a chat (never a run or a member session).
      if (role === null && dawg.jobs !== null && this.#run === null) {
        setJobPlace(this.#bag, { ...dawg.jobs, dawgId: dawg.id });
      }
    }
    // Round 7 follow-up: the main conversation answers through StructuredOutput; it comes last,
    // so the tools before it keep their order.
    this.#output = role === null ? (init.output ?? null) : null;
    if (this.#output !== null) {
      const tool = this.#output.tool;
      this.#tools = [...this.#tools, tool];
      this.#toolMap = new Map([...this.#toolMap, [tool.name, tool] as const]);
    }
    this.#memory = init.memory ?? null;
    // A subagent's own memory has its own instructions (../agents/memory.ts).
    this.#memoryPrompt =
      this.#memory === null ? "" : (role?.memory?.prompt ?? renderMemoryPrompt(this.#memory));
    // Round 5: an agent the session runs as brings its own memory folder too.
    const agentMemory = set.memory ? (mainAgent?.memory?.prompt ?? "") : "";
    if (agentMemory !== "") {
      this.#memoryPrompt =
        this.#memoryPrompt === "" ? agentMemory : `${this.#memoryPrompt}\n\n${agentMemory}`;
    }
    // With the project's text in the session's notes, the prefix has none of it: only how to keep
    // a memory, which is the same in every project.
    if (init.projectText === "note") {
      const from = (instructions: string) =>
        renderProjectText({ instructions, memory: this.#memory, agentMemory });
      this.#projectText = { now: from(this.#instructionsText), from };
      this.#memoryPrompt = this.#memory === null ? "" : renderMemoryGuidance();
    } else this.#projectText = role?.fork?.projectText ?? null;
    if (this.#projectText !== null) this.#instructionsText = "";
    // Always given by `start`, which opens it from the session's folder.
    this.#checkpoints = init.checkpoints as CheckpointStore;
    // Round 8 review: a rewind is not led out of the session's folders by a link.
    this.#checkpoints.setRoots(() => [this.cwd, ...this.#dirs]);
    this.#mcp = SessionMcp.none({ sessionId: this.id, cwd: this.cwd, projectDir: this.projectDir });
    this.#style = init.outputStyle ?? DEFAULT_SESSION_STYLE;
    this.#styleFolders = init.pluginParts?.outputStyleFolders ?? [];
    this.#prefix =
      role?.fork?.prefix ??
      (dawg === null ? null : this.#settleDawg(dawg)) ??
      ctx.assembler.prefix({
        tools: this.#tools,
        instructions: this.#instructionsText,
        skills: this.#skills.listing,
        mcp: this.#mcpSegment,
        memory: this.#memoryPrompt,
        ...this.#agentPrefix(),
        ...this.#stylePrefix(),
      });
    this.#setConversation(this.#findConversation());
    this.#connection = init.connection;
    this.#useConnection(init.connection);
    this.#profile = ctx.profileFor(init.connection.client.endpoint);
    this.#capabilities = init.capabilities;

    const state = snapshot.state;
    this.#mode = state.mode ?? "default";
    this.#modeFromAgent = state.modeFromAgent === true;
    this.#agentFromProject = state.agentFromProject === true;
    // Phase 6: a chat that plans by itself goes back to its dawg's mode, as it is now.
    this.#modeBeforePlan = dawg?.planning ? dawg.record.mode : modeBeforePlan(records);
    this.#model = state.model;
    this.#effort = state.effort;
    this.#title = state.title;
    this.#archived = state.archived;
    this.#tasks = [...state.tasks];
    this.#dirs = [...state.additionalDirectories];
    this.#addedByPerson = new Set(state.personDirectories ?? []);
    this.#forkPoint = init.sidecar?.forkPoint ?? null;
    this.#lastTurnFailed = init.sidecar?.lastTurnFailed ?? false;

    this.#startDate = localDate(Date.parse(snapshot.meta.time));
    this.#knownMode = knownMode(snapshot.view, ctx.assembler);
    this.#knownDate = knownDate(
      snapshot.view,
      ctx.assembler,
      this.#startDate,
      localDate(ctx.clock()),
    );
    if (this.#projectText !== null) this.#knownProjectText = knownProjectText(snapshot.view);
    const window = init.connection.client.endpoint.contextWindow;
    this.#usage = new UsageTracker(window, usageFromRecords(records, window));
    this.#usage.compactAt = this.#compactAt();
    if (this.#usage.snapshot() !== null) this.#usage.split(this.#contextEstimate(snapshot.view));
    this.#callIds = callIds(records);
    this.#firstPrompt = firstPromptText(records);
    this.#titleStarted = this.#title !== null;

    this.#emit = (event, fields) => {
      if (this.#frozen) return;
      this.#log.emit(event, fields);
    };
    // Phase 6, milestone 5: what a chat's dawg remembers is said in the chat's transcript.
    this.#dawg?.attach({
      sessionId: this.id,
      title: () => this.#title,
      tell: (fields) => this.#emit("memory.changed", fields),
      working: () => this.busy || this.#backgroundSince(Number.POSITIVE_INFINITY),
      backgroundSince: (time) => this.#backgroundSince(time),
    });
    this.#log.subscribe((event) => ctx.publish(event));
    this.#log.subscribe((event) => this.#work.countEdit(event));
    getBackgroundTasks(this.#bag).onUpdated((info) => {
      const task = toBackgroundTask(info);
      this.#background.set(task.taskId, task);
      this.#emit("background.updated", { task });
    });
  }

  /** Opens a runtime on a writer the engine has prepared. Repairs what a crash left behind. */
  static async start(init: RuntimeInit): Promise<SessionRuntime> {
    const cwd = init.dawg?.home ?? init.writer.snapshot.meta.cwd;
    const confined = init.dawg !== undefined || init.confinement !== undefined;
    // What a main coding session starts with, from the model it opens with (../prompt/sets.ts).
    const chosen = init.subagent !== undefined || confined ? null : chooseStart(init.ctx, init);
    const set = chosen?.set ?? null;
    // Round 5: the plugins in force, read once for the session (../plugins). Their MCP servers
    // join through the MCP manager; their other parts feed the loaders below.
    const plugins =
      init.pluginParts ??
      (await init.ctx.plugins.components(cwd, init.sidecar?.projectDir ?? cwd).catch(() => null));
    const skills =
      init.skills ??
      (await SessionSkills.load({
        homeDir: init.ctx.homeDir,
        cwd,
        projectDir: init.sidecar?.projectDir ?? cwd,
        contextWindow: init.connection.client.endpoint.contextWindow,
        ...(plugins === null ? {} : { plugins: plugins.skills }),
        // Round 8: the embedding program's limit on the main conversation's skills.
        ...(init.subagent === undefined && init.ctx.skillNames !== undefined
          ? { only: init.ctx.skillNames }
          : {}),
        ...(init.ctx.noSkillShell === true ? { noShell: true } : {}),
      }));
    const sessionId = init.writer.sessionId;
    let opened: SessionRuntime | null = null;
    const checkpoints =
      init.checkpoints ??
      (await CheckpointStore.open({
        dir: path.join(init.sessionDir, "file-history"),
        sessionId,
        retention: init.ctx.checkpointRetention,
        clock: init.ctx.clock,
        onError: (message, error) => {
          if (opened !== null) opened.#checkpointError(message, error);
        },
      }));
    const memory =
      init.memory !== undefined
        ? init.memory
        : set?.memory === false
          ? null
          : await SessionRuntime.loadMemory(init, init.sidecar?.projectDir ?? cwd);
    const agents =
      init.subagent !== undefined || !init.ctx.subagents
        ? undefined
        : (init.agents ??
          (await SubagentManager.load({
            homeDir: init.ctx.homeDir,
            cwd,
            projectDir: init.sidecar?.projectDir ?? cwd,
            // Phase 6, milestone 3 (review): a dawg's workflows are read from none of its folders.
            ...((init.dawg?.confinement ?? init.confinement) === undefined
              ? {}
              : { confined: true }),
            ...(plugins === null
              ? {}
              : {
                  plugins: plugins.agents,
                  // Round 7 follow-up: the plugins' workflows (../workflows).
                  pluginWorkflows: plugins.workflows,
                }),
            // Round 7 follow-up: every plugin folder, whose files run only as a loaded plugin's
            // workflows, even when the plugins could not be read.
            pluginFolders: [
              pluginStoreDir(init.ctx.storeRoot),
              claudePluginsDir(init.ctx.homeDir),
              ...(plugins?.plugins ?? []).map((plugin) => plugin.read.root),
            ],
          })));
    // Round 5: the output style, for a main session or a fork (a typed subagent has its own
    // instructions in place of dawg's).
    // Phase 6, milestone 20: none for a dawg's, whose folder could name one.
    const outputStyle =
      init.outputStyle ??
      (confined ? DEFAULT_SESSION_STYLE : undefined) ??
      (init.subagent !== undefined && init.subagent.fork === null
        ? undefined
        : (
            await loadSessionStyle({
              homeDir: init.ctx.homeDir,
              cwd,
              projectDir: init.sidecar?.projectDir ?? cwd,
              ...(plugins === null ? {} : { extraFolders: plugins.outputStyleFolders }),
            })
          ).style);
    // Round 6: the project's language servers this session may use (../lsp).
    // Phase 6, milestone 3: none for a dawg: a language server would run in its folders outside
    // its sandbox. Nor for a session whose prompt set has no LSP tool: it is as a project with none.
    const languageServers =
      init.languageServers !== undefined ||
      init.ctx.lsp === undefined ||
      confined ||
      leavesOut(set, LSP_TOOL_NAME)
        ? (init.languageServers ?? null)
        : await SessionLanguageServers.open(init.ctx.lsp, {
            sessionId,
            projectDir: init.sidecar?.projectDir ?? cwd,
            plugins: plugins?.lspServers ?? [],
            // Review (round 9): a plugin's server starts only while its plugin, as it is now, is
            // on and approved with the code read here.
            ...(plugins === null
              ? {}
              : {
                  pluginCode: pluginCode(plugins, () =>
                    init.ctx.plugins.components(cwd, init.sidecar?.projectDir ?? cwd),
                  ),
                }),
          }).catch(() => null);
    const runtime = new SessionRuntime({
      ...init,
      ...(chosen === null ? {} : { promptSet: chosen.set.id, projectText: chosen.projectText }),
      ...(plugins === null ? {} : { pluginParts: plugins }),
      languageServers,
      skills,
      checkpoints,
      memory,
      ...(agents === undefined ? {} : { agents }),
      ...(outputStyle === undefined ? {} : { outputStyle }),
    });
    runtime.#bindAgents();
    runtime.#bindHandoffs();
    opened = runtime;
    await init.dawg?.keep();
    // MCP servers start with the session; its first request waits a little for them. A typed
    // subagent sees only what its role allows, and one with no MCP access opens none (../agents).
    const role = init.subagent;
    // Round 5: an agent the session runs as may have servers of its own, or a tools list that
    // names no MCP tools at all.
    const main = runtime.#mainAgent;
    // Phase 6, milestone 3: a chat has the person's servers it was granted, and no others.
    const noMcp =
      (role !== undefined && role.fork === null && (role.mcp ?? null) === null) ||
      main?.noMcp === true;
    const sessionServers =
      main?.mcp == null || Object.keys(main.mcp.servers).length === 0
        ? init.mcpServers
        : { ...main.mcp.servers, ...(init.mcpServers ?? {}) };
    if (!noMcp) {
      // Phase 6, milestone 3: a dawg's granted servers start in the person's home folder, not in
      // its own: they run as the person, outside its sandbox.
      const mcpCwd = runtime.#confined === null ? cwd : init.ctx.homeDir;
      runtime.#mcp = await SessionMcp.open(init.ctx.mcp, {
        sessionId,
        cwd: mcpCwd,
        projectDir: runtime.#confined === null ? runtime.projectDir : mcpCwd,
        settingsEnv: () => runtime.#settings.env,
        ...(sessionServers === undefined ? {} : { sessionServers }),
        ...(init.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
        ...(role?.mcp == null || role.fork !== null ? {} : { filter: role.mcp }),
        ...(main?.mcp == null ? {} : { filter: main.mcp }),
        // Phase 6, milestone 3: a dawg's, a fork's of it included, are the person's it was granted.
        ...(runtime.#confined === null ? {} : runtime.#confined.mcp()),
      }).catch(() => runtime.#mcp);
    }
    runtime.#bag.get(MCP_STATE_KEY, () => runtime.#mcp);
    await runtime.#prepare(init.records);
    await runtime.#hooks.reload();
    runtime.#instructionsLoaded(runtime.#instructions.files, "session_start", null);
    // SessionStart hooks run on while the session is handed back; the first prompt waits.
    runtime.#sessionStart = runtime.#runSessionStart(init.startSource ?? "resume");
    // Round 5: a main session's status line runs once it opens (../status-line), unless the
    // engine has none (`dawg -p`, where nobody sees it).
    // Round 6: its pull request, looked up only while a client watches (../pull-request).
    if (init.subagent === undefined && init.ctx.pullRequests !== undefined) {
      runtime.#pullRequest = runtime.#openPullRequest();
    }
    if (init.subagent === undefined && init.ctx.statusLine) {
      runtime.#statusLine = runtime.#openStatusLine(init.sessionDir);
    }
    // Round 6: a main session's scheduled prompts come back from its stored events (../schedule).
    if (init.subagent === undefined) runtime.#openSchedules();
    // Round 5: an agent's initialPrompt is the first turn of a new session (../agents/main-agent.ts).
    if ((init.startSource ?? "resume") === "startup" && main !== null) {
      runtime.#initialPrompt = main.initialPrompt;
    }
    for (const text of [
      ...(init.startNotices ?? []),
      ...(main?.notes ?? []),
      ...(chosen?.problems ?? []),
    ]) {
      runtime.#emit("error", { turnId: null, error: errorInfo("other", text, null, false) });
    }
    return runtime;
  }

  /** Phase 6: the dawg whose chat this is; null for every other session (../dawgs). */
  get dawg(): DawgRole | null {
    return this.#dawg;
  }

  /** Phase 6: where the session is kept: with the projects' sessions, or in its dawg's chats. */
  get store(): SessionStore {
    return this.#ctx.store;
  }

  /**
   * What the session started with (../prompt/sets.ts); null for a dawg's sessions and subagents. It
   * stays as it is through a model switch, and is chosen again when the session is next opened.
   */
  get promptSet(): PromptSet | null {
    return this.#promptSet;
  }

  /** Added (round 5): the agent the session runs as, by name; null for dawg itself. */
  get agentName(): string | null {
    return this.#mainAgent?.name ?? null;
  }

  /** Added (round 7 follow-up): the output format it opened with, so `/clear` keeps it. */
  get outputFormat(): StructuredOutput["format"] | null {
    return this.#output?.format ?? null;
  }

  /** Added (round 5, review): the mode is the agent's, so `/clear` works it out again. */
  get modeFromAgent(): boolean {
    return this.#modeFromAgent;
  }

  /** Added (round 5, review): a project's settings file named the agent; `/clear` keeps that. */
  get agentFromProject(): boolean {
    return this.#agentFromProject;
  }

  /**
   * Added (round 5, review): tells the person something about the session that needs no answer,
   * as its start notices do.
   */
  notice(text: string): void {
    this.#emit("error", { turnId: null, error: errorInfo("other", text, null, false) });
  }

  /** Added (round 5): an agent's initialPrompt waits for the session's first turn. */
  get initialPromptPending(): boolean {
    return this.#initialPrompt !== null && this.#firstPrompt === null;
  }

  /**
   * Added (round 5): takes the agent's initialPrompt for the first turn, once. Null when there
   * is none, or the session has had a prompt already.
   */
  takeInitialPrompt(): string | null {
    if (!this.initialPromptPending) return null;
    const text = this.#initialPrompt;
    this.#initialPrompt = null;
    return text;
  }

  async #prepare(records: readonly SessionRecord[]): Promise<void> {
    // The instruction files earlier calls made relevant were already given to the model.
    for (const file of touchedSinceCompaction(records, (s) => s === TRIM_SUMMARY)) {
      await this.#instructions.forFile(file);
      // Skills of folders inside the project, likewise (the note about them is in history).
      await this.#skills.forFile(file);
    }
    // Skill bodies already in the model's view, for "already loaded" and re-attachment.
    this.#skills.restore(this.#writer.snapshot.view);
    // A turn that stopped while it waited on the person waits on: answering carries it on.
    const waiting = findWaitingTurn(
      this.#log.all(),
      this.#writer.snapshot.view,
      this.#prefix.tools,
      this.#capabilities,
    );
    // A session that stopped mid-batch has calls without results; templates refuse that.
    const dangling = waiting === null ? danglingCalls(this.#writer.snapshot.view) : [];
    if (dangling.length > 0) {
      for (const call of dangling) {
        await this.#writer.appendMessage({
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content: [
            {
              type: "text",
              text: "Interrupted: the session stopped before this call finished.",
            },
          ],
          isError: true,
        });
      }
      await this.#appendNote({ type: "interrupted" });
    }
    closeUnfinished(this.#log, this.#ctx.clock(), { keepWaitingTurn: waiting !== null });
    const stored = backgroundFromEvents(this.#log.all());
    this.#background = stored.tasks;
    this.#backgroundPaths = stored.outputPaths;
    getBackgroundTasks(this.#bag).continueAfter(stored.highestNumber);
    if (waiting !== null) this.#restore(waiting);
    // Phase 6, milestone 12: a run nobody watches waits for them no longer than for any ask.
    if (waiting !== null && isUnattended(this.#run)) this.#timeRestored();
    await this.#saveSidecar();
  }

  /**
   * Brings back a turn that waited on the person: the session is busy with it and waiting, with
   * the same requests pending. The first answer carries the turn on; stopping it ends it as an
   * interrupted turn, with each request cancelled.
   */
  #restore(waiting: WaitingTurn): void {
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    this.#busy = {
      kind: "turn",
      turnId: waiting.turnId,
      controller,
      done,
      promptSeq: waiting.promptSeq,
    };
    const restored: RestoredTurn = { waiting, running: false, release };
    this.#restoredTurn = restored;
    for (const ask of waiting.requests) {
      const requestId = requestIdOf(ask);
      let settle: (response: unknown) => void = () => {};
      const answer = new Promise<unknown>((resolve) => {
        settle = resolve;
      });
      this.#restoredAsks.set(requestCallId(ask), { ask, requestId, answer, settle });
      this.#pending.set(requestId, {
        ask,
        requestId,
        resolve: (response) => {
          settle(response);
          this.#carryOn();
        },
      });
    }
    controller.signal.addEventListener(
      "abort",
      () => {
        if (restored.running) return;
        for (const entry of [...this.#pending.values()]) this.#cancel(entry);
        this.#carryOn();
      },
      { once: true },
    );
    const first = waiting.requests[0]?.kind ?? null;
    this.#suspendedOn = first;
    // Clients last heard "waiting" for these requests; nothing needs saying again.
    this.#status = "waiting";
    this.#waitingOn = first;
    this.#statusQueuePosition = null;
  }

  /** Runs the brought-back turn on: its remaining calls, then the loop as usual. */
  #carryOn(): void {
    const restored = this.#restoredTurn;
    const busy = this.#busy;
    if (restored === null || restored.running || busy?.kind !== "turn") return;
    restored.running = true;
    this.#suspendedOn = null;
    void this.#saveSidecar();
    const { waiting } = restored;
    // Phase 6, milestone 15 (review): a turn dawg started by itself is still one, carried on.
    this.#schedules?.turnStarted(waiting.origin, waiting.command, waiting.wake);
    void this.#runTurn(waiting.turnId, busy.controller, waiting.startedAt, {
      messageId: waiting.messageId,
      calls: waiting.calls,
      alreadyStarted: waiting.started,
      lastText: waiting.lastText,
    }).finally(() => {
      if (this.#restoredTurn === restored) this.#restoredTurn = null;
      this.#restoredAsks.clear();
      restored.release();
    });
  }

  /** The brought-back request a call asked before the restart, taken once. */
  #takeRestored(kind: PendingRequest["kind"], toolCallId: string): RestoredAsk | null {
    const restored = this.#restoredAsks.get(toolCallId);
    if (restored === undefined || restored.ask.kind !== kind) return null;
    this.#restoredAsks.delete(toolCallId);
    return restored;
  }

  /** Waits for the answer to a brought-back request; stopping the turn cancels it. */
  #awaitRestored<R>(restored: RestoredAsk, signal: AbortSignal): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      const cancel = () => {
        const entry = this.#pending.get(restored.requestId);
        if (entry !== undefined) this.#cancel(entry);
        reject(abortError());
      };
      if (signal.aborted) {
        cancel();
        return;
      }
      signal.addEventListener("abort", cancel, { once: true });
      void restored.answer.then((response) => {
        signal.removeEventListener("abort", cancel);
        // Phase 6, milestone 12: a run nobody watches waited its limit for it.
        if (response === NOBODY_ANSWERED) {
          reject(new Error(HANDOFFS.nobodyAnswered(waitedMinutes(this.#run?.waitMs ?? 0))));
        } else resolve(response as R);
      });
    });
  }

  /**
   * Phase 6, milestone 12: the asks of a run nobody watches, brought back after a restart, wait
   * only what is left of its limit, counted from when each was raised; then each is refused with
   * dawg-code's note that nobody answered, and the turn carries on.
   */
  #timeRestored(): void {
    const run = this.#run;
    if (run === null) return;
    const raisedAt = new Map<string, number>();
    for (const event of this.#log.all()) {
      const payload = event.payload as { time: number; requestId?: unknown; request?: unknown };
      const id =
        event.event === "permission.requested"
          ? (payload.request as { requestId?: unknown } | undefined)?.requestId
          : payload.requestId;
      if (typeof id === "string") raisedAt.set(id, payload.time);
    }
    const now = this.#ctx.clock();
    for (const restored of this.#restoredAsks.values()) {
      const left = (raisedAt.get(restored.requestId) ?? now) + run.waitMs - now;
      const timer = setTimeout(
        () => {
          const entry = this.#pending.get(restored.requestId);
          if (this.#closed || entry === undefined) return;
          // Review: paused meanwhile, it does no more: its turn ends there, as an interrupt ends it.
          if (this.stopIfPaused()) return;
          this.#cancel(entry);
          restored.settle(NOBODY_ANSWERED);
          this.#carryOn();
        },
        Math.min(Math.max(0, left), run.waitMs),
      );
      timer.unref?.();
    }
  }

  // -------------------------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------------------------

  get mode(): PermissionMode {
    return this.#mode;
  }

  get status(): SessionStatus {
    return this.#status;
  }

  /** The short line that goes with the status, as `session.status` last gave it. */
  get statusMessage(): string | null {
    return this.#statusMessage;
  }

  /** True while a turn or a compaction runs (including while it waits on the person). */
  get busy(): boolean {
    return this.#busy !== null;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get capabilities(): ClientCapabilities {
    return { ...this.#capabilities };
  }

  /** The running turn's id, or null. */
  get activeTurnId(): string | null {
    return this.#busy?.kind === "turn" ? this.#busy.turnId : null;
  }

  /** For forks: the sequence number of the running turn's prompt record. */
  get activePromptSeq(): number | null {
    return this.#busy?.kind === "turn" ? this.#busy.promptSeq : null;
  }

  /** The model chosen for the session; null means the provider's default. */
  get modelSetting(): string | null {
    return this.#model;
  }

  get effort(): Effort | null {
    return this.#effort;
  }

  get additionalDirectories(): string[] {
    return [...this.#dirs];
  }

  /** Round 9: the working directories the person added, of `additionalDirectories` or not. */
  get personDirectories(): string[] {
    return [...this.#addedByPerson];
  }

  get tasks(): TaskItem[] {
    return this.#tasks.map((t) => ({ ...t }));
  }

  /** Commands started with `run_in_background` in this runtime, running or ended. */
  backgroundTasks(): BackgroundTaskInfo[] {
    return getBackgroundTasks(this.#bag).list();
  }

  /**
   * The session's background commands as the protocol shows them, oldest first: this runtime's
   * (a running one with its output so far) and those of earlier runs (rebuilt from the stored
   * events, all ended).
   */
  background(): BackgroundTask[] {
    const tasks = getBackgroundTasks(this.#bag);
    return [...this.#background.values()].map((t) => {
      const live = t.status === "running" ? tasks.get(t.taskId) : undefined;
      return live === undefined ? { ...t } : toBackgroundTask(live);
    });
  }

  /**
   * A page of a background command's output (`background.output`): at most `limit` bytes from
   * byte `offset`, never splitting a character. `done` is true once the command has ended and
   * the page reaches the end of its output. `InvalidParams` for an unknown task.
   */
  async readBackgroundOutput(
    taskId: string,
    offset: number,
    limit: number,
  ): Promise<{ text: string; nextOffset: number; totalBytes: number; done: boolean }> {
    const live = getBackgroundTasks(this.#bag).get(taskId);
    // Review fix (round 8): a group a foreground command left running has no output file ("").
    const own = live?.outputPath === "" ? undefined : live?.outputPath;
    const file = own ?? this.#backgroundPaths.get(taskId);
    const known = live !== undefined || this.#background.has(taskId);
    if (!known) throw this.#unknownTask(taskId);
    // The state comes first: once a task has ended its file is complete.
    const ended = live === undefined || live.status !== "running";
    if (file === undefined) return { text: "", nextOffset: 0, totalBytes: 0, done: ended };
    const page = await readOutputPage(file, offset, limit);
    return { ...page, done: ended && page.nextOffset >= page.totalBytes };
  }

  /**
   * Stops a background command and everything it started, as the model's TaskStop does, and
   * resolves once it has ended (`background.stop`). False when it had already ended.
   * `InvalidParams` for an unknown task.
   */
  async stopBackground(taskId: string): Promise<boolean> {
    const tasks = getBackgroundTasks(this.#bag);
    const live = tasks.get(taskId);
    if (live === undefined) {
      if (this.#background.has(taskId)) return false;
      throw this.#unknownTask(taskId);
    }
    if (live.status !== "running") return false;
    await tasks.stop(taskId, "requested");
    return true;
  }

  #unknownTask(taskId: string): RuntimeError {
    return new RuntimeError(
      "InvalidParams",
      `There is no background task ${taskId} in this session.`,
    );
  }

  /** The model's current view after the system message. Read-only. */
  get view(): readonly Message[] {
    return this.#writer.snapshot.view;
  }

  get prefix(): PromptPrefix {
    return this.#prefix;
  }

  /** The messages the next request would start with: the system message, then the view. */
  requestMessages(): Message[] {
    return [this.#prefix.system, ...this.#writer.snapshot.view];
  }

  modelInfo(): ModelInfo {
    const endpoint = this.#connection.client.endpoint;
    return {
      id: endpoint.model,
      contextWindow: Math.max(0, Math.round(endpoint.contextWindow)),
      vision: endpoint.capabilities.vision,
      reasoning: endpoint.capabilities.reasoning,
      effortLevels: this.#effortLevels(),
    };
  }

  summary(): ProtocolSummary {
    const snap = this.#writer.snapshot;
    return {
      id: this.id,
      title: this.#title,
      cwd: this.cwd,
      projectDir: this.projectDir,
      createdAt: Date.parse(snap.meta.time),
      lastActivityAt: Date.parse(snap.lastTime),
      status: this.#status,
      queuePosition: this.#statusQueuePosition,
      mode: this.#mode,
      model: this.#model ?? this.#connection.client.endpoint.model,
      effort: this.#effort,
      archived: this.#archived,
      // Round 5: the agent it runs as, when it runs as one.
      ...(this.#mainAgent === null ? {} : { agent: this.#mainAgent.name }),
      // Phase 6: the dawg whose chat it is.
      ...(this.#dawg === null ? {} : { dawg: { id: this.#dawg.id, main: this.#dawg.main } }),
      forkedFrom:
        snap.meta.forkedFrom === null
          ? null
          : {
              sessionId: snap.meta.forkedFrom.sessionId,
              point: this.#forkPoint ?? { position: "end" },
            },
      lastSeq: this.#log.lastSeq,
    };
  }

  /**
   * What fills the context window, for `/context`. After a request: the endpoint's count, split
   * as in `usage.breakdown`. Before the first one: an estimate of what the next request holds.
   */
  contextUsage(): {
    contextWindow: number;
    contextUsed: number;
    /** True when `contextUsed` is the endpoint's count rather than an estimate. */
    measured: boolean;
    compactAt: number | null;
    breakdown: ContextBreakdown;
  } {
    const usage = this.#usage.snapshot();
    const contextWindow = this.#contextWindow();
    const compactAt = this.#compactAt();
    if (usage !== null && usage.contextUsed > 0 && usage.breakdown !== null) {
      return {
        contextWindow,
        contextUsed: usage.contextUsed,
        measured: true,
        compactAt,
        breakdown: usage.breakdown,
      };
    }
    const estimate = this.#contextEstimate(this.#writer.snapshot.view);
    const total =
      estimate.systemPrompt + estimate.instructions + estimate.tools + estimate.messages;
    return {
      contextWindow,
      contextUsed: total,
      measured: false,
      compactAt,
      breakdown: estimate,
    };
  }

  /** The protocol's `SessionSnapshot`. `commands` is left empty for the command registry. */
  snapshot(): ProtocolSnapshot {
    return {
      session: this.summary(),
      modelInfo: this.modelInfo(),
      additionalDirectories: [...this.#dirs],
      tasks: this.tasks,
      usage: this.#usage.snapshot(),
      pending: [...this.#pending.values()].map((p) => p.ask),
      activeTurnId: this.activeTurnId,
      commands: [],
      background: this.background(),
      // Round 5: a main session's status line as last shown.
      ...(this.#statusLine === null ? {} : { statusLine: this.#statusLine.current() }),
      // Round 6: its scheduled prompts and loops.
      ...(this.#schedules === null ? {} : { schedules: this.#schedules.state() }),
      // Round 6: its pull request as last looked up.
      ...(this.#pullRequest === null ? {} : { pullRequest: this.#pullRequest.status() }),
      // Round 7: its workflow runs, when it has had any.
      ...((this.#agents?.workflows.list().length ?? 0) === 0
        ? {}
        : { workflows: this.#agents?.workflows.list() ?? [] }),
      // 0.1.1: what every request starts with, so a client can warn that a window is small.
      contextPrefix: this.#contextPrefix(),
      ...(this.#promptSet === null ? {} : { promptSet: this.#promptSet.id }),
    };
  }

  /**
   * The prefix's parts of `#contextEstimate`: the estimate for a request with no messages, with the
   * project's text, which every request carries whether it is in the prefix or in a note.
   */
  #contextPrefix(): Omit<ContextBreakdown, "messages"> {
    const { messages: _none, ...prefix } = this.#contextEstimate([]);
    return { ...prefix, instructions: prefix.instructions + this.#projectTextTokens() };
  }

  // -------------------------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------------------------

  /**
   * Round 8: told when the session's model requests go out and when any part of a reply arrives,
   * a tool call's arguments included (no event carries those). For a workflow's stall watchdog.
   */
  watchStream(watcher: (kind: "request" | "output" | "ended") => void): () => void {
    this.#streamWatchers.add(watcher);
    return () => {
      this.#streamWatchers.delete(watcher);
    };
  }

  readonly #streamWatchers = new Set<(kind: "request" | "output" | "ended") => void>();

  /** Live events from now on. Returns a function that stops them. */
  subscribe(listener: (event: LoggedEvent) => void): () => void {
    return this.#log.subscribe(listener);
  }

  /** Stored events with `seq > afterSeq`, for a client that reconnects. */
  eventsAfter(afterSeq: number, limit?: number): ReplayPage {
    return this.#log.after(afterSeq, limit);
  }

  get lastSeq(): number {
    return this.#log.lastSeq;
  }

  // -------------------------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------------------------

  /**
   * Starts a turn and resolves with its id as soon as the prompt is in the transcript. The turn
   * runs on; follow it through events or `waitForIdle`. Rejects with SessionBusy while a turn or
   * a compaction runs. `options` is for a skill or custom command the person ran (../skills).
   */
  async prompt(
    input: PromptInput,
    // Round 6: `origin` for a turn the engine starts by itself (../schedule), and the note in
    // dawg's words that goes just before its prompt (review: written with it, so they stay
    // together through compaction).
    // Round 7 review: `wake` for a turn the engine starts when background work ends.
    // Round 7 follow-up: `workflowCall` for a saved or plugin workflow run as a slash command.
    options: SkillPromptOptions & {
      origin?: TurnOrigin;
      originNote?: string;
      wake?: boolean;
      workflowCall?: WorkflowCommandCall;
      /** Round 8: the person typed it (the app's composer, the interactive CLI). */
      typed?: boolean;
      /**
       * Phase 6, milestone 6: a run's turn, which nobody typed: why it started and who sent it,
       * and dawg-code's note on whose words the prompt is, written just before it.
       */
      dawgRun?: { run: DawgRun; note: string };
      /**
       * Phase 6, milestone 6 (last check): whether the prompt is the person's own words, as they
       * gave it. A scheduled turn is only when this says so; false for a bare /loop's file.
       */
      persons?: boolean;
      /**
       * Phase 6, milestone 7: a member's turn in a group chat, which nobody typed: its prompt is
       * dawg-code's labelled lines, after dawg-code's note; `teammates` when a teammate's lines
       * are among them.
       */
      dawgGroup?: { group: TurnGroup; note: string; teammates: boolean };
      /**
       * Phase 6, milestone 14: with `wake`, the teammate whose report woke the turn, for hooks
       * (`dawg_wake`): the prompt is dawg-code's words, never the person's.
       */
      dawgWake?: DawgLabel;
      /**
       * Phase 6, milestone 14 (review): with `dawgWake`, the chain the work was handed over in, which
       * the turn goes on in.
       */
      dawgChain?: CarriedChain;
    } = {},
  ): Promise<{ turnId: string }> {
    this.#assertOpen();
    if (this.#busy !== null) throw new RuntimeError("SessionBusy", "A turn is already running.");
    const prompt = PromptSchema.parse(input);
    const controller = new AbortController();
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const busy: Busy = { kind: "turn", turnId: null, controller, done, promptSeq: null };
    this.#busy = busy;
    this.#early?.turnStarted();
    const startedAt = this.#ctx.clock();
    let turnId: string;
    try {
      // Settings edited since the last turn apply from this one.
      await this.#reloadSettings(controller.signal);
      // SessionStart hooks' context goes in before the first prompt; a slow hook does not hold
      // the prompt for long, and what it adds later waits for the next safe point.
      await settledWithin(this.#sessionStart, SESSION_START_WAIT_MS);
      // So does what PostModelSwitch hooks add after a switch (../hooks).
      await settledWithin(this.#modelSwitchHooks, MODEL_SWITCH_WAIT_MS);
      this.#flushModelSwitchNotes();
      // Servers approved since the last turn start now; the first turn decides the MCP tools.
      await this.#mcp.refresh();
      await this.#settleMcp();
      // Phase 6, milestone 3: a dawg's chat reaches its servers by search; they start first.
      if (this.#confined !== null) await this.#mcp.ready();
      // Round 8: saved and plugin workflows added since the last turn run from this one, and the
      // model hears of them, of the size guideline and of ultracode with the prompt.
      const workflowNotes = await this.#workflowNotes(prompt, options);
      // UserPromptSubmit hooks see the prompt first and may refuse it (it is then never written).
      const promptNotes = await this.#promptHooks(
        prompt,
        options,
        controller.signal,
        options.dawgRun?.run ?? null,
        options.dawgGroup?.group ?? null,
        options.wake === true ? (options.dawgWake ?? null) : null,
      );
      // Phase 6: what changed for a dawg since its last turn in this chat.
      if (this.#dawg !== null) await this.#dawgTurn(this.#dawg);
      // The start of a turn is a safe point for notes: they go before the prompt.
      await this.#flushNotes();
      // Phase 6, milestone 6 (review): only words the person wrote are read for what they mention.
      const content = await this.#promptContent(prompt, personsWords(options));
      const origin = options.origin;
      if (origin !== undefined && options.originNote !== undefined) {
        await this.#appendNote({ type: "text", text: options.originNote }, origin);
      }
      // Phase 6, milestone 6: the teammate's words come after dawg-code's note saying whose they are.
      if (options.dawgRun !== undefined) {
        await this.#appendNote({ type: "text", text: options.dawgRun.note });
      }
      // Phase 6, milestone 7: so do a group chat's lines.
      if (options.dawgGroup !== undefined) {
        await this.#appendNote({ type: "text", text: options.dawgGroup.note });
      }
      // The assembler makes text that imitates a note harmless (pasted text, mentioned files).
      const message = {
        ...this.#ctx.assembler.prompt(content),
        kind: "prompt" as const,
        ...(origin === undefined ? {} : { origin }),
      };
      const record = await this.#writer.appendMessage(message);
      turnId = turnIdFor(record.seq);
      busy.promptSeq = record.seq;
      // A checkpoint opens before the prompt is processed (../checkpoints).
      await this.#checkpoints.open(turnId);
      // What the hooks added goes with the prompt ("added to Claude's context alongside it").
      for (const text of promptNotes) await this.#appendNote({ type: "text", text });
      // Round 7 follow-up: a workflow run as a command; the model is told the call came from it.
      if (options.workflowCall !== undefined) {
        await this.#appendNote({ type: "text", text: workflowCommandNote(options.workflowCall) });
      }
      for (const text of workflowNotes.notes) await this.#appendNote({ type: "text", text });
      // Review (round 8): told only now the prompt is accepted and the notes are written.
      workflowNotes.told();
      // The person's message ends the last skill's grants; a skill they ran grants its own.
      // Phase 6, milestone 12 (review): only words the person wrote name a skill only they may
      // start: never a run's message, a teammate's, a wake or a prompt the model scheduled.
      const said = personsWords(options) ? (promptText(prompt.content) ?? "") : "";
      this.#skills.startTurn(said, options.invocation ?? null);
    } catch (error) {
      this.#busy = null;
      release();
      this.#early?.turnEnded();
      this.#refreshStatus();
      throw error;
    }
    busy.turnId = turnId;
    this.#beforeFirstTurn = false;
    // Phase 6, milestone 14 (review): a dawg's turn that a report woke is its own work, not the
    // person's: background work on the model, in the chain its work was handed over in.
    if (options.wake === true && this.#dawg !== null && this.priority === "foreground") {
      this.#turnPriority = "background";
      this.#backgroundTurns = [...this.#backgroundTurns, turnId].slice(-BACKGROUND_TURNS);
    }
    if (options.wake === true && options.dawgChain !== undefined) {
      this.#handoffs?.continueChain(turnId, options.dawgChain);
    }
    this.#firstPrompt ??= promptText(prompt.content);
    this.#lastTurnFailed = false;
    this.#refreshStatus();
    const command = options.command ?? null;
    // A command's turn shows the command as typed; the model was given what it expands to.
    const shown =
      command === null
        ? prompt
        : {
            content: [
              {
                type: "text" as const,
                text: `/${command.name}${command.args === "" ? "" : ` ${command.args}`}`,
              },
            ],
            mentions: [],
          };
    this.#emit("turn.started", {
      turnId,
      prompt: shown,
      command,
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(options.wake === true ? { wake: true } : {}),
      // Phase 6, milestone 14: whose report woke it.
      ...(options.wake === true && options.dawgWake !== undefined
        ? { dawgWake: options.dawgWake }
        : {}),
      ...(options.dawgRun === undefined ? {} : { dawgRun: options.dawgRun.run }),
      ...(options.dawgGroup === undefined ? {} : { group: options.dawgGroup.group }),
    });
    this.#schedules?.turnStarted(
      options.origin ?? null,
      command?.name ?? null,
      options.wake === true,
    );
    // Round 7 follow-up: the turn starts with the workflow's `Workflow` call, made for the person,
    // which takes the tool's own path: hooks, the permission check with the plan, the run's checks.
    const call = options.workflowCall;
    const seed =
      call === undefined
        ? undefined
        : {
            toolName: WORKFLOW_TOOL_NAME,
            input: { name: call.name, ...(call.args === undefined ? {} : { args: call.args }) },
          };
    this.#groupLinesFromTeammates = options.dawgGroup?.teammates === true;
    // Phase 6, milestone 14 (review): a wake starts holding what woke it, text from outside.
    if (options.wake === true) this.#outsideAtStart = true;
    void this.#runTurn(turnId, controller, startedAt, undefined, seed).finally(release);
    return { turnId };
  }

  /** `prompt` then `waitForIdle`: runs one whole turn. */
  async run(input: PromptInput): Promise<TurnOutcome> {
    const { turnId } = await this.prompt(input);
    const outcome = await this.waitForIdle();
    if (outcome === null || outcome.turnId !== turnId) {
      throw new RuntimeError("InvalidState", "The turn ended without an outcome.");
    }
    return outcome;
  }

  /** Waits until no turn or compaction runs; resolves with the latest turn's outcome. */
  async waitForIdle(): Promise<TurnOutcome | null> {
    while (this.#busy !== null) await this.#busy.done;
    return this.#lastOutcome;
  }

  /** Stops the running turn or compaction. False when nothing was running. */
  interrupt(): boolean {
    if (this.#busy === null) return false;
    this.#busy.controller.abort();
    return true;
  }

  async #runTurn(
    turnId: string,
    controller: AbortController,
    startedAt: number,
    resume?: ResumedBatch,
    seed?: SeededCall,
  ): Promise<void> {
    let result: LoopResult;
    // Phase 6, milestone 3: a new turn of a dawg's has read nothing from outside yet. Milestone 6:
    // a run's has: it begins with a teammate's words.
    // Milestone 7: so has a member's whose lines hold a teammate's.
    const teammates = this.#groupLinesFromTeammates;
    this.#groupLinesFromTeammates = false;
    // Milestone 14 (review): and a turn a note from outside came with, or a wake, has.
    const heard = this.#outsideAtStart;
    this.#outsideAtStart = false;
    this.#confined?.turnStarts(resume !== undefined || this.#run !== null || teammates || heard);
    // Round 7 follow-up: the answer this turn owes, if the session has an output schema.
    if (this.#output !== null) {
      const started = this.#output.startTurn({ ...process.env, ...this.#settings.env });
      this.#outputTurn = started.turn;
      if (started.problem !== null) this.notice(started.problem);
    }
    try {
      // A turn brought back after a restart may be the session's first to send a request.
      if (resume !== undefined) await this.#settleMcp();
      result = await runTurn(this.#turnHost(), {
        turnId,
        signal: controller.signal,
        ...(resume === undefined ? {} : { resume }),
        ...(seed === undefined ? {} : { seed }),
      }).finally(() => {
        this.#turnPriority = null;
      });
    } catch (error) {
      result = { stopReason: "error", finalText: null, error: errorInfoFrom(error) };
      await this.#repairDangling().catch(() => {});
    }
    for (const entry of [...this.#pending.values()]) {
      // A subagent's request for input is the agent's, which may work on in the background;
      // it goes with this turn only when the turn was interrupted.
      if (entry.ask.kind === "elicitation" && entry.ask.agent !== undefined) continue;
      this.#cancel(entry);
    }
    if (result.stopReason === "interrupted") {
      for (const stop of [...this.#agentAsks]) stop.abort();
    }
    if (result.stopReason === "error" && result.error !== null) {
      this.#stopFailureHooks(turnId, result.error);
    }
    // Phase 6, milestone 5: a batch the turn never finished may have changed a dawg's memory.
    await this.#dawg?.turnEnded(turnId, result.stopReason === "completed");
    const durationMs = Math.max(0, this.#ctx.clock() - startedAt);
    const answer = this.#outputTurn?.outcome();
    this.#outputTurn = null;
    this.#emit("turn.finished", {
      turnId,
      stopReason: result.stopReason,
      finalText: result.finalText,
      error: result.error,
      durationMs,
      ...(answer === undefined ? {} : { structuredOutput: answer }),
    });
    this.#lastOutcome = {
      turnId,
      stopReason: result.stopReason,
      finalText: result.finalText,
      error: result.error,
      usage: this.#usage.snapshot(),
      durationMs,
      ...(answer === undefined ? {} : { structuredOutput: answer }),
    };
    this.#lastTurnFailed = result.stopReason === "error";
    this.#busy = null;
    this.#early?.turnEnded();
    this.#refreshStatus();
    // Round 6: a self-paced loop that scheduled nothing ends; what is due may fire (../schedule).
    this.#schedules?.turnEnded();
    if (!this.#writer.closed && !this.#frozen) {
      void this.#writer.setStatus(this.#lastTurnFailed ? "error" : "idle").catch(() => {});
    }
    void this.#saveSidecar();
    this.#maybeGenerateTitle();
    this.#scheduleIdleNotification();
  }

  /** After a failure inside the loop: give every call left without a result one. */
  async #repairDangling(): Promise<void> {
    if (this.#writer.closed || this.#frozen) return;
    for (const call of danglingCalls(this.#writer.snapshot.view)) {
      await this.#writer.appendMessage({
        role: "tool",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: "Error: the turn failed before this call finished." }],
        isError: true,
      });
    }
  }

  // -------------------------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------------------------

  /** Changes the permission mode. The model is told at the next safe point. */
  setMode(mode: PermissionMode): PermissionMode {
    // Phase 6: a chat's mode is its dawg's (../dawgs/chats.ts, `setMode`).
    if (this.#dawg !== null) throw new RuntimeError("InvalidState", "A chat has no mode alone.");
    this.assertMode(mode);
    this.#applyMode(mode);
    return this.#mode;
  }

  /** Refuses a mode the session may not be in, and any once it is closed. */
  assertMode(mode: PermissionMode): void {
    this.#assertOpen();
    if (this.#modeAllowed(mode)) return;
    throw new RuntimeError(
      "InvalidState",
      mode === "auto"
        ? (this.#autoModeRefusal() ?? "Auto mode is not available in this session.")
        : this.#dawg !== null
          ? CHAT.bypass(this.#dawg.name)
          : "bypassPermissions mode is turned off by permissions.disableBypassPermissionsMode.",
    );
  }

  /** Switches the model. Not while a turn runs. Resets the effort if the new model lacks it. */
  async setModel(
    model: string,
    /** Added (Phase 4, round 4): who asked, for model-switch hooks; the app's picker by default. */
    options: { source?: "command" | "picker" } = {},
  ): Promise<{ model: string; modelInfo: ModelInfo; effort: Effort | null }> {
    this.#assertOpen();
    if (this.#busy !== null) throw new RuntimeError("SessionBusy", "A turn is running.");
    // PreModelSwitch hooks may refuse the switch (../hooks).
    const change = this.#modelSwitch(model, options.source ?? "picker");
    if (change !== null) {
      const { blocked } = await this.#hooks.preModelSwitch(change);
      if (blocked !== null) {
        throw new RuntimeError(
          "InvalidState",
          `A PreModelSwitch hook blocked the switch to ${model}${blocked.reason === null ? "." : `: ${blocked.reason}`}`,
        );
      }
    }
    // Before the other model is asked for: it may take this one's place on the server.
    if (change !== null) await this.#stopEarly();
    const connection = await this.#ctx.models.connect(model);
    this.#useConnection(connection);
    this.#connection = connection;
    this.#profile = this.#ctx.profileFor(connection.client.endpoint);
    this.#usage.contextWindow = connection.client.endpoint.contextWindow;
    this.#usage.compactAt = this.#compactAt();
    this.#usageMark = null;
    this.#model = model;
    const changes: StateChanges = { model };
    const changed = ["model"];
    if (this.#effort !== null && !this.#effortLevels().includes(this.#effort)) {
      this.#effort = null;
      changes.effort = null;
      changed.push("effort");
    }
    await this.#writer.setState(changes);
    this.#emitUpdated(changed);
    // The window, and with it the compaction limit, may differ.
    this.#emitUsage();
    void this.#saveSidecar();
    if (change !== null) {
      this.#postModelSwitch(change);
      this.#readEarly();
    }
    return { model, modelInfo: this.modelInfo(), effort: this.#effort };
  }

  /** Added (Phase 4, round 4): a switch to `model` as model-switch hooks see it; null if none. */
  #modelSwitch(model: string, source: "command" | "picker"): HookModelSwitch | null {
    const from = this.#model ?? this.#connection.client.endpoint.model;
    if (from === model) return null;
    const contextTokens = this.#usage.snapshot()?.contextUsed ?? 0;
    const last = Date.parse(this.#writer.snapshot.lastTime);
    return {
      fromModel: from,
      toModel: model,
      requestedModel: model,
      source,
      contextTokens,
      promptCacheWarm:
        contextTokens > 0 && Number.isFinite(last) && this.#ctx.clock() - last < CACHE_WARM_MS,
    };
  }

  /**
   * Added (Phase 4, round 4): PostModelSwitch hooks, in the background. What they add goes with
   * the next request; a later switch replaces it ("only the output for the last switch").
   */
  #postModelSwitch(change: HookModelSwitch): void {
    const generation = ++this.#modelSwitches;
    this.#modelSwitchNotes = [];
    if (!this.#hooks.has("PostModelSwitch")) return;
    this.#modelSwitchHooks = this.#hooks
      .postModelSwitch(change)
      .then((notes) => {
        if (generation !== this.#modelSwitches || this.#closed) return;
        this.#modelSwitchNotes = notes;
        // Too late for the request it was meant for: the following one.
        if (this.#busy !== null) this.#flushModelSwitchNotes();
      })
      .catch(() => {});
  }

  #flushModelSwitchNotes(): void {
    for (const text of this.#modelSwitchNotes) this.#queuedNotes.push({ type: "text", text });
    this.#modelSwitchNotes = [];
  }

  /** Sets the reasoning effort; null returns to the model's default. */
  setEffort(effort: Effort | null): Effort | null {
    this.#assertOpen();
    if (effort !== null && !this.#effortLevels().includes(effort)) {
      const levels = this.#effortLevels();
      throw new RuntimeError(
        "InvalidState",
        levels.length === 0
          ? "This model has no effort levels."
          : `Effort must be one of: ${levels.join(", ")}.`,
      );
    }
    if (effort === this.#effort) return effort;
    this.#effort = effort;
    void this.#writer.setState({ effort }).catch(() => {});
    this.#emitUpdated(["effort"]);
    void this.#saveSidecar();
    // Templates may write it into the start.
    this.#readEarly();
    return effort;
  }

  /**
   * Adds a working directory. The model is told with a note. Added (Phase 4, round 4): with
   * `source: "slash_command"` (`/add-dir`), DirectoryAdded hooks run in the background after it.
   */
  async addDirectory(
    directory: string,
    options: { source?: "slash_command" } = {},
  ): Promise<string[]> {
    this.#assertOpen();
    // Phase 6, milestone 3: a dawg gets a folder only as the person's grant, kept in its record.
    if (this.#confined !== null)
      throw new RuntimeError("InvalidState", this.#confined.addDirectory());
    const absolute = path.resolve(this.cwd, directory);
    // Phase 6, milestone 17 (review): a coding session reaches no dawg's folder.
    refuseDawgFolders(this.#ctx.storeRoot, [absolute]);
    const info = await stat(absolute).catch(() => null);
    if (info === null || !info.isDirectory()) {
      throw new RuntimeError("InvalidState", `${absolute} is not a directory.`);
    }
    if (options.source === "slash_command" && !this.#addedByPerson.has(absolute)) {
      this.#addedByPerson.add(absolute);
      // Round 9: kept with the session, written with the directories as every such record is.
      if (absolute === this.cwd || this.#dirs.includes(absolute)) {
        await this.#writer.setState({
          additionalDirectories: [...this.#dirs],
          personDirectories: [...this.#addedByPerson],
        });
      }
    }
    if (absolute === this.cwd || this.#dirs.includes(absolute)) return [...this.#dirs];
    // "Doesn't fire ... when you add a directory that is already a working directory or inside one."
    const inside = [this.cwd, ...this.#dirs].some((dir) => {
      const relative = path.relative(dir, absolute);
      return (
        relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      );
    });
    this.#dirs = [...this.#dirs, absolute];
    await this.#writer.setState({
      additionalDirectories: [...this.#dirs],
      ...(this.#addedByPerson.size === 0 ? {} : { personDirectories: [...this.#addedByPerson] }),
    });
    this.#emitUpdated(["additionalDirectories"]);
    const note: SystemNote = { type: "directory_added", path: absolute };
    // Between turns any moment is safe; during one, wait for the next safe point.
    if (this.#busy === null) await this.#appendNote(note);
    else this.#queuedNotes.push(note);
    if (options.source !== undefined && !inside && this.#hooks.has("DirectoryAdded")) {
      void this.#hooks
        .directoryAdded({ directory: absolute, source: options.source, turnId: this.activeTurnId })
        .catch(() => {});
    }
    return [...this.#dirs];
  }

  async rename(title: string | null): Promise<ProtocolSummary> {
    this.#assertOpen();
    await this.#writer.setState({ title });
    this.#title = title;
    this.#titleStarted = true;
    this.#emitUpdated(["title"]);
    return this.summary();
  }

  async setArchived(archived: boolean): Promise<ProtocolSummary> {
    this.#assertOpen();
    await this.#writer.setState({ archived });
    this.#archived = archived;
    this.#emitUpdated(["archived"]);
    return this.summary();
  }

  /** What the person's client can answer from now on. */
  setCapabilities(capabilities: Partial<ClientCapabilities>): void {
    this.#capabilities = { ...this.#capabilities, ...capabilities };
  }

  /**
   * Added (round 8): where this session's file tools read and write text files, and where Bash
   * runs a foreground command, from the next call on: an ACP editor's buffers and terminals
   * (`dawg acp`, ../contracts/client-access.ts). Checkpoints read and restore through the same
   * files. Null puts both back here. Permission rules, hooks and limits are unchanged, and the
   * session's subagents keep working here.
   */
  setClientAccess(access: ClientAccess | null): void {
    // Phase 6, milestone 3: an editor's files and terminal would skip a dawg's sandbox. A dawg's
    // chat is not opened over ACP (the plan leaves that for later).
    if (access !== null && this.#confined !== null) {
      throw new RuntimeError("InvalidState", this.#confined.noClientAccess());
    }
    this.#clientAccess = access;
    this.#checkpoints.setFileAccess(access?.files ?? null);
  }

  // -------------------------------------------------------------------------------------------
  // Answers
  // -------------------------------------------------------------------------------------------

  respondPermission(requestId: string, response: PermissionResponse): void {
    this.#answer("permission", requestId, response);
  }

  respondQuestion(requestId: string, response: QuestionResponse): void {
    this.#answer("question", requestId, response);
  }

  respondPlan(requestId: string, response: PlanResponse): void {
    this.#answer("plan", requestId, response);
  }

  /**
   * Answers an MCP server's request for input (`elicitation.respond`). An accepted form must
   * match its fields: otherwise `InvalidParams`, and the request stays pending.
   */
  respondElicitation(
    requestId: string,
    response: { action: ElicitationResponse["action"]; content?: Record<string, unknown> },
  ): void {
    const ask = this.#pending.get(requestId)?.ask;
    const form = ask?.kind === "elicitation" && ask.mode === "form" && response.action === "accept";
    if (form) {
      const issues = elicitationIssues(ask.fields, response.content ?? {});
      if (issues.length > 0) {
        const named = issues.map((i) =>
          i.field === null ? i.message : `${i.field}: ${i.message}`,
        );
        throw new RuntimeError(
          "InvalidParams",
          `The answer does not fit the form. ${named.join(" ")}`,
        );
      }
    }
    const answer: ElicitationResponse = {
      action: response.action,
      content: form ? ((response.content ?? {}) as ElicitationResponse["content"]) : null,
    };
    this.#answer("elicitation", requestId, answer);
  }

  /** Requests waiting on the person, oldest first. */
  pending(): PendingRequest[] {
    return [...this.#pending.values()].map((p) => p.ask);
  }

  #answer(kind: PendingRequest["kind"], requestId: string, response: unknown): void {
    this.#assertOpen();
    const entry = this.#pending.get(requestId);
    if (entry === undefined || entry.ask.kind !== kind) {
      throw new RuntimeError(
        "RequestNotFound",
        `No ${kind} request ${requestId} is waiting for an answer.`,
      );
    }
    this.#pending.delete(requestId);
    this.#emitResolved(entry, "answered", response);
    this.#refreshStatus();
    entry.resolve(response);
    void this.#saveSidecar();
  }

  #emitResolved(entry: PendingEntry, outcome: "answered" | "cancelled", response: unknown): void {
    const base = {
      turnId: entry.ask.turnId,
      requestId: entry.requestId,
      outcome,
    };
    switch (entry.ask.kind) {
      case "permission":
        this.#emit("request.resolved", {
          ...base,
          kind: "permission",
          response: response as PermissionResponse | null,
        });
        break;
      case "question":
        this.#emit("request.resolved", {
          ...base,
          kind: "question",
          response: response as QuestionResponse | null,
        });
        break;
      case "plan":
        this.#emit("request.resolved", {
          ...base,
          kind: "plan",
          response: response as PlanResponse | null,
        });
        break;
      case "elicitation":
        this.#emit("request.resolved", {
          ...base,
          kind: "elicitation",
          response: response as ElicitationResponse | null,
        });
        break;
    }
  }

  #cancel(entry: PendingEntry): void {
    if (!this.#pending.delete(entry.requestId)) return;
    this.#emitResolved(entry, "cancelled", null);
    this.#refreshStatus();
  }

  /** Raises a request and waits for its answer; rejects when `signal` aborts. */
  #raise<R>(ask: PendingRequest, signal: AbortSignal): Promise<R> {
    const requestId = ask.kind === "permission" ? ask.request.requestId : ask.requestId;
    return new Promise<R>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const entry: PendingEntry = {
        ask,
        requestId,
        resolve: (response) => {
          signal.removeEventListener("abort", onAbort);
          resolve(response as R);
        },
      };
      const onAbort = () => {
        this.#cancel(entry);
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(requestId, entry);
      // Listed as waiting even if the process ends before the answer (see waiting-turn.ts).
      void this.#saveSidecar();
      switch (ask.kind) {
        case "permission": {
          this.#emit("permission.requested", { turnId: ask.turnId, request: ask.request });
          // Notification hooks fire if the request is still waiting after a few seconds.
          if (this.#hooks.has("Notification")) {
            const { toolName } = ask.request;
            const timer = setTimeout(() => {
              if (this.#pending.has(requestId)) {
                this.#notify(
                  "permission_prompt",
                  // Phase 6, milestone 6 (review): a teammate's ask is the teammate's.
                  `${ask.request.askedBy?.name ?? this.#who} needs your permission to use ${toolName}`,
                  ask.turnId,
                );
              }
            }, this.#ctx.limits.permissionNotificationMs);
            timer.unref?.();
          }
          break;
        }
        case "question":
          this.#emit("question.asked", {
            turnId: ask.turnId,
            requestId,
            toolCallId: ask.toolCallId,
            questions: ask.questions,
          });
          break;
        case "plan":
          this.#emit("plan.proposed", {
            turnId: ask.turnId,
            requestId,
            toolCallId: ask.toolCallId,
            plan: ask.plan,
            planPath: ask.planPath,
            modeBeforePlan: ask.modeBeforePlan,
          });
          break;
        case "elicitation": {
          const { kind: _kind, ...asked } = ask;
          this.#emit("elicitation.requested", asked);
          // Added (Phase 4, hooks): Notification hooks fire if the form still waits after a few
          // seconds, as for a permission request.
          if (this.#hooks.has("Notification")) {
            const { server, mode } = ask;
            const timer = setTimeout(() => {
              if (this.#pending.has(requestId)) {
                this.#notify(
                  mode === "url" ? "elicitation_url_dialog" : "elicitation_dialog",
                  mode === "url"
                    ? `${server} asks you to open a page`
                    : `${server} asks for your input`,
                  ask.turnId,
                );
              }
            }, this.#ctx.limits.permissionNotificationMs);
            timer.unref?.();
          }
          break;
        }
      }
      this.#refreshStatus();
    });
  }

  // -------------------------------------------------------------------------------------------
  // Compaction
  // -------------------------------------------------------------------------------------------

  /** Summarises the conversation now (`/compact [focus]`). Not while a turn runs. */
  async compact(focus: string | null = null): Promise<CompactionOutcome> {
    this.#assertOpen();
    if (this.#busy !== null) throw new RuntimeError("SessionBusy", "A turn is running.");
    const controller = new AbortController();
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#busy = { kind: "compaction", controller, done };
    this.#refreshStatus();
    try {
      return await this.#compactNow({
        trigger: "manual",
        focus: focus === null || focus.trim() === "" ? null : focus.trim(),
        turnId: null,
        signal: controller.signal,
      });
    } finally {
      this.#busy = null;
      release();
      this.#refreshStatus();
      void this.#saveSidecar();
    }
  }

  // -------------------------------------------------------------------------------------------
  // Checkpoints and rewind (../checkpoints, ./rewind.ts)
  // -------------------------------------------------------------------------------------------

  /**
   * One checkpoint per prompt in the conversation, oldest first: when it was sent, what it said,
   * the files its turn changed, and what restoring files to it would do (`session.checkpoints`).
   */
  async checkpoints(): Promise<{ checkpoints: Checkpoint[]; retention: number }> {
    await this.#checkpoints.idle();
    const seen = new Map<string, Present>();
    const out: Checkpoint[] = [];
    for (const turn of this.#turnsStarted()) {
      const { tracked, files } = this.#checkpoints.filesOf(turn.turnId);
      const steps = tracked ? await this.#checkpoints.plan(turn.turnId, seen) : [];
      out.push({
        id: turn.turnId,
        turnId: turn.turnId,
        time: turn.time,
        prompt: turn.prompt,
        tracked,
        files,
        restore: steps.map((step) => ({
          path: step.path,
          action: step.action,
          changedOutside: step.changedOutside,
        })),
      });
    }
    return { checkpoints: out, retention: this.#checkpoints.retention };
  }

  /** A checkpoint's turn and prompt; `InvalidParams` when the conversation has no such prompt. */
  checkpoint(checkpointId: string): { turnId: string; prompt: string; time: number } {
    const turn = this.#turnsStarted().find((t) => t.turnId === checkpointId);
    if (turn === undefined) {
      throw new RuntimeError(
        "InvalidParams",
        `This conversation has no checkpoint ${checkpointId}; list them again.`,
      );
    }
    return turn;
  }

  /** The person's prompts, as `turn.started` gave them, oldest first. */
  #turnsStarted(): { turnId: string; prompt: string; time: number }[] {
    const turns: { turnId: string; prompt: string; time: number }[] = [];
    for (const event of this.#log.all()) {
      if (event.event !== "turn.started") continue;
      const payload = event.payload as unknown as { turnId: string; time: number; prompt: Prompt };
      turns.push({
        turnId: payload.turnId,
        prompt: promptText(payload.prompt.content) ?? "",
        time: payload.time,
      });
    }
    return turns;
  }

  /**
   * Puts the files back as they were at a checkpoint (rewind's "restore files"). With files
   * changed outside the file tools since and no `overwrite`, changes nothing and names them.
   * The model is told at the next safe point which files changed under it.
   */
  async restoreFiles(checkpointId: string, overwrite: boolean): Promise<RestoreOutcome> {
    this.assertRewindable();
    const turn = this.checkpoint(checkpointId);
    const outcome = await this.#checkpoints.restore(turn.turnId, { overwrite }).catch((error) => {
      // Review fix (round 8): the helper that writes the files failed; say so in a sentence.
      if (error instanceof PutBackFailed) throw new RuntimeError("InvalidState", error.message);
      throw error;
    });
    const changed = [...outcome.restored, ...outcome.deleted];
    if (outcome.outcome === "done" && changed.length > 0) {
      const start = turn.prompt.length > 200 ? `${turn.prompt.slice(0, 199)}…` : turn.prompt;
      this.#queuedNotes.push({
        type: "text",
        text: `The person put files back as they were before their message "${start.replace(/\s+/g, " ").trim()}". These files changed: ${changed.join(", ")}. Read a file again before you edit it; your earlier reads of it are out of date.`,
      });
    }
    return outcome;
  }

  /**
   * Summarises the conversation from a checkpoint's prompt on, keeping what is before it (rewind's
   * "summarise from here"). Starts it and returns; `compaction.*` events report it, and the
   * session is busy meanwhile. `InvalidState` when an earlier compaction already took that prompt
   * out of the model's view.
   */
  async summarizeFrom(checkpointId: string, focus: string | null): Promise<void> {
    this.assertRewindable();
    const turn = this.checkpoint(checkpointId);
    const seq = promptSeqOf(turn.turnId);
    const { records } = await this.#ctx.store.read(this.cwd, this.id);
    const from = seq === null ? null : viewIndexOfRecord(records, seq);
    const message = from === null ? undefined : this.#writer.snapshot.view[from];
    if (from === null || message?.role !== "user" || message.kind !== "prompt") {
      throw new RuntimeError(
        "InvalidState",
        "That point was already summarised by an earlier compaction; choose a later one.",
      );
    }
    if (this.#busy !== null) throw new RuntimeError("SessionBusy", "A turn is running.");
    const controller = new AbortController();
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#busy = { kind: "compaction", controller, done };
    this.#refreshStatus();
    void this.#compactNow({
      trigger: "manual",
      focus: focus === null || focus.trim() === "" ? null : focus.trim(),
      turnId: null,
      signal: controller.signal,
      from,
    })
      .catch(() => {})
      .finally(() => {
        this.#busy = null;
        release();
        this.#refreshStatus();
        void this.#saveSidecar();
      });
  }

  /**
   * Rewinding waits for the session to be still: no turn (`SessionBusy`), and no subagent left
   * working in the background (`InvalidState`), since its changes count in the checkpoints and it
   * would go on changing files after the rewind. The person stops it, or lets it finish, first.
   * Review fix (round 8): no background command or monitor running either (`InvalidState`).
   */
  assertRewindable(): void {
    this.#assertOpen();
    if (this.#busy !== null) {
      throw new RuntimeError("SessionBusy", "Rewinding has to wait until the current turn ends.");
    }
    const working = (this.#agents?.list() ?? []).filter(
      (a) => a.status === "queued" || a.status === "running",
    );
    if (working.length > 0) {
      const names = working.map((a) => `${a.agentId} (${a.agentType})`).join(", ");
      throw new RuntimeError(
        "InvalidState",
        `${working.length === 1 ? "A subagent is" : "Subagents are"} still working in the background: ${names}. Stop ${working.length === 1 ? "it" : "them"} or let ${working.length === 1 ? "it" : "them"} finish, then rewind.`,
      );
    }
    // Review fix (round 8): nor a background command or monitor, the session's or a subagent's,
    // which could change files (or put a link in their place) while they are put back.
    const commands = [
      ...this.backgroundTasks(),
      ...(this.#agents?.list() ?? []).flatMap(
        (a) => this.#agents?.runtimeOf(a.sessionId)?.backgroundTasks() ?? [],
      ),
    ].filter((t) => t.status === "running");
    if (commands.length > 0) {
      const one = commands.length === 1;
      const short = (text: string) => {
        const line = text.replace(/\s+/g, " ").trim();
        return line.length > 80 ? `${line.slice(0, 79)}…` : line;
      };
      const names = commands
        .map((t) => {
          const what = short(t.description ?? t.command);
          return `${t.id} (${t.monitor === undefined ? what : `monitor: ${what}`})`;
        })
        .join(", ");
      throw new RuntimeError(
        "InvalidState",
        `${one ? "A background command is" : "Background commands are"} still running: ${names}. Stop ${one ? "it" : "them"} first (${one ? "it" : "they"} could change files while dawg puts them back), then rewind.`,
      );
    }
  }

  /** Resolves once the file history has saved everything asked of it (before a fork copies it). */
  checkpointsIdle(): Promise<void> {
    return this.#checkpoints.idle();
  }

  /** The session's file history, for tests. */
  get fileHistory(): CheckpointStore {
    return this.#checkpoints;
  }

  /** The project's memory as this session loaded it, or null when auto memory is off. */
  get memory(): MemoryIndex | null {
    return this.#memory;
  }

  /** A failure to save a checkpoint: said once per session, since it repeats. */
  #checkpointError(message: string, error: unknown): void {
    if (this.#checkpointErrorShown || this.#closed) return;
    this.#checkpointErrorShown = true;
    this.#emit("error", {
      turnId: this.activeTurnId,
      error: errorInfo(
        "storage",
        `${message} Rewinding may not restore files changed from here on.`,
        error instanceof Error ? error.message : String(error),
        false,
      ),
    });
  }

  /** MEMORY.md for a session about to open, or null when auto memory is off for it. */
  static async loadMemory(
    init: Pick<RuntimeInit, "ctx" | "settings">,
    projectDir: string,
  ): Promise<MemoryIndex | null> {
    if (!init.ctx.autoMemory) return null;
    if (!(await autoMemoryEnabled(init.settings.files))) return null;
    try {
      return await loadMemoryIndex(await memoryDirectory(init.ctx.storeRoot, projectDir));
    } catch {
      return null;
    }
  }

  async #compactNow(input: {
    trigger: "auto" | "manual";
    focus: string | null;
    turnId: string | null;
    signal: AbortSignal;
    /**
     * Summarise only the view from this index on, keeping what is before it word for word
     * (rewind's "summarise from here"). Absent: the whole conversation.
     */
    from?: number;
  }): Promise<CompactionOutcome> {
    const ctx = this.#ctx;
    const compactionId = ctx.newId("compaction");
    // PreCompact hooks (../hooks) may block it, or give instructions for the summary.
    const pre = await this.#hooks
      .preCompact({
        trigger: input.trigger,
        customInstructions: input.trigger === "manual" ? input.focus : null,
        turnId: input.turnId,
        signal: input.signal,
      })
      .catch(() => ({ blocked: null, instructions: [] as string[] }));
    if (input.signal.aborted) return { outcome: "interrupted", summary: null, error: null };
    // The summary is made with the project's text as it is now, even just after a resume.
    await this.#tellProjectText();
    const before = Math.round(await this.#predictContext());
    const window = this.#contextWindow();
    if (pre.blocked !== null) {
      const info = errorInfo(
        "other",
        `A PreCompact hook blocked the compaction${pre.blocked.reason === null ? "." : `: ${pre.blocked.reason}`}`,
        null,
        false,
      );
      // An automatic one is skipped quietly (the hook's line says why); one the person asked for
      // says it did not happen.
      if (input.trigger === "manual") {
        this.#emit("compaction.started", {
          compactionId,
          trigger: input.trigger,
          turnId: input.turnId,
          contextUsed: before,
          contextWindow: window,
          focus: input.focus,
        });
        this.#emit("compaction.finished", {
          compactionId,
          outcome: "failed",
          summary: null,
          contextBefore: before,
          contextAfter: null,
          error: info,
        });
      }
      return { outcome: "failed", summary: null, error: info };
    }
    const instructions = [input.focus ?? "", ...pre.instructions].filter((t) => t.trim() !== "");
    const focus = instructions.length === 0 ? null : instructions.join("\n\n");
    this.#emit("compaction.started", {
      compactionId,
      trigger: input.trigger,
      turnId: input.turnId,
      contextUsed: before,
      contextWindow: window,
      focus: input.focus,
    });
    try {
      if (danglingCalls(this.#writer.snapshot.view).length > 0) {
        // Compaction would give unanswered calls placeholder results; never compact mid-batch.
        throw new Error("Cannot compact while tool calls are waiting for their results.");
      }
      // The summarising request repeats the session's own request settings, so it renders the
      // prompt the same way and reuses the cache.
      const { client, options } = this.#requestModel();
      const result = await ctx.compactor.compact({
        prefix: this.#prefix,
        history: this.#writer.snapshot.view,
        // Phase 6, milestone 10: a summary that gave way to a foreground request is asked for
        // again, as often as it happens, and the compaction is the same one throughout.
        // Phase 6, milestone 14 (review): a wake's compaction may give way too.
        client: this.turnPriority === "foreground" ? client : wholeReplyClient(client),
        focus,
        tasks: this.tasks,
        recentFiles: await this.#recentFiles(),
        ...(input.from === undefined ? {} : { from: input.from }),
        ...(options.sampling === undefined ? {} : { sampling: options.sampling }),
        ...(options.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: options.reasoningEffort }),
        ...(options.parallelToolCalls === undefined
          ? {}
          : { parallelToolCalls: options.parallelToolCalls }),
        ...(options.extraBody === undefined ? {} : { extraBody: options.extraBody }),
        ...(options.slot === undefined ? {} : { slot: options.slot }),
        signal: input.signal,
      });
      if (input.signal.aborted) throw abortError();
      if (result.usage !== null) this.#usage.recordSide(result.usage);
      // Instruction files are picked up again after compaction (spec, prompt assembly).
      await this.#reloadInstructions();
      // So are the skills loaded so far, within a budget (../skills).
      // From a point: the view before it stays as it is, and the summary replaces the rest.
      const kept = input.from === undefined ? [] : this.#writer.snapshot.view.slice(0, input.from);
      const view =
        input.from === undefined
          ? this.#withProjectText(result.messages, "rebuilt")
          : this.#withProjectText(
              [...kept, partialSummaryNote(result.summary, this.tasks)],
              "kept",
            );
      const messages = withSkillsReattached(view, this.#skills, (text) =>
        ctx.assembler.note({ type: "text", text }),
      );
      const after = Math.round(
        ctx.estimator.estimate({
          messages: [this.#prefix.system, ...messages],
          tools: this.#prefix.tools,
        }),
      );
      await this.#writer.compact({
        trigger: input.trigger,
        ...(input.focus === null ? {} : { focus: input.focus }),
        summary: result.summary,
        messages,
        tokensBefore: before,
        tokensAfter: after,
      });
      const goesOn = kept.some((m) => m.role === "user" && m.kind === "prompt");
      this.#afterViewReplaced(after, goesOn);
      // Phase 6: the chat's new start lasts with its new view, and the summary goes in the log.
      if (this.#dawg !== null) {
        await this.#dawg.keep();
        const time = ctx.clock();
        await this.#dawg.log({ title: this.#title, summary: result.summary, time });
      }
      this.#emit("compaction.finished", {
        compactionId,
        outcome: "completed",
        summary: result.summary,
        contextBefore: before,
        contextAfter: after,
        error: null,
      });
      this.#emitUsage();
      this.#instructionsLoaded(this.#instructions.files, "compact", input.turnId);
      await this.#hooks
        .postCompact({ trigger: input.trigger, summary: result.summary, turnId: input.turnId })
        .catch(() => {});
      // SessionStart hooks run again after a compaction (source "compact"); their context
      // waits for the next safe point.
      await this.#runSessionStart("compact");
      return { outcome: "completed", summary: result.summary, error: null };
    } catch (error) {
      const interrupted = input.signal.aborted;
      const info = interrupted ? null : errorInfoFrom(error);
      this.#emit("compaction.finished", {
        compactionId,
        outcome: interrupted ? "interrupted" : "failed",
        summary: null,
        contextBefore: before,
        contextAfter: null,
        error: info,
      });
      return { outcome: interrupted ? "interrupted" : "failed", summary: null, error: info };
    }
  }

  async #trim(messages: Message[], turnId: string, before: number): Promise<void> {
    const compactionId = this.#ctx.newId("compaction");
    this.#emit("compaction.started", {
      compactionId,
      trigger: "auto",
      turnId,
      contextUsed: before,
      contextWindow: this.#contextWindow(),
      focus: null,
    });
    const after = Math.round(
      this.#ctx.estimator.estimate({
        messages: [this.#prefix.system, ...messages],
        tools: this.#prefix.tools,
      }),
    );
    await this.#writer.compact({
      trigger: "auto",
      summary: TRIM_SUMMARY,
      messages,
      tokensBefore: before,
      tokensAfter: after,
    });
    this.#afterViewReplaced(after, true);
    this.#emit("compaction.finished", {
      compactionId,
      outcome: "completed",
      summary: TRIM_SUMMARY,
      contextBefore: before,
      contextAfter: after,
      error: null,
    });
    this.#emitUsage();
  }

  /** `goesOn`: the view still begins with part of the conversation, so it is the same one. */
  #afterViewReplaced(tokens: number, goesOn: boolean): void {
    const { compactions } = this.#writer.snapshot;
    this.#setConversation(goesOn ? this.#conversation : `${this.id}#${compactions}`);
    this.#compactedTo = tokens;
    this.#nextPromptTokens = tokens;
    this.#viewGeneration += 1;
    this.#usageMark = null;
    this.#usage.setContextUsed(tokens);
    const view = this.#writer.snapshot.view;
    this.#usage.split(this.#contextEstimate(view));
    this.#knownMode = knownMode(view, this.#ctx.assembler);
    if (this.#projectText !== null) this.#knownProjectText = knownProjectText(view);
    this.#knownDate = knownDate(
      view,
      this.#ctx.assembler,
      this.#startDate,
      localDate(this.#ctx.clock()),
    );
  }

  async #makeRoom(turnId: string, signal: AbortSignal, check: RoomCheck): Promise<RoomResult> {
    const window = this.#contextWindow();
    if (check !== "overflow") {
      if (window <= 0) {
        this.#nextPromptTokens = null;
        return "ok";
      }
      const used = await this.#predictContext();
      this.#nextPromptTokens = used;
      if (this.#autoCompactionFailedIn === turnId) return "ok";
      const threshold = this.#compactionLimit(window, check);
      if (used <= threshold) return "ok";
      // Compaction only shrinks history. When history is a small part of the context (the
      // prefix alone nears the threshold), or has barely grown since the last compaction,
      // compacting would cost a request and gain nothing; an overflow still forces it.
      const prefixTokens = this.#ctx.estimator.estimate({
        messages: [this.#prefix.system],
        tools: this.#prefix.tools,
      });
      // Nor does it shrink the project's text, which stays when that is in the first note.
      const kept = prefixTokens + this.#projectTextTokens();
      if (used - kept < window * MIN_HISTORY_SHARE) return "ok";
      const floor = this.#compactedTo;
      if (floor !== null && used - floor < window * MIN_GROWTH_BEFORE_RECOMPACTION) return "ok";
      // A single oversized result is trimmed before compaction is considered.
      const trimmed = this.#ctx.compactor.trimLargestResult(
        this.#writer.snapshot.view,
        Math.max(0, threshold - prefixTokens),
      );
      if (trimmed !== null) {
        await this.#trim(trimmed, turnId, Math.round(used));
        return "compacted";
      }
    }
    const result = await this.#compactNow({ trigger: "auto", focus: null, turnId, signal });
    if (result.outcome === "completed") return "compacted";
    if (result.outcome === "interrupted") return "interrupted";
    this.#autoCompactionFailedIn = turnId;
    return "failed";
  }

  /**
   * Context size above which history is compacted. Before a turn starts, that is the profile's
   * threshold, which keeps the model's view short. Within a turn it is only what the next reply
   * needs: compacting just before a turn's last step costs a summary and a re-read of the prompt
   * and gains nothing.
   */
  #compactionLimit(full: number, check: "turn_start" | "mid_turn"): number {
    // Added (round 4): a subagent's `autoCompactWindow` is the window its compaction counts
    // against, when smaller than the model's.
    const cap = this.#role?.autoCompactWindow ?? null;
    const window = cap !== null && cap < full ? cap : full;
    const threshold = Math.floor(window * this.#profile.compactionThreshold);
    if (check === "turn_start") return threshold;
    const reserve = Math.min(
      this.#profile.maxOutputTokens,
      Math.max(MIN_REPLY_RESERVE, Math.floor(window * REPLY_RESERVE_SHARE)),
    );
    return Math.max(threshold, window - reserve);
  }

  /** `Usage.compactAt`: the turn-start limit, or null when the window is unknown. */
  #compactAt(): number | null {
    const window = this.#contextWindow();
    return window > 0 ? Math.max(0, this.#compactionLimit(window, "turn_start")) : null;
  }

  /**
   * The reply size to ask for: the profile's ceiling, cut to what is left of the window after
   * the prompt. Servers such as vLLM refuse a request whose prompt and reply limit together
   * exceed the window; llama-server would stop at the window's end anyway.
   */
  #outputLimit(ceiling: number): number {
    const window = this.#contextWindow();
    const prompt = this.#nextPromptTokens;
    if (window <= 0 || prompt === null) return ceiling;
    const margin = Math.max(OUTPUT_MARGIN_TOKENS, Math.ceil(window * OUTPUT_MARGIN_SHARE));
    return Math.max(MIN_OUTPUT_TOKENS, Math.min(ceiling, Math.floor(window - prompt - margin)));
  }

  /** Tokens the next request would hold: the last reported size plus what was added since. */
  async #predictContext(): Promise<number> {
    const view = this.#writer.snapshot.view;
    const mark = this.#usageMark;
    const estimator = this.#ctx.estimator;
    if (
      mark !== null &&
      mark.generation === this.#viewGeneration &&
      mark.viewLength <= view.length
    ) {
      return (
        mark.promptTokens + estimator.estimate({ messages: view.slice(mark.viewLength), tools: [] })
      );
    }
    const request = { messages: [this.#prefix.system, ...view], tools: this.#prefix.tools };
    const exact = await this.#connection.client.countTokens(request).catch(() => null);
    return exact ?? estimator.estimate(request);
  }

  async #recentFiles(): Promise<{ path: string; content: string }[]> {
    const limits = this.#ctx.limits;
    const out: { path: string; content: string }[] = [];
    for (const record of fileTracker(this.#bag).list()) {
      if (out.length >= limits.compactionRecentFiles) break;
      const text =
        this.#confined === null
          ? await readFile(record.path, "utf8").catch(() => null)
          : await this.#readConfined(record.path);
      if (text === null || text.includes("\u0000")) continue;
      out.push({ path: record.path, content: text.slice(0, limits.compactionRecentFileChars) });
    }
    return out;
  }

  /**
   * Round 9: `/reload-plugins`. Reads the plugins in force again and gives this session their
   * skills and commands, hooks and bin/ folders now. Their agents, workflows, output styles, MCP
   * servers and language servers reach sessions opened afterwards (documented for MCP and LSP
   * servers in sessions that are not a terminal; dawg's choice for the rest, whose tools and
   * descriptions are fixed when a session opens).
   */
  async reloadPlugins(): Promise<{
    plugins: number;
    skills: number;
    hooks: number;
    errors: number;
  }> {
    const parts = await this.#ctx.plugins.components(this.cwd, this.projectDir);
    const fresh = await SessionSkills.load({
      homeDir: this.#ctx.homeDir,
      cwd: this.cwd,
      projectDir: this.projectDir,
      contextWindow: this.#contextWindow(),
      plugins: parts.skills,
    });
    this.#skills.adopt(fresh);
    this.#hooks.setPluginHooks(parts.hooks);
    await this.#hooks.reload();
    this.#pluginBins = parts.binDirs;
    // Phase 6: the start of a dawg's chat stays; it lists them once the chat is shortened.
    if (this.#dawg === null) {
      this.#prefix = this.#ctx.assembler.prefix({
        tools: this.#tools,
        instructions: this.#instructionsText,
        skills: this.#skills.listing,
        mcp: this.#mcpSegment,
        memory: this.#memoryPrompt,
        ...this.#agentPrefix(),
        ...this.#stylePrefix(),
      });
    }
    const running = parts.plugins.filter(
      (p) => p.enabled && p.read.problems.length === 0 && p.waiting.length === 0,
    );
    return {
      plugins: running.length,
      skills: parts.skills.filter((def) => def.status !== "invalid").length,
      hooks: parts.hooks.reduce((n, file) => n + file.hooks.length, 0),
      errors: parts.plugins.filter(
        (p) => p.enabled && (p.read.problems.length > 0 || p.waiting.length > 0),
      ).length,
    };
  }

  async #reloadInstructions(): Promise<void> {
    const ctx = this.#ctx;
    if (this.#dawg !== null) return this.#renewDawg(this.#dawg);
    this.#instructions = await loadInstructions({
      cwd: this.cwd,
      homeDir: ctx.homeDir,
      projectDir: this.cwd,
      externalImports: ctx.externalImports,
    });
    this.#instructionsText = renderInstructions(this.#instructions.files);
    if (this.#projectText !== null) {
      const { from } = this.#projectText;
      this.#projectText = { now: from(this.#instructionsText), from };
      this.#instructionsText = "";
    }
    // Round 5: a compaction rebuilds the prefix anyway, so a newly chosen output style applies.
    if (this.#styleApplies() && this.#confined === null) {
      this.#style = (
        await loadSessionStyle({
          homeDir: ctx.homeDir,
          cwd: this.cwd,
          projectDir: this.projectDir,
          extraFolders: this.#styleFolders,
        })
      ).style;
    }
    this.#prefix = ctx.assembler.prefix({
      tools: this.#tools,
      instructions: this.#instructionsText,
      skills: this.#skills.listing,
      mcp: this.#mcpSegment,
      // Memory stays as the session opened, so a compaction keeps the cached prefix.
      memory: this.#memoryPrompt,
      ...this.#agentPrefix(),
      ...this.#stylePrefix(),
    });
  }

  /**
   * Decides the session's MCP tools once, before its first request: waits a few seconds for
   * servers still starting, then adds their tools (or ToolSearch and CallMcpTool) to the list and
   * their instructions to the prefix. Nothing was sent with the old prefix yet, so no cache is
   * lost; afterwards the list never changes (../mcp/session-mcp.ts).
   */
  async #settleMcp(): Promise<void> {
    if (this.#mcpSettled) return;
    this.#mcpSettled = true;
    const settled = await this.#withMcp((input) => this.#mcp.decide(input));
    if (settled === null) return;
    this.#tools = settled.tools;
    this.#toolMap = settled.toolMap;
    this.#mcpSegment = settled.segment;
    this.#prefix = settled.prefix;
  }

  /** The tools and the prefix with what `ask` says of the MCP servers; null when it adds nothing. */
  async #withMcp(ask: (input: McpDecisionInput) => Promise<McpDecision>): Promise<{
    tools: readonly AnyTool[];
    toolMap: ReadonlyMap<string, AnyTool>;
    segment: string;
    prefix: PromptPrefix;
  } | null> {
    const ctx = this.#ctx;
    const empty = ctx.estimator.estimate({ messages: [], tools: [] });
    let decision: McpDecision;
    try {
      decision = await ask({
        contextWindow: this.#contextWindow(),
        estimate: (tools) =>
          ctx.estimator.estimate({ messages: [], tools: tools.map(toToolSchema) }) - empty,
        env: { ...process.env, ...this.#settings.env },
      });
    } catch {
      return null; // A failure here leaves the session without MCP tools, not without a turn.
    }
    // A subagent's servers were filtered already; the tools that come with them stay unless
    // its file takes them away (../agents/mcp.ts).
    const access = this.#role?.mcp ?? this.#mainAgent?.mcp ?? null;
    const added = decision.tools.filter(
      (t) =>
        !this.#toolMap.has(t.name) &&
        (access === null || t.name.startsWith("mcp__") || access.keeps(t.name)),
    );
    if (added.length === 0 && decision.segment === "") return null;
    const tools = [...this.#tools, ...added];
    return {
      tools,
      toolMap: new Map([...this.#toolMap, ...added.map((t) => [t.name, t] as const)]),
      segment: decision.segment,
      prefix: ctx.assembler.prefix({
        tools,
        instructions: this.#instructionsText,
        skills: this.#skills.listing,
        mcp: decision.segment,
        memory: this.#memoryPrompt,
        ...this.#agentPrefix(),
        ...this.#stylePrefix(),
      }),
    };
  }

  /**
   * For a session made new, once it is open: has its start read before its first turn, on a server
   * that keeps starts (../model/early.ts). Only a main coding session a person types in: a
   * subagent, a dawg's session and one that works in the background are sent work at once.
   */
  readStartEarly(): void {
    if (this.#role !== null || this.#dawg !== null || this.priority === "background") return;
    this.#beforeFirstTurn = true;
    this.#readEarly();
  }

  /** Reads a new session's start as it is now, in place of a read of what it was before. */
  #readEarly(): void {
    if (!this.#beforeFirstTurn || this.#busy !== null || this.#closed || this.#closing !== null) {
      return;
    }
    const connection = this.#connection;
    const { starts, pool } = connection;
    if (starts === undefined || pool === undefined) return;
    if (!earlyStartEnabled([process.env, this.#settings.env])) return;
    const before = this.#stopEarly();
    const early = new EarlyRead({
      client: timedClient(connection.client, this.#work),
      starts,
      scheduler: this.#ctx.slots(pool),
      gate: this.#ctx.gates.of(connection),
      owner: this.id,
      request: async () => {
        await before;
        return this.#firstRequest();
      },
      onReading: (now) => this.#readsStart(now),
    });
    this.#early = early;
    this.#earlyOver = Promise.all([before, early.ended]).then(() => {
      if (this.#early === early) this.#early = null;
    });
  }

  /** Stops an early read. Resolves when its slot is free. */
  #stopEarly(): Promise<unknown> {
    void this.#early?.stop();
    return this.#earlyOver;
  }

  /**
   * The first turn's request as far as its start goes. The MCP tools are not decided by this: a
   * server that comes before the first turn is still in its list, and the start is another then.
   */
  async #firstRequest(): Promise<ModelRequest> {
    const met = this.#mcpSettled ? null : await this.#withMcp((input) => this.#mcp.foresee(input));
    const { system, tools } = met?.prefix ?? this.#prefix;
    const { options } = this.#requestModel();
    return { ...options, messages: [system], tools, conversation: this.#conversation };
  }

  /**
   * Added (round 9): adds or removes the LSP tool as consent for the project's language servers
   * changes, at once: the next request has the new list. The prefix is built again, as it is
   * once MCP tools are known, so the cached prefix is lost once.
   */
  #offerLsp(offers: boolean): void {
    const tool = this.#lspTool;
    if (tool === null || this.#closed) return;
    if (this.#tools.includes(tool) === offers) return;
    const ctx = this.#ctx;
    // In the engine's order: after the nearest tool before it that the list has.
    const place = (list: readonly AnyTool[]): AnyTool[] => {
      if (!offers) return list.filter((t) => t !== tool);
      const before = ctx.tools.slice(0, ctx.tools.indexOf(tool)).reverse();
      const after = before.map((t) => list.indexOf(t)).find((i) => i >= 0) ?? -1;
      return [...list.slice(0, after + 1), tool, ...list.slice(after + 1)];
    };
    this.#tools = place(this.#tools);
    this.#baseTools = place(this.#baseTools);
    this.#toolMap = offers
      ? new Map([...this.#toolMap, [tool.name, tool] as const])
      : new Map([...this.#toolMap].filter(([name]) => name !== tool.name));
    this.#prefix = ctx.assembler.prefix({
      tools: this.#tools,
      instructions: this.#instructionsText,
      skills: this.#skills.listing,
      mcp: this.#mcpSegment,
      memory: this.#memoryPrompt,
      ...this.#agentPrefix(),
      ...this.#stylePrefix(),
    });
  }

  /** The session's MCP servers: `/mcp`, the composer's resources and prompts. */
  get mcp(): SessionMcp {
    return this.#mcp;
  }

  /** Lends the session's skills what they need: permissions, settings, the window. */
  #bindSkills(): void {
    const ctx = this.#ctx;
    this.#bag.get(SKILLS_STATE_KEY, () => this.#skills);
    this.#skills.bind({
      sessionId: this.id,
      cwd: this.cwd,
      projectDir: this.projectDir,
      homeDir: ctx.homeDir,
      permissions: ctx.permissions,
      permissionState: () => this.#permissionState(),
      env: () => this.#settings.env,
      effort: () => this.#effort,
      limits: ctx.toolLimits,
      tokens: (text) =>
        ctx.estimator.estimate({
          messages: [{ role: "user", kind: "note", content: [{ type: "text", text }] }],
          tools: [],
        }),
      contextWindow: () => this.#contextWindow(),
      // Project code in skills runs only with the person's approval (principle 3).
      allows: (source) => this.#allowsCode(source),
      // Phase 6, milestone 20: a dawg's folder is no project to the person.
      dawg: () => this.#dawg?.record ?? null,
      // Added (Phase 4, round 4): PreSkillShellCommand hooks, `if` rules matched as for Bash.
      shellHooks: (load, signal) =>
        this.#hooks.preSkillShellCommand({
          ...load,
          turnId: this.activeTurnId,
          signal,
          ifMatches: (command, rule) => this.#ifMatches("Bash", { command })(rule),
        }),
      // Round 9 review: a skill's `!` commands go to auto mode's check and run in the sandbox
      // as Bash calls do.
      autoMode: () => this.#autoModeJudge(),
      sandbox: () => getSessionSandbox(this.#bag),
      workingDirectories: () => [this.cwd, ...this.#dirs],
      // Phase 6, milestone 3 (review): what a dawg's skill refers to is read in its sandbox.
      ...(this.#confined === null ? {} : { readFile: (file: string) => this.#readConfined(file) }),
    });
  }

  /**
   * Phase 6, milestone 3 (review): a file of a dawg's chat that the engine shows the model (a
   * mention, a file kept after shortening, one a skill refers to), read in its sandbox as its
   * commands would; null when it cannot be.
   */
  async #readConfined(file: string): Promise<string | null> {
    const sandbox = getSessionSandbox(this.#bag);
    if (sandbox === null) return null;
    return readInside(sandbox, file).then(
      (bytes) => bytes.toString("utf8"),
      () => null,
    );
  }

  /** The session's skills and custom commands, for its slash commands. */
  get skills(): SessionSkills {
    return this.#skills;
  }

  // -------------------------------------------------------------------------------------------
  // Closing
  // -------------------------------------------------------------------------------------------

  /**
   * Stops the running turn, stops background commands, flushes and releases the session file.
   * Safe to call more than once.
   */
  close(reason: "clear" | "other" = "other"): Promise<void> {
    if (this.#closing !== null) return this.#closing;
    // Round 6: nothing scheduled fires once the session is closing (../schedule).
    this.#schedules?.close();
    // Phase 6, milestone 10: a draft in a window it closed under holds nothing back.
    this.#ctx.gates.drafts.set(this.id, false);
    this.#closing = (async () => {
      // Phase 6, milestone 6: its handoffs stop with it, and their runs.
      this.#handoffs?.close();
      // Its subagents stop first; their requests waiting on the person go with them.
      await this.#agents?.close().catch(() => {});
      const waitingOn = this.#firstPending()?.ask.kind ?? null;
      if (this.#restoredTurn?.running === false) {
        // Still waiting since it was brought back: it waits on for the next open, as it is.
      } else if (
        this.#busy?.kind === "turn" &&
        waitingOn !== null &&
        // An MCP server's request lives on its connection, which goes with the process.
        ![...this.#pending.values()].some((p) => p.ask.kind === "elicitation")
      ) {
        // Waiting on the person: the turn is let go without being ended, so the next open
        // brings the request back (see waiting-turn.ts) instead of closing it as interrupted.
        this.#suspendedOn = waitingOn;
        this.#frozen = true;
        this.#busy.controller.abort();
        await this.waitForIdle();
        this.#frozen = false;
      } else if (this.#busy !== null) {
        this.#busy.controller.abort();
        await this.waitForIdle();
      }
      await this.#stopEarly();
      // SessionEnd hooks, within their documented budget; then background hooks are stopped.
      this.#clearIdleTimer();
      if (this.#hooks.has("SessionEnd")) await this.#hooks.sessionEnd(reason).catch(() => {});
      this.#hooks.close();
      this.#statusLine?.close();
      this.#pullRequest?.close();
      await this.#mcp.close();
      // Round 6: the project's language servers stop once none of its sessions is open.
      await this.#lsp?.release();
      this.#closed = true;
      this.#unwatch?.();
      if (this.#titleJob !== null) {
        this.#titleJob.controller.abort();
        await this.#titleJob.done;
      }
      await getBackgroundTasks(this.#bag)
        .stopAll()
        .catch(() => {});
      await this.#saveSidecar();
      // Phase 6: what a chat keeps beside its transcript is on disk before the transcript is let
      // go. Going into plan mode by itself does not wait for that write, so a chat closed just
      // then opened again in its dawg's mode, with its plan still waiting to be answered.
      await this.#dawg?.kept();
      this.#log.close();
      await this.#writer.close();
      this.#ctx.onClosed(this);
    })();
    return this.#closing;
  }

  /**
   * Closes the session because it is being deleted. A running turn or compaction is interrupted
   * and its events finish first; then `session.deleted` goes out as the last event (never
   * stored), and the session closes. The caller removes the files.
   */
  async closeDeleted(): Promise<void> {
    if (this.#closing !== null) return this.#closing;
    // A loop: another window may start a turn while the interrupted one winds down.
    while (this.#busy !== null && this.#closing === null) {
      this.#busy.controller.abort();
      await this.#busy.done;
    }
    if (this.#closing !== null) return this.#closing;
    this.#emit("session.deleted", {});
    return this.close();
  }

  #assertOpen(): void {
    if (this.#closed || this.#closing !== null) {
      throw new RuntimeError("InvalidState", `Session ${this.id} is closed.`);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Internals: state
  // -------------------------------------------------------------------------------------------

  #modeAllowed(mode: PermissionMode): boolean {
    // Phase 6: a dawg reads text from outside with nobody watching.
    if (mode === "bypassPermissions" && this.#dawg !== null) return false;
    // Round 7: auto mode needs the sandbox on and working, and settings may turn it off.
    if (mode === "auto") return this.#autoModeRefusal() === null;
    return mode !== "bypassPermissions" || !this.#settings.permissions.bypassDisabled;
  }

  /** Why the session cannot enter auto mode now, for the person; null when it can. */
  #autoModeRefusal(): string | null {
    return autoModeRefusal(this.#settings, () => this.#ctx.sandbox.availability());
  }

  /** Null while the sandbox is on and can run; otherwise why not. */
  #autoModeSandboxProblem(): string | null {
    return autoModeSandboxProblem(this.#settings, () => this.#ctx.sandbox.availability());
  }

  /**
   * Auto mode's judge for this session's calls (../permissions/auto). Its requests go to the
   * side client (the helper when there is one), never the conversation's slots, and count as
   * side usage. Without a working sandbox it asks the person and sends nothing.
   */
  #autoModeJudge(): AutoModeJudge {
    return autoModeJudge({
      target: () => {
        const target = this.#utility;
        const endpoint = target.client.endpoint;
        const weakest = endpoint.template?.reasoningEffortLevels?.[0];
        const kwargs = this.#ctx.profileFor(endpoint).chatTemplateKwargs;
        return {
          client: target.client,
          ...(target.slot === undefined ? {} : { slot: target.slot }),
          ...(weakest === undefined ? {} : { reasoningEffort: weakest }),
          ...(kwargs === null ? {} : { chatTemplateKwargs: kwargs }),
        };
      },
      lists: () => resolveAutoModeLists(this.#settings.autoMode),
      sandboxProblem: () => {
        const problem = this.#autoModeSandboxProblem();
        return problem === null ? null : `${problem} Auto mode's safety check runs only inside it.`;
      },
      // Phase 6, milestone 6: a run's are the person's in the chat that started its chain.
      // Milestone 7: a member session's are the person's in its group chat.
      personEvents: () =>
        this.#role?.personEvents?.() ??
        this.#run?.chain.target.personEvents() ??
        this.#member?.personEvents() ??
        this.#log.all(),
      ownEvents: () => this.#log.all(),
      cwd: () => this.cwd,
      ...(this.#role === null ? {} : { agent: this.#role.label.agentType }),
      // Round 9: the memory files the session loaded, which can only make the check ask.
      memory: () => memoryFilesForCheck(this.#instructions.files),
      onUsage: (usage) => this.#usage.recordSide(usage),
      ...(this.#modelLimit === null ? {} : { limit: this.#modelLimit }),
    });
  }

  /**
   * Phase 6, milestone 3: a dawg's settings, read again: the person's own, with what its home may
   * only tighten. What was set aside is said once.
   */
  async #confinedSettings(): Promise<Settings> {
    const read = await (this.#confined as ConfinedSession).settings(
      this.cwd,
      this.#ctx.settingsFlags,
    );
    if (read.notice !== null) this.notice(read.notice);
    return read.settings;
  }

  /**
   * Phase 6, milestone 3: this engine changed the dawg's record (a grant given or taken back): its
   * MCP servers are looked at again at once.
   */
  confinementChanged(narrowed = false): void {
    if (this.#confined === null || this.#closed) return;
    void this.#mcp.refresh();
    // Review (milestone 3): a command of the running turn still has what was taken back; the turn
    // stops with it. (Its background commands were stopped when the grant went.)
    if (narrowed && this.interrupt()) {
      this.notice(GRANTS.stoppedForGrant);
    }
  }

  /**
   * Review (milestone 3): a grant was taken back. What this session's commands still run with,
   * started when it was there, stops: its background commands and monitors, and their hosts.
   */
  #confinementNarrowed(): void {
    if (this.#closed) return;
    getSessionSandbox(this.#bag)?.dropHosts();
    void getBackgroundTasks(this.#bag)
      .stopAll("requested")
      .catch(() => {});
  }

  /** Picks up changed settings files; see settings-reload.ts for what applies live. */
  async #reloadSettings(signal?: AbortSignal): Promise<void> {
    // ConfigChange hooks (../hooks) are asked first, and may keep the settings in force.
    const check = await this.#settingsReloader.check(this.#settings, (files) =>
      this.#configChangeHooks(files, signal),
    );
    if (check.kind === "unchanged" || check.kind === "blocked") return;
    if (check.kind === "unreadable") {
      this.#emit("error", {
        turnId: null,
        error: errorInfo(
          "other",
          "A settings file could not be read, so this session keeps the permission rules it had until it is fixed.",
          check.problems.map((p) => `${p.path}: ${p.message}`).join("\n"),
          false,
        ),
      });
      return;
    }
    // Phase 6, milestone 3: a dawg's are the person's, with only what its home may tighten.
    const fresh = this.#confined === null ? check.settings : await this.#confinedSettings();
    this.#settings = fresh;
    // Hooks come from the same files, so they change with them (from this turn on).
    await this.#hooks.reload();
    // Round 5: so does the status line; a new command runs at once.
    void this.#statusLine?.refresh();
    const listed = new Set(fresh.permissions.allow.map((r) => r.rule));
    this.#rules = this.#ruleOverlay.rebuild({
      allow: [...this.#unsavedAllow.filter((r) => !listed.has(r.rule)), ...fresh.permissions.allow],
      ask: [...fresh.permissions.ask],
      deny: [...fresh.permissions.deny],
    });
    // Round 7: auto mode turned off by settings ends it; a sandbox that stopped leaves it on,
    // asking the person about everything its check would have judged, and says so once.
    if (this.#mode === "auto" && fresh.autoMode?.disabled === true) {
      this.#applyMode("default");
      this.#emit("error", {
        turnId: null,
        error: errorInfo(
          "other",
          "Auto mode was turned off by permissions.disableAutoMode, so this session now asks first.",
          null,
          false,
        ),
      });
    } else if (this.#mode === "auto") {
      const problem = this.#autoModeSandboxProblem();
      if (problem !== null && !this.#autoModeFallbackSaid) {
        this.#emit("error", {
          turnId: null,
          error: errorInfo(
            "other",
            `${problem} Auto mode needs it, so until it is back on, auto mode asks you about everything its safety check would have judged.`,
            null,
            false,
          ),
        });
      }
      this.#autoModeFallbackSaid = problem !== null;
    } else if (!this.#modeAllowed(this.#mode)) {
      this.#applyMode("default");
      this.#emit("error", {
        turnId: null,
        error: errorInfo(
          "other",
          "bypassPermissions mode was turned off by permissions.disableBypassPermissionsMode, so this session now asks first.",
          null,
          false,
        ),
      });
    }
  }

  /**
   * The mode approving a plan leads to: the one the answer names (`#chosenMode`), else the mode
   * before plan mode. "default" stands in for plan mode itself and for a mode settings turn off.
   * With no answer yet, this is the plan request's `modeBeforePlan`.
   */
  #modeAfterPlan(chosen?: PermissionMode): PermissionMode {
    if (chosen !== undefined) return chosen;
    const before = this.#chosenMode(this.#modeBeforePlan) ?? "default";
    // Phase 6, milestone 19 (review): in a dawg's chat the mode from before the plan is only a
    // memory: the person may have tightened the dawg since, so its mode now bounds it.
    const now = this.#dawg?.record.mode ?? "plan";
    return now === "plan" ? before : stricterMode(this.#chosenMode(now) ?? "default", before);
  }

  /**
   * The mode a yes to a plan names, where the session can go on in it. One it cannot have (or plan
   * mode itself) chooses nothing: milestone 19 (second look), it neither loosens the mode to go on
   * in nor is kept for a dawg.
   */
  #chosenMode(named: PermissionMode | undefined): PermissionMode | undefined {
    return named !== undefined && named !== "plan" && this.#modeAllowed(named) ? named : undefined;
  }

  #applyMode(next: PermissionMode): void {
    if (next === this.#mode) return;
    if (next === "plan") this.#modeBeforePlan = this.#mode;
    this.#mode = next;
    // Round 5 (review): a mode chosen later is the session's own, kept as it is at each opening.
    const ownNow = this.#modeFromAgent ? { modeFromAgent: false } : {};
    this.#modeFromAgent = false;
    void this.#writer.setState({ mode: next, ...ownNow }).catch(() => {});
    this.#emitUpdated(["mode"]);
    void this.#saveSidecar();
  }

  #setTasks(tasks: TaskItem[]): void {
    this.#tasks = tasks.map((t) => ({ ...t }));
    void this.#writer.setState({ tasks: this.tasks }).catch(() => {});
    this.#emit("tasks.updated", { tasks: this.tasks });
  }

  #effortLevels(): string[] {
    return [...(this.#connection.client.endpoint.template?.reasoningEffortLevels ?? [])];
  }

  #contextWindow(): number {
    return Math.max(0, Math.round(this.#connection.client.endpoint.contextWindow));
  }

  /**
   * Points the session's requests at a connection. With a pool, every conversation request
   * (turns and compaction) first takes a slot from the pool's scheduler, and the session shows
   * as queued while it waits; titles do the same on the utility pool, without showing.
   *
   * Phase 6, milestone 10: both follow the gate of the server they go to (../model/gate.ts). A
   * foreground session's requests only tell it they are there; a background one's wait for it and
   * are stopped by it. Side requests are then sent again here, so whoever asked never knows.
   *
   * A new session's first request goes on where the early read of its start is, on its slot.
   */
  #useConnection(connection: ModelConnection): void {
    const pool = connection.pool;
    // Round 9 (review): every request's time is measured where it is sent (./work.ts).
    const timedMain = timedClient(connection.client, this.#work);
    // What a request starts with is read, or put back from disk, on the slot it was given.
    const { starts } = connection;
    const sent =
      starts === undefined
        ? timedMain
        : savedStartClient(timedMain, starts, { onReading: (now) => this.#readsStart(now) });
    const gates = this.#ctx.gates;
    const onQueue = (position: number | null) => this.#queued(position);
    const waits = this.#role?.waits;
    const client =
      pool === undefined
        ? gatedClient(sent, { gate: () => gates.of(connection), onQueue })
        : scheduledClient(sent, this.#ctx.slots(pool), {
            owner: this.id,
            onQueue,
            // A fork's first request goes to its parent's slot, where its start is cached.
            ...(this.#role?.preferSlotOf ? { prefer: this.#role.preferSlotOf } : {}),
            gate: gates.of(connection),
            held: (request) => this.#early?.join(request),
          });
    // Phase 6, milestone 14 (review): a turn may be background work in a foreground session.
    const ours = withTurnPriority(
      withPriority(client, this.priority, waits),
      () => this.#turnPriority,
    );
    this.#client = starts === undefined ? ours : withConversation(ours, () => this.#conversation);
    const utility = connection.utility ?? { client: connection.client };
    const onSlot = (to: ModelClient) =>
      utility.pool === undefined
        ? to
        : scheduledClient(to, this.#ctx.slots(utility.pool), { owner: this.id });
    const timed = (to: ModelClient) => timedClient(to, this.#work);
    const gate = (endpoint: Endpoint) => gates.ofSide(connection, endpoint);
    const side =
      this.priority === "foreground"
        ? gatedClient(onSlot(timed(utility.client)), { gate })
        : withPriority(
            // Timed from when it is sent: its wait for the gate may be hours.
            wholeReplyClient(gatedClient(onSlot(utility.client), { gate, sending: timed })),
            this.priority,
            waits,
          );
    this.#utility = {
      client: side,
      // With a pool, the scheduler picks the slot for each request.
      ...(utility.pool !== undefined || utility.slot === undefined ? {} : { slot: utility.slot }),
    };
  }

  /**
   * The conversation the session is in as it opens: the one it was in before, else its parent's
   * for a fork made from the view that has now, else one of its own.
   */
  #findConversation(): string {
    const { conversations } = this.#ctx;
    const known = conversations.get(this.id);
    if (known !== undefined) return known.key;
    const { meta, compactions } = this.#writer.snapshot;
    const parent = conversations.get(meta.forkedFrom?.sessionId ?? "");
    // A subagent's copy is of the view as it is; another fork's may be of what was before.
    const shared = this.#role?.fork != null || parent?.compactions === compactions;
    return parent !== undefined && shared ? parent.key : `${this.id}#${compactions}`;
  }

  #setConversation(key: string): void {
    const { compactions } = this.#writer.snapshot;
    this.#conversation = key;
    this.#ctx.conversations.set(this.id, { key, compactions });
  }

  #queued(position: number | null): void {
    this.#queuePosition = position;
    // An interrupted wait: the turn ends next, and its status says so.
    if (position === null && this.#busy?.controller.signal.aborted === true) return;
    this.#refreshStatus();
  }

  #readsStart(reading: boolean): void {
    this.#readingStart = reading;
    // As above: an interrupted read says nothing more.
    if (!reading && this.#busy?.controller.signal.aborted === true) return;
    this.#refreshStatus();
  }

  /** Estimated tokens of a text inside a message. */
  #textTokens(text: string): number {
    const cost = (words: string) =>
      this.#ctx.estimator.estimate({
        messages: [{ role: "user", kind: "note", content: [{ type: "text", text: words }] }],
        tools: [],
      });
    return text === "" ? 0 : Math.max(0, Math.round(cost(text) - cost("")));
  }

  /** Those of the project's text as it is now, when it is in the session's notes; else 0. */
  #projectTextTokens(): number {
    return this.#textTokens(this.#projectText?.now ?? "");
  }

  /**
   * Estimated tokens of each part of a request holding `view`. Instruction files are rendered
   * into the system message; they are counted apart from the rest of it, and so are those in a
   * note of the view (../prompt/project-text.ts), apart from the conversation.
   */
  #contextEstimate(view: readonly Message[]): ContextBreakdown {
    const estimator = this.#ctx.estimator;
    const empty = estimator.estimate({ messages: [], tools: [] });
    const cost = (messages: readonly Message[]) =>
      Math.max(0, Math.round(estimator.estimate({ messages, tools: [] }) - empty));
    let prefix = this.#prefixTokens;
    if (prefix === null || prefix.prefix !== this.#prefix) {
      const system = cost([this.#prefix.system]);
      // The memory segment counts with the instruction files: both are the project's notes.
      const text = [this.#instructionsText, this.#memoryPrompt]
        .filter((t) => t.trim() !== "")
        .join("\n\n");
      const instructions =
        text === ""
          ? 0
          : Math.min(
              system,
              Math.max(
                0,
                cost([{ role: "system", content: text }]) - cost([{ role: "system", content: "" }]),
              ),
            );
      const tools = Math.max(
        0,
        Math.round(estimator.estimate({ messages: [], tools: this.#prefix.tools }) - empty),
      );
      prefix = {
        prefix: this.#prefix,
        parts: { systemPrompt: system - instructions, instructions, tools },
      };
      this.#prefixTokens = prefix;
    }
    let messages = 0;
    let { instructions } = prefix.parts;
    for (const message of view) {
      let tokens = this.#messageTokens.get(message);
      if (tokens === undefined) {
        const whole = cost([message]);
        const projectText = Math.min(whole, this.#textTokens(projectTextIn(message) ?? ""));
        tokens = { whole, projectText };
        this.#messageTokens.set(message, tokens);
      }
      messages += tokens.whole - tokens.projectText;
      instructions += tokens.projectText;
    }
    return { ...prefix.parts, instructions, messages };
  }

  /**
   * Round 8: at a turn's start, reads the saved and plugin workflows again when they changed
   * (../workflows/refresh.ts), and gives the notes about workflows that go with the prompt. A
   * turn the engine started to wake the session gets none.
   */
  async #workflowNotes(
    prompt: PromptInput,
    options: { wake?: boolean; typed?: boolean },
  ): Promise<{ notes: string[]; told: () => void }> {
    const none = { notes: [], told: () => {} };
    const workflows = this.#agents?.workflows;
    if (workflows === undefined || this.#role !== null) return none;
    try {
      await workflows.refresh(this.#workflowPlugins());
      if (options.wake === true) return none;
      // Review (round 8): the keyword counts only in the person's own words, never in a failing
      // check's log or content attached to the prompt.
      return workflows.turnNotes({
        text: personWords(prompt),
        typed: options.typed === true,
        offered: this.#toolMap.has(WORKFLOW_TOOL_NAME),
      });
    } catch {
      return none;
    }
  }

  /** Round 8: where the session's plugin workflows come from, to read them again on a change. */
  #workflowPlugins(): PluginWorkflowSource {
    const ctx = this.#ctx;
    const store = pluginStoreDir(ctx.storeRoot);
    const claude = claudePluginsDir(ctx.homeDir);
    return {
      signature: () =>
        filesSignature([
          path.join(store, INSTALLED_FILE),
          path.join(store, MARKETPLACES_FILE),
          path.join(store, CONSENT_FILE),
          path.join(claude, INSTALLED_FILE),
          // `enabledPlugins` lives in the settings files.
          ...this.#settings.files.map((file) => file.path),
        ]),
      load: async () => {
        const parts = await ctx.plugins.components(this.cwd, this.projectDir).catch(() => null);
        if (parts === null) return null;
        return {
          workflows: parts.workflows,
          folders: [store, claude, ...parts.plugins.map((plugin) => plugin.read.root)],
        };
      },
    };
  }

  #emitUpdated(changed: string[]): void {
    this.#emit("session.updated", {
      title: this.#title,
      mode: this.#mode,
      model: this.#model ?? this.#connection.client.endpoint.model,
      modelInfo: this.modelInfo(),
      effort: this.#effort,
      archived: this.#archived,
      additionalDirectories: [...this.#dirs],
      changed,
    });
  }

  #emitUsage(): void {
    const usage = this.#usage.snapshot();
    if (usage !== null) this.#emit("usage.updated", { usage });
  }

  #refreshStatus(): void {
    let status: SessionStatus;
    let waitingOn: PendingRequest["kind"] | null = null;
    let message: string | null = null;
    let queuePosition: number | null = null;
    let readingStart = false;
    const first = this.#pending.values().next().value as PendingEntry | undefined;
    if (first !== undefined) {
      status = "waiting";
      waitingOn = first.ask.kind;
      message =
        waitingOn === "permission"
          ? "Waiting for permission"
          : waitingOn === "question"
            ? "Waiting for an answer"
            : waitingOn === "elicitation"
              ? "Waiting for your input"
              : "Waiting for plan approval";
    } else if (this.#busy !== null) {
      status = "working";
      queuePosition = this.#queuePosition;
      readingStart = this.#readingStart;
      message =
        queuePosition !== null
          ? "Waiting for the model"
          : readingStart
            ? "Reading its instructions for the first time. Later chats start sooner."
            : this.#busy.kind === "compaction"
              ? "Compacting the conversation"
              : "Working";
    } else {
      status = this.#lastTurnFailed ? "error" : "idle";
      // Read before the first turn: the person can write meanwhile, and nothing waits for it.
      readingStart = this.#readingStart && !this.#lastTurnFailed;
      message = this.#lastTurnFailed
        ? (this.#lastOutcome?.error?.message ?? null)
        : readingStart
          ? "Reading its instructions, so the first reply comes sooner."
          : null;
    }
    const key = `${status}/${waitingOn ?? ""}/${queuePosition ?? ""}`;
    const last = `${this.#status}/${this.#waitingOn ?? ""}/${this.#statusQueuePosition ?? ""}`;
    if (key === last && readingStart === this.#statusReadingStart) return;
    this.#status = status;
    this.#waitingOn = waitingOn;
    this.#statusQueuePosition = queuePosition;
    this.#statusReadingStart = readingStart;
    this.#statusMessage = message;
    this.#emit("session.status", { status, waitingOn, message, queuePosition });
  }

  #saveSidecar(): Promise<void> {
    return writeSidecar(this.#sessionDir, {
      v: 1,
      lastSeq: this.#log.lastSeq,
      projectDir: this.projectDir,
      mode: this.#mode,
      model: this.#model,
      effort: this.#effort,
      lastTurnFailed: this.#lastTurnFailed,
      forkPoint: this.#forkPoint,
      waitingOn: this.#suspendedOn ?? waitingKind(this.#firstPending()?.ask.kind),
      ...(this.#mainAgent === null ? {} : { agent: this.#mainAgent.name }),
    });
  }

  /** The oldest request waiting on the person, if any. */
  #firstPending(): PendingEntry | undefined {
    // A subagent's request is not the session's own turn waiting (it ends with the agent).
    for (const entry of this.#pending.values()) {
      if (entry.ask.kind === "permission" && entry.ask.request.agent !== undefined) continue;
      if (entry.ask.kind === "elicitation" && entry.ask.agent !== undefined) continue;
      return entry;
    }
    return undefined;
  }

  /**
   * One-off requests to the utility model for tools (WebFetch's question about a page): its own
   * messages and no tools, on the side slot titles use, so the conversation's history and cache
   * are untouched. Usage is counted as side usage, like titles'.
   */
  #utilityModel(): UtilityModel {
    const target = this.#utility;
    const endpoint = target.client.endpoint;
    const weakest = endpoint.template?.reasoningEffortLevels?.[0];
    const kwargs = this.#ctx.profileFor(endpoint).chatTemplateKwargs;
    return {
      contextWindow: Math.max(0, Math.round(endpoint.contextWindow)),
      complete: async (request) => {
        let text = "";
        for await (const event of target.client.stream({
          messages: [
            { role: "system", content: request.system },
            { role: "user", kind: "prompt", content: [{ type: "text", text: request.prompt }] },
          ],
          tools: [],
          maxOutputTokens: request.maxOutputTokens,
          sampling: { temperature: 0.2 },
          ...(target.slot === undefined ? {} : { slot: target.slot }),
          ...(weakest === undefined ? {} : { reasoningEffort: weakest }),
          ...(kwargs === null ? {} : { extraBody: { chat_template_kwargs: kwargs } }),
          signal: request.signal,
          ...(request.waits === undefined ? {} : { waits: request.waits }),
        })) {
          if (event.type === "finished") {
            text = event.reply.content;
            this.#usage.recordSide(event.reply.usage);
          }
        }
        return text;
      },
    };
  }

  #maybeGenerateTitle(): void {
    if (!this.#ctx.generateTitles || this.#titleStarted || this.#closed || this.#closing !== null) {
      return;
    }
    // A subagent is named by its task's description.
    if (this.#role !== null) return;
    const text = this.#firstPrompt;
    if (text === null) return;
    this.#titleStarted = true;
    const controller = new AbortController();
    const target = this.#utility;
    const weakest = target.client.endpoint.template?.reasoningEffortLevels?.[0];
    const kwargs = this.#ctx.profileFor(target.client.endpoint).chatTemplateKwargs;
    const done = (async () => {
      try {
        const { title, usage } = await generateTitle({
          client: target.client,
          ...(target.slot === undefined ? {} : { slot: target.slot }),
          ...(weakest === undefined ? {} : { effort: weakest }),
          ...(kwargs === null ? {} : { extraBody: { chat_template_kwargs: kwargs } }),
          promptText: text,
          signal: controller.signal,
        });
        if (usage !== null) this.#usage.recordSide(usage);
        if (title === null || this.#title !== null || controller.signal.aborted) return;
        if (this.#writer.closed) return;
        await this.#writer.setState({ title });
        this.#title = title;
        this.#emitUpdated(["title"]);
        await this.#saveSidecar();
      } catch {
        // A title is a convenience; a failed request leaves the session untitled.
      }
    })();
    this.#titleJob = { controller, done };
  }

  /** The person's message: their text and images, plus the files they mentioned. */
  async #promptContent(prompt: Prompt, persons: boolean): Promise<ContentPart[]> {
    const content: ContentPart[] = prompt.content.map((p) => ({ ...p }));
    // Phase 6, milestone 6 (review): what someone else wrote reads nothing by naming it, not even
    // from a server the session may use: no rule, hook or check would see that read.
    if (!persons) return content;
    for (const mention of prompt.mentions) {
      content.push({ type: "text", text: await this.#mentionText(mention) });
    }
    // MCP resources mentioned as `@server:scheme://…` are read from their servers. Phase 6,
    // milestone 13 (second look): only in the person's own words, never in a part they attached
    // (a review comment's quoted lines, a report quoted to go on from), which is someone else's.
    const typed = personWords(prompt);
    const signal = AbortSignal.timeout(this.#mcp.mentionTimeoutMs);
    for (const text of await this.#mcp.mentionTexts(
      typed,
      signal,
      this.#ctx.limits.mentionMaxChars,
    )) {
      content.push({ type: "text", text });
    }
    return content;
  }

  async #mentionText(mention: Prompt["mentions"][number]): Promise<string> {
    const absolute = path.resolve(this.cwd, mention.path);
    // Round 7: Read deny rules cover what the person mentions too (an `@` in the app, a file an
    // editor shares over ACP), as documented for @-mentions. Only deny: a mention is the
    // person's own act, so a rule that would ask does not stop it.
    const denied = readDeniedBy(absolute, this.#permissionState());
    if (denied !== null) {
      return `The person mentioned ${absolute}; it was not read, because the deny rule ${denied.rule} covers it.`;
    }
    // Phase 6, milestone 3: nor what is outside a dawg's folders.
    const outside = this.#confined?.mention(absolute, this.#permissionState(), this.#who) ?? null;
    if (outside !== null) return outside;
    const info = await stat(absolute).catch(() => null);
    if (info === null) return `The person mentioned ${absolute}, which does not exist.`;
    if (info.isDirectory()) return `The person mentioned the directory ${absolute}.`;
    const text =
      this.#confined === null
        ? await readFile(absolute, "utf8").catch(() => null)
        : await this.#readConfined(absolute);
    if (text === null || text.includes("\u0000")) {
      return `The person mentioned the file ${absolute}; it is not a text file.`;
    }
    const lines = text.split("\n");
    const start = Math.max(1, mention.startLine ?? 1);
    const end = Math.min(lines.length, mention.endLine ?? lines.length);
    let body = lines.slice(start - 1, end).join("\n");
    const max = this.#ctx.limits.mentionMaxChars;
    const cut = body.length > max;
    if (cut) body = body.slice(0, max);
    const range =
      mention.startLine === undefined && mention.endLine === undefined
        ? ""
        : ` (lines ${start}-${end})`;
    const note = cut ? `\n[cut at ${max} characters; read the rest with Read]` : "";
    return `Contents of ${absolute}${range}, mentioned by the person:\n\`\`\`\n${body}\n\`\`\`${note}`;
  }

  async #savePlan(requestId: string, plan: string): Promise<string | null> {
    try {
      // Phase 6: everything of a dawg's chat is in the dawg's folder, and goes with it.
      const dir = path.join(this.#dawg === null ? this.#ctx.storeRoot : this.#sessionDir, "plans");
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `${this.id}-${requestId.replace(/[^A-Za-z0-9_-]/g, "_")}.md`);
      await writeFile(file, plan.endsWith("\n") ? plan : `${plan}\n`, "utf8");
      return file;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Internals: notes
  // -------------------------------------------------------------------------------------------

  async #appendNote(note: SystemNote, origin?: TurnOrigin): Promise<void> {
    if (this.#frozen) return;
    const message = this.#ctx.assembler.note(note);
    await this.#writer.appendMessage(origin === undefined ? message : { ...message, origin });
    if (note.type === "mode_changed" || note.type === "plan_approved") this.#knownMode = note.mode;
    if (note.type === "date_changed") this.#knownDate = note.date;
    if (note.type === "project_text") this.#knownProjectText = note.text;
  }

  /**
   * Gives the model the project's text as it is now, when the session has it in its notes and the
   * copy the model goes by is another: the files changed since, or the session was made with the
   * text in its system message. Only at a safe point (`#flushNotes`).
   */
  async #tellProjectText(): Promise<void> {
    const text = this.#projectText?.now;
    if (text === undefined || text === this.#knownProjectText) return;
    await this.#appendNote({ type: "project_text", text });
  }

  /**
   * A compaction's view with the project's text as it is now, for a session that has it in its
   * notes. A view "rebuilt" from its first message has it there, in place of every copy; one whose
   * start is "kept" word for word gets a note at its end when its newest copy is another.
   */
  #withProjectText(view: readonly Message[], start: "rebuilt" | "kept"): readonly Message[] {
    const text = this.#projectText?.now;
    if (text === undefined) return view;
    const renewed = start === "rebuilt" ? withProjectText(view, text) : null;
    if (renewed !== null) return renewed;
    if (text === knownProjectText(view)) return view;
    return [...view, this.#ctx.assembler.note({ type: "project_text", text })];
  }

  /**
   * Appends the notes that wait for a safe point: between turns, or after a batch's results are
   * all in history. Never between a call and its result.
   */
  async #flushNotes(): Promise<void> {
    await this.#tellProjectText();
    const today = localDate(this.#ctx.clock());
    if (today !== this.#knownDate) await this.#appendNote({ type: "date_changed", date: today });
    const approved = this.#planApprovedInto;
    this.#planApprovedInto = null;
    if (approved !== null && approved === this.#mode && this.#knownMode !== this.#mode) {
      await this.#appendNote({ type: "plan_approved", mode: this.#mode });
    }
    if (this.#mode !== this.#knownMode) {
      await this.#appendNote({ type: "mode_changed", mode: this.#mode });
    }
    while (this.#queuedNotes.length > 0) {
      await this.#appendNote(this.#queuedNotes.shift() as SystemNote);
    }
    // Phase 6, milestone 14 (review): what came from outside in them marks the turn they enter: the
    // one at work past its start, else the next.
    if (this.#outsideQueued) {
      this.#outsideQueued = false;
      if (this.#busy?.kind === "turn" && this.#busy.turnId !== null) this.#confined?.heard();
      else this.#outsideAtStart = true;
    }
    // Round 6: a monitor's lines and its end, as they arrived (../tools/monitor): dawg's note
    // first, then the lines quoted in a message of their own, never as a note's body (review).
    for (const delivery of getMonitorHub(this.#bag).takeAll()) {
      if (this.#frozen) break;
      const origin: TurnOrigin = {
        kind: "monitor",
        taskId: delivery.taskId,
        description: delivery.description,
        lines: delivery.lines,
      };
      await this.#appendNote({ type: "text", text: monitorCaution(delivery) }, origin);
      // Phase 6, milestone 3 (review): what a dawg's command printed may come from outside.
      this.#confined?.commandOutput();
      await this.#writer.appendMessage({
        role: "user",
        kind: "note",
        origin,
        content: [{ type: "text", text: monitorOutputText(delivery) }],
      });
    }
    for (const task of getBackgroundTasks(this.#bag).takeFinished()) {
      // A monitor's end was told above, with its last lines.
      if (task.monitor !== undefined) continue;
      await this.#appendNote({
        type: "background_task_finished",
        taskId: task.id,
        command: task.command,
        exitCode: task.exitCode,
        outputPath: task.outputPath,
      });
    }
  }

  /**
   * Added (Phase 4, round 4): InstructionsLoaded hooks for instruction files that went into the
   * model's context, one after another in the background (observability only).
   */
  #instructionsLoaded(
    files: readonly InstructionFile[],
    reason: "session_start" | "compact" | "lazy",
    turnId: string | null,
    trigger?: string,
  ): void {
    if (files.length === 0 || !this.#hooks.has("InstructionsLoaded")) return;
    const loads = instructionLoads(files, reason, {
      turnId,
      ...(trigger === undefined ? {} : { trigger }),
    });
    void (async () => {
      for (const load of loads) await this.#hooks.instructionsLoaded(load);
    })().catch(() => {});
  }

  /** Instruction files made relevant by the files a batch read or changed, as notes. */
  async #afterToolBatch(executed: readonly ExecutedCall[]): Promise<void> {
    // Round 9: whether a file tool changed files this turn, for `autoVerify` (../preview).
    this.#autoVerify?.noteBatch(this.activeTurnId, executed);
    // Phase 6: what a dawg reads and writes of its own memory is no news to it, and what it
    // changed there is kept, to show and undo (milestone 5).
    await this.#dawg?.touched(executed, this.activeTurnId);
    for (const e of executed) {
      for (const file of [...e.touched.read, ...e.touched.written]) {
        const batch = await this.#instructions.forFile(file);
        for (const found of batch.files) {
          await this.#appendNote({
            type: "instructions_added",
            path: found.path,
            content: found.content,
          });
        }
        this.#instructionsLoaded(batch.files, "lazy", this.activeTurnId, file);
      }
    }
    // CwdChanged hooks (../hooks): a command left the shell in another directory.
    const shellCwd = getShellState(this.#bag, this.cwd).cwd;
    const oldCwd = this.#shellCwd ?? this.cwd;
    this.#shellCwd = shellCwd;
    if (shellCwd !== oldCwd && this.#hooks.has("CwdChanged")) {
      // The shell may name the same folder by another path (/var and /private/var on macOS).
      const [was, now] = await Promise.all(
        [oldCwd, shellCwd].map((dir) => realpath(dir).catch(() => dir)),
      );
      if (was !== now) {
        void this.#hooks
          .cwdChanged({ oldCwd, newCwd: shellCwd, turnId: this.activeTurnId })
          .catch(() => {});
      }
    }
    // Skills of folders inside the project load once the agent works there (../skills).
    for (const e of executed) {
      for (const file of [...e.touched.read, ...e.touched.written]) {
        const skills = await this.#skills.forFile(file);
        if (skills.length > 0) {
          await this.#appendNote({ type: "text", text: this.#skills.nestedNote(skills) });
        }
      }
    }
    // PostToolBatch hooks (../hooks): once per batch, with every call's result as the model
    // reads it. What they add goes in before the next request; a block ends the turn here.
    if (this.#hooks.has("PostToolBatch") && executed.length > 0) {
      const signal = this.#busy?.controller.signal;
      const effects = await this.#hooks.postToolBatch({
        turnId: this.activeTurnId,
        calls: executed.map((e) => ({
          toolName: e.call.name,
          toolInput: parsedArguments(e.call.arguments),
          toolCallId: e.call.id,
          toolResponse: promptText(e.result.content) ?? "",
        })),
        ...(signal === undefined ? {} : { signal }),
      });
      this.#applyHookEffects(effects);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Internals: hooks (../hooks)
  // -------------------------------------------------------------------------------------------

  /**
   * Added (Phase 4, hooks): UserPromptExpansion hooks for a command the person typed, before it
   * expands (../skills/commands.ts, ../mcp/session-mcp.ts). Their context waits for the turn's
   * start. Resolves with what to tell the person when a hook blocked it, else null.
   */
  async commandExpansionHooks(command: {
    expansionType: "slash_command" | "mcp_prompt";
    name: string;
    args: string;
    source: string;
  }): Promise<string | null> {
    if (this.#closed || !this.#hooks.has("UserPromptExpansion")) return null;
    const verdict = await this.#hooks.userPromptExpansion(command);
    if (verdict.blocked !== null) {
      return `A UserPromptExpansion hook blocked /${command.name}${verdict.blocked.reason === null ? "." : `: ${verdict.blocked.reason}`}`;
    }
    for (const text of verdict.notes) this.#queuedNotes.push({ type: "text", text });
    return null;
  }

  /**
   * StopFailure hooks, when a turn ended because the model's server failed. Their output is
   * ignored, so nothing waits for them.
   */
  #stopFailureHooks(turnId: string, error: ErrorInfo): void {
    if (this.#closed || !this.#hooks.has("StopFailure")) return;
    const name = stopFailureError(error);
    if (name === null) return;
    void this.#hooks
      .stopFailure({ turnId, error: name, details: error.detail, message: error.message })
      .catch(() => {});
  }

  /** Notes and requests hooks left: notes for the next safe point, a stop, a new title. */
  #applyHookEffects(effects: HookEffects): void {
    for (const text of effects.notes) this.#queuedNotes.push({ type: "text", text });
    if (effects.stop !== null) this.#hookStop = true;
    if (effects.title !== null && effects.title !== this.#title && !this.#closed) {
      void this.rename(effects.title).catch(() => {});
    }
  }

  /** SessionStart hooks; their context waits for the first prompt. Never throws. */
  async #runSessionStart(
    source: "startup" | "resume" | "clear" | "fork" | "compact",
  ): Promise<void> {
    try {
      // Round 5: a new opening starts with empty CLAUDE_ENV_FILE files (../hooks).
      if (this.#role === null) await this.#hooks.resetEnvFiles(source);
      if (!this.#hooks.has("SessionStart")) return;
      const effects = await this.#hooks.sessionStart({ source, model: this.#model });
      // A stop asked for at session start has no turn to end.
      this.#applyHookEffects({ ...effects, stop: null });
    } catch {
      // A hook that cannot run is reported by its own event; the session carries on.
    }
  }

  /**
   * UserPromptSubmit hooks: the notes they add, or a RuntimeError when one refuses the prompt.
   * A command arrives as typed ("/deploy staging"), as documented.
   */
  async #promptHooks(
    prompt: Prompt,
    options: SkillPromptOptions,
    signal: AbortSignal,
    /** Phase 6, milestone 6 (review): a run's prompt, which is another dawg's words. */
    run: DawgRun | null = null,
    /** Phase 6, milestone 7: a member's turn, whose prompt holds a group chat's lines. */
    group: TurnGroup | null = null,
    /** Phase 6, milestone 14: a turn a teammate's report woke: its prompt is dawg-code's. */
    wake: DawgLabel | null = null,
  ): Promise<string[]> {
    this.#clearIdleTimer();
    this.#hookStop = false;
    this.#hooks.turnStarted();
    if (!this.#hooks.has("UserPromptSubmit")) return [];
    const command = options.command ?? null;
    const text =
      command === null
        ? (promptText(prompt.content) ?? "")
        : `/${command.name}${command.args === "" ? "" : ` ${command.args}`}`;
    const verdict = await this.#hooks.userPromptSubmit({
      text,
      signal,
      ...(run === null ? {} : { run }),
      ...(group === null ? {} : { group }),
      ...(wake === null ? {} : { wake }),
    });
    if (verdict.blocked !== null) {
      throw new RuntimeError(
        "InvalidState",
        `A UserPromptSubmit hook blocked this prompt${verdict.blocked.reason === null ? "." : `: ${verdict.blocked.reason}`}`,
      );
    }
    if (verdict.title !== null && verdict.title !== this.#title) {
      void this.rename(verdict.title).catch(() => {});
    }
    return verdict.notes;
  }

  /** Whether a handler's `if` rule matches a call, judged as a permission rule. */
  #ifMatches(toolName: string, input: Record<string, unknown>): (rule: string) => boolean {
    return (rule) => {
      const tool = this.#toolMap.get(toolName);
      if (tool === undefined) return false;
      try {
        const subject = tool.permission(input, this.#probeContext());
        return ifRuleMatches(rule, { toolName, subject }, this.#permissionState());
      } catch {
        // The call cannot be judged; the hook runs, as one whose input cannot be split does.
        return true;
      }
    };
  }

  async #preToolUseHooks(call: HookedCall, signal: AbortSignal): Promise<ToolHookVerdict> {
    // The model called a tool: the Stop hooks' count of continuations starts again.
    this.#hooks.toolsRan();
    if (!this.#hooks.has("PreToolUse")) return { decision: null, reason: null, updatedInput: null };
    const verdict = await this.#hooks.preToolUse({
      turnId: call.turnId,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      toolInput: call.input,
      signal,
      ifMatches: this.#ifMatches(call.toolName, call.input),
    });
    this.#applyHookEffects(verdict);
    return {
      decision: verdict.decision,
      reason: verdict.reason,
      updatedInput: verdict.updatedInput,
    };
  }

  async #postToolUseHooks(
    call: HookedCall & {
      content: ContentPart[];
      display: ToolDisplay | null;
      durationMs: number | null;
    },
    signal: AbortSignal,
  ): Promise<ContentPart[] | null> {
    if (!this.#hooks.has("PostToolUse")) return null;
    const effects = await this.#hooks.postToolUse({
      turnId: call.turnId,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      toolInput: call.input,
      toolResponse: toolResponse(call.content, call.display),
      durationMs: call.durationMs,
      signal,
      ifMatches: this.#ifMatches(call.toolName, call.input),
    });
    this.#applyHookEffects(effects);
    // Round 7 follow-up: `updatedToolOutput`, the result the model gets instead.
    return effects.updatedOutput;
  }

  /**
   * PermissionRequest hooks, when a call would ask the person: their answer, with the permission
   * updates an allow carries applied once the allow stands.
   */
  async #permissionRequestHooks(
    call: HookedCall & { suggestions: readonly string[] },
    signal: AbortSignal,
  ): Promise<PermissionHookVerdict> {
    if (!this.#hooks.has("PermissionRequest")) {
      return { behavior: null, updatedInput: null, message: null };
    }
    const verdict = await this.#hooks.permissionRequest({
      turnId: call.turnId,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      toolInput: call.input,
      suggestions: call.suggestions,
      signal,
      ifMatches: this.#ifMatches(call.toolName, call.input),
    });
    this.#applyHookEffects(verdict);
    // "interrupt: if true, stops Claude": the turn ends at the next safe point.
    if (verdict.behavior === "deny" && verdict.interrupt) this.#hookStop = true;
    const updates = verdict.updatedPermissions;
    return {
      behavior: verdict.behavior,
      updatedInput: verdict.updatedInput,
      message: verdict.message,
      ...(updates.length === 0 ? {} : { accepted: () => this.#applyPermissionUpdates(updates) }),
    };
  }

  /**
   * A PermissionRequest hook's `updatedPermissions` (reference, "Permission update entries"):
   * `addRules`, `replaceRules` and `removeRules` change one level of the rules
   * (../hooks/permission-updates.ts says how each destination is kept); a mode the settings
   * allow; working directories. Never throws.
   */
  async #applyPermissionUpdates(entries: readonly Record<string, unknown>[]): Promise<void> {
    for (const entry of entries) {
      try {
        const edit = ruleEditOf(entry);
        if (edit !== null) {
          await this.#applyRuleEdit(edit);
          // Phase 6: no hook changes a dawg's mode: it would change every chat with it.
        } else if (entry.type === "setMode" && this.#role === null && this.#dawg === null) {
          const mode = entry.mode === "manual" ? "default" : entry.mode;
          const known: readonly PermissionMode[] = [
            "default",
            "acceptEdits",
            "plan",
            "dontAsk",
            "bypassPermissions",
          ];
          const next = known.find((m) => m === mode);
          if (next !== undefined && next !== this.#mode && this.#modeAllowed(next)) {
            this.#applyMode(next);
          }
        } else if (entry.type === "addDirectories" && this.#role === null) {
          const dirs = Array.isArray(entry.directories) ? entry.directories : [];
          for (const dir of dirs) {
            if (typeof dir === "string" && dir.trim() !== "") {
              await this.addDirectory(dir).catch(() => {});
            }
          }
        }
      } catch {
        // One entry that cannot be applied does not keep the others, or the call, back.
      }
    }
  }

  /**
   * Added (Phase 4, round 4): one rule change from a PermissionRequest hook, in force at once.
   * Saved to the project's personal dawg file for `localSettings`; kept in memory to lay over
   * later reloads for the rest. A subagent is judged by its parent's rules, so only an "always
   * allow" reaches them from there, as before.
   */
  async #applyRuleEdit(edit: RuleEdit): Promise<void> {
    if (this.#role !== null) {
      if (edit.op === "add" && edit.list === "allow") await this.#role.allowAlways(edit.rules);
      return;
    }
    if (edit.op === "add" && edit.list === "allow" && edit.level === "local") {
      // As "always allow" saves it, so a rule that cannot be saved still holds (round 3).
      await this.#allowAlways(edit.rules);
      return;
    }
    this.#rules = this.#ruleOverlay.apply(this.#rules, edit);
    let saved = false;
    if (edit.level === "local") {
      try {
        const file = await saveLocalEdit(this.projectDir, edit);
        await this.#settingsReloader.noteOwnWrite(file);
        saved = true;
      } catch (error) {
        this.#emit("error", {
          turnId: this.activeTurnId,
          error: errorInfo(
            "storage",
            "A hook's change to the permission rules could not be saved to the project's settings; it applies to this session only.",
            error instanceof Error ? error.message : String(error),
            false,
          ),
        });
      }
    }
    this.#ruleOverlay.record(saved ? { ...edit, claudeOnly: true } : edit);
  }

  /**
   * Added (Phase 4, round 4): ConfigChange hooks for settings files changed during the session,
   * before the reload that would apply them; false when one blocked it. The hooks in force are
   * the ones from before the change. dawg has no managed settings, and skills are read once per
   * session, so the `policy_settings` and `skills` sources never fire.
   */
  async #configChangeHooks(
    files: readonly ChangedSettingsFile[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.#hooks.has("ConfigChange")) return true;
    const sources = { user: "user_settings", project: "project_settings", local: "local_settings" };
    let allowed = true;
    for (const file of files) {
      if (file.own) continue;
      const verdict = await this.#hooks.configChange({
        source: sources[file.source] as "user_settings" | "project_settings" | "local_settings",
        filePath: file.path,
        turnId: null,
        ...(signal === undefined ? {} : { signal }),
      });
      if (verdict.blocked) allowed = false;
    }
    return allowed;
  }

  /** PostToolUseFailure hooks, after a call that ran and failed; what they say is kept. */
  async #postToolUseFailureHooks(
    call: HookedCall & { error: string; isInterrupt: boolean; durationMs: number | null },
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.#hooks.has("PostToolUseFailure")) return;
    const effects = await this.#hooks.postToolUseFailure({
      turnId: call.turnId,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      toolInput: call.input,
      error: call.error,
      isInterrupt: call.isInterrupt,
      durationMs: call.durationMs,
      signal,
      ifMatches: this.#ifMatches(call.toolName, call.input),
    });
    this.#applyHookEffects(effects);
  }

  /** What agent hooks run on: this session's subagents (none in a subagent's own session). */
  #hookAgents(): HookAgents | null {
    const agents = this.#agents;
    return agents === null ? null : { check: (task) => agents.check(task) };
  }

  /**
   * What mcp_tool hooks call through: this session's MCP servers, by `dispatch`, so the
   * arguments are checked against the tool's schema. No permission check or tool hooks: the
   * settings asked for the call, as they ask for a command.
   */
  #hookMcp(): HookMcp {
    return {
      call: async ({ server, tool, args, waitMs, signal }) => {
        if (waitMs > 0) await this.#mcp.whenServerSettled(server, waitMs);
        const resolved = this.#mcp.dispatch(mcpToolName(server, tool), args);
        if ("error" in resolved) {
          return {
            error: `MCP tool "${tool}" on server "${server}" cannot be called: ${resolved.error
              .replace(/^Error: /, "")
              .replace(/ Use ToolSearch.*$/, "")}`,
          };
        }
        const context: ToolContext = {
          ...this.#toolContext({
            turnId: this.activeTurnId ?? "hook",
            toolCallId: this.#ctx.newId("call"),
            signal,
          }),
          // Not a call of the conversation's: nothing to show progress on.
          progress: () => {},
        };
        const output = await resolved.tool.execute(resolved.input, context);
        const text = output.content
          .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        return { isError: output.isError === true, text };
      },
    };
  }

  /** Stop hooks: true when they keep the turn going, with what they said appended. */
  async #stopHooks(turn: {
    turnId: string;
    lastText: string | null;
    signal: AbortSignal;
  }): Promise<boolean> {
    if (this.#hookStop) return false;
    const note = await this.#hooks.stop({
      turnId: turn.turnId,
      lastMessage: turn.lastText,
      signal: turn.signal,
    });
    if (turn.signal.aborted) return false;
    if (note === null) return this.#verifyInPreview(turn);
    // No calls wait for results here, so this is a safe point for the note.
    await this.#appendNote({ type: "text", text: note });
    return true;
  }

  /**
   * Added (round 9): `autoVerify` (../preview/auto-verify.ts). Once per turn that changed files,
   * with a page open in the session's preview, the model is asked to check its change there
   * before it finishes.
   */
  async #verifyInPreview(turn: { turnId: string; signal: AbortSignal }): Promise<boolean> {
    if (this.#autoVerify === null) return false;
    const note = await this.#autoVerify.atStop(turn);
    if (note === null || turn.signal.aborted) return false;
    await this.#appendNote({ type: "text", text: note });
    return true;
  }

  /**
   * Notification hooks when dawg needs the person: a permission request still unanswered after a
   * few seconds ("permission_prompt"), or no new prompt a while after a turn ("idle_prompt").
   */
  #notify(
    type:
      | "permission_prompt"
      | "idle_prompt"
      | "elicitation_dialog"
      | "elicitation_url_dialog"
      | "elicitation_response",
    message: string,
    turnId: string | null,
  ): void {
    if (this.#closed || !this.#hooks.has("Notification")) return;
    void this.#hooks.notification({ type, message, title: this.#who, turnId }).catch(() => {});
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== null) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }

  #scheduleIdleNotification(): void {
    this.#clearIdleTimer();
    if (this.#closed || this.#closing !== null || !this.#hooks.has("Notification")) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#busy === null)
        this.#notify("idle_prompt", `${this.#who} is waiting for your input`, null);
    }, this.#ctx.limits.idleNotificationMs);
    this.#idleTimer.unref?.();
  }

  // -------------------------------------------------------------------------------------------
  // Internals: the turn loop's host
  // -------------------------------------------------------------------------------------------

  #permissionState(): PermissionState {
    const state: PermissionState = {
      // A subagent is judged by its parent's mode and rules, live (../agents).
      mode: this.#role?.mode() ?? this.#mode,
      // A skill's allowed and disallowed tools hold until the person's next message.
      rules: this.#skills.withGrants(this.#role?.rules() ?? this.#withAgentGrants(this.#rules)),
      cwd: this.cwd,
      workingDirectories: [this.cwd, ...this.#dirs],
      homeDir: this.#ctx.homeDir,
      // Round 7: auto mode's own setting about shell allow rules.
      ...(this.#settings.autoMode === undefined
        ? {}
        : { autoMode: { classifyAllShell: this.#settings.autoMode.classifyAllShell } }),
      // Round 7 review: directories only a project's own settings added, which auto mode does
      // not trust as working directories (../permissions/decide.ts). Round 9 review: every
      // working directory the person did not add, so one a project's settings named stays so
      // once they no longer do (a resume, a reload, /clear).
      ...this.#projectOnlyDirectories(),
      // Round 7 review: the session's own saved output and workflow results, read without asking.
      readableDirectories: this.#ownOutput(),
      // Phase 6: a chat's dawg's home, in the data root, is no protected place to it.
      ...this.#ownDirectories(),
      // Phase 6: the dawgs' records under it are protected paths.
      dataRoot: this.#ctx.storeRoot,
      // The file tools keep the project's memory folder without asking (../memory); round 5:
      // and the folder of an agent the session runs as.
      memoryDirectories: [
        // Round 5 (review): an agent's folder counts only while it leads to itself alone.
        // Phase 6: and so does a dawg's.
        ...(this.#memory === null ||
        (this.#role?.memory != null && !stillAgentMemory(this.#memory.directory)) ||
        (this.#dawg !== null && this.#dawg.memoryFolder() === null)
          ? []
          : [this.#memory.directory]),
        ...(this.#mainAgent?.memory == null ||
        !stillAgentMemory(this.#mainAgent.memory.index.directory)
          ? []
          : [this.#mainAgent.memory.index.directory]),
      ],
    };
    // Phase 6, milestone 3: a dawg's session is judged within its confinement.
    return this.#confined?.permissionState(state) ?? state;
  }

  /** The session's own saved output and workflow results. */
  #ownOutput(): string[] {
    return [this.#writer.toolResultsDir, path.join(this.#sessionDir, "workflows")];
  }

  /**
   * Round 9 review: the working directories the person did not add, which auto mode does not
   * trust as such. The person's are those the session was created with or given by `/add-dir`
   * (`#addedByPerson`, kept with the session) and those their own settings or flags name now;
   * every other one came from a project's settings, now or when it was added.
   */
  #projectOnlyDirectories(): { projectDirectories?: readonly string[] } {
    // A subagent's folders are its parent's, which knows which the person added.
    if (this.#role?.projectDirectories !== undefined) {
      const parents = this.#role.projectDirectories();
      return parents === undefined || parents.length === 0 ? {} : { projectDirectories: parents };
    }
    const settings = this.#settings.permissions;
    const named = new Set(settings.projectDirectories ?? []);
    const persons = new Set(settings.additionalDirectories.filter((d) => !named.has(d)));
    const only = this.#dirs.filter((d) => !this.#addedByPerson.has(d) && !persons.has(d));
    return only.length === 0 ? {} : { projectDirectories: only };
  }

  /**
   * Round 5: the allow rules an agent the session runs as grants, while it runs. Round 9
   * review: a project's agent's are the project's rules (`grantedFrom`).
   */
  #withAgentGrants(rules: PermissionState["rules"]): PermissionState["rules"] {
    const agent = this.#mainAgent;
    const grants = agent?.grants ?? [];
    if (agent == null || grants.length === 0) return rules;
    const from = grantedFrom(agent.source ?? null, { agent: agent.name });
    return { ...rules, allow: [...grants.map((rule) => ({ rule, from })), ...rules.allow] };
  }

  #probeContext(): ToolProbeContext {
    return { cwd: this.cwd, workingDirectories: [this.cwd, ...this.#dirs], state: this.#bag };
  }

  #services(turnId: string, toolCallId: string, signal: AbortSignal): SessionServices {
    return {
      getMode: () => this.#mode,
      setMode: (mode) => {
        // Phase 6: a dawg may go into plan mode by itself, in this chat alone, and no other way.
        if (this.#dawg !== null && (mode !== "plan" || this.#mode === "plan")) return;
        void this.#dawg?.setPlanning(true);
        if (this.#modeAllowed(mode)) this.#applyMode(mode);
      },
      setTasks: (tasks) => this.#setTasks(tasks),
      askUser: async (questions) => {
        if (!this.#capabilities.questions) throw new NoOneToAskError();
        const restored = this.#takeRestored("question", toolCallId);
        const response =
          restored !== null
            ? await this.#awaitRestored<QuestionResponse>(restored, signal)
            : await this.#raise<QuestionResponse>(
                {
                  kind: "question",
                  turnId,
                  requestId: this.#ctx.newId("request"),
                  toolCallId,
                  questions,
                },
                signal,
              );
        if (response.outcome === "dismissed") {
          throw new RequestDismissedError(response.message ?? null);
        }
        return response.answers;
      },
      proposePlan: async (plan) => {
        if (!this.#capabilities.planApproval) throw new NoOneToAskError();
        const restored = this.#takeRestored("plan", toolCallId);
        let response: PlanResponse;
        if (restored !== null) {
          // Proposed before the restart; its plan file is already saved.
          response = await this.#awaitRestored<PlanResponse>(restored, signal);
        } else {
          const requestId = this.#ctx.newId("request");
          const planPath = await this.#savePlan(requestId, plan);
          response = await this.#raise<PlanResponse>(
            {
              kind: "plan",
              turnId,
              requestId,
              toolCallId,
              plan,
              planPath,
              modeBeforePlan: this.#modeAfterPlan(),
            },
            signal,
          );
        }
        if (response.decision === "reject") {
          return response.message === undefined
            ? { approved: false }
            : { approved: false, message: response.message };
        }
        // The answer may name the mode to continue in; the tool cannot receive it, so the
        // session switches here, before the tool reads the mode back.
        const dawg = this.#dawg;
        const chosen = this.#chosenMode(response.mode);
        // Review: by the dawg's record as it is at this moment, whichever process changed it.
        await dawg?.reread();
        // Phase 6, milestone 19: a program's yes names no mode, and is this session's alone. So is
        // (second look) a person's that names none, where this chat planned by itself: it says
        // nothing of a plan mode the person gave the dawg meanwhile.
        const own = dawg !== null && (dawg.planning || this.#ownMode === "plan");
        const here = dawg !== null && (response.once === true || (own && chosen === undefined));
        const next = here
          ? this.#planEndedHere(this.#modeAfterPlan())
          : this.#modeAfterPlan(chosen);
        this.#applyMode(next);
        this.#planApprovedInto = next;
        // Phase 6: a mode the person chose with the plan is the dawg's, in every chat.
        if (dawg !== null && !here) await this.#answeredPlan(dawg, next, chosen !== undefined);
        return { approved: true };
      },
      // An MCP server's request for input during this call (../mcp/elicitation.ts). A
      // subagent's goes to its parent, labelled with it, as its permission requests do.
      elicit: (request, asked) => {
        const waiting = AbortSignal.any([signal, asked]);
        // Phase 6, milestone 6: a run's go to the chat that started its chain, under its name.
        const run = this.#run;
        if (this.#role === null && run !== null) {
          const there = run.chain.target.elicit;
          if (there === undefined) return Promise.reject(new NoOneToAskError());
          return this.#withinRunWait(
            run,
            waiting,
            (within) => there(request, within, this.#runLabel(run), run.chain.turnId),
            () => new NoOneToAskError(),
          );
        }
        if (this.#role === null) return this.#elicit(request, turnId, waiting, null);
        const parent = this.#role.elicit;
        if (parent === undefined) return Promise.reject(new NoOneToAskError());
        return parent(request, turnId, waiting);
      },
      // Phase 6, milestone 9: a dawg's proposal, which only the person answers (../dawgs).
      ...(this.#dawg === null || this.#role !== null
        ? {}
        : {
            askThePerson: (prepare, admit) => {
              // Phase 6, milestone 6 (last check): a run is offered no suggestion; one that comes
              // anyway is refused in words, and no card is raised anywhere.
              if (this.#run !== null) return Promise.resolve({ refused: HANDOFFS.noSuggestions });
              return askThePerson(
                {
                  toolCallId,
                  newRequestId: () => this.#ctx.newId("request"),
                  restored: () => {
                    const restored = this.#takeRestored("permission", toolCallId);
                    if (restored?.ask.kind !== "permission") return null;
                    const { request } = restored.ask;
                    return this.#awaitRestored<PermissionResponse>(restored, signal).then(
                      (response) => ({ response, request }),
                    );
                  },
                  raise: (request) =>
                    this.#raise<PermissionResponse>(
                      { kind: "permission", turnId, request },
                      signal,
                    ),
                },
                prepare,
                admit,
              );
            },
          }),
    };
  }

  /**
   * An MCP server's request for input, this session's or (with `agent`) one of its subagents'
   * (../mcp/elicitation.ts): Elicitation hooks may answer in the person's place, so the form is
   * never shown (also where nobody could answer it); otherwise it is raised here, and
   * ElicitationResult hooks see the person's answer and may change it before the server gets it.
   */
  async #elicit(
    request: ElicitationRequest,
    turnId: string,
    signal: AbortSignal,
    agent: SubagentLabel | null,
  ): Promise<ElicitationResponse> {
    let waiting = signal;
    // A subagent's outlives the parent's turn, unless that turn is interrupted.
    const stop = agent === null ? null : new AbortController();
    if (stop !== null) {
      this.#agentAsks.add(stop);
      waiting = AbortSignal.any([signal, stop.signal]);
    }
    try {
      const hooked: HookElicitation = {
        server: request.server,
        message: request.message,
        mode: request.mode,
        fields: request.fields,
        requestedSchema: request.requestedSchema ?? null,
        url: request.url,
        elicitationId: request.elicitationId ?? null,
        turnId,
        toolCallId: request.toolCallId,
        signal: waiting,
      };
      const byHook = await this.#hooks.elicitation(hooked);
      if (byHook !== null) {
        this.#notify(
          "elicitation_response",
          `${this.#who} answered ${request.server}'s request`,
          turnId,
        );
        return byHook;
      }
      if (!this.#capabilities.elicitation) throw new NoOneToAskError();
      const requestId = this.#ctx.newId("request");
      const raised = this.#raise<ElicitationResponse>(
        {
          kind: "elicitation",
          turnId,
          requestId,
          toolCallId: request.toolCallId,
          server: request.server,
          message: request.message,
          mode: request.mode,
          fields: request.fields,
          url: request.url,
          // Round 7 follow-up: whether the server can say the page is done (it named it).
          ...(request.completion === true
            ? { completion: true, serverCompletes: typeof request.elicitationId === "string" }
            : {}),
          ...(agent === null ? {} : { agent }),
        },
        waiting,
      );
      // Round 4: the server says the person finished on the page, so the card closes as if
      // they had said so (../mcp/elicitation.ts).
      const completed = request.completed;
      const onCompleted = () => {
        if (!this.#pending.has(requestId)) return;
        try {
          this.#answer("elicitation", requestId, { action: "accept", content: null });
        } catch {
          // Closed meanwhile: the request went with the session.
        }
      };
      if (completed?.aborted === true) onCompleted();
      else completed?.addEventListener("abort", onCompleted, { once: true });
      const answer = await raised.finally(() =>
        completed?.removeEventListener("abort", onCompleted),
      );
      const final = await this.#hooks.elicitationResult(hooked, answer);
      this.#notify(
        "elicitation_response",
        `${this.#who} answered ${request.server}'s request`,
        turnId,
      );
      return final;
    } finally {
      if (stop !== null) this.#agentAsks.delete(stop);
    }
  }

  #toolContext(call: { turnId: string; toolCallId: string; signal: AbortSignal }): ToolContext {
    const state = this.#permissionState();
    const endpoint = this.#connection.client.endpoint;
    const ctx: ToolContext = {
      sessionId: this.id,
      toolCallId: call.toolCallId,
      cwd: this.cwd,
      workingDirectories: state.workingDirectories,
      state: this.#bag,
      signal: call.signal,
      limits: this.#ctx.toolLimits,
      env: this.#settings.env,
      vision: endpoint.capabilities.vision,
      ripgrepPath: this.#ctx.ripgrepPath,
      session: this.#services(call.turnId, call.toolCallId, call.signal),
      progress: (update) => {
        this.#emit("tool.progress", {
          turnId: call.turnId,
          toolCallId: call.toolCallId,
          progress: update,
        });
      },
      saveOutput: (name, content) => this.#writer.saveOutput(name, content),
      services: this.#ctx.services(),
      utility: this.#utilityModel(),
      ...(this.#lsp === null ? {} : { lsp: this.#lsp }),
      // Round 9: the session's preview page, for the preview tools.
      ...(this.#preview === null ? {} : { preview: this.#preview }),
      // Round 8: an editor's buffers and terminal, when a client lends them. Phase 6, milestone 3:
      // a dawg's own writes go through its sandbox.
      ...(this.#clientAccess?.files === undefined
        ? this.#confined === null
          ? {}
          : { files: this.#confined.files(() => getSessionSandbox(this.#bag)) }
        : { files: this.#clientAccess.files }),
      ...(this.#clientAccess?.terminal === undefined
        ? {}
        : { terminal: this.#clientAccess.terminal }),
      // Round 6: the LSP tool shows another file's code only where Read would not ask.
      readDecision: (file: string) =>
        this.#ctx.permissions.decide(
          { toolName: "Read", subject: { kind: "read", paths: [file] } },
          state,
        ).behavior,
    };
    // Phase 6, milestone 3: what a dawg's Glob and Grep find stays within its folders.
    const confined = this.#confined;
    if (confined !== null) {
      const denied = (file: string) =>
        readDeniedBy(file, state) !== null || confined.readDenied(file, state);
      return { ...ctx, readDenied: denied };
    }
    if (state.rules.deny.length === 0) return ctx;
    return { ...ctx, readDenied: (file: string) => readDeniedBy(file, state) !== null };
  }

  async #allowAlways(rules: readonly string[]): Promise<void> {
    // Phase 6, milestone 3: a dawg's "always allow" is kept in its record, never in a file in its
    // home or in the person's settings.
    if (this.#confined !== null) {
      await this.#confined.confinement.allowAlways(rules).catch((error: unknown) => {
        this.#emit("error", {
          turnId: this.activeTurnId,
          error: errorInfo(
            "storage",
            "The permission rule could not be saved to the dawg; it was allowed this once.",
            error instanceof Error ? error.message : String(error),
            false,
          ),
        });
      });
      return;
    }
    const from: SettingsFileRef = {
      source: "local",
      origin: "dawg",
      path: localSettingsPath(this.projectDir),
    };
    const known = new Set(this.#rules.allow.map((r) => r.rule));
    const added: PermissionRule[] = rules
      .filter((r) => !known.has(r))
      .map((rule) => ({ rule, from }));
    // In force for this session at once, whether or not the file can be written.
    this.#rules = { ...this.#rules, allow: [...added, ...this.#rules.allow] };
    try {
      // The project's personal file, also from a worktree, so the rule outlives the worktree
      // and applies to the project's other sessions from their next turn.
      const { path: file } = await addPermissionRules({
        projectDir: this.projectDir,
        list: "allow",
        rules: [...rules],
      });
      // Added (round 4): this session's own write is no ConfigChange.
      await this.#settingsReloader.noteOwnWrite(file);
    } catch (error) {
      this.#unsavedAllow = [...added, ...this.#unsavedAllow];
      this.#emit("error", {
        turnId: this.activeTurnId,
        error: errorInfo(
          "storage",
          "The permission rule could not be saved to the project's settings; it applies to this session only.",
          error instanceof Error ? error.message : String(error),
          false,
        ),
      });
    }
  }

  #requestModel(): {
    client: ModelClient;
    options: Omit<ModelRequest, "messages" | "tools" | "signal">;
  } {
    const profile = this.#profile;
    const endpoint = this.#connection.client.endpoint;
    const options: Omit<ModelRequest, "messages" | "tools" | "signal"> = {
      maxOutputTokens: this.#outputLimit(profile.maxOutputTokens),
      sampling: profile.sampling,
    };
    // Round 5: CLAUDE_CODE_EFFORT_LEVEL wins over every other effort; `auto` sends none.
    const fromEnv = readAgentEnvironment({ ...process.env, ...this.#settings.env }).effortLevel;
    const effort =
      fromEnv === "none"
        ? null
        : fromEnv !== null
          ? mapEffort(fromEnv, this.#effortLevels())
          : (this.#effort ?? profile.defaultEffort);
    if (effort !== null && this.#effortLevels().includes(effort)) options.reasoningEffort = effort;
    if (profile.parallelToolCalls && endpoint.template?.parallelToolCalls === true) {
      options.parallelToolCalls = true;
    }
    // With a pool, the scheduler picks the slot for each request.
    if (this.#connection.pool === undefined && this.#connection.slot !== undefined) {
      options.slot = this.#connection.slot;
    }
    if (profile.chatTemplateKwargs !== null) {
      options.extraBody = { chat_template_kwargs: profile.chatTemplateKwargs };
    }
    // Round 8: structured output forces the call when its turn asked again, and its client
    // sends the plain form if the server refuses that or the schema (../structured-output).
    const output = this.#output;
    if (output === null) return { client: this.#client, options };
    const choice = output.toolChoice(this.#outputTurn, endpoint);
    if (choice !== undefined) options.toolChoice = choice;
    const client = output.guard(this.#client, (notice) => {
      this.#prefix = plainPrefix(this.#prefix);
      this.notice(notice);
    });
    return { client, options };
  }

  #recordUsage(reply: ModelReply, malformed: number, requestViewLength: number): void {
    const view = this.#writer.snapshot.view.slice(0, requestViewLength);
    const estimator = this.#ctx.estimator;
    const estimatePrompt = () =>
      estimator.estimate({ messages: [this.#prefix.system, ...view], tools: this.#prefix.tools });
    this.#usage.recordRequest(reply.usage, malformed, () => ({
      prompt: estimatePrompt(),
      completion: estimator.estimate({
        messages: [{ role: "assistant", content: reply.content, toolCalls: [] }],
        tools: [],
      }),
    }));
    // The reply, when usable, is already in history: the view holds what `contextUsed` counts.
    this.#usage.split(this.#contextEstimate(this.#writer.snapshot.view));
    this.#usageMark = {
      generation: this.#viewGeneration,
      viewLength: view.length,
      promptTokens: reply.usage.promptTokens ?? estimatePrompt(),
    };
    this.#emitUsage();
  }

  #turnHost(): TurnHost {
    const ctx = this.#ctx;
    const writer = this.#writer;
    return {
      tools: this.#toolMap,
      permissions: ctx.permissions,
      limits: ctx.limits,
      loopLimits:
        this.#role?.maxTurns != null
          ? { ...ctx.limits, maxRequestsPerTurn: this.#role.maxTurns }
          : ctx.limits,
      emit: this.#emit,
      now: ctx.clock,
      newId: ctx.newId,
      permissionState: () => this.#permissionState(),
      probeContext: () => this.#probeContext(),
      canAskPermission: () => this.#role?.canAskPermission() ?? this.#canAsk(),
      // Round 8: tool input as the model writes it, for a client that asked (the main session's).
      toolInputDeltas: this.#role === null && this.#capabilities.toolInputDeltas === true,
      // Round 7: auto mode's judge, asked only about calls auto mode leaves to it.
      autoMode: this.#autoModeJudge(),
      // A subagent's prompts are raised in its parent, labelled with it.
      askPermission: (asked, turnId, signal) => {
        // Review (round 9): what a preview call's references name, for the card.
        const elements = previewElements(asked.toolName, asked.input, this.#preview);
        const request = elements === undefined ? asked : { ...asked, previewElements: elements };
        return this.#role !== null
          ? this.#role.askPermission(request, turnId, signal)
          : this.#ask(request, turnId, signal);
      },
      restoredPermission: (toolCallId) => {
        // Phase 6: a card a tool raises itself is no permission for a call of that id.
        if (raisedByItsTool(this.#restoredAsks.get(toolCallId)?.ask)) return null;
        const restored = this.#takeRestored("permission", toolCallId);
        if (restored === null || restored.ask.kind !== "permission") return null;
        return {
          suggestions: restored.ask.request.suggestions,
          // Round 7 review: the workflow plan the card showed, which the answer approves.
          ...(restored.ask.request.workflow === undefined
            ? {}
            : { workflow: restored.ask.request.workflow }),
          // Review (round 8): an "always" answer to it counts as once.
          ...(restored.ask.request.onceOnly === true ? { onceOnly: true } : {}),
          wait: (signal) => this.#awaitRestored<PermissionResponse>(restored, signal),
        };
      },
      allowAlways: (rules) =>
        this.#role !== null ? this.#role.allowAlways(rules) : this.#allowAlways(rules),
      toolContext: (call) => this.#toolContext(call),
      appendResult: async (message, extras) => {
        if (this.#frozen) return;
        // Phase 6, milestone 3: what a dawg's turn has read from outside.
        this.#confined?.resultOf(message.toolName, {
          input: extras.input,
          cwd: this.cwd,
          saved: this.#ownOutput(),
        });
        const { input: _input, ...kept } = extras;
        await writer.appendMessage(message, kept);
      },
      saveOutput: (name, content) => writer.saveOutput(name, content),
      quote: (text) => ctx.assembler.quote(text),
      model: () => this.#requestModel(),
      prefix: () => this.#prefix,
      view: () => writer.snapshot.view,
      isCallIdTaken: (id) => this.#callIds.has(id),
      appendMessage: async (message, extras) => {
        if (this.#frozen) return;
        await writer.appendMessage(message, extras);
        if (message.role === "assistant")
          for (const c of message.toolCalls) this.#callIds.add(c.id);
      },
      appendNote: (note) => this.#appendNote(note),
      flushNotes: () => this.#flushNotes(),
      afterToolBatch: (executed) => this.#afterToolBatch(executed),
      recordUsage: (reply, malformed, length) => this.#recordUsage(reply, malformed, length),
      makeRoom: (turnId, signal, check) => this.#makeRoom(turnId, signal, check),
      sleep,
      preToolUse: (call, signal) => this.#preToolUseHooks(call, signal),
      postToolUse: (call, signal) => this.#postToolUseHooks(call, signal),
      permissionRequest: (call, signal) => this.#permissionRequestHooks(call, signal),
      postToolUseFailure: (call, signal) => this.#postToolUseFailureHooks(call, signal),
      onStop: (turn) =>
        this.#role !== null ? this.#subagentStopHooks(this.#role, turn) : this.#stopHooks(turn),
      hookStopRequested: () => this.#hookStop,
      // Round 8: a workflow's stall watchdog hears of every part of a reply (watchStream).
      streamed: (kind) => {
        for (const watcher of this.#streamWatchers) watcher(kind);
      },
      gaveWay: (turnId) => this.#log.dropProgress(turnId),
      ...(this.#outputTurn === null ? {} : { structuredOutput: this.#outputTurn }),
      // A subagent's changes go to its parent's checkpoint (../agents/role.ts). Phase 6,
      // milestone 3 (review): a dawg's chat keeps none: the engine would read and put back its
      // files outside its sandbox.
      fileChanges:
        this.#confined !== null
          ? { before: async () => {}, after: async () => {} }
          : this.#role?.fileChanges === undefined
            ? {
                before: (turnId, paths, signal) =>
                  this.#checkpoints.beforeChange(turnId, paths, null, signal),
                after: (_turnId, paths, signal) =>
                  this.#checkpoints.afterChange(paths, signal === undefined ? {} : { signal }),
              }
            : {
                before: (_turnId, paths) =>
                  this.#role?.fileChanges?.before(paths) ?? Promise.resolve(),
                after: (_turnId, paths) =>
                  this.#role?.fileChanges?.after(paths) ?? Promise.resolve(),
              },
    };
  }

  // -------------------------------------------------------------------------------------------
  // Internals: subagents (../agents)
  // -------------------------------------------------------------------------------------------

  /** The session's subagents; null in a subagent's own session. */
  get agents(): SubagentManager | null {
    return this.#agents;
  }

  /** A subagent's system message replaces the core instructions with its own (../agents). */
  #agentPrefix(): { agent?: string } {
    // Round 5: so does that of an agent a main session runs as, unless its prompt is empty.
    const text = this.#role?.systemText ?? this.#mainAgent?.systemText ?? null;
    return text === null ? {} : { agent: text };
  }

  // -------------------------------------------------------------------------------------------
  // Internals: a dawg's chat (Phase 6, milestone 2: ../dawgs)
  // -------------------------------------------------------------------------------------------

  /**
   * Phase 6, milestone 5 (review): whether work this session started in the background (commands,
   * monitors, subagents) runs now, or ran at some time since `time`.
   */
  #backgroundSince(time: number): boolean {
    const since = (endedAt: number | null) => endedAt === null || endedAt >= time;
    return (
      this.background().some((task) => since(task.endedAt)) ||
      (this.#agents?.list().some((agent) => since(agent.endedAt)) ?? false)
    );
  }

  /** Who speaks in this session, to the person: the dawg by its name, or dawg. */
  get #who(): string {
    return this.#dawg?.name ?? "dawg";
  }

  #takeDawgTools(dawg: DawgRole): void {
    const { base, agents } = this.#dawgOffer;
    const own = [
      ...base.filter((t) => t !== skillTool),
      ...(this.#skills.offersTool ? [skillTool] : []),
    ];
    this.#baseTools = dawg.tools(own);
    // Phase 6, milestone 3: with an MCP server granted, the tools that reach one. Their schemas
    // never change, so the start stays the same as the person's servers come and go.
    // Milestone 9: then the chat's own proposals, whatever its list says. Not among the base
    // tools, so nothing it starts has them.
    const mcp = (this.#confined?.now.mcp.length ?? 0) > 0 ? DAWG_MCP_TOOLS : [];
    // Milestone 6: DawgList and DawgSend, for the chat or run itself and never for what it starts.
    const team = this.#team === null ? [] : DawgHandoffs.tools;
    // Milestone 6 (last check): a teammate's run suggests nothing; it says so in its answer.
    const proposals = this.#run === null ? PROPOSAL_TOOLS : [];
    this.#tools = [...dawg.tools([...own, ...agents, ...team]), ...mcp, ...proposals];
    this.#toolMap = new Map(this.#tools.map((t) => [t.name, t] as const));
  }

  /** The start of the prompt from the dawg as it was last read. */
  #dawgStart(dawg: DawgRole): PromptPrefix {
    return this.#ctx.assembler.prefix({
      tools: this.#tools,
      agent: dawg.systemText,
      skills: this.#skills.listing,
      instructions: dawg.own,
      memory: dawg.memory,
    });
  }

  /** As the chat opens: the start it always sent, and the tools that can run now. */
  #settleDawg(dawg: DawgRole): PromptPrefix {
    const fresh = this.#dawgStart(dawg);
    // What the embedding program leaves out of the prompt cannot run, whatever the start lists.
    const offered = new Set(fresh.tools.map((tool) => tool.name));
    const whole = this.#tools.every((tool) => offered.has(tool.name));
    if (!whole) this.#toolMap = new Map([...this.#toolMap].filter(([name]) => offered.has(name)));
    return this.#useDawgStart(dawg.settle(fresh, whole));
  }

  #useDawgStart({ prefix, own }: { prefix: PromptPrefix; own: string }): PromptPrefix {
    // Counted as the instruction files and the memory are, in the context breakdown.
    this.#instructionsText = own;
    this.#memoryPrompt = "";
    this.#prefix = prefix;
    return prefix;
  }

  /** Reads the dawg again and makes the start from it: before anything was said, or shortened. */
  async #renewDawg(dawg: DawgRole): Promise<void> {
    const ctx = this.#ctx;
    await dawg.refresh();
    this.#instructions = readThrough(
      await chatInstructions({
        homeDir: ctx.homeDir,
        cwd: this.cwd,
        projectDir: this.projectDir,
        externalImports: ctx.externalImports,
      }),
      (file) => this.#readConfined(file),
    );
    const contextWindow = this.#contextWindow();
    this.#skills.adopt(await this.#dawgSkills({ cwd: this.cwd, contextWindow }), "its own");
    this.#memory = dawg.index;
    this.#takeDawgTools(dawg);
    const fresh = this.#dawgStart(dawg);
    const offered = new Set(fresh.tools.map((tool) => tool.name));
    this.#toolMap = new Map([...this.#toolMap].filter(([name]) => offered.has(name)));
    this.#useDawgStart(dawg.take(fresh));
  }

  /** The skills of the dawg as it was last read, for the chat or for a subagent it starts. */
  async #dawgSkills(where: { cwd: string; contextWindow: number }): Promise<SessionSkills> {
    const ctx = this.#ctx;
    const dawg = this.#dawg as DawgRole;
    const plugins = await ctx.plugins.components(where.cwd, this.projectDir).catch(() => null);
    return chatSkills(dawg.record, {
      ...where,
      homeDir: ctx.homeDir,
      projectDir: this.projectDir,
      plugins: plugins?.skills ?? [],
      only: ctx.skillNames,
      noShell: ctx.noSkillShell === true,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Internals: handoffs (Phase 6, milestone 6: ../dawgs/handoffs.ts)
  // -------------------------------------------------------------------------------------------

  /** The session's handoffs to teammates; null but in a dawg's chat or run. */
  get handoffs(): DawgHandoffs | null {
    return this.#handoffs;
  }

  /**
   * Phase 6, milestone 14: the report of work this dawg's session handed over without waiting
   * (../dawgs/wakes.ts). The note goes in at the next safe point; an idle chat is woken with
   * `wake`, a turn of its own marked as a wake, as a background subagent's parent is. A run, a
   * member session or a subagent is not woken: nobody started it to be. False when the session
   * is closing, and the note is not taken.
   */
  hearReport(note: string, wake: string | null, from: DawgLabel, chain?: CarriedChain): boolean {
    if (this.#closed || this.#closing !== null || this.#dawg === null) return false;
    this.#queueOutside(note);
    if (wake === null || this.#busy !== null) return true;
    if (this.#run !== null || this.#member !== null || this.#role !== null) return true;
    void this.prompt(
      { content: [{ type: "text", text: wake }] },
      { wake: true, dawgWake: from, ...(chain === undefined ? {} : { dawgChain: chain }) },
    ).catch(() => {
      // Busy after all: the note waits for the turn's next safe point.
    });
    return true;
  }

  /**
   * Phase 6, milestone 14: a step of one of this session's workflows handed to a dawg. A dawg's
   * chat or run hands it over as its own DawgSend would, under its grants; the person's coding
   * session as the person's own (../dawgs/handoffs.ts, `step`).
   */
  #dawgStep(request: WorkflowAgentRequest): Promise<AgentOutcome> {
    const handoffs = this.#handoffs ?? this.#personsHandoffs();
    if (handoffs === null) {
      return Promise.resolve({ kind: "refused", message: NO_WAIT.noDawgsHere });
    }
    return handoffs.step(request);
  }

  /**
   * Phase 6, milestone 14: a coding session's handoffs, made at its workflow's first step handed
   * to a dawg. Its steps' asks are raised here, under the dawg's name; nothing here offers
   * DawgList or DawgSend. Null for a subagent, or where the engine has no dawgs.
   */
  #personsHandoffs(): DawgHandoffs | null {
    const team = this.#ctx.dawgTeam;
    if (this.#dawg !== null || this.#role !== null || team === undefined) return null;
    if (this.#closed || this.#closing !== null) return null;
    const ctx = this.#ctx;
    const turnOf = () => this.activeTurnId ?? "";
    const handoffs = new DawgHandoffs({
      sessionId: this.id,
      record: () => null,
      session: this,
      team,
      target: {
        sessionId: this.id,
        canAsk: () => this.#capabilities.permissionPrompts,
        ask: (request, signal, turnId) =>
          this.#raise<PermissionResponse>(
            { kind: "permission", turnId: turnId ?? turnOf(), request },
            signal,
          ),
        elicit: (request, signal, label, turnId) =>
          this.#elicit(request, turnId ?? turnOf(), signal, label),
        // The person's own words in this session, for auto mode's check of the dawg's calls.
        personEvents: () => this.#log.all(),
        mode: () => this.#mode,
      },
      link: null,
      emit: this.#emit,
      now: ctx.clock,
      newId: (kind) => ctx.newId(kind),
      activeTurnId: () => this.activeTurnId,
      closed: () => this.#closed || this.#closing !== null,
      // Its steps are its workflows' own: no row of its own to rebuild.
      storedEvents: () => [],
      scheduler: () =>
        this.#connection.pool === undefined ? null : ctx.slots(this.#connection.pool),
      priority: this.priority,
      priorityOf: (turnId) => this.priorityOf(turnId),
      waitMs: waitLimit(ctx.limits.handoffWaitMs ?? HANDOFF_WAIT_MS),
    });
    this.#handoffs = handoffs;
    return handoffs;
  }

  /** Phase 6, milestone 14 (review): a note of text from outside, for the next safe point. */
  #queueOutside(text: string): void {
    this.#queuedNotes.push({ type: "text", text });
    this.#outsideQueued = true;
  }

  /** Phase 6, milestone 14 (review): a run's chain, for the turn its report wakes. */
  get runChain(): Chain | null {
    return this.#run?.chain ?? null;
  }

  /** Phase 6, milestone 14 (review): the priority of the turn at work, or the session's. */
  get turnPriority(): RequestPriority {
    return this.#turnPriority ?? this.priority;
  }

  /**
   * Phase 6, milestone 14 (second look): the priority of what a turn started: background for a
   * dawg's turn that a report woke, the session's otherwise.
   */
  priorityOf(turnId: string | null): RequestPriority {
    return turnId !== null && this.#backgroundTurns.includes(turnId) ? "background" : this.priority;
  }

  /** Phase 6, milestone 12: whether this is a run the runner holds, with nobody there. */
  get isUnattended(): boolean {
    return isUnattended(this.#run);
  }

  /** Whether anyone can answer this session's permission requests: for a run, its chain's chat. */
  #canAsk(): boolean {
    const run = this.#run;
    return run === null ? this.#capabilities.permissionPrompts : run.chain.target.canAsk();
  }

  /**
   * Raises a permission request: here, or for a run in the chat that started its chain, under the
   * run's dawg's name. A run's ask waits as long as its line would; unanswered, it is refused and
   * the run goes on.
   */
  async #ask(
    request: PermissionRequest,
    turnId: string,
    signal: AbortSignal,
  ): Promise<PermissionResponse> {
    const run = this.#run;
    if (run === null) {
      return this.#raise<PermissionResponse>({ kind: "permission", turnId, request }, signal);
    }
    return this.#withinRunWait(
      run,
      signal,
      (waiting) =>
        run.chain.target.ask({ ...request, askedBy: run.label }, waiting, run.chain.turnId),
      () => new Error(HANDOFFS.nobodyAnswered(waitedMinutes(run.waitMs))),
    );
  }

  /**
   * What a run raises in the chat that started its chain waits no longer than its limit (review:
   * an MCP server's request for input too); then `late` is thrown and the run goes on.
   */
  async #withinRunWait<T>(
    run: DawgRunLink,
    signal: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
    late: () => Error,
  ): Promise<T> {
    const timeUp = new AbortController();
    const timer = setTimeout(() => timeUp.abort(), run.waitMs);
    timer.unref?.();
    try {
      // Milestone 12 (review): the run waits on the person meanwhile, wherever the ask is raised.
      return await this.whileAsking(() => work(AbortSignal.any([signal, timeUp.signal])));
    } catch (error) {
      if (timeUp.signal.aborted && !signal.aborted) {
        // Milestone 12 (review): paused meanwhile, a run nobody watches does no more.
        this.stopIfPaused();
        throw late();
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Phase 6, milestone 12 (review): `work` waits on the person for this run, whether its ask is
   * raised here or in the chat that started its chain; its minutes do not count meanwhile.
   */
  async whileAsking<T>(work: () => Promise<T>): Promise<T> {
    this.#asking += 1;
    if (this.#asking === 1) for (const listener of [...this.#askingListeners]) listener();
    try {
      return await work();
    } finally {
      this.#asking -= 1;
      if (this.#asking === 0) for (const listener of [...this.#askingListeners]) listener();
    }
  }

  /**
   * Phase 6, milestone 12 (review): project code (a skill's commands, an agent, a workflow) this
   * session asked consent for and did not run, by the file that defines it, for a run's report.
   */
  heldBack(): string[] {
    return [...this.#heldBack];
  }

  #allowsCode(source: CompatSource): Promise<boolean> {
    return this.#heard(source, this.#ctx.trust.allows(source, this.projectDir));
  }

  async #heard(source: CompatSource, allowed: Promise<boolean>): Promise<boolean> {
    const yes = await allowed;
    if (!yes && this.#heldBack.size < 100) this.#heldBack.add(source.path);
    return yes;
  }

  /**
   * Phase 6, milestone 12 (review): one of its waits on the person ran out. A run nobody watches
   * whose dawg is paused does no more: its turn is interrupted there, and true is answered.
   */
  stopIfPaused(): boolean {
    if (this.#unattended?.stopWhenPaused?.() !== true) return false;
    this.interrupt();
    return true;
  }

  /** Phase 6, milestone 12 (review): whether an ask of this run waits on the person now. */
  get asking(): boolean {
    return this.#asking > 0 || this.#pending.size > 0;
  }

  /** Phase 6, milestone 12 (review): called each time `asking` may have changed. */
  onAsking(listener: () => void): () => void {
    this.#askingListeners.add(listener);
    return () => {
      this.#askingListeners.delete(listener);
    };
  }

  /**
   * Phase 6, milestone 12 (review): whether work this session started goes on beside its turn: a
   * background command or monitor, a subagent, a workflow. A run's minutes count while it does,
   * an ask waiting on the person or not, and it keeps its room on the model.
   */
  get workingBeside(): boolean {
    if (this.background().some((task) => task.status === "running")) return true;
    // Second look: a subagent or a workflow that waits on the person is not at work.
    const going = (this.#agents?.running ?? 0) + (this.#agents?.workflows.running ?? 0);
    return going > this.#childrenAsking.size;
  }

  /**
   * Phase 6, milestone 12 (second look): `work` is an ask of one of this session's subagents (by its
   * session), which waits on the person meanwhile. Those who measure the session hear of it.
   */
  async #childAsks<T>(child: string | undefined, work: () => Promise<T>): Promise<T> {
    if (child === undefined) return work();
    const tell = () => {
      for (const listener of [...this.#askingListeners]) listener();
    };
    this.#childrenAsking.set(child, (this.#childrenAsking.get(child) ?? 0) + 1);
    tell();
    try {
      return await work();
    } finally {
      const left = (this.#childrenAsking.get(child) ?? 1) - 1;
      if (left > 0) this.#childrenAsking.set(child, left);
      else this.#childrenAsking.delete(child);
      tell();
    }
  }

  /** A run as the chat that started its chain labels what it raises there for it. */
  #runLabel(run: DawgRunLink): SubagentLabel {
    return {
      agentId: run.label.name,
      sessionId: this.id,
      agentType: "dawg",
      description: run.asked,
    };
  }

  /**
   * Phase 6, milestone 12: a run the runner holds is the first of its own chain, and raises its asks
   * here, where they wait on the person (../dawgs/unattended.ts). Null for every other session.
   */
  #ownRun(unattended: UnattendedRun | undefined): DawgRunLink | null {
    if (unattended === undefined) return null;
    const turnOf = () => this.activeTurnId ?? "";
    return ownRunLink(unattended, {
      sessionId: this.id,
      canAsk: () => this.#capabilities.permissionPrompts,
      raise: (request, signal) =>
        this.#raise<PermissionResponse>({ kind: "permission", turnId: turnOf(), request }, signal),
      elicit: (request, signal, label) => this.#elicit(request, turnOf(), signal, label),
      mode: () => this.#mode,
    });
  }

  /**
   * A dawg's chat or run gets its handoffs (../dawgs/handoffs.ts). A chat's turns start chains whose
   * asks are raised here; a run hands on within the chain it was started in.
   */
  #bindHandoffs(): void {
    const dawg = this.#dawg;
    const team = this.#team;
    if (dawg === null || team === null) return;
    const ctx = this.#ctx;
    const turnOf = () => this.activeTurnId ?? "";
    const target: AskTarget = this.#run?.chain.target ?? {
      sessionId: this.id,
      canAsk: () => this.#capabilities.permissionPrompts,
      // Milestone 14: under the chain's turn, which a Workflow's step may outlive.
      ask: (request, signal, turnId) =>
        this.#raise<PermissionResponse>(
          { kind: "permission", turnId: turnId ?? turnOf(), request },
          signal,
        ),
      elicit: (request, signal, label, turnId) =>
        this.#elicit(request, turnId ?? turnOf(), signal, label),
      // Milestone 7: a member session's chains read the person's messages in its group chat.
      personEvents: () => this.#member?.personEvents() ?? this.#log.all(),
      // Review: the first-handoff card brought back after a restart, for the same teammate.
      mode: () => this.#mode,
      restored: (toolCallId, teammateId, senderId) => {
        const ask = this.#restoredAsks.get(toolCallId)?.ask;
        const grant = ask?.kind === "permission" ? ask.request.dawgGrant : undefined;
        // Second look: the chat's own card, from this sender to this teammate, and no run's.
        if (ask?.kind !== "permission" || ask.request.askedBy !== undefined) return null;
        if (grant?.to.id !== teammateId || grant.from.id !== senderId) return null;
        const restored = this.#takeRestored("permission", toolCallId);
        if (restored === null) return null;
        return (signal) => this.#awaitRestored<PermissionResponse>(restored, signal);
      },
      dropRestored: (toolCallId) => {
        const ask = this.#restoredAsks.get(toolCallId)?.ask;
        if (ask?.kind !== "permission" || ask.request.dawgGrant === undefined) return;
        const taken = this.#takeRestored("permission", toolCallId);
        const entry = taken === null ? undefined : this.#pending.get(taken.requestId);
        if (entry !== undefined) this.#cancel(entry);
      },
    };
    const handoffs = new DawgHandoffs({
      sessionId: this.id,
      record: () => dawg.record,
      session: this,
      team,
      target,
      link: this.#run,
      emit: this.#emit,
      now: ctx.clock,
      newId: (kind) => ctx.newId(kind),
      activeTurnId: () => this.activeTurnId,
      closed: () => this.#closed || this.#closing !== null,
      storedEvents: () => this.#log.all(),
      scheduler: () =>
        this.#connection.pool === undefined ? null : ctx.slots(this.#connection.pool),
      priority: this.priority,
      priorityOf: (turnId) => this.priorityOf(turnId),
      waitMs: waitLimit(ctx.limits.handoffWaitMs ?? HANDOFF_WAIT_MS),
    });
    this.#handoffs = handoffs;
    this.#bag.get(HANDOFFS_STATE_KEY, () => handoffs);
  }

  /** Phase 6: the home of a chat's dawg, to the chat and its subagents; nothing elsewhere. */
  #ownDirectories(): { ownDirectories?: readonly string[] } {
    const own = this.#role?.ownDirectories?.() ?? this.#dawg?.ownFolders() ?? [];
    return own.length === 0 ? {} : { ownDirectories: own };
  }

  /** A subagent's role, with no tool and no MCP server its dawg does not have. */
  #withinDawg(role: SubagentRole): SubagentRole {
    const dawg = this.#dawg;
    if (dawg === null) return role;
    return {
      ...role,
      mcp: null,
      tools: (offered) => role.tools(dawg.tools(offered)),
      ownDirectories: () => dawg.ownFolders(),
    };
  }

  /** Before a turn's prompt is written: a new chat's start, or what changed since the last turn. */
  async #dawgTurn(dawg: DawgRole): Promise<void> {
    if (!dawg.used) {
      await this.#renewDawg(dawg);
      for (const text of await dawg.begin()) this.#queuedNotes.push({ type: "text", text });
    } else {
      for (const text of await dawg.news()) this.#queuedNotes.push({ type: "text", text });
    }
    // Phase 6, milestone 6: what its dawg did for teammates meanwhile, new chat or not.
    const ran = await dawg.ranNote();
    if (ran !== null) this.#queuedNotes.push({ type: "text", text: ran });
    // Phase 6, milestone 14: the reports of work it handed over without waiting that ended while
    // this session was closed here (../dawgs/wakes.ts).
    for (const text of this.#team?.woken?.(this.id) ?? []) this.#queueOutside(text);
    if (dawg.newMode !== null) this.takeMode(dawg.newMode, "elsewhere");
    // Phase 6, milestone 19: a yes to a plan that was this chat's alone held for its turn.
    if (this.#planEnded && !dawg.planning) this.#applyMode(this.#withinOwn(dawg.record.mode));
    this.#planEnded = false;
  }

  /**
   * The dawg's mode, as the person chose it here or elsewhere. A chat that planned by itself stays
   * in plan mode until its plan is answered, unless it was chosen here.
   */
  takeMode(mode: PermissionMode, chosen: "here" | "elsewhere"): void {
    const dawg = this.#dawg;
    if (dawg === null || this.#closed) return;
    if (mode !== "bypassPermissions") dawg.tookMode(mode);
    if (dawg.planning && chosen === "elsewhere") {
      this.#modeBeforePlan = this.#withinOwn(mode);
      return;
    }
    void dawg.setPlanning(false);
    const allowed = this.#modeAllowed(mode);
    if (!allowed && mode === "auto") this.notice(this.#autoModeRefusal() ?? "");
    // Milestone 15: a job's run works in the mode the job was approved in, or a stricter one.
    // Milestone 19: and a session a program gave a mode of its own works within that one.
    const cap = this.#unattended?.mode;
    const next = this.#withinOwn(mode);
    this.#applyMode(cap === undefined ? next : stricterMode(cap, next));
  }

  /**
   * Phase 6, milestone 19: the mode a program gives a dawg's chat (`session.setMode` with
   * `forSession`). It is this session's alone, until it closes: the dawg's record and its other
   * chats are left as they are. The dawg's own mode still bounds it, now and when the person changes
   * it later: the stricter of the two holds, so a looser one asked for changes nothing. Answers with
   * the mode the session has.
   */
  takeOwnMode(mode: PermissionMode): PermissionMode {
    const dawg = this.#dawg;
    if (dawg === null) return this.setMode(mode);
    this.#assertOpen();
    if (mode === "plan" && this.#ownMode !== "plan") this.#ownBeforePlan = this.#ownMode;
    this.#ownMode = mode;
    this.#planEnded = false;
    void dawg.setPlanning(false);
    this.#applyMode(this.#withinOwn(dawg.record.mode));
    return this.#mode;
  }

  /** Milestone 19: the mode a program gave this chat, for the chat `/clear` opens in its place. */
  get ownMode(): PermissionMode | null {
    return this.#ownMode;
  }

  /** The dawg's mode as this session may have it: where a program gave it one, the stricter. */
  #withinOwn(mode: PermissionMode): PermissionMode {
    const usable = this.#modeAllowed(mode) ? mode : "default";
    return this.#ownMode === null ? usable : stricterMode(this.#ownMode, usable);
  }

  /**
   * Milestone 19: a yes to a plan that is this session's alone (a program's, or the person's to a
   * plan the chat made by itself): it is over here, and the dawg's record says nothing of it. Where
   * the dawg's own mode is plan, only until this turn ends. The mode to go on in: the one before the
   * plan, within the program's own and (review) within the dawg's as it is now (`#modeAfterPlan`);
   * where that is plan, default or stricter.
   */
  #planEndedHere(next: PermissionMode): PermissionMode {
    void this.#dawg?.setPlanning(false);
    if (this.#ownMode === "plan") {
      this.#ownMode = this.#ownBeforePlan;
      this.#ownBeforePlan = null;
    }
    this.#planEnded = true;
    const within = this.#withinOwn(next);
    return this.#dawg?.record.mode === "plan" ? stricterMode("default", within) : within;
  }

  async #answeredPlan(dawg: DawgRole, next: PermissionMode, named: boolean): Promise<void> {
    await dawg.setPlanning(false);
    const { mode } = dawg.record;
    // With no mode named, a yes only ends the dawg's plan mode (this chat's own: `#planEndedHere`).
    if (next === mode || next === "bypassPermissions" || (!named && mode !== "plan")) return;
    await dawg
      .chooseMode(next)
      .catch((error: unknown) => this.notice(error instanceof Error ? error.message : ""));
  }

  // -------------------------------------------------------------------------------------------
  // Internals: output style and status line (round 5: ../output-styles, ../status-line)
  // -------------------------------------------------------------------------------------------

  /** The output style this session's prefix has now. */
  get outputStyle(): SessionOutputStyle {
    return this.#style;
  }

  /** The plugins' output style folders the session opened with (round 5). */
  get outputStyleFolders(): readonly OutputStyleFolder[] {
    return this.#styleFolders;
  }

  /** A main session and a fork use the output style; a typed subagent has its own prompt. */
  #styleApplies(): boolean {
    return this.#role === null || this.#role.fork !== null;
  }

  #stylePrefix(): ReturnType<typeof stylePrefixInput> {
    return this.#styleApplies() ? stylePrefixInput(this.#style) : {};
  }

  #openStatusLine(sessionDir: string): StatusLineRunner {
    const openedAt = this.#ctx.clock();
    return startStatusLine({
      homeDir: this.#ctx.homeDir,
      projectDir: this.projectDir,
      cwd: this.cwd,
      trust: this.#ctx.trust,
      env: () => ({ ...process.env, ...this.#settings.env }),
      state: () => ({
        snapshot: this.snapshot(),
        transcriptPath: `${sessionDir}.jsonl`,
        outputStyle: this.#style.name,
        openedAt,
        now: this.#ctx.clock(),
        // Round 8: `workspace.git_worktree`, from the pull request's git state.
        gitWorktree: this.#pullRequest?.gitWorktree ?? null,
        // Round 9 (review): the session's request time and edited lines, its agents' included.
        apiDurationMs: this.#work.apiDurationMs,
        linesAdded: this.#work.linesAdded,
        linesRemoved: this.#work.linesRemoved,
      }),
      subscribe: (listener) => this.#log.subscribe(listener),
      emit: (statusLine) => this.#emit("statusLine.updated", { statusLine }),
      now: () => this.#ctx.clock(),
      // Round 6: `workspace.repo` without a client watching the pull request.
      prepare: () => this.#pullRequest?.ensureRepo() ?? Promise.resolve(),
    });
  }

  /** Added (round 6): the session's pull request (../pull-request); null in a subagent. */
  get pullRequest(): PullRequestTracker | null {
    return this.#pullRequest;
  }

  #openPullRequest(): PullRequestTracker {
    return new PullRequestTracker({
      ...this.#ctx.pullRequests,
      cwd: this.cwd,
      projectDir: this.projectDir,
      additionalDirectories: () => this.#dirs,
      emit: (status) => this.#emit("pullRequest.updated", { status }),
      subscribe: (listener) => this.#log.subscribe(listener),
      now: () => this.#ctx.clock(),
      // Round 9: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC in any settings file stops the lookups.
      trafficOff: () =>
        trafficOffInSettings({
          projectDir: this.cwd,
          localDir: this.projectDir,
          homeDir: this.#ctx.homeDir,
        }),
    });
  }

  /** Added (round 6): the session's scheduled prompts and loops (../schedule); null in a subagent. */
  get schedules(): ScheduleRunner | null {
    return this.#schedules;
  }

  /**
   * Added in review (round 6): holds back the turns the engine starts by itself while the person
   * has something half-typed (the terminal's prompt line), so none starts under their fingers.
   *
   * Phase 6, milestone 10: and background sessions' replies, which would be in the way of the
   * answer to it (../model/gate.ts). A draft in a background session holds nothing back.
   */
  holdScheduledTurns(held: boolean): void {
    this.#schedules?.setHeld(held);
    if (this.priority === "background" || this.#closing !== null) return;
    this.#ctx.gates.drafts.set(this.id, held);
  }

  /** Added (round 6): cancels a scheduled prompt or loop for the person. False for an unknown id. */
  cancelSchedule(id: string): boolean {
    return this.#schedules?.delete(id) ?? false;
  }

  #openSchedules(): void {
    const runner = new ScheduleRunner({
      interactive: this.#ctx.scheduling,
      monitors: getMonitorHub(this.#bag),
      tickMs: this.#ctx.limits.scheduleTickMs,
      idleGraceMs: this.#ctx.limits.scheduleIdleGraceMs,
      // Round 8: durable tasks belong to the folder the session works in (../schedule/durable.ts).
      ...(this.#ctx.durable === undefined
        ? {}
        : { durable: { hub: this.#ctx.durable, sessionId: this.id, folder: this.cwd } }),
      host: {
        now: () => this.#ctx.clock(),
        idle: () => this.#busy === null && !this.#closed && this.#closing === null && !this.#frozen,
        start: async ({ text, origin, note, persons }) => {
          if (this.#busy !== null) throw new RuntimeError("SessionBusy", "A turn is running.");
          // The note goes just before the prompt, written with it (never if it never starts).
          await this.prompt(
            { content: [{ type: "text", text }] },
            { origin, persons: persons === true, ...(note === null ? {} : { originNote: note }) },
          );
        },
        queueNote: (text) => this.#queuedNotes.push({ type: "text", text }),
        publish: (state) => this.#emit("schedules.updated", state),
        notice: (text) => this.notice(text),
        // On at any level, and no level turns it back off (review, round 6).
        cronDisabled: () =>
          switchOn(process.env.CLAUDE_CODE_DISABLE_CRON) ||
          this.#settings.scheduling?.cronDisabled === true ||
          switchOn(this.#settings.env.CLAUDE_CODE_DISABLE_CRON),
        // The person's own: the flags and their settings, else the environment; never a project.
        loopKeepalive: () =>
          switchOn(
            this.#settings.scheduling?.loopKeepalive ?? process.env.CLAUDE_CODE_LOOP_KEEPALIVE,
          ),
        loopPrompt: async () => (await readLoopPrompt(this.cwd, this.#ctx.homeDir)).text,
        modelSkill: (name) => this.#skills.find(name)?.modelInvocable === true,
        // Without the Skill tool, the model reads the skill's file instead.
        skillFile: (name) =>
          this.#promptSet?.skills === false ? (this.#skills.find(name)?.path ?? null) : null,
        // Review (round 8): durable tasks keep the mode they were made in and run only in it or
        // a stricter one.
        mode: () => this.#mode,
      },
    });
    this.#schedules = runner;
    setScheduleRunner(this.#bag, runner);
    runner.restore(schedulesFromEvents(this.#log.all()));
  }

  /** SubagentStop hooks (fired by the parent) when a subagent ends a reply: true keeps it going. */
  async #subagentStopHooks(
    role: SubagentRole,
    turn: { turnId: string; lastText: string | null; signal: AbortSignal },
  ): Promise<boolean> {
    const note = await role.onStop(turn);
    if (note === null || turn.signal.aborted) return false;
    // No calls wait for results here, so this is a safe point for the note.
    await this.#appendNote({ type: "text", text: note });
    return true;
  }

  /** Lends a main session's subagents what they need of it. */
  #bindAgents(): void {
    const agents = this.#agents;
    if (agents === null) return;
    const ctx = this.#ctx;
    const host: AgentHost = {
      sessionId: this.id,
      cwd: this.cwd,
      projectDir: this.projectDir,
      sessionDir: this.#sessionDir,
      storeRoot: ctx.storeRoot,
      // Round 5 (review): a hook's worktree may not be the home folder (../hooks/worktree.ts).
      homeDir: ctx.homeDir,
      // An agent's own memory follows the session's auto memory switch (../agents/memory.ts).
      // Phase 6: a dawg's subagents keep none, as a dawg reads no memory but its own.
      memoryOn: async () =>
        this.#dawg === null && ctx.autoMemory && (await autoMemoryEnabled(this.#settings.files)),
      hooks: this.#hooks,
      emit: this.#emit,
      now: ctx.clock,
      mode: () => this.#mode,
      modeAllowed: (mode) => this.#modeAllowed(mode),
      permissionState: () => this.#permissionState(),
      canAskPermission: () => this.#canAsk(),
      // Phase 6, milestone 6: a run's subagents ask where the run asks. Milestone 12 (second look):
      // one that waits on the person is not at work beside the turn meanwhile.
      askPermission: (request, turnId, signal) =>
        this.#childAsks(request.agent?.sessionId, () => this.#ask(request, turnId, signal)),
      elicit: (request, turnId, signal, agent) =>
        this.#childAsks(agent?.sessionId, () => this.#elicit(request, turnId, signal, agent)),
      allowAlways: (rules) => this.#allowAlways(rules),
      activeTurnId: () => this.activeTurnId,
      busy: () => this.#busy !== null,
      closed: () => this.#closed || this.#closing !== null,
      // Phase 6, milestone 14 (review): a background subagent's or a workflow's result is text
      // from outside, which marks the turn it enters.
      queueNote: (text) => this.#queueOutside(text),
      wake: async (text) => {
        // Marked, so auto mode's check never reads dawg's words as the person's.
        await this.prompt({ content: [{ type: "text", text }] }, { wake: true });
      },
      subscribe: (listener) => this.#log.subscribe(listener),
      storedEvents: () => this.#log.all(),
      // Phase 6, milestone 7 (review): its agents are judged against the person's words as it is.
      personEvents: () =>
        this.#role?.personEvents?.() ??
        this.#run?.chain.target.personEvents() ??
        this.#member?.personEvents() ??
        this.#log.all(),
      // Round 9 (review): its agents' request time and edits count in this session's totals.
      work: this.#work,
      priority: this.priority,
      priorityOf: (turnId) => this.priorityOf(turnId),
      allows: (source) => this.#allowsCode(source),
      effortLevels: () => this.#effortLevels(),
      // Round 5: the subagent model and effort variables, with the settings' env laid over.
      agentEnvironment: () => readAgentEnvironment({ ...process.env, ...this.#settings.env }),
      // Round 7: what workflows read (../workflows): the environment, one script's consent, and
      // the settings that turn them off.
      environment: () => ({ ...process.env, ...this.#settings.env }),
      // Phase 6, milestone 3: a dawg's session makes no worktree: git would run in its folders.
      worktreesOff: () => this.#confined?.worktreesOff() ?? null,
      ofDawg: () => this.#confined !== null,
      // Phase 6, milestone 14: a workflow's step handed to a dawg.
      dawgStep: (request) => this.#dawgStep(request),
      // Sandbox review (2026-12-17): git for their worktrees is held as their commands are.
      commandSandbox: () => {
        const sandbox = getSessionSandbox(this.#bag);
        if (sandbox?.on !== true) return null;
        return { mayLeave: sandbox.settings().allowUnsandboxedCommands };
      },
      allowsDefinition: (source, id) =>
        this.#heard(
          source,
          ctx.trust.allowsDefinition?.(source, id, this.projectDir) ??
            ctx.trust.allows(source, this.projectDir),
        ),
      workflowsOff: () => workflowsOff(this.#settings.files),
      // Round 8: the size guideline, ultracode and the keyword trigger, and consent for a
      // workflow the person saved into the project themselves.
      // Phase 6, milestone 20: a dawg's folder may turn workflows off, and choose nothing else.
      workflowPreferences: () =>
        workflowPreferences(
          this.#confined === null
            ? this.#settings.files
            : this.#settings.files.filter((file) => file.source === "user"),
        ),
      approveDefinition: async (source, id) => {
        await ctx.trust.approveDefinition?.(source, id, this.projectDir);
      },
      scheduler: () =>
        this.#connection.pool === undefined ? null : ctx.slots(this.#connection.pool),
      // Round 7 follow-up: a fork keeps the prefix whole (its cache), but cannot run
      // StructuredOutput: only the main conversation gives the session's answer.
      forkBasis: () => ({
        prefix: this.#prefix,
        tools: this.#tools.filter((t) => t !== this.#output?.tool),
        toolMap: new Map([...this.#toolMap].filter(([, t]) => t !== this.#output?.tool)),
        projectText: this.#projectText,
        view: this.#writer.snapshot.view,
      }),
      offeredTools: () => this.#baseTools,
      skills: () => this.#skills,
      sessionContext: async (cwd) => ({
        ...ctx.assembler.sessionContext(
          await ctx.environment({ cwd, additionalDirectories: this.#dirs, now: ctx.clock() }),
        ),
        kind: "note" as const,
      }),
      note: (text) => ctx.assembler.note({ type: "text", text }),
      fileChanges: (turnId, agent) => ({
        before: (paths) =>
          this.#confined !== null
            ? Promise.resolve()
            : this.#checkpoints.beforeChange(turnId, paths, agent),
        // Round 8: a subagent's change is on the disk, whatever the session's editor holds.
        after: (paths) =>
          this.#confined !== null
            ? Promise.resolve()
            : this.#checkpoints.afterChange(paths, { local: true }),
      }),
      open: (input) =>
        openChildRuntime({
          ctx,
          // Round 9: its preview tools act on this session's page, labelled as its calls.
          start: (init) =>
            SessionRuntime.start(
              this.#preview === null
                ? init
                : {
                    ...init,
                    preview: this.#ctx.preview.access(
                      this.id,
                      (fields) => this.#emit("preview.requested", fields),
                      input.role.label,
                    ),
                  },
            ),
          parent: {
            sessionId: this.id,
            sessionDir: this.#sessionDir,
            projectDir: this.projectDir,
            model: this.#model,
            effort: this.#effort,
            additionalDirectories: this.#dirs,
            // Its agents share the session's own MCP servers (and `--strict-mcp-config`).
            ...(this.#ownMcp.servers === undefined ? {} : { mcpServers: this.#ownMcp.servers }),
            strictMcpConfig: this.#ownMcp.strict,
            // Phase 6: what is not for a dawg is not for its subagents either.
            ...(this.#dawg === null
              ? {}
              : {
                  loadInstructions: chatInstructions,
                  loadSkills: (where) => this.#dawgSkills(where),
                }),
            // Phase 6, milestone 3: and all it starts is confined as it is.
            ...(this.#confined === null ? {} : { confinement: this.#confined.confinement }),
            // Second look: the priority of the turn that started it.
            priority: input.priority ?? this.priority,
          },
          connection: this.#connection,
          // Its permission prompts go to whoever answers the parent's; nobody answers its
          // questions or plans (the tools that ask are not given to it).
          capabilities: {
            permissionPrompts: this.#capabilities.permissionPrompts,
            questions: false,
            planApproval: false,
            elicitation: false,
          },
          childId: input.childId,
          cwd: input.cwd,
          create: input.create,
          role: this.#withinDawg(input.role),
        }),
    };
    agents.bind(host);
  }

  /** Reads the session's runtime.json, for tests and tools. */
  static readSidecar(sessionDir: string): Promise<Sidecar | null> {
    return readSidecar(sessionDir);
  }
}

/**
 * Phase 6: whether a request brought back after a restart is a card its tool raised itself, which
 * no call takes as the answer to a permission by its id: a first-handoff card (milestone 6:
 * DawgSend takes its answer itself), a dawg's proposal (milestone 9), and (milestone 14, review) a
 * coding session's card for a Workflow's step to a dawg, whose id a model's own call may give.
 */
export function raisedByItsTool(ask: PendingRequest | undefined): boolean {
  return ask?.kind === "permission" && onlyThePersonCard(ask.request);
}

/**
 * Phase 6, milestone 6 (review, second look, last check): whether a turn's prompt is words the
 * person wrote, and so may read what it mentions: one a client sent, or a `/loop` run whose prompt
 * is exactly the one the person gave. Never a task the model made with CronCreate (durable ones
 * too), a prompt ScheduleWakeup wrote, a bare /loop's file (loop.md), a wake, a monitor's lines
 * or a dawg's run.
 */
function personsWords(options: {
  origin?: TurnOrigin;
  wake?: boolean;
  dawgRun?: unknown;
  persons?: boolean;
  dawgGroup?: unknown;
}): boolean {
  if (options.dawgRun !== undefined || options.wake === true || options.persons === false) {
    return false;
  }
  // Phase 6, milestone 7: nor a group chat's lines, which hold teammates' words.
  if (options.dawgGroup !== undefined) return false;
  const { origin } = options;
  return origin === undefined || (origin.kind === "schedule" && options.persons === true);
}

/** A call's arguments as an object, for hooks; `{}` when they are not one. */
function parsedArguments(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * StopFailure's `error` for a turn that failed, in the reference's names, or null when the turn
 * did not fail on the model's server (a tool, the transcript, a repeated call).
 */
function stopFailureError(error: ErrorInfo): string | null {
  const said = `${error.message} ${error.detail ?? ""}`;
  switch (error.kind) {
    case "model_unavailable":
      return "server_error";
    case "context_overflow":
      return "invalid_request";
    case "invalid_model_output":
      return /output limit/i.test(said) ? "max_output_tokens" : null;
    case "model_error": {
      const status = Number(/HTTP (\d{3})/.exec(error.message)?.[1] ?? Number.NaN);
      if (status === 429) return "rate_limit";
      if (status === 401 || status === 403) return "authentication_failed";
      if (status === 404) return "model_not_found";
      if (status >= 400 && status < 500) return "invalid_request";
      if (status >= 500) return "server_error";
      return "unknown";
    }
    default:
      return null;
  }
}

function promptText(content: readonly ContentPart[]): string | null {
  const text = content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
  return text === "" ? null : text;
}
