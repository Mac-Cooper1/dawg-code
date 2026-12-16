/**
 * Subagents (Phase 4, "Subagents"): what a client sees of an agent the model starts with the
 * `Agent` tool.
 *
 * A subagent is a child session. It has its own id and its own event log, which
 * `session.replay` returns like any session's (read-only: it is never opened on a connection,
 * and `session.list` leaves it out). Its parent's log carries `subagent.updated` with the whole
 * `SubagentInfo` each time its state changes, linked to the parent's tool call that started it,
 * so replaying the parent rebuilds every agent's card. A subagent's permission prompts are raised
 * in the parent session, labelled with the agent (`PermissionRequest.agent`).
 */
import { z } from "zod";
import {
  CompatSourceSchema,
  ErrorInfoSchema,
  PermissionModeSchema,
  QueuePositionSchema,
  SessionIdSchema,
  SubagentLabelSchema,
  TimestampSchema,
} from "./common.ts";
import { SubagentMemberSchema } from "./dawg-group-fields.ts";
import { SubagentDawgSchema } from "./dawg-handoffs.ts";

/**
 * - queued: waiting for a free model slot (the model serves as many agents at once as it has
 *   conversation slots);
 * - running: working, including while one of its requests waits on the person;
 * - completed: its last task ended with a final message; it can be sent another message;
 * - failed: its last task ended with an error;
 * - stopped: stopped by the person or the model, or because its session closed.
 */
export const SubagentStatusSchema = z.enum(["queued", "running", "completed", "failed", "stopped"]);
export type SubagentStatus = z.infer<typeof SubagentStatusSchema>;

// Added (Phase 4, round 4): an agent's effort, colour and hooks.

/** An agent file's `effort`: the levels Claude Code documents. Mapped onto the model's own. */
export const SubagentEffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type SubagentEffort = z.infer<typeof SubagentEffortSchema>;

/** An agent file's `color`: the colours Claude Code documents. */
export const SubagentColorSchema = z.enum([
  "red",
  "blue",
  "green",
  "yellow",
  "purple",
  "orange",
  "pink",
  "cyan",
]);
export type SubagentColor = z.infer<typeof SubagentColorSchema>;

/** One of an agent file's hooks, as Settings → Subagents lists it. */
export const SubagentHookSchema = z.object({
  /** The event it runs on inside the agent: a file's Stop hook runs as SubagentStop. */
  event: z.string().min(1),
  matcher: z.string().nullable(),
  /** One line for people: "PreToolUse on Bash: ./scripts/check.sh". */
  name: z.string(),
  /** False when dawg does not run it inside a subagent; the definition's notes say why. */
  runs: z.boolean(),
});
export type SubagentHook = z.infer<typeof SubagentHookSchema>;

