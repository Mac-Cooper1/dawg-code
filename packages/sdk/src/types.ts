/**
 * The public types of `@dawg/sdk`, in dawg's own words. They follow the shapes the Claude Agent
 * SDK documents for TypeScript (code.claude.com/docs/en/agent-sdk/typescript) wherever those
 * apply to a local engine, so code written for it ports with few changes. What dawg adds is under
 * `Options.dawg` and in the `dawg_event` message; README.md lists the differences.
 */
import type { DawgState, SessionEvent as EngineEvent, PermissionMode } from "@dawg/protocol";
import type { HookCallbackMatcher, HookEvent } from "./hook-types.ts";

export type { EngineEvent, PermissionMode };

// ---------------------------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------------------------

export interface TextBlock {
  type: "text";
  text: string;
}

/** The model's reasoning, when it gave any. Local models sign nothing: `signature` is "". */
export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  /** The call's id; the matching `tool_result` carries it as `tool_use_id`. */
  id: string;
  /** As permission rules name it: `Bash`, `mcp__weather__get_temperature`. */
  name: string;
  input: Record<string, unknown>;
}

export interface ImageBlock {
  type: "image";
  source: { type: "base64"; media_type: string; data: string };
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  /** What the model was given as the result. */
  content: (TextBlock | ImageBlock)[];
  is_error: boolean;
}

export type AssistantContentBlock = TextBlock | ThinkingBlock | ToolUseBlock;
export type UserContentBlock = TextBlock | ImageBlock | ToolResultBlock;

/** Tokens of one reply. dawg's endpoints report no cache writes: that figure is always 0. */
export interface MessageUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/** One reply of the model, in the Messages API's shape. */
export interface AssistantMessageBody {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: AssistantContentBlock[];
  stop_reason: "end_turn" | "tool_use" | null;
  stop_sequence: null;
  usage: MessageUsage;
}

export interface UserMessageBody {
  role: "user";
  content: string | UserContentBlock[];
}

// ---------------------------------------------------------------------------------------------
// Messages a query yields
// ---------------------------------------------------------------------------------------------

/**
 * Part of a reply. dawg yields one assistant message for the reply's text and reasoning, then one
 * per tool call as the call starts, all with the same `message.id`.
 */
export interface SDKAssistantMessage {
  type: "assistant";
  uuid: string;
  session_id: string;
  message: AssistantMessageBody;
  /**
   * Null in the main conversation. A subagent's message carries the id of the call that gave it
   * its task (`Agent`, `SendMessage`, `Skill`, or the `Workflow` call whose run started it).
   */
  parent_tool_use_id: string | null;
  /** A subagent's message: its id in the session ("agent-1"). Absent in the main conversation. */
  agent_id?: string;
}

/**
 * A user message: in a query's output, the result of one tool call (`tool_result`); as streaming
 * input, a prompt.
 */
export interface SDKUserMessage {
  type: "user";
  uuid?: string;
  session_id?: string;
  message: UserMessageBody;
  parent_tool_use_id: string | null;
  isSynthetic?: boolean;
  /** For a tool result: dawg's own view of it (the protocol's `display`), or null. */
  tool_use_result?: unknown;
  /** A subagent's message: its id in the session. */
  agent_id?: string;
  /**
   * With `extraArgs: { "replay-user-messages": null }`: a prompt the session took, given back
   * with `uuid` its file checkpoint's id (what `rewindFiles()` takes).
   */
  isReplay?: boolean;
}

/** The first message of a query, once its session is open. */
export interface SDKSystemMessage {
  type: "system";
  subtype: "init";
  uuid: string;
  session_id: string;
  /** No key is managed for a local model: always "none". */
  apiKeySource: "none";
  /** dawg's version (there is no Claude Code here). */
  claude_code_version: string;
  cwd: string;
  /** The session's tools, as the model and permission rules name them. */
  tools: string[];
  mcp_servers: { name: string; status: string }[];
  model: string;
  permissionMode: PermissionMode;
  slash_commands: string[];
  /** The session's output style; "default" when it has none. */
  output_style: string;
  skills: string[];
  /** The `plugins` option's plugins that loaded, by name and folder. */
  plugins: { name: string; path: string }[];
  /** The `plugins` option's folders that did not load, and why. Absent when none failed. */
  plugin_errors?: { path: string; error: string }[];
  /** The reasoning effort the session runs at, when it has one. */
  effort?: string;
}

