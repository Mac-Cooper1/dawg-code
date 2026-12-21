/**
 * The renderer's state contract. Shared by the state layer (this folder: reducer, store,
 * selectors, engine connection) and the UI folders (app, sidebar, composer, settings,
 * transcript, cards), which only ever see the view models and actions declared here.
 *
 * Rules every implementation follows:
 * - The renderer holds no source of truth. Sessions, transcripts and pending requests are derived
 *   from protocol events and snapshots, and can be rebuilt by replaying a session. Only UI state
 *   (selection, layout, drafts, open/closed cards, the client-side message queue, seen marks)
 *   lives here alone.
 * - One pure reducer turns events into state. The same reducer runs in tests against recorded
 *   event streams.
 * - Selectors are memoised: for unchanged inputs they return the same object, so components can
 *   call `useAppStore((s) => selectComposer(s, id))` without re-render loops.
 *
 * This file is a contract. Add fields freely; rename or remove only deliberately.
 */
import type {
  AutoModeCheck,
  BackgroundTask,
  Checkpoint,
  CodeApproval,
  CommandInfo,
  CompatReport,
  CompatSource,
  ContentPart,
  ContextBreakdown,
  DawgGroupEnd,
  DawgLabel,
  DawgMemoryChange,
  DawgRun,
  ElicitationContent,
  ElicitationField,
  ElicitationResponse,
  EngineEvent,
  ErrorInfo,
  EventPayload,
  FileMention,
  HookInfo,
  LspRestartResult,
  McpImportPlan,
  McpResourceInfo,
  McpServerInfo,
  MemoryImportPlan,
  MemoryImportResult,
  MessageDawg,
  MethodResult,
  ModelInfo,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  PlanResponse,
  PullRequestStatus,
  Question,
  QuestionResponse,
  RewindAction,
  SchedulesState,
  SessionId,
  SessionSnapshot,
  SessionStatus,
  SessionSummary,
  SkillInfo,
  StatusLine,
  StopReason,
  SubagentDefinition,
  SubagentInfo,
  SubagentLabel,
  TaskItem,
  ToolDisplay,
  ToolOutcome,
  TurnGroup,
  TurnOrigin,
  Usage,
  WorkflowRun,
  WorkflowSaveLocation,
} from "@dawg/protocol";
import type {
  AddedModelFile,
  Appearance,
  ConnectServerInput,
  DesktopSettings,
  DesktopSettingsPatch,
  ModelOption,
  ModelStatus,
  ModelsState,
  NewSessionWorktree,
  Pane,
  ResolvedTheme,
  ServerInfo,
  ToolCallDisplay,
  WindowState,
  WorkspaceInfo,
} from "../../shared/bridge.ts";
import type { KeybindingsState } from "../../shared/keybindings.ts";
import type { Happened } from "../dawgs/happened.ts";
import type { AutoModeRuleActions } from "./auto-mode-rules.ts";
import type { DawgActions } from "./dawg-actions.ts";
import type { DawgSettingsActions } from "./dawg-settings.ts";
import type { DawgsLayout, DawgsState } from "./dawgs.ts";
import type { HandoffGrantActions } from "./handoff-grants.ts";
import type { SessionInternals } from "./internals.ts";
import type { OutputStyleActions } from "./output-styles.ts";
import type { PluginActions } from "./plugins.ts";
import type { CheckLogAttachment, PullRequestActions } from "./pull-requests.ts";
import type { SendToDawgActions } from "./send-to-dawg.ts";
import type { SplitLayout, SplitSide } from "./split.ts";

export type {
  AddedModelFile,
  Appearance,
  ConnectServerInput,
  DesktopSettings,
  DesktopSettingsPatch,
  ModelOption,
  ModelStatus,
  ModelsState,
  NewSessionWorktree,
  Pane,
  ResolvedTheme,
  ServerInfo,
  ToolCallDisplay,
  WindowState,
  WorkspaceInfo,
};

// =============================================================================================
// Transcript items: the store's representation of a session's transcript, in display order.
// =============================================================================================

interface ItemBase {
  /** Stable React key, unique within the session. */
  id: string;
  /** The turn it belongs to; null for items outside turns (between-turn compaction, errors). */
  turnId: string | null;
  /** `seq` of the event that created the item. */
  seq: number;
}

/** The person's message, from `turn.started`. */
export interface UserMessageItem extends ItemBase {
  kind: "user";
  /** The prompt's text parts joined with blank lines. */
  text: string;
  images: { mediaType: string; data: string }[];
  mentions: FileMention[];
  /** Set when a slash command started the turn. */
  command: { name: string; args: string } | null;
  /**
   * Set on a turn the engine started by itself because a background agent ended while the
   * session was idle (its prompt starts "Background agent"): no person typed it, so it is drawn
   * as a quiet line rather than a message.
   */
  fromAgent?: true;
  /**
   * Round 6: set on a turn the engine started by itself: a scheduled prompt or loop came due, or
   * a monitor's lines arrived while the session was idle. Drawn as such, never as typed.
   */
  origin?: TurnOrigin;
  /**
   * Phase 6, milestone 6: set on a run's turn, which a teammate's handoff started: the dawg whose
   * words the prompt is. Drawn as "Rex asked", never as the person's message.
   */
  fromDawg?: NonNullable<DawgRun["from"]>;
  /**
   * Phase 6, milestone 14: set on a turn the report of a handoff that did not wait woke: the
   * teammate whose report it is. Drawn as a quiet line, never as the person's message.
   */
  dawgWake?: DawgLabel;
  /** Phase 6, milestone 14: when the turn started, for the line a report woke. */
  time?: number;
  /**
   * Phase 6, milestone 13: a run's first message that no dawg handed over: sent from elsewhere
   * (`dawg.send`), and never the person's words in a chat.
   */
  sentFrom?: DawgRun["cause"];
  /** Phase 6, milestone 15: the job whose prompt it is, for a job's run. */
  sentJob?: { name: string; schedule: string };
  /**
   * Phase 6, milestone 18: what started a run by itself (files that changed, a command's lines,
   * checks), which came before the job's prompt as data. Never part of `text`.
   */
  happened?: Happened;
  /**
   * Phase 6, milestone 8: in a group chat, a turn the person started with Continue after a pause:
   * drawn as a quiet line, not as words they typed.
   */
  continued?: true;
  /**
   * Phase 6, milestone 8: in a member session ("Show work"), the member's turn in a group chat,
   * whose prompt is dawg-code's labelled lines: drawn as what was said there, never as typed.
   */
  inGroup?: TurnGroup;
  /**
   * Round 6: failing checks' logs the person sent with it (state/pull-requests.ts), shown as
   * chips; their text is left out of `text`.
   */
  logs?: { title: string; lines: number }[];
}

/** An assistant reply's text. Created at `message.started` or the first delta; `message.finished` replaces the text. */
export interface AssistantTextItem extends ItemBase {
  kind: "assistant";
  messageId: string;
  text: string;
  streaming: boolean;
  /**
   * Phase 6, milestone 8: in a group chat, the member whose message it is (`message.started.dawg`)
   * and how many calls its turn made, so "Show work" is offered only where there is work.
   */
  member?: MessageDawg & { toolUses: number };
}

/** An assistant reply's reasoning. Collapsed by default ("Thought for 5 s"). */
export interface ReasoningItem extends ItemBase {
  kind: "reasoning";
  messageId: string;
  text: string;
  streaming: boolean;
  /** Time of the first reasoning delta. */
  startedAt: number;
  /** From the first reasoning delta to the first text delta or `message.finished`. Null while streaming. */
  durationMs: number | null;
}

export interface ToolOutputChunk {
  stream: "stdout" | "stderr";
  text: string;
}

/**
 * A tool call. Not created for TodoWrite (the tasks item shows it), AskUserQuestion (the question
 * item) or ExitPlanMode (the plan item), unless such a call finishes without its own item
 * (invalid input, an error): then a tool item is added at `tool.finished` so nothing is hidden.
 */
