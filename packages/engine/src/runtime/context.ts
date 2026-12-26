/** What every session of one engine shares: dependencies, settings and limits, resolved once. */

import type { SettingsFlags } from "@dawg/compat";
import type { Endpoint } from "@dawg/models";
import type { ClientCapabilities } from "@dawg/protocol";
import type { PermissionEngine } from "../contracts/permissions.ts";
import type {
  Compactor,
  ModelProfile,
  PromptAssembler,
  SessionEnvironment,
  TokenEstimator,
} from "../contracts/prompt.ts";
import type { AnyTool, ToolLimits } from "../contracts/tools.ts";
import type { EngineServices } from "../contracts/web.ts";
import type { HandoffTeam } from "../dawgs/handoffs.ts";
import type { CallbackHook } from "../hooks/callback.ts";
import type { IdKind } from "../loop/types.ts";
import type { LspManager } from "../lsp/manager.ts";
import type { McpManager } from "../mcp/manager.ts";
import type { BackgroundGates } from "../model/gate.ts";
import type { SlotPool, SlotScheduler } from "../model/slots.ts";
import type { PluginManager } from "../plugins/manager.ts";
import type { PreviewRouter } from "../preview/router.ts";
import type { ProjectTextPlacement } from "../prompt/project-text.ts";
import type { PromptSetId } from "../prompt/sets.ts";
import type { PullRequestOptions } from "../pull-request/tracker.ts";
import type { SandboxHost } from "../sandbox/runtime.ts";
import type { DurableSchedules } from "../schedule/durable.ts";
import type { SessionStore } from "../session/index.ts";
import type { CodeTrust } from "../trust/index.ts";
import type { EnvironmentInput } from "./environment.ts";
import type { LoggedEvent } from "./event-log.ts";
import type { SessionRuntime } from "./session.ts";
import type { ModelProvider, RuntimeLimits } from "./types.ts";

export interface EngineContext {
  store: SessionStore;
  storeRoot: string;
  homeDir: string;
  models: ModelProvider;
  assembler: PromptAssembler;
  compactor: Compactor;
  estimator: TokenEstimator;
  profileFor(endpoint: Endpoint): ModelProfile;
  permissions: PermissionEngine;
  tools: readonly AnyTool[];
  toolMap: ReadonlyMap<string, AnyTool>;
  toolLimits: ToolLimits;
  limits: RuntimeLimits;
  capabilities: ClientCapabilities;
  settingsFlags: SettingsFlags | undefined;
  /** What every main coding session starts with, when the engine's options say (../prompt/sets.ts). */
  promptSet?: PromptSetId;
  /** Where they have the project's own text, likewise (../prompt/project-text.ts). */
  projectText?: ProjectTextPlacement;
  /** Added (round 7 follow-up): the embedding program's hook callbacks (../hooks/callback.ts). */
  callbackHooks?: readonly CallbackHook[];
  /** Added (round 8): the only skills main sessions have (`@dawg/sdk`'s `skills`). */
  skillNames?: readonly string[];
  /** Added (round 8): skills' `!` commands do not run, in any session. */
  noSkillShell?: boolean;
  externalImports: "allow" | "block";
  ripgrepPath: string | null;
  generateTitles: boolean;
  clock(): number;
  newId(kind: IdKind): string;
  environment(input: EnvironmentInput): Promise<SessionEnvironment>;
  /** The scheduler of a pool of model slots: one per pool object, shared by every session. */
  slots(pool: SlotPool): SlotScheduler;
  /**
   * The conversation each session is in, by session id, for those this engine has opened: what
   * their slots hold is told apart by it (../model/starts.ts). A session's history between two
   * compactions is one conversation, and a fork goes on with its parent's. `compactions` is how
   * many the transcript had by then, which says whether a fork was made from this one's view.
   */
  conversations: Map<string, { key: string; compactions: number }>;
  /** Phase 6, milestone 10: when background requests may go, per server (../model/gate.ts). */
  gates: BackgroundGates;
  /** Hands an event to the engine's own listeners. */
  publish(event: LoggedEvent): void;
  /** Called once when a session has closed. */
  onClosed(runtime: SessionRuntime): void;
  /** The engine's services as they are now (the search service WebSearch uses). */
  services(): EngineServices;
  /** Consent for the code a setup supplies: hooks run only where it allows them. */
  trust: CodeTrust;
  /** How many of a session's latest checkpoints keep their files. */
  checkpointRetention: number;
  /** Whether sessions get auto memory (unless their settings turn it off). */
  autoMemory: boolean;
  /** Whether main sessions run the settings' status line command (../status-line). */
  statusLine: boolean;
  /**
   * Added (Phase 5, round 6): whether scheduled prompts, loops and monitors' idle wake-ups can
   * start turns (../schedule). False for `dawg -p`, which ends with its turn.
   */
  scheduling: boolean;
  /**
   * Added (Phase 5, round 8): durable tasks, kept per folder in the data root across sessions
   * and restarts (../schedule/durable.ts). One for the engine; its sessions join it.
   */
  durable?: DurableSchedules;
  /** The MCP servers every session shares (../mcp). */
  mcp: McpManager;
  /** Whether main sessions get the agent tools and subagents (../agents). */
  subagents: boolean;
  /** Added (Phase 4, sandbox): this engine's hold on the sandbox runtime (../sandbox). */
  sandbox: SandboxHost;
  /** Added (round 5): installed plugins and marketplaces, and what sessions get from them (../plugins). */
  plugins: PluginManager;
  /** Added (round 6): the language servers sessions share (../lsp). Absent: sessions have none. */
  lsp?: LspManager;
  /** Added (round 6): how main sessions look up their pull request (../pull-request). Absent: never. */
  pullRequests?: PullRequestOptions;
  /** Added (round 9): where sessions' preview tool calls go to the app's windows (../preview). */
  preview: PreviewRouter;
  /**
   * Added (Phase 6, milestone 14): what a coding session's workflows hand their dawg steps to
   * (../dawgs/chats.ts). Absent: a workflow's step cannot go to a dawg.
   */
  dawgTeam?: HandoffTeam;
}