/** A stream event of a reply, with `includePartialMessages`. Main session only. */
export interface SDKPartialAssistantMessage {
  type: "stream_event";
  event: StreamEvent;
  parent_tool_use_id: null;
  uuid: string;
  session_id: string;
}

export type StreamEvent =
  | { type: "message_start"; message: AssistantMessageBody }
  | {
      type: "content_block_start";
      index: number;
      content_block:
        | { type: "text"; text: string }
        | { type: "thinking"; thinking: string }
        /** A tool call; its input follows as `input_json_delta` pieces. */
        | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };
    }
  | {
      type: "content_block_delta";
      index: number;
      delta:
        | { type: "text_delta"; text: string }
        | { type: "thinking_delta"; thinking: string }
        | { type: "input_json_delta"; partial_json: string };
    }
  | { type: "content_block_stop"; index: number }
  | {
      type: "message_delta";
      delta: { stop_reason: "end_turn" | "tool_use" | null; stop_sequence: null };
      usage: { output_tokens: number };
    }
  | { type: "message_stop" };

/** The conversation was compacted: what came before is now a summary. */
export interface SDKCompactBoundaryMessage {
  type: "system";
  subtype: "compact_boundary";
  uuid: string;
  session_id: string;
  compact_metadata: { trigger: "manual" | "auto"; pre_tokens: number };
}

/** Tokens over one prompt's turn. */
export interface ResultUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/** Per model. Nothing is billed: `costUSD` is always 0. */
export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  webSearchRequests: number;
  costUSD: number;
  contextWindow: number;
  /** Not reported by dawg's endpoints: 0. */
  maxOutputTokens: number;
}

/** A call that was refused, by a rule, the mode, or `canUseTool`. */
export interface SDKPermissionDenial {
  tool_name: string;
  tool_use_id: string;
  tool_input: Record<string, unknown>;
}

interface ResultFields {
  type: "result";
  uuid: string;
  session_id: string;
  duration_ms: number;
  /** dawg does not time model requests apart from the rest of a turn: the same as `duration_ms`. */
  duration_api_ms: number;
  is_error: boolean;
  /** Model requests the turn made. */
  num_turns: number;
  stop_reason: string | null;
  /** A local model costs nothing per token: always 0. */
  total_cost_usd: number;
  usage: ResultUsage;
  modelUsage: Record<string, ModelUsage>;
  permission_denials: SDKPermissionDenial[];
}

/** The end of one prompt's turn. */
export type SDKResultMessage =
  | (ResultFields & {
      subtype: "success";
      result: string;
      /** With `outputFormat`: the answer, which matched the schema. */
      structured_output?: unknown;
    })
  | (ResultFields & {
      /**
       * `error_max_turns`: the turn reached `maxTurns`. `error_max_structured_output_retries`: no
       * answer matched `outputFormat`'s schema in the attempts allowed. Otherwise it failed or was
       * interrupted.
       */
      subtype: "error_max_turns" | "error_max_structured_output_retries" | "error_during_execution";
      errors: string[];
    });

/**
 * With `includeHookEvents`: a hook is running. dawg reports a hook once it has run, so this comes
 * just before its `hook_response`.
 */
export interface SDKHookStartedMessage {
  type: "system";
  subtype: "hook_started";
  hook_id: string;
  /** The event, and for a tool event the tool: "PostToolUse:Bash". */
  hook_name: string;
  hook_event: string;
  uuid: string;
  session_id: string;
}

/** Documented for a hook's output as it runs; dawg does not send it (see README.md). */
export interface SDKHookProgressMessage {
  type: "system";
  subtype: "hook_progress";
  hook_id: string;
  hook_name: string;
  hook_event: string;
  stdout: string;
  stderr: string;
  output: string;
  uuid: string;
  session_id: string;
}

/** With `includeHookEvents`: how a hook went. */
export interface SDKHookResponseMessage {
  type: "system";
  subtype: "hook_response";
  hook_id: string;
  hook_name: string;
  hook_event: string;
  /** What the hook said (its reason or message), cut short; "" when it said nothing. */
  output: string;
  /** dawg keeps no hook's standard output apart: always "". */
  stdout: string;
  /** For a hook that blocked or failed: what it said. Otherwise "". */
  stderr: string;
  exit_code?: number;
  /** "cancelled" for a hook that timed out. */
  outcome: "success" | "error" | "cancelled";
  uuid: string;
  session_id: string;
}

