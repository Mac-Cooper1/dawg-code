/**
 * The types of `options.hooks`, as the Agent SDK's TypeScript reference names them
 * (code.claude.com/docs/en/agent-sdk/typescript, "Hook Types"), for the events dawg runs. Each
 * input is the JSON dawg gives a settings hook for that event; each output is read as a settings
 * hook's JSON output is (code.claude.com/docs/en/hooks, "JSON output"). README.md, "Hooks",
 * says what differs.
 */
import type { PermissionUpdate } from "./types.ts";

/**
 * The events a callback can be registered for: every event dawg runs hooks on. The Agent SDK's
 * PermissionDenied, Setup, TeammateIdle, TaskCreated, TaskCompleted and MessageDisplay are not
 * among them (a query naming one is refused); PreSkillShellCommand, from the hooks reference, is.
 */
export type HookEvent =
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PostToolBatch"
  | "Notification"
  | "UserPromptSubmit"
  | "UserPromptExpansion"
  | "SessionStart"
  | "SessionEnd"
  | "Stop"
  | "StopFailure"
  | "SubagentStart"
  | "SubagentStop"
  | "PreCompact"
  | "PostCompact"
  | "PreModelSwitch"
  | "PostModelSwitch"
  | "PermissionRequest"
  | "Elicitation"
  | "ElicitationResult"
  | "ConfigChange"
  | "DirectoryAdded"
  | "WorktreeCreate"
  | "WorktreeRemove"
  | "InstructionsLoaded"
  | "CwdChanged"
  | "FileChanged"
  | "PreSkillShellCommand";

/**
 * A hook callback. `toolUseID` is the call's id on the events about one tool call (the input's
 * `tool_use_id`). `signal` aborts when the callback's timeout passes, the turn is interrupted or
 * the query ends; after an `{ async: true }` answer with `asyncTimeout`, when that passes or the
 * query ends (without one, nothing aborts it after the answer).
 */
export type HookCallback = (
  input: HookInput,
  toolUseID: string | undefined,
  options: { signal: AbortSignal },
) => Promise<HookJSONOutput>;

/** One entry of an event's list in `options.hooks`. */
export interface HookCallbackMatcher {
  /**
   * Which occurrences of the event the callbacks run for, as a settings hook's matcher: the tool
   * name for tool events (`"Bash"`, `"Write|Edit"`, or a regular expression such as `"^mcp__"`),
   * the notification type, the session's source and so on. Omitted, empty or `"*"`: all of them.
   */
  matcher?: string;
  /** Run in parallel with every other hook that matches. */
  hooks: HookCallback[];
  /** Seconds each callback may take. Default as for a command hook: 600, and 30 on some events. */
  timeout?: number;
  /** `"block"`: a callback that throws, returns nothing usable or (on some events) times out blocks the action. */
  onFailure?: "continue" | "block";
}

// ---------------------------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------------------------

/** What every input has. */
export interface BaseHookInput {
  session_id: string;
  /** dawg's own transcript, in dawg's format. */
  transcript_path: string;
  cwd: string;
  permission_mode?: string;
  /** In a subagent's session (its tool events): the agent's id in the session, and its type. */
  agent_id?: string;
  agent_type?: string;
}

export interface PreToolUseHookInput extends BaseHookInput {
  hook_event_name: "PreToolUse";
  tool_name: string;
  tool_input: unknown;
  tool_use_id: string;
}

export interface PostToolUseHookInput extends BaseHookInput {
  hook_event_name: "PostToolUse";
  tool_name: string;
  tool_input: unknown;
  tool_response: unknown;
  tool_use_id: string;
  duration_ms?: number;
}

export interface PostToolUseFailureHookInput extends BaseHookInput {
  hook_event_name: "PostToolUseFailure";
  tool_name: string;
  tool_input: unknown;
  tool_use_id: string;
  error: string;
  is_interrupt?: boolean;
  duration_ms?: number;
}

export interface PostToolBatchToolCall {
  tool_name: string;
  tool_input: unknown;
  tool_use_id: string;
  tool_response?: unknown;
}

export interface PostToolBatchHookInput extends BaseHookInput {
  hook_event_name: "PostToolBatch";
  tool_calls: PostToolBatchToolCall[];
}

export interface NotificationHookInput extends BaseHookInput {
  hook_event_name: "Notification";
  message: string;
  title?: string;
  /** "permission_prompt", "idle_prompt", "elicitation_dialog", "elicitation_response"... */
  notification_type: string;
}

export interface UserPromptSubmitHookInput extends BaseHookInput {
  hook_event_name: "UserPromptSubmit";
  prompt: string;
}

export interface UserPromptExpansionHookInput extends BaseHookInput {
  hook_event_name: "UserPromptExpansion";
  expansion_type: "slash_command" | "mcp_prompt";
  command_name: string;
  command_args: string;
  command_source?: string;
  prompt: string;
}