export interface ToolCallItem extends ItemBase {
  kind: "tool";
  toolCallId: string;
  messageId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** "running" until `tool.finished`. */
  state: "running" | ToolOutcome;
  /** Live output from `tool.progress`. A replay may leave it out; finished calls render `content`. */
  output: ToolOutputChunk[];
  /** The latest `tool.progress` status line, such as "34 of 50 runs · 1 failure so far". */
  statusLine: string | null;
  /** What the model was given as the result. Null while running. */
  content: ContentPart[] | null;
  /** The structured view: the diff an edit made, the command's exit code. Null while running. */
  display: ToolDisplay | null;
  /** Time of `tool.started`. */
  startedAt: number;
  durationMs: number | null;
  /**
   * Set when the call asked for permission. The permission item sits directly before this item;
   * while it is pending the tool item is not drawn, and a call denied by the person is not drawn
   * either (the card's one-line record says it).
   */
  permissionRequestId: string | null;
  /**
   * For a call that started a subagent's task (`Agent`, `SendMessage`, a forked `Skill`): the
   * agent as the latest `subagent.updated` naming this call left it. A later task of the same
   * agent belongs to its own call, so this card keeps the state of the task it started.
   */
  agent?: SubagentInfo;
  /**
   * Phase 6, milestone 6: for a handoff to a teammate (`agent.dawg`), what it said it was doing,
   * oldest first, the latest last and at most a few: the steps its row shows while it works.
   */
  steps?: string[];
  /** Round 7: what auto mode's safety check said about the call, from `tool.finished`. */
  autoMode?: AutoModeCheck;
}

/** The task list as of the latest `tasks.updated` in a turn. One per turn, updated in place. */
export interface TasksItem extends ItemBase {
  kind: "tasks";
  tasks: TaskItem[];
}

export type DecisionState = "pending" | "answered" | "cancelled";

export interface PermissionItem extends ItemBase {
  kind: "permission";
  requestId: string;
  request: PermissionRequest;
  state: DecisionState;
  /** The answer, once answered (from `request.resolved`). */
  response: PermissionResponse | null;
}

export interface QuestionItem extends ItemBase {
  kind: "question";
  requestId: string;
  toolCallId: string;
  questions: Question[];
  state: DecisionState;
  response: QuestionResponse | null;
  /** Phase 6, milestone 7: a group chat's member asks it, under its name. */
  askedBy?: DawgLabel;
}

export interface PlanItem extends ItemBase {
  kind: "plan";
  requestId: string;
  toolCallId: string;
  /** Markdown. */
  plan: string;
  planPath: string | null;
  state: DecisionState;
  response: PlanResponse | null;
  /**
   * From the request: the mode approving returns to unless the answer names one, for "Approve
   * returns to Ask first". Null in plans stored before engines reported it.
   */
  modeBeforePlan: PermissionMode | null;
  /** Phase 6, milestone 7: a group chat's member proposes it, under its name. */
  askedBy?: DawgLabel;
}

/**
 * An MCP server's request for input (Phase 4, MCP elicitation): a form, or a page to open. It
 * sits after the call that caused it, which keeps running while it waits. Everything the server
 * wrote is untrusted text.
 */
export interface ElicitationItem extends ItemBase {
  kind: "elicitation";
  requestId: string;
  /** The call it came during; null when several of the session's calls were in progress. */
  toolCallId: string | null;
  server: string;
  message: string;
  mode: "form" | "url";
  /** The form, in the server's order; empty in URL mode. */
  fields: ElicitationField[];
  /** The page in URL mode; null in form mode. */
  url: string | null;
  /**
   * Round 4, URL mode: the server refused a call until the person finishes on the page, so
   * opening it does not answer. The card stays until the person says they are done, or the
   * server does (the engine answers then, and the card closes).
   */
  completion?: boolean;
  /** Set when a subagent's call caused it: the card names the agent. */
  agent?: SubagentLabel;
  state: DecisionState;
  response: ElicitationResponse | null;
}

/** A thin divider line with a short label: "Interrupted by you · the transcript keeps every finished call". */
export interface NoteItem extends ItemBase {
  kind: "note";
  text: string;
  tone: "neutral" | "error";
}

export interface CompactionItem extends ItemBase {
  kind: "compaction";
  compactionId: string;
  trigger: "auto" | "manual";
  state: "running" | "completed" | "failed" | "interrupted";
  contextBefore: number;
  /** Null unless completed. */
  contextAfter: number | null;
  summary: string | null;
  error: ErrorInfo | null;
}

/** The line under a finished turn: "48 s · 6 model requests · 92% of the prompt read from cache". */
export interface TurnSummaryItem extends ItemBase {
  kind: "turn-summary";
  stopReason: StopReason;
  durationMs: number;
  /** Model requests in the turn, from `usage.updated` totals. Null when unknown. */
  modelRequests: number | null;
  /** 0–100: prompt tokens read from cache over the turn. Null when unknown. */
  cachedPercent: number | null;
}

/** A failed turn or an `error` event. */
export interface ErrorItem extends ItemBase {
  kind: "error";
  error: ErrorInfo;
}

/** The Markdown answer of a command that answers at once (`/help`, `/context`). */
export interface CommandOutputItem extends ItemBase {
  kind: "command-output";
  /** As typed, for example "/help". */
  command: string;
  output: string;
}

/**
 * One hook handler that ran (`hook.ran`): a compact line that opens to its source, command, exit
 * code and timing. A tool call's hooks sit next to its card: PreToolUse ones just before it (and
 * before its permission card), PostToolUse ones just after it.
 */
export interface HookItem extends ItemBase {
  kind: "hook";
  /** The tool call it ran for, or null (prompt, stop, session start and end). */
  toolCallId: string | null;
  /** That call's tool, when the transcript knows it: "Bash". */
  toolName: string | null;
  hook: EventPayload<"hook.ran">["hook"];
  outcome: EventPayload<"hook.ran">["outcome"];
  exitCode: number | null;
  durationMs: number;
  decision: EventPayload<"hook.ran">["decision"];
  message: string | null;
  /** When it finished (the event's time). */
  time: number;
}

/**
 * Hooks held back because they wait for the person's consent (`hook.skipped`): a quiet line with
 * a way to review them.
 */
export interface HookSkippedItem extends ItemBase {
  kind: "hook-skipped";
  /** The project to review, or null for only the person's own files. */
  projectDir: string | null;
  sources: CompatSource[];
}

/**
 * Phase 6, milestone 5: a dawg's chat remembered something (`memory.changed`): a line under the
 * message whose calls made the change, with Undo. The latest event for a change is its state, so
 * an undo done anywhere shows here as "Forgotten", with "Remember it".
 */
export interface RememberedItem extends ItemBase {
  kind: "remembered";
  dawgId: string;
  /** The call that made it, when one call alone did. */
  toolCallId: string | null;
  change: DawgMemoryChange;
}

/**
 * Phase 6, milestone 14: what the person sent to a dawg from a coding session ("Send to a dawg…").
 * The window keeps it, not the engine: it shows until the transcript is read again.
 */
export interface SentItem extends ItemBase {
  kind: "sent";
  dawgId: string;
  name: string;
  text: string;
}

/** Phase 6, milestone 14: a `SentItem` as the window keeps it, after the item it came after. */
export interface SentLine {
  id: string;
  /** The transcript's last item when it was sent; null when it had none. */
  afterItemId: string | null;
  seq: number;
  dawgId: string;
  name: string;
  text: string;
}

/**
 * Phase 6, milestone 8: a member's turn in a group chat (`subagent.updated` with `agent.member`):
 * one line while it works, a small line for a pass or a member passed over, the reason when it
 * failed or was stopped. A member that spoke shows its message instead, which follows.
 */
export interface MemberTurnItem extends ItemBase {
  kind: "member";
  agent: SubagentInfo & { member: NonNullable<SubagentInfo["member"]> };
}

/**
 * Phase 6, milestone 8: how the rounds after a message ended, where the person has something to
 * do (`turn.finished.group`): paused at a limit, with Continue, or a member handed it to them.
 */
export interface RoundsEndItem extends ItemBase {
  kind: "rounds";
  end: DawgGroupEnd;
  /** Who handed it to the person (`@you`): the last member that spoke in the rounds. */
  by: string | null;
}

export type TranscriptItem =
  | SentItem
  | UserMessageItem
  | AssistantTextItem
  | ReasoningItem
  | ToolCallItem
  | TasksItem
  | PermissionItem
  | QuestionItem
  | PlanItem
  | ElicitationItem
  | NoteItem
  | CompactionItem
  | TurnSummaryItem
  | ErrorItem
  | CommandOutputItem
  | HookItem
  | HookSkippedItem
  | RememberedItem
  | MemberTurnItem
  | RoundsEndItem;