/** A notice for the app, not the model: a hook callback that failed (`tag` "hook_callback_failed"). */
export interface SDKInformationalMessage {
  type: "system";
  subtype: "informational";
  content: string;
  level: "info" | "notice" | "suggestion" | "warning";
  tool_use_id?: string;
  prevent_continuation?: boolean;
  tag?: string;
  uuid: string;
  session_id: string;
}

/** dawg's addition, with `dawg.includeEvents`: one of the engine's own protocol events. */
export interface SDKDawgEventMessage {
  type: "dawg_event";
  uuid: string;
  session_id: string;
  event: EngineEvent;
}

export type SDKMessage =
  | SDKAssistantMessage
  | SDKUserMessage
  | SDKResultMessage
  | SDKSystemMessage
  | SDKPartialAssistantMessage
  | SDKCompactBoundaryMessage
  | SDKHookStartedMessage
  | SDKHookProgressMessage
  | SDKHookResponseMessage
  | SDKInformationalMessage
  | SDKDawgEventMessage;

// ---------------------------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------------------------

export type PermissionBehavior = "allow" | "deny" | "ask";

/**
 * Where an update goes. dawg writes only under `.dawg`: rules for any settings file are saved to
 * the project's `.dawg/settings.local.json`. Rules for "session" or "cliArg" are not saved: the
 * call is allowed once.
 */
export type PermissionUpdateDestination =
  | "userSettings"
  | "projectSettings"
  | "localSettings"
  | "session"
  | "cliArg";

export interface PermissionRuleValue {
  toolName: string;
  ruleContent?: string;
}

/**
 * A change to permissions. dawg applies `addRules` with behavior "allow" (saved as "allow
 * always" rules) and `setMode`; it ignores the others.
 */
export type PermissionUpdate =
  | {
      type: "addRules" | "replaceRules" | "removeRules";
      rules: PermissionRuleValue[];
      behavior: PermissionBehavior;
      destination: PermissionUpdateDestination;
    }
  | { type: "setMode"; mode: PermissionMode; destination: PermissionUpdateDestination }
  | {
      type: "addDirectories" | "removeDirectories";
      directories: string[];
      destination: PermissionUpdateDestination;
    };

export type PermissionResult =
  | {
      behavior: "allow";
      /** Run the call with this input; checked against the tool's schema and deny rules. */
      updatedInput?: Record<string, unknown>;
      updatedPermissions?: PermissionUpdate[];
      toolUseID?: string;
    }
  | {
      behavior: "deny";
      /** Told to the model. */
      message: string;
      /** Also stop the turn. */
      interrupt?: boolean;
      toolUseID?: string;
    };

/**
 * Asked only for calls dawg would otherwise ask the person about; the rules and the mode decide
 * the rest first. Also asked for `AskUserQuestion` and `ExitPlanMode` (see README.md).
 */
export type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: {
    /** Aborted when the request no longer needs an answer (the turn ended, the query closed). */
    signal: AbortSignal;
    /** "Allow always" rules that would cover this call, as permission updates. */
    suggestions?: PermissionUpdate[];
    /** Why dawg asks, in a sentence. */
    decisionReason?: string;
    toolUseID: string;
    /** Set when a subagent makes the call: its id in the session ("agent-1"). */
    agentID?: string;
    requestId: string;
  },
) => Promise<PermissionResult>;

// ---------------------------------------------------------------------------------------------
// MCP servers and in-process tools
// ---------------------------------------------------------------------------------------------

export interface McpStdioServerConfig {
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface McpSSEServerConfig {
  type: "sse";
  url: string;
  headers?: Record<string, string>;
}

export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
}

/** Made by `createSdkMcpServer`: tools that run in this process. */
export interface McpSdkServerConfigWithInstance {
  type: "sdk";
  name: string;
  /** dawg's own server object. Treat it as opaque. */
  instance: SdkMcpServer;
}

export type McpServerConfig =
  | McpStdioServerConfig
  | McpSSEServerConfig
  | McpHttpServerConfig
  | McpSdkServerConfigWithInstance;