export interface SessionStartHookInput extends BaseHookInput {
  hook_event_name: "SessionStart";
  source: "startup" | "resume" | "clear" | "compact" | "fork";
  model?: string;
}

export interface SessionEndHookInput extends BaseHookInput {
  hook_event_name: "SessionEnd";
  reason: "clear" | "resume" | "logout" | "prompt_input_exit" | "other";
}

export interface StopHookInput extends BaseHookInput {
  hook_event_name: "Stop";
  stop_hook_active: boolean;
  last_assistant_message?: string;
  /** Round 8: what can wake the session: its scheduled tasks, loops and durable tasks. */
  session_crons?: SessionCronSummary[];
}

/** Round 8: one entry of Stop's and SubagentStop's `session_crons`. */
export interface SessionCronSummary {
  id: string;
  /** A cron expression; a loop's one-shot wakeup gets the one of its time. */
  schedule: string;
  recurring: boolean;
  /** At most 1,000 characters, then `… [+N chars]`. */
  prompt: string;
}

export interface StopFailureHookInput extends BaseHookInput {
  hook_event_name: "StopFailure";
  /** "rate_limit", "server_error", "invalid_request" and the reference's other names. */
  error: string;
  error_details?: string;
  last_assistant_message?: string;
}

export interface SubagentStartHookInput extends BaseHookInput {
  hook_event_name: "SubagentStart";
  agent_id: string;
  agent_type: string;
}

export interface SubagentStopHookInput extends BaseHookInput {
  hook_event_name: "SubagentStop";
  stop_hook_active: boolean;
  agent_id: string;
  agent_transcript_path: string;
  agent_type: string;
  last_assistant_message?: string;
  /** Round 8: the parent session's, as for Stop. */
  session_crons?: SessionCronSummary[];
}

export interface PreCompactHookInput extends BaseHookInput {
  hook_event_name: "PreCompact";
  trigger: "manual" | "auto";
  custom_instructions: string | null;
}

export interface PostCompactHookInput extends BaseHookInput {
  hook_event_name: "PostCompact";
  trigger: "manual" | "auto";
  compact_summary: string;
}

interface ModelSwitchFields {
  from_model: string;
  to_model: string;
  requested_model: string | null;
  source: "command" | "picker" | "sdk" | "auto" | "resume";
  context_tokens: number;
  prompt_cache_warm: boolean;
  /** Local models keep no priced cache: always "5m". */
  cache_ttl: "5m" | "1h";
  /** Always 0. */
  estimated_cache_write_usd: number;
  /** Always "default". */
  pricing: "configured" | "catalog" | "default";
}

export interface PreModelSwitchHookInput extends BaseHookInput, ModelSwitchFields {
  hook_event_name: "PreModelSwitch";
}

export interface PostModelSwitchHookInput extends BaseHookInput, ModelSwitchFields {
  hook_event_name: "PostModelSwitch";
}

export interface PermissionRequestHookInput extends BaseHookInput {
  hook_event_name: "PermissionRequest";
  tool_name: string;
  tool_input: unknown;
  permission_suggestions?: PermissionUpdate[];
}

export interface ElicitationHookInput extends BaseHookInput {
  hook_event_name: "Elicitation";
  mcp_server_name: string;
  message: string;
  mode?: "form" | "url";
  url?: string;
  elicitation_id?: string;
  requested_schema?: Record<string, unknown>;
}

export interface ElicitationResultHookInput extends BaseHookInput {
  hook_event_name: "ElicitationResult";
  mcp_server_name: string;
  elicitation_id?: string;
  mode?: "form" | "url";
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}

export interface ConfigChangeHookInput extends BaseHookInput {
  hook_event_name: "ConfigChange";
  source: "user_settings" | "project_settings" | "local_settings" | "policy_settings" | "skills";
  file_path?: string;
}

export interface InstructionsLoadedHookInput extends BaseHookInput {
  hook_event_name: "InstructionsLoaded";
  file_path: string;
  memory_type: "User" | "Project" | "Local" | "Managed";
  load_reason: "session_start" | "nested_traversal" | "path_glob_match" | "include" | "compact";
  globs?: string[];
  trigger_file_path?: string;
  parent_file_path?: string;
}

export interface DirectoryAddedHookInput extends BaseHookInput {
  hook_event_name: "DirectoryAdded";
  directory: string;
  source: string;
}

export interface WorktreeCreateHookInput extends BaseHookInput {
  hook_event_name: "WorktreeCreate";
  name: string;
}

export interface WorktreeRemoveHookInput extends BaseHookInput {
  hook_event_name: "WorktreeRemove";
  worktree_path: string;
}

export interface CwdChangedHookInput extends BaseHookInput {
  hook_event_name: "CwdChanged";
  old_cwd: string;
  new_cwd: string;
}

export interface FileChangedHookInput extends BaseHookInput {
  hook_event_name: "FileChanged";
  file_path: string;
  event: "change" | "add" | "unlink";
}