export type TranscriptItemKind = TranscriptItem["kind"];

// =============================================================================================
// Sessions and projects
// =============================================================================================

export interface PromptProgressView {
  turnId: string;
  /** Prompt tokens in the request. */
  total: number;
  /** Of those, reused from the cache. */
  cached: number;
  /** Of those, read so far (cached included). */
  processed: number;
  /** Read rate of the uncached part, from successive `prompt.progress` events. */
  tokensPerSecond: number | null;
  secondsLeft: number | null;
}

export interface LastTurnInfo {
  turnId: string;
  /** Null while the turn runs. */
  stopReason: StopReason | null;
  error: ErrorInfo | null;
  /** `seq` of `turn.finished`; null while running. */
  finishedSeq: number | null;
}

/** Everything known about one session. Kept current by snapshots and events. */
export interface SessionView {
  id: SessionId;
  /** As last reported, with `session.updated` applied (title, mode, model, effort, archived). */
  summary: SessionSummary;
  /** Created, resumed or forked on this connection: it receives live events. */
  open: boolean;
  /** True once its history has been replayed into `transcripts`. */
  loaded: boolean;
  status: SessionStatus;
  waitingOn: "permission" | "question" | "plan" | "elicitation" | null;
  /** The engine's short sidebar line from `session.status`. Shown as is, never parsed. */
  statusMessage: string | null;
  /**
   * Set while the session's turn waits for a model busy with other sessions (1 = next), from
   * `session.status`, snapshots and list summaries. `status` is then "working".
   */
  queuePosition: number | null;
  modelInfo: ModelInfo | null;
  additionalDirectories: string[];
  tasks: TaskItem[];
  /**
   * The session's background commands, oldest first, each as its latest `background.updated`
   * (or the snapshot) says.
   */
  background: BackgroundTask[];
  /**
   * The session's subagents, oldest first, each as its latest `subagent.updated` says. Rebuilt
   * by replaying the session (snapshots do not carry them).
   */
  subagents: SubagentInfo[];
  usage: Usage | null;
  /**
   * The `statusLine` command's latest output (round 5), from the snapshot and `statusLine.updated`;
   * null when no status line is set up or the engine sends none.
   */
  statusLine: StatusLine | null;
  /**
   * Round 6: the session's scheduled prompts and loops, from the snapshot and `schedules.updated`;
   * null until the engine sends them.
   */
  schedules: SchedulesState | null;
  /**
   * Round 7: the session's workflow runs, oldest first, each as its latest `workflow.updated`
   * (or the snapshot) says.
   */
  workflows: WorkflowRun[];
  /**
   * Round 6: the session's pull request and checks, from the snapshot and `pullRequest.updated`
   * (state/pull-requests.ts); null until the engine sends them.
   */
  pullRequest: PullRequestStatus | null;
  commands: CommandInfo[];
  activeTurnId: string | null;
  promptProgress: PromptProgressView | null;
  /** Running compaction, if any. */
  compactionId: string | null;
  lastTurn: LastTurnInfo | null;
  /** Highest `seq` applied. Events at or below it are ignored. */
  highWaterSeq: number;
  /**
   * The reducer's bookkeeping between events (message start, read-rate sample, usage totals at
   * turn start, hidden tool calls). Not for display.
   */
  internals: SessionInternals;
}

export interface Project {
  /** Absolute path; the key. */
  dir: string;
  /** Folder name: "tally". */
  name: string;
}

// =============================================================================================
// UI state (lives only in the renderer)
// =============================================================================================

export interface QueuedMessage {
  id: string;
  text: string;
  /**
   * "queued" sends when the running turn completes. "held" stays unsent because the person
   * stopped the turn (or it failed): shown with Send now and Remove.
   */
  state: "queued" | "held";
  /** Images attached when it was queued. */
  images?: ImageAttachment[];
  /** Round 6: failing checks' logs attached when it was queued (state/pull-requests.ts). */
  logs?: CheckLogAttachment[];
  /** Files its text mentions (`@path`). */
  mentions?: FileMention[];
  /**
   * Round 8 review: its text in parts, sent in place of `text` when present; the parts marked
   * `attached` are context the person sent rather than their words (`Prompt.attachedParts`), such
   * as the file and lines a review comment quotes. Kept across a relaunch.
   */
  parts?: MessagePart[];
  /**
   * Set on a message brought back after dawg-code quit with it unsent: it comes back held, and
   * says why.
   */
  restored?: true;
  /** How many of its images were not kept across the relaunch (images are not saved). */
  imagesNotKept?: number;
}

/** Phase 6, milestone 13: a report quoted in a message, attached: someone else's words. */
export interface AttachedQuote {
  /** What it is, in dawg-code's words, for its block in the composer. */
  label: string;
  /** The text sent, as an attached part. */
  text: string;
}

/** Round 8 review: part of a message's text; `attached`: context, not the person's words. */
export interface MessagePart {
  text: string;
  attached: boolean;
}

/** An image attached in the composer, ready to send (downscaled and encoded by the composer). */
export interface ImageAttachment {
  id: string;
  /** The file's name, or "Pasted image". */
  name: string;
  /** "image/png", "image/jpeg" or "image/gif". */
  mediaType: string;
  /** Base64, without a data-URL prefix. */
  data: string;
  width: number;
  height: number;
}

export type SettingsPage =
  | "general"
  | "models"
  | "permissions"
  | "setup"
  | "hooks"
  | "skills"
  | "subagents"
  | "mcp"
  | "plugins"
  | "web"
  | "shortcuts"
  /** Phase 6, milestone 6: how far handoffs reach, and what a dawg's sandbox is. */
  | "dawgs";

export interface Notice {
  id: string;
  /** One line: "The engine restarted. Sessions were resumed from their transcripts." */
  text: string;
  tone: "neutral" | "error";
  /** A link-style button after the text ("See what it uses"); choosing it also dismisses. */
  action?: { label: string; run(): void };
}

/** Where a new session in a git project runs: a new worktree from `base`, named `name`. */
export interface WorktreeChoice {
  /** Lowercase letters, digits and dashes: the worktree is `.dawg/worktrees/<name>`. */
  name: string;
  /** The branch (or ref) it starts from. */
  base: string;
}

/**
 * The new-session dialog, shown while a new session in a git project waits for the person to
 * say where it runs: in the project folder, or in a new worktree.
 */
export interface NewSessionOffer {
  projectDir: string;
  /** Folder name: "tally". */
  projectName: string;
  /** Local branches, the current one first. */
  branches: string[];
  /** The checked-out branch; null when HEAD is detached. */
  current: string | null;
  /** A worktree name no branch uses yet. */
  suggestedName: string;
  /** "Run in a worktree" starts checked: the last session started in one. */
  worktree: boolean;
  /** The worktree or the session is being made. */
  busy: boolean;
  /** Why the last try failed, as a sentence; null otherwise. */
  error: string | null;
  /**
   * Added (round 5): the agents a session here can run as (`project.subagents`, custom ones that
   * can be used), read when the dialog opens; empty until then.
   */
  agents?: readonly { name: string; description: string }[];
  /**
   * Added (round 5, review): the agent the `agent` setting names, when it is one of `agents`,
   * with the settings file that names it, shortened for display; null for none.
   */
  defaultAgent?: { name: string; file: string } | null;
}

/**
 * The project trust dialog (Phase 4, principle 3): the code a project supplies (hooks, later MCP
 * servers) and the person's decision on it. Shown while set.
 */
export interface TrustReview {
  projectDir: string;
  /** Folder name: "tally"; for a dawg's own folder "Rex’s folder" (Phase 6, milestone 20). */
  projectName: string;
  /** Phase 6, milestone 20: it is a dawg's own folder, whose code runs in the dawg's sandbox. */
  ofDawg?: boolean;
  /** Milestone 20: the setup could not be read, so nothing is known of it; `message` says why. */
  notRead?: boolean;
  /** loading: `project.inspect` is on its way; ready: shown; saving: `project.trust` is. */
  phase: "loading" | "ready" | "saving";
  /** What needs consent, and whether it has it; null when nothing in the project does. */
  approval: CodeApproval | null;
  /**
   * A sentence above the list: the definitions changed since the person looked, or a request
   * failed. Null otherwise.
   */
  message: string | null;
}