/** The server object of `createSdkMcpServer`. Opaque: its members are dawg's. */
export interface SdkMcpServer {
  readonly name: string;
  readonly version: string;
}

/** A tool's result, as MCP's `CallToolResult` has it. */
export interface CallToolResult {
  content: (
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
    | { type: "audio"; data: string; mimeType: string }
    | {
        type: "resource";
        resource: { uri: string; mimeType?: string; text?: string; blob?: string };
      }
    | { type: "resource_link"; uri: string; name: string; description?: string; mimeType?: string }
  )[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** MCP's hints about a tool. Metadata only: they change no permission. */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * The parts of a Standard Schema (standardschema.dev) dawg uses: zod 4 schemas have them, and so
 * do other libraries that convert to JSON Schema. `tool()` needs both validation and conversion.
 */
export interface StandardSchemaLike<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
    readonly jsonSchema?: {
      readonly input: (options: { readonly target: string }) => Record<string, unknown>;
    };
  };
}

export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | {
      readonly issues: ReadonlyArray<{
        readonly message: string;
        readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
      }>;
    };

/** A tool's input schema: an object of field schemas (a zod raw shape), or one object schema. */
export type ToolInputSchema = Readonly<Record<string, StandardSchemaLike>> | StandardSchemaLike;

type OutputOf<S> = S extends StandardSchemaLike<unknown, infer O> ? O : never;
type OptionalKeys<S> = {
  [K in keyof S]-?: undefined extends OutputOf<S[K]> ? K : never;
}[keyof S];
type Flatten<T> = { [K in keyof T]: T[K] } & {};

/** The arguments a handler receives for an input schema. */
export type InferToolInput<S extends ToolInputSchema> = S extends StandardSchemaLike
  ? OutputOf<S>
  : Flatten<
      { [K in Exclude<keyof S, OptionalKeys<S>>]: OutputOf<S[K]> } & {
        [K in OptionalKeys<S>]?: OutputOf<S[K]>;
      }
    >;

export interface ToolExtra {
  /** Aborted when the call is cancelled (the turn was interrupted, the query closed). */
  signal: AbortSignal;
}

/** Made by `tool()`. */
export interface SdkMcpToolDefinition<S extends ToolInputSchema = ToolInputSchema> {
  name: string;
  description: string;
  inputSchema: S;
  // A method, so a list of tools with different schemas is one SdkMcpToolDefinition[].
  handler(args: InferToolInput<S>, extra: ToolExtra): Promise<CallToolResult>;
  annotations?: ToolAnnotations;
}

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

/** dawg reads every source; see `Options.settingSources`. */
export type SettingSource = "user" | "project" | "local";

/** A subagent for this query, as `--agents` takes one. */
export interface AgentDefinition {
  /** When the model should use it. */
  description: string;
  /** Its instructions. */
  prompt: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  mcpServers?: unknown[];
  skills?: string[];
  initialPrompt?: string;
  maxTurns?: number;
  background?: boolean;
  memory?: "user" | "project" | "local";
  effort?: string;
  /** `bypassPermissions` needs `allowDangerouslySkipPermissions: true`, or the query is refused. */
  permissionMode?: PermissionMode;
}

/**
 * A string (or strings, joined by blank lines) takes the place of dawg's own instructions, as a
 * subagent's prompt does: what dawg says about its tools, the project's instruction files,
 * skills, MCP servers' instructions and memory still follow. The preset keeps dawg's own
 * instructions and puts `append` last. Subagents keep their own prompts either way. A new
 * session with a `systemPrompt` runs as no agent, whatever agent the settings name.
 */
export type SystemPromptOption =
  | string
  | string[]
  | { type: "custom"; prompt: string | string[] }
  /** dawg's own instructions, with `append` after them. "claude_code" is accepted for ports. */
  | { type: "preset"; preset: "dawg" | "claude_code"; append?: string };

/** Structured output: each prompt's answer is a JSON object that follows the schema (draft-07). */
export interface JsonSchemaOutputFormat {
  type: "json_schema";
  schema: Record<string, unknown>;
}

export type OutputFormat = JsonSchemaOutputFormat;

/** Claude Code's effort levels; each is mapped onto the levels the model offers. */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * How much the model reasons. dawg's models take an effort level rather than a token budget, so
 * this is mapped onto one (README.md): "adaptive" leaves the model's default, "enabled" picks a
 * level by `budgetTokens`, and "disabled" picks the lowest level the model offers.
 */
