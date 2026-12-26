/** The runtime's public types. See README.md in this folder. */

import type { SettingsFlags } from "@dawg/compat";
import type { Endpoint } from "@dawg/models";
import type {
  ClientCapabilities,
  Effort,
  ErrorInfo,
  ForkPoint,
  OutputFormat,
  PermissionMode,
  StopReason,
  TurnStructuredOutput,
  Usage,
} from "@dawg/protocol";
import type { ModelClient, RequestPriority } from "../contracts/model.ts";
import type { PermissionEngine } from "../contracts/permissions.ts";
import type {
  Compactor,
  ModelProfile,
  PromptAssembler,
  SessionEnvironment,
  TokenEstimator,
} from "../contracts/prompt.ts";
import type { AnyTool, ToolLimits } from "../contracts/tools.ts";
import type { SearchProvider } from "../contracts/web.ts";
import type { RunnerOptions } from "../dawgs/runner.ts";
import type { CallbackHook } from "../hooks/callback.ts";
import type { IdKind, LoopLimits } from "../loop/types.ts";
import type { LspManagerOptions } from "../lsp/manager.ts";
import type { McpManagerOptions } from "../mcp/manager.ts";
import type { BackgroundBehaviour, GateClock } from "../model/gate.ts";
import type { SlotPool } from "../model/slots.ts";
import type { SavedStarts } from "../model/starts.ts";
import type { NpmOptions } from "../plugins/fetch-archives.ts";
import type { GitOptions } from "../plugins/git.ts";
import type { ProjectTextPlacement } from "../prompt/project-text.ts";
import type { PromptSetId } from "../prompt/sets.ts";
import type { PullRequestOptions } from "../pull-request/tracker.ts";
import type { Durability } from "../session/index.ts";
import type { CodeTrust } from "../trust/index.ts";
import type { EnvironmentInput } from "./environment.ts";

/** A connection to one model, as the model provider hands it out. */
export interface ModelConnection {
  client: ModelClient;
  /**
   * The slots conversation requests (turns and compaction) share with every other connection to
   * the same server. Hand out the same object for all of them: the engine keeps one scheduler
   * per pool, and a request waits for a free slot there before it is sent (the session shows as
   * queued meanwhile). Leave it out for servers that report no slots (Ollama, LM Studio, a remote
   * API); their requests are sent at once.
   */
  pool?: SlotPool;
  /** A fixed cache slot for every conversation request. Ignored when `pool` is set. */
  slot?: number;
  /**
   * Where side requests (session titles) go, so they never touch the conversation's history or
   * its cache slots. Defaults to `client` without a slot; on the bundled runtime give it a pool
   * (or a slot) of its own, or the server may pick a conversation slot. Its pool works like
   * `pool`, but a session never shows as queued for a side request.
   */
  utility?: { client: ModelClient; pool?: SlotPool; slot?: number };
  /**
   * The server's saved starts (../model/starts.ts): each conversation request that has a slot
   * gives them the chance to put its start there first. Side requests never do. Leave it out for
   * servers whose slots cannot be saved; every request is then sent as it is.
   */
  starts?: SavedStarts;
}

export interface ModelProvider {
  /** Connects to a model. `modelId` null means the configured default model. */
  connect(modelId: string | null): Promise<ModelConnection>;
}

export interface RuntimeLimits extends LoopLimits {
  /** Recently read files handed to compaction as fresh copies, newest first. */
  compactionRecentFiles: number;
  /** Characters kept of each of those files. */
  compactionRecentFileChars: number;
  /** Characters of an `@`-mentioned file included with a prompt. */
  mentionMaxChars: number;
  /**
   * How long a permission request waits unanswered before Notification hooks fire
   * ("permission_prompt"; about six seconds, as documented for app sessions).
   */
  permissionNotificationMs: number;
  /** How long after a turn, with no new prompt, Notification hooks fire ("idle_prompt"; 60 s). */
  idleNotificationMs: number;
  /** Added (round 6): how often due scheduled prompts are looked for (documented: every second). */
  scheduleTickMs: number;
  /**
   * Added (round 6): how long a session stays idle before a scheduled prompt or a monitor's lines
   * may start a turn, so a message the person queued goes first.
   */
  scheduleIdleGraceMs: number;
  /**
   * Added (Phase 6, milestone 6): how long a handoff waits in line for its teammate, and an ask of
   * a teammate's run for the person's answer, unless a dawg's record says otherwise (60 minutes).
   */
  handoffWaitMs?: number;
}