export const SubagentInfoSchema = SubagentLabelSchema.extend({
  /** The parent's call that started its current task (`Agent`, `SendMessage` or `Skill`), or null. */
  toolCallId: z.string().nullable(),
  /** The parent's turn that call was made in, or null. */
  turnId: z.string().nullable(),
  /** True for a fork: it started from a copy of the parent's conversation. */
  fork: z.boolean(),
  /** True when the parent did not wait for it: the call returned at once. */
  background: z.boolean(),
  status: SubagentStatusSchema,
  /** While queued: its place in line for a model slot (1 = next). Otherwise null. */
  queuePosition: QueuePositionSchema,
  /** The git worktree it works in, when it runs isolated; null otherwise. */
  worktree: z.object({ path: z.string(), branch: z.string() }).nullable(),
  startedAt: TimestampSchema,
  /** When its current task ended; null while queued or running. */
  endedAt: TimestampSchema.nullable(),
  /** Tool calls it has made so far, over all its tasks. */
  toolUses: z.number().int().nonnegative(),
  /** What it is doing now, one line for people ("Read src/app.ts"), or null. */
  activity: z.string().nullable(),
  /** Its final message for its latest task (what the parent was given), once there is one. */
  result: z.string().nullable(),
  /** Set when status is "failed". */
  error: ErrorInfoSchema.nullable(),
  /**
   * Added (Phase 4, round 4): the name the model gave it (the `Agent` tool's `name`), by which
   * `SendMessage` reaches it as well as by `agentId`. Null or absent when it has none.
   */
  name: z.string().min(1).nullable().optional(),
  /** Added (Phase 4, round 4): its definition's `color`, for the card's colour mark. */
  color: SubagentColorSchema.nullable().optional(),
  /**
   * Added (Phase 4, round 4): the person stopped it, so the model cannot send it more work. Kept
   * with the session's agents, so a resumed session still refuses.
   */
  stoppedByPerson: z.boolean().optional(),
  /**
   * Added (Phase 5, round 7): the workflow run that started it with `agent()` (workflows.ts).
   * Its progress shows with the run rather than among the background agents.
   */
  workflowRunId: z.string().min(1).optional(),
  /**
   * Added (Phase 6, milestone 6): a handoff to a teammate, not a subagent (dawg-handoffs.ts). Its
   * `sessionId` is the teammate's run, which `session.replay` reads; `result` is its answer.
   */
  dawg: SubagentDawgSchema.optional(),
  /**
   * Added (Phase 6, milestone 7): a member's turn in a group chat (dawg-group-fields.ts). Its
   * `sessionId` is the member session; `result` is its message.
   */
  member: SubagentMemberSchema.optional(),
});
export type SubagentInfo = z.infer<typeof SubagentInfoSchema>;

/**
 * Added: a subagent of this session was started, queued, moved on or ended. Sent whole, on the
 * parent session. The latest event for an `agentId` is its state. The common fields are written
 * out here rather than taken from events.ts, which imports this file.
 */
export const SubagentUpdatedEventSchema = z.object({
  sessionId: SessionIdSchema,
  seq: z.number().int().positive(),
  time: TimestampSchema,
  agent: SubagentInfoSchema,
});

/** Stops a running or queued subagent of an open session (the Tasks pane's stop button). */
export const SubagentStopParamsSchema = z.object({
  /** The parent session, open on this connection. */
  sessionId: SessionIdSchema,
  agentId: z.string().min(1),
});

export const SubagentStopResultSchema = z.object({
  /** False when it had already ended. */
  stopped: z.boolean(),
});

// ---------------------------------------------------------------------------------------------
// Added (Phase 4, round 3): the subagents a project's sessions can start, for Settings →
// Subagents and `/agents`, and writing a new agent file
// ---------------------------------------------------------------------------------------------

/** Where an agent's own lasting memory folder is: the person's, the project's, or the person's for this project. */
export const SubagentMemoryScopeSchema = z.enum(["user", "project", "local"]);
export type SubagentMemoryScope = z.infer<typeof SubagentMemoryScopeSchema>;

/**
 * - loaded: sessions get it as written;
 * - partly-supported: sessions get it, but some fields are ignored (`notes` names each);
 * - needs-approval: sessions get it, but the power its project file supplies (tool grants, a
 *   looser mode, MCP servers of its own) waits for the person to approve the project's code;
 * - invalid: the file cannot be used (`notes` says why);
 * - overridden: another definition of the same name is used instead (`overriddenBy`).
 */
export const SubagentDefinitionStatusSchema = z.enum([
  "loaded",
  "partly-supported",
  "needs-approval",
  "invalid",
  "overridden",
]);
export type SubagentDefinitionStatus = z.infer<typeof SubagentDefinitionStatusSchema>;