/** Settings → Skills and commands: what `project.skills` answered. */
export interface SkillsListing {
  projectDir: string | null;
  skills: SkillInfo[];
  commands: SkillInfo[];
}

/** Settings → Subagents: what `project.subagents` answered. */
export interface SubagentsListing {
  projectDir: string | null;
  agents: SubagentDefinition[];
  /** Where a new agent file goes: `~/.dawg/agents`, and the project's `.dawg/agents` (or null). */
  folders: { user: string; project: string | null };
}

/** The "New subagent" form's choices, as `subagent.create` takes them. */
export interface NewSubagentInput {
  projectDir: string | null;
  scope: "user" | "project";
  name: string;
  description: string;
  prompt: string;
  /** Null for every tool a subagent can have. */
  tools: string[] | null;
  memory: "user" | "project" | "local" | null;
  /** Added (round 4): `effort`, or null to leave it out (the session's effort). */
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | null;
  /** Added (round 4): `color`, or null for none. */
  color?: "red" | "blue" | "green" | "yellow" | "purple" | "orange" | "pink" | "cyan" | null;
}

/** Settings → MCP servers: what `mcp.list` answered. */
export interface McpListing {
  projectDir: string | null;
  servers: McpServerInfo[];
  /** Servers in Claude Code's own settings that dawg has not imported. */
  importable: number;
}

/** What a session's MCP servers offer the composer. */
export interface McpOffer {
  resources: McpResourceInfo[];
  prompts: CommandInfo[];
}

/** Settings → Hooks: what `hooks.list` answered. */
export interface HooksListing {
  projectDir: string | null;
  hooks: HookInfo[];
  /** The settings file whose `disableAllHooks` turns every hook off, or null. */
  disabledBy: string | null;
}

export type ConnectionState =
  | { phase: "connecting" }
  | { phase: "ready"; engine: { name: string; version: string } }
  /** The engine host died; a new port is on its way. */
  | { phase: "restarting"; reason: string }
  /** Cannot continue, for example a protocol version mismatch. */
  | { phase: "failed"; message: string };

/**
 * The first-run screens, shown in place of the sessions view until a model runs: Welcome, then
 * Downloading the chosen model, then Starting it. `error` is a sentence when that step failed.
 */
export type OnboardingState =
  | { step: "welcome" }
  | { step: "download"; modelId: string; error: string | null }
  | { step: "start"; modelId: string; error: string | null };

/** How first run sets a model up (`AppActions.setUpModel`). */
export interface SetUpModelOptions {
  /** Adopt the copy another app has instead of downloading. */
  useExisting?: boolean;
  /** Also download the helper model, queued after the model's own download. */
  withHelper?: boolean;
}

export interface Layout {
  /** Phase 6: "dawgs" is the Dawgs tab (renderer/dawgs). */
  view: "sessions" | "dawgs" | "settings";
  /** Phase 6: the side Settings was opened from, and goes back to. */
  back: "sessions" | "dawgs";
  /** Phase 6: where the Dawgs tab is. */
  dawgs: DawgsLayout;
  settingsPage: SettingsPage;
  sidebarOpen: boolean;
  sidebarWidth: number;
  dockOpen: boolean;
  dockPane: Pane;
  dockWidth: number;
  selectedSessionId: SessionId | null;
  /** Sidebar search text. */
  search: string;
  /**
   * Round 6: two sessions side by side (state/split.ts), or null. While set, `selectedSessionId`
   * is the focused side's session.
   */
  split: SplitLayout | null;
}

export interface UiState {
  /** Composer text per session. */
  drafts: Record<SessionId, string>;
  /** Images attached in the composer per session, until sent. */
  attachments: Record<SessionId, ImageAttachment[]>;
  /** Round 6: failing checks' logs attached in the composer per session, until sent. */
  checkLogs: Record<SessionId, CheckLogAttachment[]>;
  /**
   * Phase 6, milestone 13 (second look): a run's report attached to a dawg's chat to go on from,
   * until sent: sent as an attached part, never as the person's words.
   */
  quotes: Record<SessionId, AttachedQuote>;
  /**
   * Paths the composer's `@` menu inserted per session ("src/a.ts", a folder ending with "/"),
   * until the draft is sent: an `@path` in the text that names one becomes a mention.
   */
  mentionPaths: Record<SessionId, string[]>;
  /** The client-side message queue per session. */
  queues: Record<SessionId, QueuedMessage[]>;
  /**
   * Per session, how many images attached to the draft were not kept when dawg-code quit (the
   * draft's text was). Cleared once the draft is sent or emptied.
   */
  draftImagesNotKept: Record<SessionId, number>;
  /** Tool cards and reasoning blocks the person opened or closed by hand: itemId → open. */
  openItems: Record<SessionId, Record<string, boolean>>;
  /** Answered cards the person asked to see again: requestId → shown. */
  shownAgain: Record<SessionId, Record<string, boolean>>;
  /** Highest seq seen per session (persisted in window state). */
  seenSeq: Record<SessionId, number>;
  /** Sessions marked unread by hand. */
  markedUnread: Record<SessionId, boolean>;
  /** Turn ids the client sent from the queue. */
  fromQueueTurns: Record<string, true>;
  /** Sessions the person stopped, for the "Stopped by you" sidebar line. Cleared by the next turn. */
  stoppedByUser: Record<SessionId, boolean>;
  /** Turns this client interrupted, for "Interrupted by you". */
  interruptedTurns: Record<string, true>;
  /**
   * The subagent whose transcript is shown in place of its parent session's, read-only, while
   * that session is selected. Null when none is.
   */
  openSubagent: { sessionId: SessionId; agentId: string } | null;
  /**
   * Sessions whose memory folder the Files pane shows, since `/memory` (or "Open memory") asked
   * for it: tracking then asks main for it as a root. Not kept across launches.
   */
  memoryShown: Record<SessionId, true>;
  /**
   * Round 4: the project whose Claude Code memory import Settings → Project setup shows when it
   * opens, since `/memory import` asked for it. Cleared once the page has shown it.
   */
  memoryImport: string | null;
  /** Phase 6, milestone 14: the coding session whose "Send to a dawg…" is open; none when absent. */
  sendToDawg?: SessionId | null;
  /** Phase 6, milestone 14: the dawg chosen there last, chosen first next time. */
  sentToLast?: string | null;
  /** Phase 6, milestone 14: what each coding session sent to a dawg, shown in its transcript. */
  sentToDawgs?: Record<SessionId, readonly SentLine[]>;
}

/**
 * The rewind dialog (Esc twice in the composer, `/rewind`, the palette): a session's checkpoints
 * from `session.checkpoints`, and the rewind chosen from it (`session.rewind`).
 */
export interface RewindDialog {
  sessionId: SessionId;
  /**
   * loading: listing the checkpoints; ready: the list; failed: it could not be read; working: a
   * rewind runs; conflicts: files changed outside dawg since, so the person is asked first.
   */
  phase: "loading" | "ready" | "failed" | "working" | "conflicts";
  /** Newest first. */
  checkpoints: Checkpoint[];
  /** How many of the latest checkpoints keep their files. */
  retention: number;
  /** Why the list could not be read, or the rewind failed; null otherwise. */
  error: string | null;
  /** The rewind waiting for an answer about files changed outside dawg (phase conflicts). */
  conflict: {
    checkpointId: string;
    action: RewindAction;
    instructions: string | null;
    files: string[];
  } | null;
}

/**
 * A subagent's own transcript, read through `session.replay` with its session id (a child
 * session is never opened on a connection). Its events go through the same reducer as any
 * session's, into a slice of their own, so the sidebar never sees it.
 */
export interface SubagentTranscript {
  parentSessionId: SessionId;
  agentId: string;
  /** The child session's state: one session, its transcript, nothing pending. */
  slice: EngineSlice;
  /** Why the last read failed, as a sentence; null otherwise. */
  error: string | null;
}