export const DEFAULT_RUNTIME_LIMITS: Omit<RuntimeLimits, keyof LoopLimits> = {
  compactionRecentFiles: 5,
  compactionRecentFileChars: 20_000,
  mentionMaxChars: 100_000,
  permissionNotificationMs: 6_000,
  idleNotificationMs: 60_000,
  scheduleTickMs: 1000,
  scheduleIdleGraceMs: 1500,
};

export interface EngineOptions {
  /** The data root, normally `~/.dawg`. Tests use a temporary directory. */
  storeRoot: string;
  /**
   * Added (Phase 6, milestone 4): takes a deleted dawg's folder away by its id, in place of
   * removing it for good: the app moves it to the Trash (../dawgs/store.ts).
   */
  takeDawgAway?: (dawgId: string) => Promise<"taken" | "refused" | "late">;
  /** The person's home directory: user settings, instruction files and `~` in rules. */
  homeDir: string;
  models: ModelProvider;
  assembler: PromptAssembler;
  compactor: Compactor;
  estimator: TokenEstimator;
  /** The model profile, fixed or chosen per endpoint. */
  profile: ModelProfile | ((endpoint: Endpoint) => ModelProfile);
  /** Defaults to `createPermissionEngine()`. */
  permissions?: PermissionEngine;
  /**
   * In a fixed order. Defaults to the core tools, then the interactive tools, then the web
   * tools (`WEB_TOOLS`).
   */
  tools?: readonly AnyTool[];
  /**
   * The search service WebSearch uses, read when a session opens (WebSearch is offered only
   * while there is one) and on every search, so the app can change it while it runs. Default:
   * none.
   */
  webSearch?: () => SearchProvider | null;
  toolLimits?: Partial<ToolLimits>;
  limits?: Partial<RuntimeLimits>;
  /**
   * What the person's client can answer, unless a session is opened with its own. Each defaults
   * to true. With `permissionPrompts` false an ask becomes a deny; with `questions` or
   * `planApproval` false the tool is told nobody can answer.
   */
  capabilities?: Partial<ClientCapabilities>;
  /** Command-line settings (`--allowedTools`, `--permission-mode`...), highest precedence. */
  settingsFlags?: SettingsFlags;
  /**
   * Added (Phase 5, round 7 follow-up): the embedding program's own hook callbacks
   * (`@dawg/sdk`'s `options.hooks`, ../hooks/callback.ts), for every session. Default none.
   */
  callbackHooks?: readonly CallbackHook[];
  /**
   * Added (Phase 5, round 8): the only skills a main session has, by name (`@dawg/sdk`'s
   * `skills`); subagents keep theirs. Default every skill.
   */
  skillNames?: readonly string[];
  /**
   * Added (Phase 5, round 8): skills' `!` commands do not run in any session, and a note takes
   * each one's place (`@dawg/sdk` sets it when its `tools` leave Bash out). Default false.
   */
  noSkillShell?: boolean;
  /** Whether project instruction files may import files from outside the project. */
  externalImports?: "allow" | "block";
  /** The ripgrep binary for Grep and Glob, or null to look one up. */
  ripgrepPath?: string | null;
  /** Generate a title after a session's first turn. Default true. */
  generateTitles?: boolean;
  /** How the transcript is flushed to the drive. Default "batched". */
  durability?: Durability;
  /**
   * What every main coding session starts with (../prompt/sets.ts), whatever its model and
   * `DAWG_PROMPT_SET` say: the command line's `--prompt-set`. Default: `DAWG_PROMPT_SET` in the
   * environment or the settings' `env`, else the set of the model's profile.
   */
  promptSet?: PromptSetId;
  /**
   * Where every main coding session has the project's own text (../prompt/project-text.ts), whatever
   * its model and `DAWG_PROJECT_TEXT` say: the command line's `--project-text`. Default:
   * `DAWG_PROJECT_TEXT` in the environment or the settings' `env`, else the model's profile.
   */
  projectText?: ProjectTextPlacement;
  /** Milliseconds since the epoch. Default `Date.now`. */
  clock?: () => number;
  /** Ids for messages, requests, compactions and calls the model left without one. */
  newId?: (kind: IdKind) => string;
  /** Gathers the session-context facts. Defaults to reading the machine and git. */
  environment?: (input: EnvironmentInput) => Promise<SessionEnvironment>;
  /**
   * Consent for the code a setup supplies (hooks, MCP servers). Default `NO_CODE_TRUST`: only
   * the person's own dawg files may run code.
   */
  trust?: CodeTrust;
  /**
   * Whether main sessions get the `Agent` and `SendMessage` tools and the subagents they start
   * (../agents). Default true.
   */
  subagents?: boolean;
  /**
   * How many of a session's latest checkpoints keep the files they saved (../checkpoints).
   * Default 100, as Claude Code keeps.
   */
  checkpointRetention?: number;
  /**
   * Auto memory (../memory): the project's memory folder, MEMORY.md in the prefix, and the file
   * tools free to keep it. Default false; the app and the command line turn it on. A settings
   * file's `autoMemoryEnabled: false` turns it off for a session.
   */
  autoMemory?: boolean;
  /**
   * Round 5: whether main sessions run the settings' `statusLine` command (../status-line).
   * Default true. `dawg -p` turns it off: nobody sees the line, so the person's command would run
   * for nothing.
   */
  statusLine?: boolean;
  /**
   * Added (Phase 5, round 6): whether scheduled prompts, loops and monitors' idle wake-ups start
   * turns (../schedule). Default true. `dawg -p` turns it off: its run ends with its turn, so
   * nothing scheduled may fire after it; CronCreate and `/loop` then say so.
   */
  scheduling?: boolean;
  /** MCP servers: timeouts, the pauses between restarts, how long an unused one runs on. */
  mcp?: Partial<Omit<McpManagerOptions, "homeDir" | "storeRoot" | "trust">>;
  /**
   * Added (round 6): language servers (../lsp): how long an edit waits for problems, timeouts,
   * restarts, the idle time; `false` for none at all.
   */
  lsp?: Partial<Omit<LspManagerOptions, "homeDir" | "trust">> | false;
  /**
   * Added (round 5): how plugins are fetched: git's timeout and environment (../plugins). Round 9:
   * npm's (a fake one in tests), and the environment whose `DAWG_CREDENTIAL_STORE` picks where
   * plugins' sensitive values are kept (default `process.env`).
   */
  plugins?: {
    git?: GitOptions;
    npm?: NpmOptions;
    env?: Readonly<Record<string, string | undefined>>;
  };
  /**
   * Added (round 6): how a main session's pull request is looked up with gh (../pull-request):
   * tests give a fake runner, finder or environment; `false` for no lookups at all.
   */
  pullRequests?: PullRequestOptions | false;
  /**
   * Added (Phase 5, round 7): stands in for the sandbox runtime's check of whether it can run
   * here, which auto mode depends on. Tests only; absent: the real check.
   */
  sandboxAvailability?: () => { available: boolean; reason: string | null; warnings: string[] };
  /**
   * Phase 6, milestone 10: how background sessions share the model (../model/gate.ts).
   * `behaviour` is what a foreground request does to background replies in flight ("stop" when
   * absent), asked for at each decision, so it may change while the engine runs. `clock` is the
   * time every wait is measured on, for tests.
   */
  backgroundWork?: { behaviour?: () => BackgroundBehaviour; clock?: GateClock };
  /**
   * Phase 6, milestone 12: the runner of dawgs' runs with nobody there (../dawgs/runner.ts): how
   * many may work at once across dawgs (the model's background room, at least one), and how often
   * the inboxes and a run's budgets are looked at. It runs only once `engine.runner.start()` is
   * called.
   */
  dawgRuns?: RunnerOptions;
}

