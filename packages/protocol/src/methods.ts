/**
 * Requests: methods a client calls on the engine, each with a params schema and a result schema.
 *
 * Long-running work never holds a request open. `session.prompt` resolves as soon as the turn is
 * accepted; the turn's progress and end arrive as events carrying its `turnId`.
 */
import { z } from "zod";
import * as autoModeRules from "./auto-mode-rules.ts";
import * as checkpoints from "./checkpoints.ts";
import {
  BackgroundTaskSchema,
  CommandInfoSchema,
  CompatReportSchema,
  ContextPrefixSchema,
  EffortSchema,
  ForkPointSchema,
  HookInfoSchema,
  ModelInfoSchema,
  PermissionModeSchema,
  PermissionResponseSchema,
  PlanResponseSchema,
  PromptSchema,
  QuestionResponseSchema,
  SessionIdSchema,
  SessionSummarySchema,
  SkillInfoSchema,
  TaskItemSchema,
  UsageSchema,
} from "./common.ts";
import * as dawgActivity from "./dawg-activity.ts";
import * as dawgGrants from "./dawg-grants.ts";
import * as dawgGroups from "./dawg-groups.ts";
import * as dawgJobs from "./dawg-jobs.ts";
import * as dawgMemory from "./dawg-memory.ts";
import * as dawgRuns from "./dawg-runs.ts";
import * as dawgTab from "./dawg-tab.ts";
import * as dawgTransfer from "./dawg-transfer.ts";
import * as dawgWorkspace from "./dawg-workspace.ts";
import * as dawgs from "./dawgs.ts";
import * as elicitation from "./elicitation.ts";
import { PendingRequestSchema, ReplayedEventsSchema } from "./events.ts";
import * as languageServers from "./language-servers.ts";
import * as mcp from "./mcp.ts";
import * as memory from "./memory.ts";
import * as pluginValues from "./plugin-values.ts";
import * as plugins from "./plugins.ts";
import * as presentation from "./presentation.ts";
import * as preview from "./preview.ts";
import * as pullRequests from "./pull-requests.ts";
import * as schedules from "./schedules.ts";
import * as structured from "./structured-output.ts";
import * as subagents from "./subagents.ts";
import * as workflows from "./workflows.ts";
import * as worktrees from "./worktrees.ts";

const IdSchema = z.string().min(1);
const AbsolutePathSchema = z.string().min(1);
/** Methods with nothing to return answer with an empty object, so fields can be added later. */
const EmptyResultSchema = z.object({});

// ---------------------------------------------------------------------------------------------
// initialize
// ---------------------------------------------------------------------------------------------

export const PeerInfoSchema = z.object({
  name: z.string().min(1),
  version: z.string(),
});
export type PeerInfo = z.infer<typeof PeerInfoSchema>;

/**
 * What the client can do. A client that cannot answer prompts (a headless run) turns them off,
 * and the engine then resolves such requests itself (a permission request is denied unless a rule
 * allows it).
 */
export const ClientCapabilitiesSchema = z
  .object({
    permissionPrompts: z.boolean().default(true),
    questions: z.boolean().default(true),
    planApproval: z.boolean().default(true),
    /** An MCP server's requests for input (form and URL modes); headless runs turn it off. */
    elicitation: z.boolean().default(true),
    /**
     * Added (Phase 5, round 9): the client acts on a session's browser preview (the app;
     * preview.ts). Absent or false: its sessions are not offered the preview tools.
     */
    preview: z.boolean().optional(),
    /**
     * Added (Phase 5, round 8): also send the events of the subagents (their own sessions) of the
     * sessions open on this connection, as `@dawg/sdk` turns them into messages. Off by default.
     */
    subagentEvents: z.boolean().optional(),
    /** Added (Phase 5, round 8): stream tool calls' input on `message.delta` (library.ts). */
    toolInputDeltas: z.boolean().optional(),
  })
  .prefault({});
export type ClientCapabilities = z.infer<typeof ClientCapabilitiesSchema>;

export const InitializeParamsSchema = z.object({
  /** The protocol version the client speaks. */
  protocolVersion: z.number().int().positive(),
  client: PeerInfoSchema,
  capabilities: ClientCapabilitiesSchema,
});