/** The whole renderer state. Matches "State model" in docs/specs/phase-3-desktop-app.md. */
export interface AppState {
  connection: ConnectionState;
  homeDir: string;
  projects: Record<string, Project>;
  sessions: Record<SessionId, SessionView>;
  transcripts: Record<SessionId, TranscriptItem[]>;
  /** Unanswered permission / question / plan requests, oldest first. */
  pending: Record<SessionId, PendingRef[]>;
  layout: Layout;
  ui: UiState;
  settings: DesktopSettings;
  /** Models that can run now, the default first: `modelsState.installed`. */
  models: ModelOption[];
  /** The bundled runtime's status: `modelsState.status`. */
  modelStatus: ModelStatus | null;
  /** Everything the model manager reports, for Settings → Models and first run. Null until loaded. */
  modelsState: ModelsState | null;
  /**
   * The first-run screens, when they show. They start while nothing is installed (or no model is
   * the default yet) and end once the chosen model runs.
   */
  onboarding: OnboardingState | null;
  notices: Notice[];
  /**
   * What `workspace.track` answered for the sessions this window tracked: their git state and
   * worktree. A session is tracked when it is created and whenever the window shows it.
   */
  workspaces: Record<SessionId, WorkspaceInfo>;
  /** The new-session dialog, while it is open. */
  newSessionOffer: NewSessionOffer | null;
  /** The project trust dialog, while it is open. */
  trustReview: TrustReview | null;
  /** The rewind dialog, while it is open. */
  rewind: RewindDialog | null;
  /**
   * Per session, how many batches of live events have changed it in this window. Snapshots,
   * replays and session lists leave it alone, so a watcher can tell what happened just now from
   * what the window caught up on: notifications (attention.ts) fire only for the former.
   */
  liveBatches: Record<SessionId, number>;
  /** Subagent transcripts read so far, by the child session's id. */
  subagentTranscripts: Record<SessionId, SubagentTranscript>;
  /**
   * The keybindings files (round 5): `~/.dawg/keybindings.json` over Claude Code's, as main read
   * them, kept current as they change. Null until loaded, and with a main that has none.
   */
  keybindings: KeybindingsState | null;
  /** Phase 6: the roster, and the Dawgs tab's forms (dawgs.ts). */
  dawgs: DawgsState;
  /**
   * Phase 6, milestone 16: the request of the first job the person approved, under whose card the
   * offer to keep dawgs working and open at login shows until Done (dawgs/BackgroundOffer.tsx).
   */
  awayOffer: string | null;
}

/** One read of a background command's output (`background.output`). */
export interface BackgroundOutput {
  /** Plain text from the offset asked for. */
  text: string;
  /** Where the next read starts. */
  nextOffset: number;
  /** Output written so far, in bytes. */
  totalBytes: number;
  /** The command has ended and everything was read. */
  done: boolean;
}

/** The person's answer to an MCP server's request for input; `content` with an accepted form. */
export interface ElicitationAnswer {
  action: ElicitationResponse["action"];
  content?: ElicitationContent;
}

export interface PendingRef {
  kind: "permission" | "question" | "plan" | "elicitation";
  requestId: string;
  turnId: string;
}

// =============================================================================================
// View models (what selectors return and components render)
// =============================================================================================

/** Status marks differ in shape as well as colour. */
export type SidebarMark = "working" | "needs-you" | "unread" | "queued" | "error" | "idle";

export interface SidebarRow {
  sessionId: SessionId;
  /** "New session" while the title is null. */
  title: string;
  mark: SidebarMark;
  /** For VoiceOver: "Working", "Needs you", "Done, unread", "Queued", "Error", "Idle". */
  markLabel: string;
  /**
   * "Working: editing money.py", "Needs you: run a command", "Done, not opened yet",
   * "Queued: waits for the model" (or "Queued: 2nd in line for the model" when several wait),
   * "Error: the model stopped responding", "Stopped by you", or null.
   */
  subtitle: string | null;
  /** "now" while working; else "3m", "1h", "Yesterday", "Mon", "Nov 3". */
  timeLabel: string;
  selected: boolean;
  /**
   * Round 9: shown in the split view's side without focus, beside the selected session (which
   * is the focused side's).
   */
  shownBeside: boolean;
  /** Runs in a worktree of its project. */
  worktree: boolean;
}

export interface SidebarGroup {
  projectDir: string;
  /** "tally" */
  name: string;
  /** "~/code/tally" */
  displayPath: string;
  /** Newest activity first. */
  rows: SidebarRow[];
}

/** The sidebar footer: the running model. */
export interface ModelFooterView {
  label: string;
  state: ModelStatus["state"];
  /** "Ready · 1 running, 1 queued" */
  detail: string;
}

export interface TitleBarView {
  sessionId: SessionId | null;
  /** Session title, "New session", or "dawg-code" when nothing is selected. */
  title: string;
  projectName: string | null;
  /** "worktree · split-cents" when the session runs in a worktree. */
  worktreeLabel: string | null;
  /** The label's tooltip: "Runs in a worktree on dawg/split-cents, made from main". */
  worktreeTitle?: string | null;
  /** Added (round 5): the agent the session runs as ("code-reviewer"); null for dawg itself. */
  agentName?: string | null;
  /** Totals of the diffs this session's edits made. Null when there are none. */
  changes: { files: number; additions: number; deletions: number } | null;
  /** Null when the session has no task list. */
  tasks: { done: number; total: number } | null;
}

export interface TranscriptView {
  sessionId: SessionId;
  items: readonly TranscriptItem[];
  /** False until the session's history has been replayed. */
  loaded: boolean;
  /** A turn is running (the last assistant item may be streaming). */
  working: boolean;
  /** The running turn, or null. Items of this turn are live (the tasks card shows its list). */
  activeTurnId: string | null;
  promptProgress: PromptProgressView | null;
  toolCallDisplay: ToolCallDisplay;
  /** itemId → open, for items the person toggled. Others use the default for `toolCallDisplay`. */
  openItems: Readonly<Record<string, boolean>>;
  /** requestId → shown again. */
  shownAgain: Readonly<Record<string, boolean>>;
  /**
   * Turns the client sent from the queue. A user message of such a turn is preceded by a
   * "Queued message sent" divider. (The prompt's response may arrive after `turn.started`, so
   * this lives beside the items, not in them.)
   */
  queuedTurnIds: Readonly<Record<string, true>>;
  /** The session's working directory, to show paths relative to it. */
  cwd: string;
}

export interface ContextMeterView {
  used: number;
  window: number;
  /** used / window, 0–1. */
  fraction: number;
  /** The latest request. */
  last: {
    promptTokens: number | null;
    cachedTokens: number | null;
    completionTokens: number | null;
    promptTokensPerSecond: number | null;
    completionTokensPerSecond: number | null;
  } | null;
  /**
   * The context size, in tokens, above which the engine compacts on its own before a turn. Null
   * when it never does, and in sessions stored before engines reported it.
   */
  compactAt: number | null;
  /**
   * What fills `used`: system prompt, instructions, tools and messages, adding up to `used`.
   * Null in sessions stored before engines reported it.
   */
  breakdown: ContextBreakdown | null;
  compacting: boolean;
}

export interface EffortView {
  /** Null = the model's default. */
  value: string | null;
  /** From the model's `effortLevels`. Empty when the model has none (picker hidden). */
  levels: string[];
}

export interface ComposerView {
  sessionId: SessionId;
  status: SessionStatus;
  /** A turn runs and nothing waits on the person: Stop shows, and sent messages queue. */
  working: boolean;
  /** The oldest pending decision. A message sent now answers it instead of starting a turn. */
  answering: PendingRef | null;
  /**
   * "Reply to dawg. / for commands, @ to mention a file", or while a card is open:
   * "Waiting on you. A message here denies the command and tells dawg why." (permission),
   * "Waiting on you. A message here answers the question." (question),
   * "Waiting on you. A message here keeps planning, with your feedback." (plan),
   * "Waiting on you. Answer the form above; a message here declines it." (elicitation).
   */
  placeholder: string;
  mode: PermissionMode;
  model: { id: string | null; label: string };
  effort: EffortView;
  context: ContextMeterView | null;
  queue: readonly QueuedMessage[];
  commands: readonly CommandInfo[];
  draft: string;
  /** Images attached to the draft that were not kept when dawg-code quit; 0 when none. */
  draftImagesNotKept: number;
  canAttachImages: boolean;
  /** The status line under the composer (round 5); null when there is none to show. */
  statusLine: StatusLine | null;
}