export interface OpenSessionOptions {
  /** What the client that opens the session can answer. Defaults to the engine's. */
  capabilities?: Partial<ClientCapabilities>;
  /**
   * Phase 6, milestone 10: "background" for a session that works while nobody watches: its
   * requests, and those of everything it starts, wait for foreground ones and give way to them.
   * Default "foreground", except for a session made from a background one that is open (a fork, a
   * rewind, `/clear`), which is background too. Fixed while the session is open, and not kept
   * with it. For the engine's own callers: no method or flag sets it.
   */
  priority?: RequestPriority;
}

export interface NewSessionOptions extends OpenSessionOptions {
  /** Working directory (absolute). */
  cwd: string;
  /**
   * The project the session belongs to (absolute), when `cwd` is a worktree of it; default
   * `cwd`. It is the summary's `projectDir`, and where personal settings
   * (`settings.local.json`) are read and "always allow" saves, so they outlive the worktree.
   * Sessions are still filed under `cwd`.
   */
  projectDir?: string;
  title?: string;
  /** Defaults to the mode from settings, else "default". */
  mode?: PermissionMode;
  /** Defaults to the provider's default model. */
  model?: string;
  effort?: Effort;
  additionalDirectories?: string[];
  /**
   * The session's own MCP servers, as an `mcpServers` object: they come first, over the
   * project's and the person's, and last while the session is open.
   */
  mcpServers?: Readonly<Record<string, unknown>>;
  /** Added (round 3): only `mcpServers`, none of the project's or the person's. */
  strictMcpConfig?: boolean;
  /**
   * Added (round 4): the session's own agents, in `--agents`'s JSON shape (name to front matter
   * fields and `prompt`). They come before every agent file and need no approval. InvalidParams
   * when any cannot be read.
   */
  agents?: Readonly<Record<string, unknown>>;
  /**
   * Added (round 5): run the session as this agent (`--agent`), over the `agent` setting.
   * InvalidParams when no agent of that name is defined. Round 5 (review): null runs it as no
   * agent, whatever the setting names.
   */
  agent?: string | null;
  /**
   * Added (round 7 follow-up): structured output (../structured-output): every turn ends with an
   * answer that matches the schema. InvalidParams when the schema cannot be used.
   */
  outputFormat?: OutputFormat;
}