/** dawg's addition, from the hooks reference: a skill's inline shell command, before it runs. */
export interface PreSkillShellCommandHookInput extends BaseHookInput {
  hook_event_name: "PreSkillShellCommand";
  tool_name: "Bash";
  tool_input: { command: string };
  tool_use_id: string;
  command_name: string;
  command_source: string;
  invoked_by: "user" | "claude" | "other";
}

export type HookInput =
  | PreToolUseHookInput
  | PostToolUseHookInput
  | PostToolUseFailureHookInput
  | PostToolBatchHookInput
  | NotificationHookInput
  | UserPromptSubmitHookInput
  | UserPromptExpansionHookInput
  | SessionStartHookInput
  | SessionEndHookInput
  | StopHookInput
  | StopFailureHookInput
  | SubagentStartHookInput
  | SubagentStopHookInput
  | PreCompactHookInput
  | PostCompactHookInput
  | PreModelSwitchHookInput
  | PostModelSwitchHookInput
  | PermissionRequestHookInput
  | ElicitationHookInput
  | ElicitationResultHookInput
  | ConfigChangeHookInput
  | InstructionsLoadedHookInput
  | DirectoryAddedHookInput
  | WorktreeCreateHookInput
  | WorktreeRemoveHookInput
  | CwdChangedHookInput
  | FileChangedHookInput
  | PreSkillShellCommandHookInput;

// ---------------------------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------------------------

/** "Go on without me": the action does not wait, and nothing in the answer counts. */
export interface AsyncHookJSONOutput {
  async: true;
  /** Milliseconds the callback's `signal` stays live for its background work. Default: until the query ends. */
  asyncTimeout?: number;
}

/**
 * The answer, read as a settings hook's JSON output is: `{}` decides nothing. Each event reads
 * the fields its section of the hooks reference lists, and ignores the rest.
 */
export interface SyncHookJSONOutput {
  /** false: stop after this hook, with `stopReason` for the person. */
  continue?: boolean;
  /** Accepted; dawg shows no hook output to hide. */
  suppressOutput?: boolean;
  stopReason?: string;
  /** "block" where the event takes a top-level block; "approve" is PreToolUse's old allow. */
  decision?: "approve" | "block";
  /** A warning for the person, in the hook's report. */
  systemMessage?: string;
  reason?: string;
  hookSpecificOutput?:
    | {
        hookEventName: "PreToolUse";
        permissionDecision?: "allow" | "deny" | "ask";
        permissionDecisionReason?: string;
        /** The whole new input, checked against the tool's schema and the permission rules. */
        updatedInput?: Record<string, unknown>;
        additionalContext?: string;
      }
    | { hookEventName: "UserPromptSubmit"; additionalContext?: string; sessionTitle?: string }
    | { hookEventName: "UserPromptExpansion"; additionalContext?: string }
    | {
        hookEventName: "SessionStart";
        additionalContext?: string;
        sessionTitle?: string;
        watchPaths?: string[];
      }
    | {
        hookEventName: "PreModelSwitch";
        permissionDecision?: "allow" | "deny" | "ask";
        permissionDecisionReason?: string;
      }
    | { hookEventName: "PostModelSwitch"; additionalContext?: string }
    | { hookEventName: "SubagentStart"; additionalContext?: string }
    | {
        hookEventName: "PostToolUse";
        additionalContext?: string;
        /**
         * The result the model gets instead of the tool's: a string, content blocks, or an
         * object in the shape of the call's `tool_response` (a command's `stdout`, a file's
         * `content`); any other value is given as JSON. The tool has already run.
         */
        updatedToolOutput?: unknown;
        /** @deprecated Use `updatedToolOutput`. The same, for MCP tools only. */
        updatedMCPToolOutput?: unknown;
      }
    | { hookEventName: "PostToolUseFailure"; additionalContext?: string }
    | { hookEventName: "PostToolBatch"; additionalContext?: string }
    | { hookEventName: "Stop"; additionalContext?: string }
    | { hookEventName: "SubagentStop"; additionalContext?: string }
    | { hookEventName: "Notification"; additionalContext?: string }
    | {
        hookEventName: "PermissionRequest";
        decision:
          | {
              behavior: "allow";
              updatedInput?: Record<string, unknown>;
              updatedPermissions?: PermissionUpdate[];
            }
          | { behavior: "deny"; message?: string; interrupt?: boolean };
      }
    | {
        hookEventName: "Elicitation" | "ElicitationResult";
        action?: "accept" | "decline" | "cancel";
        content?: Record<string, unknown>;
      }
    | { hookEventName: "CwdChanged" | "FileChanged"; watchPaths?: string[] }
    | { hookEventName: "WorktreeCreate"; worktreePath: string }
    | {
        hookEventName: "PreSkillShellCommand";
        permissionDecision?: "allow" | "deny" | "ask";
        permissionDecisionReason?: string;
      };
}

export type HookJSONOutput = AsyncHookJSONOutput | SyncHookJSONOutput;