/** The Tasks pane: the agent's task list and its background commands. */
export interface TasksPaneView {
  sessionId: SessionId;
  /** False until the session has been opened here (its background commands are not known yet). */
  open: boolean;
  tasks: readonly TaskItem[];
  /** Oldest first. */
  background: readonly BackgroundTask[];
  /** The session's background agents, oldest first. */
  agents: readonly SubagentInfo[];
  /** Round 6: its scheduled prompts and loops, and whether they fire; null when not known. */
  schedules: SchedulesState | null;
  /** Round 7: its workflow runs, oldest first. Their agents are not among `agents`. */
  workflows: readonly WorkflowRun[];
}

/** A subagent's transcript, shown read-only in place of its parent session's. */
export interface SubagentPanelView {
  /** The parent session. */
  sessionId: SessionId;
  agent: SubagentInfo;
  /** "Explore agent: Find the config loader". */
  title: string;
  /** Null until the child session's first page has been read. */
  transcript: TranscriptView | null;
  /** Why it could not be read, as a sentence; null otherwise. */
  error: string | null;
}

/** The Plan pane: the session's latest plan, if it has one. */
export interface PlanPaneView {
  sessionId: SessionId;
  /** False until the session's history has been replayed. */
  loaded: boolean;
  /** The latest plan item; null when the session has no plan. */
  plan: PlanItem | null;
  /** How many plans the session has proposed. */
  planCount: number;
  /** The session's working directory, to show the plan file's path relative to it. */
  cwd: string;
}

export interface AppChromeView {
  theme: ResolvedTheme;
  appearance: Appearance;
  view: Layout["view"];
  settingsPage: SettingsPage;
  sidebarOpen: boolean;
  sidebarWidth: number;
  dockOpen: boolean;
  dockPane: Pane;
  dockWidth: number;
  connection: ConnectionState;
  notices: readonly Notice[];
}

// =============================================================================================
// Actions
// =============================================================================================