/**
 * Added (round 4): opening a stored session with its own MCP servers, as the command line's
 * `--mcp-config` and `--strict-mcp-config` give them with `--resume` and `--continue`. They hold
 * for this opening only: a session keeps nothing of the servers an earlier opening had.
 */
export interface ResumeSessionOptions extends OpenSessionOptions {
  mcpServers?: Readonly<Record<string, unknown>>;
  strictMcpConfig?: boolean;
  /** Added (round 4, subagents): the session's own agents for this opening, as for a new one. */
  agents?: Readonly<Record<string, unknown>>;
  /** Added (round 7 follow-up): structured output for this opening, as for a new one. */
  outputFormat?: OutputFormat;
}

export interface ForkSessionOptions extends OpenSessionOptions {
  /** Defaults to the end: every finished turn. */
  point?: ForkPoint;
  /** Defaults to the parent's title with " (fork)". */
  title?: string;
  /** Must be the parent's working directory when given. */
  cwd?: string;
}

export interface ListSessionsOptions {
  /** Only sessions of this project. */
  projectDir?: string;
  /** Case-insensitive match on the title. */
  query?: string;
  includeArchived?: boolean;
  limit?: number;
  cursor?: string;
}

/** How a turn ended. */
export interface TurnOutcome {
  turnId: string;
  stopReason: StopReason;
  /** Text of the turn's last assistant message, when it had any. */
  finalText: string | null;
  /** Set when `stopReason` is "error". */
  error: ErrorInfo | null;
  /** The session's usage when the turn ended. */
  usage: Usage | null;
  durationMs: number;
  /** Added (round 7 follow-up): in a session with an `outputFormat`, the turn's answer. */
  structuredOutput?: TurnStructuredOutput;
}

export interface CompactionOutcome {
  outcome: "completed" | "failed" | "interrupted";
  summary: string | null;
  error: ErrorInfo | null;
}