export const EngineCapabilitiesSchema = z.object({
  /** Methods the engine implements. Lets a client feature-detect additive changes. */
  methods: z.array(z.string()),
  /** Events the engine may send. */
  events: z.array(z.string()),
  /** Largest message the engine accepts, in characters of JSON. Null when unbounded. */
  maxMessageLength: z.number().int().positive().nullable(),
  /**
   * Added (Phase 5, round 9): this connection's name in `preview.requested.channel`, when it said
   * it has a preview (preview.ts). Absent otherwise.
   */
  previewChannel: z.string().min(1).optional(),
});
export type EngineCapabilities = z.infer<typeof EngineCapabilitiesSchema>;

export const InitializeResultSchema = z.object({
  /** Always equal to the version the client asked for; otherwise the engine answers with an error. */
  protocolVersion: z.number().int().positive(),
  engine: PeerInfoSchema,
  capabilities: EngineCapabilitiesSchema,
});

// ---------------------------------------------------------------------------------------------
// Opening sessions
// ---------------------------------------------------------------------------------------------

/** Everything a client needs to show an open session. Returned by create, resume and fork. */
export const SessionSnapshotSchema = z.object({
  session: SessionSummarySchema,
  modelInfo: ModelInfoSchema.nullable(),
  /** Directories added with `/add-dir` or settings (absolute), not counting `cwd`. */
  additionalDirectories: z.array(z.string()),
  tasks: z.array(TaskItemSchema),
  /** Null until the first model request. */
  usage: UsageSchema.nullable(),
  /** Requests waiting on the person, oldest first. */
  pending: z.array(PendingRequestSchema),
  /** The running turn, or null when idle. */
  activeTurnId: IdSchema.nullable(),
  /** Slash commands available in this session. */
  commands: z.array(CommandInfoSchema),
  /** The session's background commands, running and ended, oldest first. */
  background: z.array(BackgroundTaskSchema).default([]),
  /** Added (round 5): the session's status line as last run, or null when it has none. */
  statusLine: presentation.StatusLineSchema.nullable().optional(),
  /** Added (Phase 5, round 6): the session's pull request and CI status (pull-requests.ts). */
  pullRequest: pullRequests.PullRequestStatusSchema.nullable().optional(),
  /** Added (Phase 5, round 6): the session's scheduled prompts and loops (schedules.ts). */
  schedules: schedules.SchedulesStateSchema.optional(),
  /** Added (Phase 5, round 7): the session's workflow runs, oldest first (workflows.ts). */
  workflows: z.array(workflows.WorkflowRunSchema).optional(),
  /**
   * Added (0.1.1): the estimated tokens every request starts with, before any message: the
   * engine's system prompt, the instruction files and the definitions of the tools the session
   * is offered now. Clients warn with it when that leaves little of the window.
   */
  contextPrefix: ContextPrefixSchema.optional(),
  /**
   * Added (0.1.1): what the session started with, sized to its model: "full", or "lean" (fewer
   * instructions and tools, for a small model). Fixed while the session is open. A string rather
   * than an enum, so the engine can add a set without a new protocol version: clients show one
   * they do not know by its name. Absent for a dawg's chats and group chats, which have no set.
   */
  promptSet: z.string().min(1).optional(),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

export const SessionCreateParamsSchema = z.object({
  /** Working directory (absolute). */
  cwd: AbsolutePathSchema,
  /** The project the session belongs to, when `cwd` is a worktree of it. Defaults to `cwd`. */
  projectDir: AbsolutePathSchema.optional(),
  title: z.string().optional(),
  /** Defaults to the mode from settings. */
  mode: PermissionModeSchema.optional(),
  /** Defaults to the model from settings. */
  model: z.string().optional(),
  effort: EffortSchema.optional(),
  additionalDirectories: z.array(AbsolutePathSchema).optional(),
  /** Added (Phase 4, round 3): the session's own MCP servers, over every other definition. */
  mcpServers: mcp.McpSessionServersSchema.optional(),
  /** Added (Phase 4, round 3): only `mcpServers`, none of the project's or the person's. */
  strictMcpConfig: z.boolean().optional(),
  /** Added (Phase 4, round 4): the session's own agents (`--agents`), over every agent file. */
  agents: subagents.SessionAgentsSchema.optional(),
  /**
   * Added (Phase 4, round 5): run the session as this agent (`--agent`), over the `agent`
   * setting. InvalidParams when no agent of that name is defined. Round 5 (review): null runs it
   * as no agent, whatever the `agent` setting names (the New session dialog's "None").
   */
  agent: subagents.MainAgentNameSchema.nullable().optional(),
  /**
   * Added (Phase 4, round 5): the client sends the first prompt itself at once (`dawg --agent x
   * "task"`). An agent's `initialPrompt` then goes before that prompt; without this it is
   * submitted on its own as the session's first turn once the session is created.
   */
  promptFollows: z.boolean().optional(),
  /**
   * Added (Phase 5, round 7 follow-up): structured output for this opening (structured-output.ts).
   * Kept for `/clear`'s new session; never stored, so a later opening has it only if given again.
   */
  outputFormat: structured.OutputFormatSchema.optional(),
});

export const SessionResumeParamsSchema = z.object({
  sessionId: SessionIdSchema,
  /**
   * Added (Phase 4, round 4): MCP servers of this opening of the session, as `session.create`'s
   * (`--mcp-config` with `--resume` or `--continue`). A session keeps none from an earlier
   * opening. InvalidState when the session is open already.
   */
  mcpServers: mcp.McpSessionServersSchema.optional(),
  /** Added (Phase 4, round 4): only `mcpServers`, none of the project's or the person's. */
  strictMcpConfig: z.boolean().optional(),
  /**
   * Added (Phase 4, round 4): the session's own agents for this opening, as `session.create`'s
   * (`--agents` with `--resume` or `--continue`). Like `mcpServers`, none are kept from an
   * earlier opening.
   */
  agents: subagents.SessionAgentsSchema.optional(),
  /**
   * Added (Phase 5, round 7 follow-up): structured output for this opening, as `session.create`
   * takes it. InvalidState when the session is open already.
   */
  outputFormat: structured.OutputFormatSchema.optional(),
});

export const SessionForkParamsSchema = z.object({
  sessionId: SessionIdSchema,
  /** Defaults to the end: every finished turn. */
  point: ForkPointSchema.optional(),
  /** Defaults to the parent's title with a marker the engine chooses. */
  title: z.string().optional(),
  /** Defaults to the parent's working directory. */
  cwd: AbsolutePathSchema.optional(),
});

// ---------------------------------------------------------------------------------------------
// Managing stored sessions
// ---------------------------------------------------------------------------------------------

export const SessionListParamsSchema = z.object({
  /** Only sessions of this project. */
  projectDir: AbsolutePathSchema.optional(),
  /** Case-insensitive match on the title. */
  query: z.string().optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().positive().max(1000).optional(),
  /** `nextCursor` from the previous page. */
  cursor: z.string().optional(),
});

export const SessionListResultSchema = z.object({
  /** Newest activity first. */
  sessions: z.array(SessionSummarySchema),
  /** Null on the last page. */
  nextCursor: z.string().nullable(),
});

export const SessionRenameParamsSchema = z.object({
  sessionId: SessionIdSchema,
  title: z.string().min(1).max(200),
});

export const SessionArchiveParamsSchema = z.object({
  sessionId: SessionIdSchema,
  /** False unarchives. Defaults to true. */
  archived: z.boolean().optional(),
});

export const SessionSummaryResultSchema = z.object({
  session: SessionSummarySchema,
});

/**
 * Deletes a stored session for good: its transcript, events and side files. Works whether or not
 * the session is open. A running turn or compaction is interrupted first, and every connection
 * that had the session open gets `session.deleted` as its last event. Forks of it keep working.
 */
export const SessionDeleteParamsSchema = z.object({
  sessionId: SessionIdSchema,
});

// ---------------------------------------------------------------------------------------------
// Running a session
// ---------------------------------------------------------------------------------------------

export const SessionPromptParamsSchema = z.object({
  sessionId: SessionIdSchema,
  prompt: PromptSchema,
  /**
   * Added (round 8): true when the person typed the prompt themselves (the app's composer, the
   * interactive CLI). Only such a prompt may ask for a workflow with the `ultracode` keyword;
   * `-p`, scheduled prompts and SDK input leave it out.
   */
  typed: z.boolean().optional(),
});

export const SessionPromptResultSchema = z.object({
  /** Identifies the turn's events. */
  turnId: IdSchema,
});

export const SessionInterruptParamsSchema = z.object({
  sessionId: SessionIdSchema,
});

export const SessionInterruptResultSchema = z.object({
  /** False when no turn or compaction was running. */
  interrupted: z.boolean(),
});

export const SessionSetModeParamsSchema = z.object({
  sessionId: SessionIdSchema,
  mode: PermissionModeSchema,
  /**
   * Added (Phase 6, milestone 19): in a chat with a dawg, the mode is this session's alone, until it
   * closes, and nothing is written in the dawg's record: for a program, which changes no dawg. It is
   * never looser than the dawg's own mode, then or later: the answer's `mode` is the one the session
   * has, which may not be the one asked for. Nothing for any other session.
   */
  forSession: z.boolean().optional(),
});

export const SessionSetModeResultSchema = z.object({
  mode: PermissionModeSchema,
});

export const SessionSetModelParamsSchema = z.object({
  sessionId: SessionIdSchema,
  model: z.string().min(1),
});

export const SessionSetModelResultSchema = z.object({
  model: z.string(),
  modelInfo: ModelInfoSchema.nullable(),
  /** The effort after the change: reset to null when the new model does not accept the old one. */
  effort: EffortSchema.nullable(),
});

export const SessionSetEffortParamsSchema = z.object({
  sessionId: SessionIdSchema,
  /** Null returns to the model's default. */
  effort: EffortSchema.nullable(),
});

export const SessionSetEffortResultSchema = z.object({
  effort: EffortSchema.nullable(),
});

export const SessionCommandParamsSchema = z.object({
  sessionId: SessionIdSchema,
  /** Without the leading slash, for example "compact". */
  name: z.string().min(1),
  /** Everything after the name, as typed. */
  args: z.string().default(""),
});

export const SessionCommandResultSchema = z.object({
  /** Text to show, in Markdown, for commands that answer at once (`/help`, `/context`). */
  output: z.string().nullable(),
  /** Set when the command started a turn (for example `/init`); follow it through events. */
  turnId: IdSchema.nullable(),
  /** Set when the command opened another session (for example `/clear` or `/resume <id>`). */
  openedSession: SessionSnapshotSchema.nullable(),
});

// ---------------------------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------------------------

export const PermissionRespondParamsSchema = z.object({
  sessionId: SessionIdSchema,
  requestId: IdSchema,
  response: PermissionResponseSchema,
});

export const QuestionRespondParamsSchema = z.object({
  sessionId: SessionIdSchema,
  requestId: IdSchema,
  response: QuestionResponseSchema,
});

export const PlanRespondParamsSchema = z.object({
  sessionId: SessionIdSchema,
  requestId: IdSchema,
  response: PlanResponseSchema,
});

// ---------------------------------------------------------------------------------------------
// Background commands
// ---------------------------------------------------------------------------------------------

export const BackgroundOutputParamsSchema = z.object({
  sessionId: SessionIdSchema,
  taskId: IdSchema,
  /** Byte offset in the output to start at. 0 is the beginning. */
  offset: z.number().int().nonnegative().default(0),
  /** Most bytes to return; at most 1 MiB. */
  limit: z
    .number()
    .int()
    .positive()
    .max(1024 * 1024)
    .default(256 * 1024),
});

export const BackgroundOutputResultSchema = z.object({
  /** The output from `offset`, as plain text (terminal control sequences removed). */
  text: z.string(),
  /** Where the next read starts. */
  nextOffset: z.number().int().nonnegative(),
  /** Output written so far, in bytes. */
  totalBytes: z.number().int().nonnegative(),
  /** True when the command has ended and everything up to `totalBytes` was read. */
  done: z.boolean(),
});

export const BackgroundStopParamsSchema = z.object({
  sessionId: SessionIdSchema,
  taskId: IdSchema,
});

export const BackgroundStopResultSchema = z.object({
  /** False when it had already ended. */
  stopped: z.boolean(),
});

// ---------------------------------------------------------------------------------------------
// Projects: what a Claude Code setup holds, and consent for the code it supplies (Phase 4)
// ---------------------------------------------------------------------------------------------

export const ProjectInspectParamsSchema = z.object({
  /** An absolute folder, or null for only the person's own setup (their home). */
  projectDir: z.string().min(1).nullable(),
});

export const ProjectTrustParamsSchema = z.object({
  projectDir: z.string().min(1),
  /**
   * The `approval.hash` of the report the person looked at. The engine refuses a hash that no
   * longer matches the definitions on disk, so consent never covers code nobody saw.
   */
  hash: z.string().min(1),
  /** True to let the code run; false to take consent back. */
  approved: z.boolean(),
});

export const ProjectTrustResultSchema = z.object({
  approved: z.boolean(),
});

/** Settings → Hooks: every hook that applies to a project, or to the person's own files. */
export const HooksListParamsSchema = z.object({
  /** An absolute folder, or null for only the person's own settings files. */
  projectDir: z.string().min(1).nullable(),
});

export const HooksListResultSchema = z.object({
  projectDir: z.string().nullable(),
  /** In the order the settings files are read: the project's personal and shared files, then the person's. */
  hooks: z.array(HookInfoSchema),
  /** The settings file whose `disableAllHooks: true` turns every hook off, or null. */
  disabledBy: z.string().nullable(),
});

/** Turns one hook off or back on. Kept in dawg's data folder, never in a settings file. */
export const HooksSetEnabledParamsSchema = z.object({
  projectDir: z.string().min(1).nullable(),
  /** A `HookInfo.id` from `hooks.list`. An id that no longer names a hook is InvalidParams. */
  id: z.string().min(1),
  enabled: z.boolean(),
});

export const HooksSetEnabledResultSchema = z.object({
  enabled: z.boolean(),
});

/** Settings → Skills and commands: every skill and custom command a project's sessions get. */
export const ProjectSkillsParamsSchema = z.object({
  /** An absolute folder, or null for only the person's own (`~/.claude`, `~/.dawg`). */
  projectDir: z.string().min(1).nullable(),
});

export const ProjectSkillsResultSchema = z.object({
  projectDir: z.string().nullable(),
  /**
   * `skills/<name>/SKILL.md` files, those inside the project's folders and those not used
   * included, sorted by name, then where they come from (the person's first).
   */
  skills: z.array(SkillInfoSchema),
  /** Files under `commands/`, in the same order. */
  commands: z.array(SkillInfoSchema),
});

// ---------------------------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------------------------

export const SessionReplayParamsSchema = z.object({
  sessionId: SessionIdSchema,
  /** Return events with a greater `seq`. 0 replays the whole session. */
  afterSeq: z.number().int().nonnegative(),
  /** Most events to return. The engine may return fewer. */
  limit: z.number().int().positive().optional(),
});

export const SessionReplayResultSchema = z.object({
  /** Ascending by `seq`. Deltas of finished messages and progress of finished tools may be left out. */
  events: ReplayedEventsSchema,
  /** The session's latest `seq` when the response was written. */
  lastSeq: z.number().int().nonnegative(),
  /** True when `limit` cut the list short; ask again after the last returned `seq`. */
  hasMore: z.boolean(),
});

// ---------------------------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------------------------

/** Every request method, by name. The runtime source of truth for params and results. */
export const methods = {
  initialize: { params: InitializeParamsSchema, result: InitializeResultSchema },
  "session.create": { params: SessionCreateParamsSchema, result: SessionSnapshotSchema },
  "session.resume": { params: SessionResumeParamsSchema, result: SessionSnapshotSchema },
  "session.fork": { params: SessionForkParamsSchema, result: SessionSnapshotSchema },
  "session.list": { params: SessionListParamsSchema, result: SessionListResultSchema },
  "session.rename": { params: SessionRenameParamsSchema, result: SessionSummaryResultSchema },
  "session.archive": { params: SessionArchiveParamsSchema, result: SessionSummaryResultSchema },
  "session.delete": { params: SessionDeleteParamsSchema, result: EmptyResultSchema },
  "session.prompt": { params: SessionPromptParamsSchema, result: SessionPromptResultSchema },
  "session.interrupt": {
    params: SessionInterruptParamsSchema,
    result: SessionInterruptResultSchema,
  },
  "session.setMode": { params: SessionSetModeParamsSchema, result: SessionSetModeResultSchema },
  "session.setModel": { params: SessionSetModelParamsSchema, result: SessionSetModelResultSchema },
  "session.setEffort": {
    params: SessionSetEffortParamsSchema,
    result: SessionSetEffortResultSchema,
  },
  "session.command": { params: SessionCommandParamsSchema, result: SessionCommandResultSchema },
  "session.replay": { params: SessionReplayParamsSchema, result: SessionReplayResultSchema },
  "session.checkpoints": {
    params: checkpoints.SessionCheckpointsParamsSchema,
    result: checkpoints.SessionCheckpointsResultSchema,
  },
  "session.rewind": {
    params: checkpoints.SessionRewindParamsSchema,
    result: checkpoints.sessionRewindResultSchema(SessionSnapshotSchema),
  },
  "background.output": {
    params: BackgroundOutputParamsSchema,
    result: BackgroundOutputResultSchema,
  },
  "background.stop": { params: BackgroundStopParamsSchema, result: BackgroundStopResultSchema },
  "schedules.cancel": schedules.SchedulesCancelMethod,
  // Added in review (round 8): the composer's draft holds the turns the engine starts by itself.
  "schedules.hold": schedules.SchedulesHoldMethod,
  "subagent.stop": {
    params: subagents.SubagentStopParamsSchema,
    result: subagents.SubagentStopResultSchema,
  },
  "subagent.send": subagents.SubagentSendMethod,
  "workflow.cancel": workflows.WorkflowCancelMethod,
  "workflow.pause": workflows.WorkflowPauseMethod,
  "workflow.resume": workflows.WorkflowResumeMethod,
  "workflow.restartAgent": workflows.WorkflowRestartAgentMethod,
  "workflow.save": workflows.WorkflowSaveMethod,
  "project.inspect": { params: ProjectInspectParamsSchema, result: CompatReportSchema },
  "project.trust": { params: ProjectTrustParamsSchema, result: ProjectTrustResultSchema },
  // Round 9: a failed language server started again from Settings → Project setup.
  "lsp.restart": languageServers.LspRestartMethod,
  // Round 8: auto mode's rules for Settings → Permissions, as `dawg auto-mode` shows them.
  "autoMode.inspect": autoModeRules.AutoModeInspectMethod,
  "autoMode.critique": autoModeRules.AutoModeCritiqueMethod,
  "hooks.list": { params: HooksListParamsSchema, result: HooksListResultSchema },
  "hooks.setEnabled": {
    params: HooksSetEnabledParamsSchema,
    result: HooksSetEnabledResultSchema,
  },
  "worktreeHooks.create": worktrees.WorktreeHooksCreateMethod,
  "worktreeHooks.remove": worktrees.WorktreeHooksRemoveMethod,
  "project.skills": { params: ProjectSkillsParamsSchema, result: ProjectSkillsResultSchema },
  "project.subagents": {
    params: subagents.ProjectSubagentsParamsSchema,
    result: subagents.ProjectSubagentsResultSchema,
  },
  "subagent.create": {
    params: subagents.SubagentCreateParamsSchema,
    result: subagents.SubagentCreateResultSchema,
  },
  "mcp.list": { params: mcp.McpListParamsSchema, result: mcp.McpListResultSchema },
  "mcp.restart": { params: mcp.McpRestartParamsSchema, result: mcp.McpRestartResultSchema },
  "mcp.setEnabled": {
    params: mcp.McpSetEnabledParamsSchema,
    result: mcp.McpSetEnabledResultSchema,
  },
  "mcp.importPreview": {
    params: mcp.McpImportPreviewParamsSchema,
    result: mcp.McpImportPlanSchema,
  },
  "mcp.import": { params: mcp.McpImportParamsSchema, result: mcp.McpImportResultSchema },
  "mcp.session": { params: mcp.McpSessionParamsSchema, result: mcp.McpSessionResultSchema },
  "mcp.signIn": { params: mcp.McpSignInParamsSchema, result: mcp.McpSignInResultSchema },
  "mcp.signOut": { params: mcp.McpSignOutParamsSchema, result: mcp.McpSignOutResultSchema },
  "mcp.cancelSignIn": {
    params: mcp.McpCancelSignInParamsSchema,
    result: mcp.McpCancelSignInResultSchema,
  },
  "permission.respond": { params: PermissionRespondParamsSchema, result: EmptyResultSchema },
  "question.respond": { params: QuestionRespondParamsSchema, result: EmptyResultSchema },
  "plan.respond": { params: PlanRespondParamsSchema, result: EmptyResultSchema },
  "elicitation.respond": {
    params: elicitation.ElicitationRespondParamsSchema,
    result: EmptyResultSchema,
  },
  "memory.importPreview": {
    params: memory.MemoryImportPreviewParamsSchema,
    result: memory.MemoryImportPlanSchema,
  },
  "memory.import": {
    params: memory.MemoryImportParamsSchema,
    result: memory.MemoryImportResultSchema,
  },
  "outputStyles.list": {
    params: presentation.OutputStylesListParamsSchema,
    result: presentation.OutputStylesListResultSchema,
  },
  "outputStyles.select": {
    params: presentation.OutputStylesSelectParamsSchema,
    result: presentation.OutputStylesSelectResultSchema,
  },
  "pullRequest.status": pullRequests.PullRequestStatusMethod,
  "pullRequest.watch": pullRequests.PullRequestWatchMethod,
  "pullRequest.failedLog": pullRequests.PullRequestFailedLogMethod,
  // Round 9: the app's answer to the engine's preview.requested (preview.ts).
  "preview.respond": preview.PreviewRespondMethod,
  "plugins.list": plugins.PluginsListMethod,
  "plugins.preview": plugins.PluginsPreviewMethod,
  "plugins.install": plugins.PluginsInstallMethod,
  "plugins.update": plugins.PluginsUpdateMethod,
  "plugins.remove": plugins.PluginsRemoveMethod,
  "plugins.setEnabled": plugins.PluginsSetEnabledMethod,
  "plugins.approve": plugins.PluginsApproveMethod,
  "plugins.config": pluginValues.PluginsConfigMethod,
  "plugins.configure": pluginValues.PluginsConfigureMethod,
  "plugins.marketplaceAdd": plugins.MarketplaceAddMethod,
  "plugins.marketplaceUpdate": plugins.MarketplaceUpdateMethod,
  "plugins.marketplaceRemove": plugins.MarketplaceRemoveMethod,
  "plugins.marketplaceBrowse": plugins.MarketplaceBrowseMethod,
  // Phase 6, milestone 1: dawgs (dawgs.ts).
  "dawg.list": dawgs.DawgListMethod,
  "dawg.watch": dawgs.DawgWatchMethod,
  "dawg.get": dawgs.DawgGetMethod,
  "dawg.create": dawgs.DawgCreateMethod,
  "dawg.update": dawgs.DawgUpdateMethod,
  "dawg.setInstructions": dawgs.DawgSetInstructionsMethod,
  "dawg.delete": dawgs.DawgDeleteMethod,
  "dawg.startingRoles": dawgs.DawgStartingRolesMethod,
  // Phase 6, milestone 4: the roster's order, and pictures the person chose (dawg-tab.ts).
  "dawg.settings": dawgTab.DawgSettingsMethod,
  "dawg.setSettings": dawgTab.DawgSetSettingsMethod,
  "dawg.setPicture": dawgTab.DawgSetPictureMethod,
  "dawg.picture": dawgTab.DawgPictureMethod,
  // Phase 6, milestone 2: a dawg's chats. Opening one answers as opening any session does.
  "dawg.chats": dawgs.DawgChatsMethod,
  "dawg.openChat": { params: dawgs.DawgOpenChatParamsSchema, result: SessionSnapshotSchema },
  // Phase 6, milestone 5: a dawg's memory in the tab, and what the person says about themselves.
  "dawg.memory": dawgMemory.DawgMemoryMethod,
  "dawg.memory.read": dawgMemory.DawgMemoryReadMethod,
  "dawg.memory.write": dawgMemory.DawgMemoryWriteMethod,
  "dawg.memory.undo": dawgMemory.DawgMemoryUndoMethod,
  "dawg.about": dawgMemory.DawgAboutMethod,
  "dawg.setAbout": dawgMemory.DawgSetAboutMethod,
  // Phase 6, milestone 3: what a dawg may touch beside its own folder (dawg-grants.ts).
  "dawg.grant": dawgGrants.DawgGrantMethod,
  "dawg.revoke": dawgGrants.DawgRevokeMethod,
  // Phase 6, milestone 9: a dawg as files, and back through the card (dawg-transfer.ts).
  "dawg.export": dawgTransfer.DawgExportMethod,
  "dawg.importPreview": dawgTransfer.DawgImportPreviewMethod,
  // Phase 6, milestone 7: group chats (dawg-groups.ts). Opening one answers as opening a session.
  "dawg.group.list": dawgGroups.DawgGroupListMethod,
  "dawg.group.create": dawgGroups.DawgGroupCreateMethod,
  "dawg.group.update": dawgGroups.DawgGroupUpdateMethod,
  "dawg.group.delete": dawgGroups.DawgGroupDeleteMethod,
  "dawg.group.open": {
    params: dawgGroups.DawgGroupOpenParamsSchema,
    result: SessionSnapshotSchema,
  },
  "dawg.group.continue": dawgGroups.DawgGroupContinueMethod,
  // Phase 6, milestone 12: runs with nobody there (dawg-runs.ts).
  "dawg.send": dawgRuns.DawgSendMethod,
  "dawg.runs": dawgRuns.DawgRunsMethod,
  "dawg.stop": dawgRuns.DawgStopMethod,
  // Phase 6, milestone 13: reports the person has read (dawg-activity.ts).
  "dawg.markRead": dawgActivity.DawgMarkReadMethod,
  // Phase 6, milestone 17: a dawg's workspace and its copies of repositories (dawg-workspace.ts).
  "dawg.workspace": dawgWorkspace.DawgWorkspaceMethod,
  "dawg.clone.make": dawgWorkspace.DawgCloneMakeMethod,
  "dawg.clone.branch": dawgWorkspace.DawgCloneBranchMethod,
  "dawg.clone.diff": dawgWorkspace.DawgCloneDiffMethod,
  "dawg.clone.bring": dawgWorkspace.DawgCloneBringMethod,
  // Phase 6, milestone 15: a dawg's jobs, for the person's own client (dawg-jobs.ts).
  "dawg.jobs": dawgJobs.DawgJobsMethod,
  "dawg.job.update": dawgJobs.DawgJobUpdateMethod,
  "dawg.job.remove": dawgJobs.DawgJobRemoveMethod,
  "dawg.job.run": dawgJobs.DawgJobRunMethod,
} as const satisfies Record<string, { params: z.ZodType; result: z.ZodType }>;

export type MethodName = keyof typeof methods;
export const METHOD_NAMES = Object.keys(methods) as MethodName[];

type Def<M extends MethodName> = (typeof methods)[M];

/** Method name to params and result, as a client sees them: params it sends, results it gets. */
export type MethodMap = {
  [M in MethodName]: { params: z.input<Def<M>["params"]>; result: z.output<Def<M>["result"]> };
};

export type MethodParams<M extends MethodName> = MethodMap[M]["params"];
export type MethodResult<M extends MethodName> = MethodMap[M]["result"];
/** Params as a handler receives them: validated, unknown fields stripped, defaults filled. */
export type ParsedParams<M extends MethodName> = z.output<Def<M>["params"]>;
/** A result as a handler builds it, before it is validated and sent. */
export type ResultInput<M extends MethodName> = z.input<Def<M>["result"]>;

export function isMethodName(name: string): name is MethodName {
  return Object.hasOwn(methods, name);
}