/** One subagent definition: a built-in, or an agent file, as a session in the project reads it. */
export const SubagentDefinitionSchema = z.object({
  /** What the model passes as `subagent_type`. */
  name: z.string().min(1),
  description: z.string(),
  /** dawg's own Explore, Plan or general-purpose. */
  builtIn: z.boolean(),
  /** The file; null for a built-in. */
  source: CompatSourceSchema.nullable(),
  /** `tools` as written; null when absent (every tool a subagent can have). */
  tools: z.array(z.string()).nullable(),
  disallowedTools: z.array(z.string()),
  /** `model` as written; null when absent or `inherit`. */
  model: z.string().nullable(),
  /**
   * The model it runs on when that is not the session's: null while every name maps to the
   * session's model (principle 4).
   */
  mappedModel: z.string().nullable(),
  /** `permissionMode` when it names a mode dawg has; null for the parent's. */
  permissionMode: PermissionModeSchema.nullable(),
  /** A built-in that only reads: no write tools, plan mode whatever the parent's mode. */
  readOnly: z.boolean(),
  maxTurns: z.number().int().positive().nullable(),
  /** Skills loaded into its context when it starts. */
  skills: z.array(z.string()),
  memory: SubagentMemoryScopeSchema.nullable(),
  /** Its memory folder (absolute) when `memory` is set; null without a project for the project's scopes. */
  memoryDirectory: z.string().nullable(),
  /** `mcpServers`: each a configured server's name, or one of its own (`inline`). */
  mcpServers: z.array(z.object({ name: z.string().min(1), inline: z.boolean() })),
  /**
   * Whether it starts in the background (the parent goes on at once). As built in round 4, custom
   * agents do unless their file says `background: false`; the built-ins wait.
   */
  background: z.boolean(),
  isolation: z.enum(["worktree"]).nullable(),
  status: SubagentDefinitionStatusSchema,
  /** For `overridden`: the file used instead (absolute). Otherwise null. */
  overriddenBy: z.string().nullable(),
  /** Sentences: fields ignored or mapped, what waits for approval, why it is not used. */
  notes: z.array(z.string()).default([]),
  /** Added (Phase 4, round 4): the file's `hooks`, which run only while the agent runs. */
  hooks: z.array(SubagentHookSchema).default([]),
  /**
   * Added (Phase 4, round 4): whether the code the file supplies (tool grants, a looser mode, MCP
   * servers or hooks of its own) waits for the person: not-needed for the person's own `~/.dawg`
   * files and files without such code.
   */
  consent: z.enum(["not-needed", "needs-approval", "approved"]).default("not-needed"),
  /** Added (Phase 4, round 4): `effort` as written, when it is a documented level. */
  effort: SubagentEffortSchema.nullable().default(null),
  /** Added (Phase 4, round 4): the agent starts without the project's CLAUDE.md files. */
  omitClaudeMd: z.boolean().default(false),
  /** Added (Phase 4, round 4): `initialPrompt`, which applies only to a main-session agent. */
  initialPrompt: z.string().nullable().default(null),
  /** Added (Phase 4, round 4): the context size its compaction counts against, when set. */
  autoCompactWindow: z.number().int().positive().nullable().default(null),
  /** Added (Phase 4, round 4): `color`, shown as a colour mark beside the name. */
  color: SubagentColorSchema.nullable().default(null),
});
export type SubagentDefinition = z.infer<typeof SubagentDefinitionSchema>;

/** Settings → Subagents and `/agents`: every subagent a project's new sessions get. Read-only. */
export const ProjectSubagentsParamsSchema = z.object({
  /** An absolute folder, or null for only the built-ins and the person's own files. */
  projectDir: z.string().min(1).nullable(),
});

export const ProjectSubagentsResultSchema = z.object({
  projectDir: z.string().nullable(),
  /**
   * The built-ins first, then the files: the person's (`~/.claude`, `~/.dawg`), then the
   * project's from the repository root down (`.claude` before `.dawg` in each folder), each
   * folder's sorted by name. Invalid and overridden ones included.
   */
  agents: z.array(SubagentDefinitionSchema),
  /** Where `subagent.create` writes: `~/.dawg/agents` and the project's `.dawg/agents` (null without a project). */
  folders: z.object({ user: z.string(), project: z.string().nullable() }),
  /**
   * Added (round 5, review): the agent the `agent` setting names for the project's new sessions,
   * with the settings file that names it; null when none does. Absent from older engines.
   */
  defaultAgent: z
    .object({ name: z.string().min(1), source: CompatSourceSchema })
    .nullable()
    .optional(),
});

