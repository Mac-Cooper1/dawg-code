/**
 * What makes a session runtime a subagent: the seam between ../runtime/session.ts and this
 * folder. A subagent runs in an ordinary session runtime (its own transcript, events, history
 * and turn loop); the role changes only what differs: its prompt and tools, whose permissions
 * it is judged by, where its questions for the person go, and what happens when it stops.
 */
import type { HookDefinition } from "@dawg/compat";
import type {
  ElicitationResponse,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  SubagentLabel,
} from "@dawg/protocol";
import type { RequestWaits } from "../contracts/model.ts";
import type { PermissionState } from "../contracts/permissions.ts";
import type { PromptPrefix } from "../contracts/prompt.ts";
import type { AnyTool, ElicitationRequest } from "../contracts/tools.ts";
import type { NotedProjectText } from "../prompt/project-text.ts";
import type { SessionWork } from "../runtime/work.ts";
import type { AgentMcpAccess } from "./mcp.ts";
import type { AgentMemory } from "./memory.ts";

export interface SubagentRole {
  label: SubagentLabel;
  /**
   * The text that takes the place of the core instructions in its system message (the subagent
   * core and its role), or null for a fork, which keeps its parent's.
   */
  systemText: string | null;
  /** A fork's start: its parent's prefix and tools exactly, so its first request reuses the cache. */
  fork: {
    prefix: PromptPrefix;
    tools: readonly AnyTool[];
    toolMap: ReadonlyMap<string, AnyTool>;
    /**
     * Its parent's project text, when the parent has it in its notes and so not in `prefix`
     * (../prompt/project-text.ts): the fork keeps it true in its own copy of them.
     */
    projectText?: NotedProjectText | null;
  } | null;
  /** The tools it gets, from those a session would offer (ignored for a fork). */
  tools(offered: readonly AnyTool[]): readonly AnyTool[];
  /** The mode its calls are judged in now (the parent's may change while it works). */
  mode(): PermissionMode;
  /** The rules its calls are judged by now: the parent's, with the agent's own grants. */
  rules(): PermissionState["rules"];
  /**
   * Round 9 review: the working directories only a project's settings gave, as the parent
   * judges them: the parent knows which of its folders the person added. Absent: its own.
   */
  projectDirectories?(): readonly string[] | undefined;
  /** Added (Phase 6): the parent's own folders (`PermissionState.ownDirectories`). Absent: none. */
  ownDirectories?(): readonly string[];
  /** Whether anyone can answer its permission prompts (the parent's client). */
  canAskPermission(): boolean;
  /**
   * Added (Phase 5, round 7): the events of the session the person talks to, for auto mode's
   * classifier, which judges an agent's calls against what the person asked there (its own first
   * prompt is a task the parent wrote). Absent: its own events.
   */
  personEvents?(): readonly { event: string; payload: Record<string, unknown> }[];
  /**
   * Added (round 9, review): the parent session's totals (../runtime/work.ts), which this one's
   * request time and edits add to. Absent: its own only.
   */
  work?: SessionWork;
  /**
   * Phase 6, milestone 10: told of every wait of its requests for the model, when it works for
   * something with a time limit (an agent hook's check, in a background session). Absent: nobody.
   */
  waits?: RequestWaits;
  /** Raises its permission request in the parent session, labelled with it. */
  askPermission(
    request: PermissionRequest,
    turnId: string,
    signal: AbortSignal,
  ): Promise<PermissionResponse>;
  /**
   * Added (round 3, MCP elicitation): an MCP server's request for input during one of its calls,
   * raised in the parent session labelled with it, the parent's hooks run on it. Rejects with
   * `NoOneToAskError` when the parent's client cannot answer, and when `signal` aborts. Absent:
   * nobody is asked.
   */
  elicit?(
    request: ElicitationRequest,
    turnId: string,
    signal: AbortSignal,
  ): Promise<ElicitationResponse>;
  /** "Allow always" rules, saved and applied for the parent (and so for every agent of it). */
  allowAlways(rules: readonly string[]): Promise<void>;
  /** Model requests per task before it stops, or null for the engine's limit. */
  maxTurns: number | null;
  /**
   * SubagentStop hooks, when it ends a reply without tool calls: the note that keeps it going,
   * or null to let it finish.
   */
  onStop(turn: {
    turnId: string;
    lastText: string | null;
    signal: AbortSignal;
  }): Promise<string | null>;
  /**
   * Added (round 3): its own memory folder (./memory.ts), loaded when its session opens; absent
   * or null when its file sets no `memory` or auto memory is off.
   */
  memory?: AgentMemory | null;
  /**
   * Added (round 3): what it may use of the session's MCP servers (./mcp.ts), with its own
   * servers; absent or null for none. A fork keeps its parent's tools exactly instead.
   */
  mcp?: AgentMcpAccess | null;
  /** The owner whose slot its first request prefers (a fork's parent), or null. */
  preferSlotOf: string | null;
  /**
   * Where its file changes are saved for rewinding (../checkpoints): the parent's checkpoint for
   * the turn that started it, marked with it, so rewinding the parent puts its files back too.
   * Absent: its own file history.
   */
  fileChanges?: {
    before(paths: readonly string[]): Promise<void>;
    after(paths: readonly string[]): Promise<void>;
  };
  /**
   * Added (round 4): its definition's own hooks on its tool events, which run in its session with
   * the settings' hooks; only those the person's consent lets run. Its SubagentStop hooks run
   * from `onStop`, in the parent.
   */
  hooks?: readonly HookDefinition[];
  /** Added (round 4): `autoCompactWindow`: the context size its compaction counts against. */
  autoCompactWindow?: number | null;
  /** Added (round 4): `omitClaudeMd`: it starts without the CLAUDE.md files and rules. */
  omitClaudeMd?: boolean;
}