export type ThinkingConfig =
  | { type: "adaptive"; display?: "summarized" | "omitted" }
  | { type: "enabled"; budgetTokens?: number; display?: "summarized" | "omitted" }
  | { type: "disabled" };

/** The `tools` preset: every built-in tool. "claude_code" is accepted for ports. */
export interface ToolsPreset {
  type: "preset";
  preset: "dawg" | "claude_code";
}

/** A plugin folder for this query alone, as `--plugin-dir` takes one. */
export interface SdkPluginConfig {
  type: "local";
  /** The plugin's folder, absolute or relative to `cwd`. Read, never written. */
  path: string;
  /** Leave out the plugin's MCP servers. */
  skipMcpDiscovery?: boolean;
}

/**
 * The `settings` option: settings for this query, over the user's, the project's and the local
 * files (the flag settings level). dawg applies the keys README.md lists; one it cannot apply that
 * would limit or add to what runs is refused, and the rest are reported on `stderr`.
 */
export interface Settings {
  permissions?: {
    allow?: string[];
    deny?: string[];
    defaultMode?: PermissionMode;
    additionalDirectories?: string[];
    disableBypassPermissionsMode?: "disable";
    [key: string]: unknown;
  };
  env?: Record<string, string>;
  model?: string;
  effortLevel?: EffortLevel;
  [key: string]: unknown;
}

/** An MCP server asks for input (MCP elicitation), for `onElicitation` to answer. */
export interface ElicitationRequest {
  /** The server that asks, as the session names it. */
  serverName: string;
  /** What the server says it needs, in its own words. */
  message: string;
  /** "form": fill in `requestedSchema`'s fields. "url": open `url` and finish there. */
  mode: "form" | "url";
  /** For "url": the page to open (the server's, never dawg's). */
  url?: string;
  /** For "url": the server's id for the request. */
  elicitationId?: string;
  /** For "form": the fields, as the flat JSON Schema MCP's elicitation uses. */
  requestedSchema?: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
}

/** The answer: accepted with the form's values, declined, or cancelled. */
export interface ElicitationResult {
  action: "accept" | "decline" | "cancel";
  /** For "accept" in form mode: a value for each field, of the field's type. */
  content?: Record<string, string | number | boolean | string[]>;
}

/** Answers MCP servers' requests for input. Without it, they are declined. */
export type OnElicitation = (
  request: ElicitationRequest,
  options: {
    /** Aborted when the request no longer needs an answer (the turn ended, the query closed). */
    signal: AbortSignal;
  },
) => Promise<ElicitationResult>;

/** dawg's own options: where the model comes from, consent, and what else to see. */
export interface DawgOptions {
  /**
   * Phase 6, milestone 19: talk with this dawg, by its handle (`rex` or `@rex`): the query runs in a
   * new chat of it, in the chat `resume` names, or with `continue` in its latest one. It is the dawg
   * the person set up: its instructions, home, tools, grants, rules and mode hold, and nothing here
   * widens or changes them. `listDawgs()` lists the handles.
   */
  handle?: string;
  /**
   * An OpenAI-compatible root, such as `http://127.0.0.1:8080/v1`. Default `DAWG_ENDPOINT` from
   * `env`. Give this or `modelFile`.
   */
  endpoint?: string;
  /** The endpoint's key. Default `DAWG_API_KEY` from `env`. Never passed to tools. */
  apiKey?: string;
  /** A GGUF file to run with the bundled runtime (llama-server) instead of an endpoint. */
  modelFile?: string;
  /** Context window for `modelFile`, in tokens. Default 32,768. */
  contextSize?: number;
  /**
   * Approve the code the project defines (hooks, skills' shell, project MCP servers and the rest)
   * before the session opens, as `dawg -p --approve-project-code` does. Without it, that code
   * does not run. Only for projects you control.
   */
  approveProjectCode?: boolean;
  /** Run shell commands in the macOS sandbox, as `--sandbox` does. */
  sandbox?: boolean;
  /** Also yield every engine event as a `dawg_event` message. */
  includeEvents?: boolean;
}