export interface AppActions
  extends PluginActions,
    OutputStyleActions,
    PullRequestActions,
    AutoModeRuleActions,
    DawgActions,
    DawgSettingsActions,
    HandoffGrantActions,
    SendToDawgActions {
  // --- Lifecycle -----------------------------------------------------------------------------
  /**
   * Loads settings, window state and models through the bridge, connects to the engine
   * (`initialize`), lists sessions, opens every session that is working, waiting or in error,
   * and replays the selected one. Idempotent. Reconnects by itself when a new engine port
   * arrives after an engine restart, resuming open sessions and catching up from each session's
   * high-water `seq`.
   */
  start(): Promise<void>;
  /** Closes the connection and stops listening. For tests and window teardown. */
  stop(): void;

  // --- Navigation and layout (persisted to window state, debounced) ---------------------------
  /** Selects a session: resumes and replays it if needed, and marks it seen. */
  selectSession(id: SessionId): void;
  setView(view: Layout["view"]): void;
  setSettingsPage(page: SettingsPage): void;
  setSidebarOpen(open: boolean): void;
  setSidebarWidth(px: number): void;
  openPane(pane: Pane): void;
  closeDock(): void;
  setDockWidth(px: number): void;
  setSearch(query: string): void;
  // Round 6: split view (state/split.ts).
  /** Shows `id` beside the session the window shows (on `side`), with focus. */
  openBeside(id: SessionId, side?: SplitSide): void;
  /** Closes one side of the split (default the focused one); focus goes to the other. */
  closeSplitSide(side?: SplitSide): void;
  swapSplitSides(): void;
  focusSplitSide(side: SplitSide): void;
  /** The divider: the left side's share of the main column. */
  setSplitRatio(ratio: number): void;
  dismissNotice(id: string): void;

  // --- Settings (saved through the bridge) -----------------------------------------------------
  setAppearance(appearance: Appearance): Promise<void>;
  setToolCallDisplay(value: ToolCallDisplay): Promise<void>;
  /** Settings → General → Notifications: a notification when a session needs the person or ends. */
  setNotifications(on: boolean): Promise<void>;
  /** Settings → General → Notifications: the count of sessions that need the person on the Dock. */
  setDockBadge(on: boolean): Promise<void>;
  /** Phase 6, milestone 13: mutes a dawg's notifications, or turns them back on. */
  setDawgMuted(dawgId: string, muted: boolean): Promise<void>;
  /** Phase 6, milestone 16: Settings → Dawgs, "Working while you are away". */
  setAwaySettings(
    patch: Pick<
      DesktopSettingsPatch,
      "keepDawgsWorking" | "openAtLogin" | "keepAwakeForRuns" | "pauseOnBattery"
    >,
  ): Promise<void>;
  /**
   * Phase 6, milestone 16: the offer made the first time the person approves a job, under that
   * job's card, by its request. Made once: false, and nothing shows, when it was made before.
   */
  offerBackgroundWork(requestId: string): boolean;
  /** Milestone 16: the offer's Done. */
  endBackgroundOffer(): void;
  /** Round 9: the Preview pane's ⋯ menu: keep site data after quitting, and auto-verify. */
  setPreviewSettings(
    patch: Pick<DesktopSettingsPatch, "previewKeepData" | "previewAutoVerify">,
  ): Promise<void>;
  /** Settings → General → New sessions: where a new session in a git project runs. */
  setNewSessionWorktree(value: NewSessionWorktree): Promise<void>;
  /** Reports the theme the window resolved, so `selectChrome` can expose it. */
  setResolvedTheme(theme: ResolvedTheme): void;

  // --- Sessions --------------------------------------------------------------------------------
  /**
   * Without a project, asks for a folder first. Selects the new session. Null when cancelled.
   *
   * `worktree` says where it runs: a new worktree of the project (`worktrees.create`, then the
   * session with the worktree as `cwd` and the project as `projectDir`), or `false` for the
   * project folder. Left out, a git project follows Settings → General → New sessions
   * (`settings.newSessionWorktree`):
   * - "ask" opens the new-session dialog (`newSessionOffer`); the promise settles once the person
   *   has answered it.
   * - "folder" starts in the project folder.
   * - "worktree" makes a worktree with the name the dialog would suggest, from the current
   *   branch. When it cannot (the name is taken, HEAD is detached), the dialog opens saying why.
   * `ask` opens the dialog whatever the setting says ("New session in a worktree…" in the command
   * palette); `ask: "worktree"` opens it with "Run in a worktree" checked. Any other folder starts
   * at once in the folder.
   * The new session is tracked (`workspace.track`) right after it is created.
   */
  newSession(options?: {
    projectDir?: string;
    worktree?: WorktreeChoice | false;
    ask?: boolean | "worktree";
  }): Promise<SessionId | null>;
  /**
   * Answers the new-session dialog: `{ worktree }` starts the session there (null: the project
   * folder), null cancels. When the worktree cannot be made, the dialog stays open with `error`.
   */
  answerNewSessionOffer(
    answer: {
      worktree: WorktreeChoice | null;
      /**
       * Round 5: the agent the session runs as (`session.create`'s `agent`). Absent: the one the
       * `agent` setting names, if any. Round 5 (review): null for none, whatever the setting says.
       */
      agent?: string | null;
    } | null,
  ): Promise<void>;
  /**
   * Registers the session's directories with main (`workspace.track`) and keeps the answer in
   * `workspaces`. Repeated calls with unchanged directories share one request. Null when main
   * could not track it.
   */
  trackSession(id: SessionId): Promise<WorkspaceInfo | null>;
  renameSession(id: SessionId, title: string): Promise<void>;
  forkSession(id: SessionId): Promise<SessionId | null>;
  /**
   * Archiving also closes the session's terminals and, for a worktree session, asks main to
   * remove the worktree (`worktrees.cleanup`), with a notice saying whether it was removed.
   */
  archiveSession(id: SessionId, archived?: boolean): Promise<void>;
  /**
   * Deletes the session for good (`session.delete`; the engine stops a running turn first). The
   * session leaves the store, its queued messages are dropped, and when it was selected a
   * neighbour in the sidebar is selected instead (or nothing). The same happens when
   * `session.deleted` arrives because another window deleted it.
   */
  deleteSession(id: SessionId): Promise<void>;
  markUnread(id: SessionId): void;
  /**
   * Opens the review of the code a project supplies (its hooks and, later, MCP servers), where
   * the person approves it or not. Stand-in until the project trust dialog lands (Phase 4).
   */
  reviewProjectCode(projectDir: string, sessionId?: SessionId): void;
  /**
   * Settings → Project setup: what a Claude Code setup holds and what dawg does with each item
   * (`project.inspect`), for a project or (null) only the person's own files. Never throws: a
   * failure comes back as `{ error }`, a sentence.
   */
  inspectProject(projectDir: string | null): Promise<CompatReport | { error: string }>;
  /**
   * Round 9: starts a project's failed language server again (`lsp.restart`), by its name. Never
   * throws: a failure (it waits for approval, it is not failed) comes back as `{ error }`.
   */
  restartLanguageServer(
    projectDir: string,
    server: string,
  ): Promise<LspRestartResult | { error: string }>;
  /**
   * Round 4: what importing Claude Code's auto memory for a project would copy
   * (`memory.importPreview`). Never throws: a failure comes back as `{ error }`, a sentence.
   */
  previewMemoryImport(projectDir: string): Promise<MemoryImportPlan | { error: string }>;
  /** Copies exactly what the person saw (`memory.import`); `{ error }` when it did not. */
  importMemory(projectDir: string, hash: string): Promise<MemoryImportResult | { error: string }>;
  /**
   * Opens Settings → Project setup on a project's memory import (`/memory import`), or (null)
   * forgets that it was asked for, once the page has shown it.
   */
  showMemoryImport(projectDir: string | null): void;
  /**
   * Answers the project trust dialog: true approves what it lists (`project.trust`; when the
   * definitions changed meanwhile, the dialog shows the new list and says so), false is "Not
   * now" (asked again on the next launch, or when the definitions change).
   */
  answerTrustReview(approve: boolean): Promise<void>;
  /**
   * Settings → Hooks: every hook that applies to a project, or to the person's own files
   * (`hooks.list`). Never throws: a failure comes back as `{ error }`, a sentence.
   */
  listHooks(projectDir: string | null): Promise<HooksListing | { error: string }>;
  /** Turns one hook off or back on (`hooks.setEnabled`). False when it failed (a notice says why). */
  setHookEnabled(projectDir: string | null, id: string, enabled: boolean): Promise<boolean>;
  /**
   * Settings → Skills and commands: every skill and custom command a project's sessions get, or
   * (null) only the person's own (`project.skills`). Never throws: a failure comes back as
   * `{ error }`, a sentence.
   */
  listSkills(projectDir: string | null): Promise<SkillsListing | { error: string }>;
  /**
   * Settings → Subagents: every subagent a project's new sessions get, or (null) the built-ins
   * and the person's own (`project.subagents`). Never throws: a failure comes back as `{ error }`.
   */
  listSubagents(projectDir: string | null): Promise<SubagentsListing | { error: string }>;
  /**
   * Writes a new agent file under `.dawg` (`subagent.create`): the file and the agent, or
   * `{ error }`, the engine's sentence (a refused name, a file already there).
   */
  createSubagent(
    input: NewSubagentInput,
  ): Promise<{ path: string; agent: SubagentDefinition } | { error: string }>;
  /** Opens an agent, skill or command file in the person's own editor; a notice says if it failed. */
  openConfigFile(path: string): Promise<void>;
  /**
   * `/keybindings` and Settings → Shortcuts (round 5): opens `~/.dawg/keybindings.json`, made
   * from a template when it is missing; a notice says if it failed.
   */
  openKeybindings(): Promise<void>;
  /**
   * Settings → MCP servers: the servers a project's sessions get, or (null) only the person's
   * own, with their state (`mcp.list`). Never throws: a failure comes back as `{ error }`.
   */
  listMcpServers(projectDir: string | null): Promise<McpListing | { error: string }>;
  /** Stops a server and starts it again (`mcp.restart`). Null when it failed (a notice says why). */
  restartMcpServer(projectDir: string | null, name: string): Promise<McpServerInfo | null>;
  /** The person's switch for one server (`mcp.setEnabled`). False when it failed. */
  setMcpServerEnabled(projectDir: string | null, name: string, enabled: boolean): Promise<boolean>;
  /** What importing Claude Code's servers would copy (`mcp.importPreview`). */
  previewMcpImport(): Promise<McpImportPlan | { error: string }>;
  /** Copies the servers the person saw (`mcp.import`); `{ error }` when it did not. */
  importMcpServers(hash: string): Promise<{ imported: number; path: string } | { error: string }>;
  /**
   * Starts signing in to a remote server (`mcp.signIn`): the address for the browser, which the
   * page opens through `openExternal`; `{ error }`, a sentence, when it could not start.
   */
  signInMcpServer(
    projectDir: string | null,
    name: string,
    /**
     * Round 4: the client secret the person typed, for a client registered in advance. Sent
     * once, to the engine, which keeps it in the Keychain; the store never holds it.
     */
    clientSecret?: string,
  ): Promise<{ url: string } | { error: string }>;
  /** Forgets a server's sign-in (`mcp.signOut`). Null when it failed (a notice says why). */
  signOutMcpServer(projectDir: string | null, name: string): Promise<McpServerInfo | null>;
  /** Stops a sign-in on its way (`mcp.cancelSignIn`). Null when it failed. */
  cancelMcpSignIn(projectDir: string | null, name: string): Promise<McpServerInfo | null>;
  /**
   * What a session's MCP servers offer the composer now (`mcp.session`): resources for the `@`
   * menu, prompts for the `/` menu. Empty when the session is not open or the request fails.
   */
  mcpOffer(sessionId: SessionId): Promise<McpOffer>;

  // --- Composer --------------------------------------------------------------------------------
  setDraft(sessionId: SessionId, text: string): void;
  /**
   * What Enter in the composer does, in this order:
   * 1. A pending decision: the text answers it (permission → deny with the text as the note;
   *    question → a free-text answer to each question; plan → keep planning with the text as
   *    feedback; an MCP server's request for input → declined, and the text is queued to go
   *    once the turn ends, since a server's form has nowhere to take a note).
   * 2. A turn is running: the text is queued.
   * 3. Text starting with "/name" where `name` is one of the session's commands: `session.command`.
   * 4. Otherwise `session.prompt`, with the session's attached images and `mentions` (the files
   *    the text mentions, found by the composer). Images alone, without text, are sent too.
   * Clears the draft once accepted, and the attached images once they went with a prompt (queued
   * or sent); an answer or a command leaves them attached.
   */
  submit(
    sessionId: SessionId,
    text: string,
    mentions?: FileMention[],
    /**
     * Round 8 review: `text` in parts, some of them context rather than the person's words (a
     * review comment's file and quoted lines); sent in place of `text` with a prompt.
     */
    parts?: MessagePart[],
  ): Promise<void>;
  /** Attaches images to the session's composer (the composer keeps a message to ten). */
  addAttachments(sessionId: SessionId, images: ImageAttachment[]): void;
  /** Phase 6, milestone 13: attaches a report to a chat's next message, or takes it off (null). */
  attachQuote(sessionId: SessionId, quote: AttachedQuote | null): void;
  removeAttachment(sessionId: SessionId, imageId: string): void;
  /** The `@` menu inserted this path into the session's draft. */
  rememberMention(sessionId: SessionId, relativePath: string): void;
  /** Stop / Esc. Queued messages of the session become held. */
  interrupt(sessionId: SessionId): Promise<void>;
  /** Sends a held message now (as a new turn). */
  sendQueuedNow(sessionId: SessionId, queueId: string): Promise<void>;
  removeQueued(sessionId: SessionId, queueId: string): void;
  setMode(sessionId: SessionId, mode: PermissionMode): Promise<void>;
  /** Shift+Tab: default → acceptEdits → plan → default (see lib/modes.ts). */
  cycleMode(sessionId: SessionId): Promise<void>;
  setModel(sessionId: SessionId, modelId: string): Promise<void>;
  setEffort(sessionId: SessionId, effort: string | null): Promise<void>;
  /** Runs `/compact`. */
  compact(sessionId: SessionId): Promise<void>;

  // --- Models (Settings → Models and the first-run screens) ------------------------------------
  // Failures become notices; progress and results arrive with the next models state.
  downloadModel(modelId: string): Promise<void>;
  pauseDownload(modelId: string): Promise<void>;
  /** Stops a download, deletes what it fetched, and drops it from the list. */
  cancelDownload(modelId: string): Promise<void>;
  /** Drops a finished or failed download from the list. */
  dismissDownload(modelId: string): Promise<void>;
  /** Adopts the copy another app has (`CatalogModel.foundIn`) instead of downloading. */
  adoptExistingModel(modelId: string): Promise<void>;
  /** Deletes a downloaded model's files. */
  removeModel(modelId: string): Promise<void>;
  /** Loads a model into the bundled runtime (or checks its server answers). */
  startModel(modelId: string): Promise<void>;
  stopModel(): Promise<void>;
  /** The model new sessions use. */
  setDefaultModel(modelId: string): Promise<void>;
  setIdleUnload(minutes: number | null): Promise<void>;
  /** Side requests (titles, page summaries) go to the helper model, or to the main model. */
  setHelperEnabled(enabled: boolean): Promise<void>;
  /** The native file picker. The added model, or null when cancelled (or it failed). */
  addModelFile(): Promise<AddedModelFile | null>;
  /** Adds a remote server: the server, or the sentence saying why it could not be added. */
  connectServer(input: ConnectServerInput): Promise<{ server: ServerInfo } | { error: string }>;
  removeServer(serverId: string): Promise<void>;
  refreshServers(): Promise<void>;
  /** Opens an http(s) link (a model's licence) in the system browser. */
  openExternal(url: string): Promise<void>;

  // --- First run -------------------------------------------------------------------------------
  /**
   * Sets the chosen model up and makes it the default: downloads it unless it is on this Mac
   * already (`useExisting` adopts another app's copy instead), then starts it. The first-run
   * screens follow each step and give way to the sessions view once it runs. `withHelper` also
   * queues the helper model's download, after the model's own: starting never waits for it.
   */
  setUpModel(modelId: string, options?: SetUpModelOptions): Promise<void>;
  /** Back to the welcome screen, to choose another model. */
  showWelcome(): void;

  // --- Decisions -------------------------------------------------------------------------------
  respondPermission(
    sessionId: SessionId,
    requestId: string,
    response: PermissionResponse,
  ): Promise<void>;
  respondQuestion(
    sessionId: SessionId,
    requestId: string,
    response: QuestionResponse,
  ): Promise<void>;
  respondPlan(sessionId: SessionId, requestId: string, response: PlanResponse): Promise<void>;
  /** Answers an MCP server's request for input (`elicitation.respond`). */
  respondElicitation(
    sessionId: SessionId,
    requestId: string,
    answer: ElicitationAnswer,
  ): Promise<void>;

  // --- Background commands (the Tasks pane) ----------------------------------------------------
  /**
   * Reads a background command's output from `offset` (`background.output`). Never throws: a
   * failure comes back as `{ error }`, a sentence, for the pane to show.
   */
  readBackgroundOutput(
    sessionId: SessionId,
    taskId: string,
    offset: number,
  ): Promise<BackgroundOutput | { error: string }>;
  /** Stops a running background command (`background.stop`). False when it failed. */
  stopBackground(sessionId: SessionId, taskId: string): Promise<boolean>;
  /** Round 6: cancels a scheduled prompt or loop (`schedules.cancel`). False when it failed. */
  cancelSchedule(sessionId: SessionId, id: string): Promise<boolean>;
  /**
   * Review (round 8): while the composer has a draft, the session starts no turn by itself
   * (`schedules.hold`). Quiet: an engine that cannot hold simply does not.
   */
  holdScheduledTurns(sessionId: SessionId, held: boolean): Promise<void>;
  /** Round 7: stops a workflow run and its agents (`workflow.cancel`). False when it failed. */
  cancelWorkflow(sessionId: SessionId, runId: string): Promise<boolean>;
  /**
   * Round 8: pauses a running workflow (`workflow.pause`): no agent starts and its script waits.
   * False when it failed or was refused (a notice says why).
   */
  pauseWorkflow(sessionId: SessionId, runId: string): Promise<boolean>;
  /** Round 8: resumes a paused workflow (`workflow.resume`). False when it failed (a notice says why). */
  resumeWorkflow(sessionId: SessionId, runId: string): Promise<boolean>;
  /**
   * Round 8: restarts one running agent of a workflow on the same task (`workflow.restartAgent`).
   * False when it failed or was refused (a notice says why).
   */
  restartWorkflowAgent(sessionId: SessionId, runId: string, index: number): Promise<boolean>;
  /**
   * Round 8: saves a run's script as a saved workflow (`workflow.save`). The answer comes back
   * whole for the save dialog: `exists` asks the person whether to replace the file, and `reason`
   * says why it was not saved. Once saved, a notice names the command. Null when the request
   * failed (a notice says why).
   */
  saveWorkflow(
    sessionId: SessionId,
    runId: string,
    options: { name: string; location: WorkflowSaveLocation; overwrite?: boolean },
  ): Promise<MethodResult<"workflow.save"> | null>;

  // --- Subagents ---------------------------------------------------------------------------------
  /**
   * Shows a subagent's transcript in place of its parent session's (selecting the parent): read
   * with `session.replay` on the agent's session, and read again from where it left off each
   * time a `subagent.updated` for it arrives while it is shown.
   */
  openSubagent(sessionId: SessionId, agentId: string): void;
  /** Back to the parent session's transcript. */
  closeSubagent(): void;
  /** Stops a queued or running subagent (`subagent.stop`). False when it failed. */
  stopSubagent(sessionId: SessionId, agentId: string): Promise<boolean>;
  /**
   * Added (round 5): the person's message to a subagent whose turn is over, the one they stopped
   * included, typed in its transcript (`subagent.send`). It goes on in the background. False
   * when it failed (a notice says why).
   */
  sendToSubagent(sessionId: SessionId, agentId: string, message: string): Promise<boolean>;

  // --- Rewind and memory (Phase 4) --------------------------------------------------------------
  /**
   * Opens the rewind dialog on a session and lists its checkpoints (`session.checkpoints`). Not
   * while a turn runs: a notice says why.
   */
  openRewind(sessionId: SessionId): Promise<void>;
  closeRewind(): void;
  /** Leaves the question about files changed outside dawg: back to the checkpoint's actions. */
  dismissRewindConflict(): void;
  /**
   * Rewinds the dialog's session to a checkpoint (`session.rewind`). The conversation goes on in
   * the fork, selected, with the prompt back in its composer; a summary puts the prompt back in
   * the same session's; restored files are reported in a notice. Files changed outside dawg
   * since stop it with the dialog asking; `overwrite` answers yes.
   */
  rewind(
    checkpointId: string,
    action: RewindAction,
    options?: { overwrite?: boolean; instructions?: string },
  ): Promise<void>;
  /**
   * `/memory`: runs the engine's command (its listing goes in the transcript; it makes the folder
   * and MEMORY.md), then shows the project's memory folder in the Files pane with MEMORY.md open.
   */
  openMemory(sessionId: SessionId): Promise<void>;

  // --- Transcript UI ---------------------------------------------------------------------------
  setItemOpen(sessionId: SessionId, itemId: string, open: boolean): void;
  setShownAgain(sessionId: SessionId, requestId: string, shown: boolean): void;
}