/**
 * Writes a new agent file, `<name>.md` in the person's `~/.dawg/agents` or the project's
 * `.dawg/agents`, never under `.claude`. A bad name is InvalidParams; a file of that name already
 * there is InvalidState (it is never overwritten). New sessions pick the file up.
 */
export const SubagentCreateParamsSchema = z.object({
  /** The project; needed for `scope: "project"`, and used to report the new agent's status. */
  projectDir: z.string().min(1).nullable(),
  /** user: `~/.dawg/agents`; project: `<projectDir>/.dawg/agents`. */
  scope: z.enum(["user", "project"]),
  name: z.string(),
  description: z.string(),
  /** The system prompt: the file's body. */
  prompt: z.string().default(""),
  /** Tool names; null or absent for every tool a subagent can have. */
  tools: z.array(z.string().min(1)).nullable().optional(),
  disallowedTools: z.array(z.string().min(1)).optional(),
  model: z.string().min(1).nullable().optional(),
  permissionMode: PermissionModeSchema.nullable().optional(),
  memory: SubagentMemoryScopeSchema.nullable().optional(),
  background: z.boolean().optional(),
  isolation: z.enum(["worktree"]).nullable().optional(),
  /** Added (Phase 4, round 4). */
  effort: SubagentEffortSchema.nullable().optional(),
  /** Added (Phase 4, round 4). */
  color: SubagentColorSchema.nullable().optional(),
});

export const SubagentCreateResultSchema = z.object({
  /** The file written (absolute). */
  path: z.string(),
  /** The new agent as the listing now shows it. */
  agent: SubagentDefinitionSchema,
});

// ---------------------------------------------------------------------------------------------
// Added (Phase 4, round 4): the session's own agents
// ---------------------------------------------------------------------------------------------

/**
 * A session's own agents (`session.create`'s `agents`, the command line's `--agents`), in the
 * documented JSON shape: agent name to its front matter fields, with `prompt` for the system
 * prompt. They come before the project's and the person's files of the same name, need no
 * approval, and last for this opening of the session only. A value the engine cannot read whole
 * is InvalidParams, naming each problem.
 */
export const SessionAgentsSchema = z.record(z.string().min(1), z.record(z.string(), z.unknown()));
export type SessionAgents = z.infer<typeof SessionAgentsSchema>;

// ---------------------------------------------------------------------------------------------
// Added (Phase 4, round 5): an agent as the main session, and the person resuming an agent
// ---------------------------------------------------------------------------------------------

/**
 * The agent a whole session runs as (`session.create`'s `agent`, the command line's `--agent`,
 * the `agent` setting): its prompt, tools, mode, effort, MCP servers, hooks and memory apply to
 * the main conversation. A built-in's name works too.
 */
export const MainAgentNameSchema = z.string().trim().min(1).max(256);

/**
 * The person's own message to a subagent of an open session that has finished, failed or been
 * stopped (typed into its transcript in the app). It goes to the agent as `SendMessage` would,
 * and the agent works on it in the background; the parent session is told when it ends, as for
 * any background agent. An agent the person stopped takes it too, and the model may send it
 * more work again afterwards. InvalidState while the agent is still working, or when its type
 * is no longer defined; InvalidParams for an agent the session does not have.
 */
export const SubagentSendParamsSchema = z.object({
  /** The parent session, open on this connection. */
  sessionId: SessionIdSchema,
  agentId: z.string().min(1),
  message: z.string().trim().min(1),
});

export const SubagentSendResultSchema = z.object({
  /** The agent as it is now: queued or running with the person's message. */
  agent: SubagentInfoSchema,
});

export const SubagentSendMethod = {
  params: SubagentSendParamsSchema,
  result: SubagentSendResultSchema,
};