/** A dawg, as `listDawgs()` lists it. */
export interface DawgInfo {
  /** `d-` and 8 characters. It stays when the handle and the name change. */
  id: string;
  name: string;
  /** How it is addressed, without the `@`: what `options.dawg.handle` takes. */
  handle: string;
  /** What it is for, in a few words, and what it does and when to ask it. */
  role: string;
  description: string;
  /**
   * What it is doing, as far as its files tell: `needs-you` (something of it waits on the person),
   * `working` (a run of it, in another process), `paused`, `finished` or `failed` (a report waits to
   * be read), else `resting`.
   */
  state: DawgState;
}

export interface Options {
  /** Aborting stops the query and everything it started; the generator throws `AbortError`. */
  abortController?: AbortController;
  /** More folders the session may work in, besides `cwd`. */
  additionalDirectories?: string[];
  agents?: Record<string, AgentDefinition>;
  /** Required for `permissionMode: "bypassPermissions"`. */
  allowDangerouslySkipPermissions?: boolean;
  /** Allow rules, as in settings: `Read`, `Bash(git log *)`, `mcp__weather__*`. */
  allowedTools?: string[];
  canUseTool?: CanUseTool;
  /** Continue the latest session in `cwd`, or start one when there is none. */
  continue?: boolean;
  /** The session's working directory. Default `process.cwd()`. */
  cwd?: string;
  /** Deny rules. */
  disallowedTools?: string[];
  /** Reasoning effort, mapped onto the levels the model offers. Over `thinking`. */
  effort?: EffortLevel;
  /** Keep a file checkpoint per prompt, for `rewindFiles()`. dawg keeps them always. */
  enableFileCheckpointing?: boolean;
  /**
   * Flags for Claude Code's executable. dawg takes `"replay-user-messages": null` alone: each
   * prompt comes back as a user message whose `uuid` is its file checkpoint's id.
   */
  extraArgs?: Record<string, string | null>;
  /** Yield foreground subagents' text and reasoning too (background agents' always come). */
  forwardSubagentText?: boolean;
  /**
   * The engine's whole environment, which tools inherit. Default `process.env`; spread it to add
   * to it.
   */
  env?: Record<string, string | undefined>;
  /** With `resume` or `continue`: work in a copy of the session, leaving it as it was. */
  forkSession?: boolean;
  /** Hook callbacks, by event: they run with the settings' hooks, needing no approval. */
  hooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>;
  /** Also yield `hook_started` and `hook_response` messages for the hooks that run. */
  includeHookEvents?: boolean;
  /** Also yield `stream_event` messages as the model writes. */
  includePartialMessages?: boolean;
  /** Deprecated in the Agent SDK: a token budget for reasoning, mapped as `thinking` is. */
  maxThinkingTokens?: number;
  /** Most model requests per prompt. */
  maxTurns?: number;
  /** The session's own MCP servers, over every other definition. */
  mcpServers?: Record<string, McpServerConfig>;
  /** The model id. Default the endpoint's only (or only loaded) model. */
  model?: string;
  /** Answers MCP servers' requests for input. Without it, they are declined. */
  onElicitation?: OnElicitation;
  /** Each prompt's answer as JSON that follows a schema, in the result's `structured_output`. */
  outputFormat?: OutputFormat;
  permissionMode?: PermissionMode;
  /** Plugin folders for this query alone; settings that turn a plugin off still apply. */
  plugins?: SdkPluginConfig[];
  /** A session id to resume. */
  resume?: string;
  /**
   * dawg reads the user's, the project's and the project's local settings, the documented
   * default. A list naming fewer is refused rather than ignored.
   */
  settingSources?: SettingSource[];
  /** Settings for this query: an object, a JSON string, or a file's path (relative to `cwd`). */
  settings?: string | Settings;
  /** The main conversation's skills: "all" (the default) or these names alone. */
  skills?: string[] | "all";
  /** Called with the engine's diagnostic output. Without it, nothing is written anywhere. */
  stderr?: (data: string) => void;
  /** Only `mcpServers`: none of the project's or the person's. */
  strictMcpConfig?: boolean;
  /** Replace dawg's instructions (a string), or append to them (the preset form). */
  systemPrompt?: SystemPromptOption;
  /** How much the model reasons, mapped onto effort levels (README.md). */
  thinking?: ThinkingConfig;
  /**
   * The built-in tools the model is offered: these names alone ([] for none), or the preset for
   * all. MCP tools are not affected; use `disallowedTools` for those.
   */
  tools?: string[] | ToolsPreset;
  /** dawg's own options. */
  dawg?: DawgOptions;
}