export interface AppStore extends AppState {
  actions: AppActions;
  /** The theme the window shows (set by the app shell from appearance + macOS). */
  resolvedTheme: ResolvedTheme;
}

// =============================================================================================
// Reducer
// =============================================================================================

/** What the reducer accepts: protocol events, plus the results of requests. */
export type ReducerInput =
  | { type: "event"; event: EngineEvent }
  /** Result of session.create / resume / fork: the session is open from here on. */
  | { type: "snapshot"; snapshot: SessionSnapshot }
  /** A `session.list` page: summaries of stored sessions. */
  | { type: "summaries"; sessions: SessionSummary[] }
  /** A `session.replay` page, applied in order through the same event path. */
  | { type: "replay"; sessionId: SessionId; events: EngineEvent[]; done: boolean }
  /** The session was deleted (`session.delete` succeeded): it leaves the state. */
  | { type: "deleted"; sessionId: SessionId }
  /** The answer of a command that answered at once. */
  | {
      type: "command-output";
      sessionId: SessionId;
      command: string;
      output: string;
    }
  /** The connection went away: running sessions are no longer known to be running. */
  | { type: "disconnected" };

/**
 * The part of the state the reducer owns. UI state, settings and layout are changed by actions
 * directly.
 */
export type EngineSlice = Pick<AppState, "projects" | "sessions" | "transcripts" | "pending">;

export type Reducer = (state: EngineSlice, input: ReducerInput) => EngineSlice;