/** A slash command the session offers. */
export interface SlashCommand {
  name: string;
  description: string;
  argumentHint: string;
}

/** A model the endpoint offers. */
export interface ModelInfo {
  /** What `setModel()` takes. */
  value: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: EffortLevel[];
  /** dawg maps `thinking` onto effort levels: false. */
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
}

/** A subagent the session can start. */
export interface AgentInfo {
  name: string;
  description: string;
  /** The model it asks for, when it names one. */
  model?: string;
}

/** There is no account for a local model: every field is absent. */
export interface AccountInfo {
  email?: string;
  organization?: string;
  subscriptionType?: string;
  tokenSource?: string;
  apiKeySource?: string;
}

export interface McpServerStatus {
  name: string;
  /**
   * "pending" while it starts or waits for approval, "needs-auth" until signed in, "disabled"
   * when turned off.
   */
  status: "connected" | "failed" | "needs-auth" | "pending" | "disabled";
  serverInfo?: { name: string; version: string };
  error?: string;
  /** Where its definition comes from: "session", "project", "user", "local" or "plugin". */
  scope?: string;
  tools?: {
    name: string;
    description?: string;
    annotations?: { readOnly?: boolean; destructive?: boolean; openWorld?: boolean };
  }[];
}

/** As documented for `setMcpServers()`, which dawg refuses. */
export interface McpSetServersResult {
  added: string[];
  removed: string[];
  errors: Record<string, string>;
}

/** What `rewindFiles()` did, or with `dryRun` would do. */
export interface RewindFilesResult {
  canRewind: boolean;
  error?: string;
  /** The files written back or removed. */
  filesChanged?: string[];
  /** dawg does not count lines: absent. */
  insertions?: number;
  deletions?: number;
  /**
   * Files the engine left as they are because they had become symbolic links as it wrote. dawg
   * checks first, and writes nothing when a file changed since, is a link or another kind of
   * file now, or sits in a folder that is now a link (then `canRewind` is false and `error`
   * names them), so this is normally 0.
   */
  skippedLinks?: number;
}

/** The session as it opened: what `initializationResult()` returns. */
export interface SDKControlInitializeResponse {
  commands: SlashCommand[];
  agents: AgentInfo[];
  output_style: string;
  available_output_styles: string[];
  models: ModelInfo[];
  account: AccountInfo;
  claude_code_version?: string;
}

/** What `query()` returns: the messages, and ways to steer the query while it runs. */
export interface Query extends AsyncGenerator<SDKMessage, void> {
  /** Stops the running turn. Its result is `error_during_execution`. */
  interrupt(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  /**
   * Switches model. During a turn the change waits for the next turn. Without an id, back to the
   * model the query started with.
   */
  setModel(model?: string): Promise<void>;
  /** A reasoning budget, mapped as `thinking` is; null goes back to what the query started with. */
  setMaxThinkingTokens(maxThinkingTokens: number | null): Promise<void>;
  supportedCommands(): Promise<SlashCommand[]>;
  supportedModels(): Promise<ModelInfo[]>;
  supportedAgents(): Promise<AgentInfo[]>;
  mcpServerStatus(): Promise<McpServerStatus[]>;
  /** Restarts one of the session's MCP servers. */
  reconnectMcpServer(serverName: string): Promise<void>;
  /** Refused: dawg's switch for a server is the person's, kept beyond the query (README.md). */
  toggleMcpServer(serverName: string, enabled: boolean): Promise<void>;
  /** Refused: a session's own servers are fixed when it opens (README.md). */
  setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>;
  /** Stops a background shell command, subagent or workflow run, by its id. */
  stopTask(taskId: string): Promise<void>;
  initializationResult(): Promise<SDKControlInitializeResponse>;
  accountInfo(): Promise<AccountInfo>;
  /**
   * Puts files back as they were before the prompt whose user message has this id (from
   * `extraArgs: { "replay-user-messages": null }`). Needs `enableFileCheckpointing`. Not while a
   * turn runs: interrupt it first.
   */
  rewindFiles(userMessageId: string, options?: { dryRun?: boolean }): Promise<RewindFilesResult>;
  /** Ends the query at once and stops everything it started. */
  close(): void;
}
