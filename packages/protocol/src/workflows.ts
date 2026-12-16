/**
 * Added (Phase 5, round 7): workflows (Phase 5 spec, "Workflows"; code.claude.com/docs/en/workflows
 * and the Agent SDK reference's `Workflow` tool). Additive to protocol version 3: one method, one
 * event, and optional fields on `SessionSnapshot`, `PermissionRequest` and `SubagentInfo`.
 *
 * - A workflow is a script the model writes (or a saved one it runs by name) that starts many
 *   subagents with `agent()`, `parallel()` and `pipeline()`, grouped under `phase()` titles. The
 *   engine runs it in the background, in an interpreter with no access to the machine; each
 *   agent is an ordinary subagent of the session, under its permissions.
 * - `workflow.updated` carries one run whole each time it changes (coalesced, so a wide fan-out
 *   sends a few events a second at most), and is stored, so a replay rebuilds the list; a
 *   snapshot carries the latest of each. `workflow.cancel` stops a run and the agents in it.
 * - Before a run starts, a permission prompt for it carries the plan (`PermissionRequest.workflow`):
 *   its name, description, phases and the whole script, so the person can read what will run.
 *
 * This file imports nothing from common.ts, which imports `WorkflowPlanSchema` from it.
 */
import { z } from "zod";
import { DawgLabelSchema } from "./dawg-handoffs.ts";

const IdSchema = z.string().min(1);
const TimeSchema = z.number().int().nonnegative();

// ---------------------------------------------------------------------------------------------
// The plan a permission prompt shows
// ---------------------------------------------------------------------------------------------

/** One entry of the script's `meta.phases`: the title `phase()` is called with. */
export const WorkflowPhasePlanSchema = z.object({
  title: z.string(),
  /** The entry's own description, when it is an object with one; null otherwise. */
  description: z.string().nullable(),
});
export type WorkflowPhasePlan = z.infer<typeof WorkflowPhasePlanSchema>;

/**
 * Where a run's script comes from:
 * - inline: the model wrote it for this task (the call's `script`);
 * - project: a workflow saved in the project (`.dawg/workflows/` or `.claude/workflows/`);
 * - user: one of the person's own (`~/.dawg/workflows/` or `~/.claude/workflows/`);
 * - file: a script file the call named (`scriptPath`).
 */
export const WorkflowSourceSchema = z.enum(["inline", "project", "user", "file"]);
export type WorkflowSource = z.infer<typeof WorkflowSourceSchema>;

/** What a run would be: shown before it starts, and kept with the run. */
export const WorkflowPlanSchema = z.object({
  /** The script's `meta.name`. */
  name: z.string(),
  /** The script's `meta.description`. */
  description: z.string(),
  /** The script's `meta.phases`, in order; empty when it lists none. */
  phases: z.array(WorkflowPhasePlanSchema),
  source: WorkflowSourceSchema,
  /** The file the script was read from; null for an inline script. */
  path: z.string().nullable(),
  /** The whole script, as it will run. */
  script: z.string(),
  /** The call's `args` as JSON, cut to a few thousand characters; null when it passed none. */
  args: z.string().nullable(),
  /** The earlier run this one resumes (`resumeFromRunId`); null for a new run. */
  resumeFrom: z.string().nullable(),
  /**
   * Added (round 7, review): the identity of the script and its args together ("sha256:" and 64
   * hex digits). The run starts only if what it would run still has this digest, so a prompt's
   * approval never covers a file changed after it was shown.
   */
  digest: z.string().optional(),
  /**
   * Added (round 7 follow-up): the plugin a workflow comes from, by its name, for a plugin's
   * workflow (`/<plugin>:<meta.name>`). `source` is then "user": the person installed it. Missing
   * for every other workflow.
   */
  plugin: z.string().optional(),
});
export type WorkflowPlan = z.infer<typeof WorkflowPlanSchema>;

// ---------------------------------------------------------------------------------------------
// A run
// ---------------------------------------------------------------------------------------------

/**
 * - running: the script runs or waits on its agents;
 * - completed: the script returned; `result` holds the start of what it returned;
 * - failed: the script threw, broke one of its limits, or could not start; `error` says why;
 * - stopped: the person or the model stopped it, or its session closed.
 */
export const WorkflowRunStatusSchema = z.enum(["running", "completed", "failed", "stopped"]);
export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;

/**
 * One `agent()` call:
 * - pending: waiting for the run's concurrency limit (the smaller of the documented cap and the
 *   model's slots);
 * - queued: started, waiting for a free model slot (its subagent is queued);
 * - running, completed, failed, stopped: as its subagent. A call answered from an earlier run's
 *   record is completed with `replayed` set, and never had a subagent of its own.
 */
export const WorkflowAgentStateSchema = z.enum([
  "pending",
  "queued",
  "running",
  "completed",
  "failed",
  "stopped",
]);
export type WorkflowAgentState = z.infer<typeof WorkflowAgentStateSchema>;

/**
 * Added (round 8): why an agent's latest attempt began, when it is not its first
 * (code.claude.com/docs/en/workflows, "When an agent stalls and restarts"):
 * - stalled: nothing came from it for its stall window, so it started over from the same task;
 * - lost_reply: the model stopped sending its reply, and dawg gave up waiting on it;
 * - restarted: the person restarted it (`workflow.restartAgent`, `/workflows restart`).
 */
export const WorkflowRetryReasonSchema = z.enum(["stalled", "lost_reply", "restarted"]);
export type WorkflowRetryReason = z.infer<typeof WorkflowRetryReasonSchema>;

/**
 * Added (round 8): the documented size guideline (`workflowSizeGuideline`), the number of agents
 * the model aims for when it writes a workflow: none, fewer than 5, 10 or 50.
 */
export const WorkflowSizeGuidelineSchema = z.enum(["unrestricted", "small", "medium", "large"]);
export type WorkflowSizeGuideline = z.infer<typeof WorkflowSizeGuidelineSchema>;

export const WorkflowAgentSchema = z.object({
  /** Its place in the order the script started agents, from 0. */
  index: z.number().int().nonnegative(),
  /** The call's `label`, else the start of its prompt. */
  label: z.string(),
  /** The `phase()` title it was started under; null before the first `phase()` call. */
  phase: z.string().nullable(),
  state: WorkflowAgentStateSchema,
  /** Its subagent in the session ("agent-7"), whose transcript can be opened; null when it has none. */
  agentId: z.string().nullable(),
  /** Its subagent's own session, for `session.replay`; null when it has none. */
  sessionId: z.string().nullable(),
  /** While queued: its place in line for a model slot (1 = next). Otherwise null. */
  queuePosition: z.number().int().positive().nullable(),
  /** True when its result came from an earlier run's record instead of a new agent. */
  replayed: z.boolean(),
  /** What it is doing now, one line ("Read src/app.ts"), or null. */
  activity: z.string().nullable(),
  /** The start of its result, one line, once it has one. */
  result: z.string().nullable(),
  /** Why it failed, once it has. */
  error: z.string().nullable(),
  startedAt: TimeSchema.nullable(),
  endedAt: TimeSchema.nullable(),
  /**
   * Added (round 8): the attempt it is on, from 1, once it has started over: each attempt is a
   * new subagent given the same task. Absent on the first attempt.
   */
  attempt: z.number().int().positive().optional(),
  /** Added (round 8): why the latest attempt began; absent on the first attempt. */
  retryReason: WorkflowRetryReasonSchema.optional(),
  /**
   * Added (Phase 6, milestone 14): the step was handed to this dawg (`agent()`'s `dawg`): a run of
   * the dawg's own, under its grants, budgets and confinement, whose session `sessionId` names.
   * `agentId` is then null: it is no subagent of the session.
   */
  dawg: DawgLabelSchema.optional(),
});
export type WorkflowAgent = z.infer<typeof WorkflowAgentSchema>;

/** How many of a phase's agents are in each state. */
export const WorkflowCountsSchema = z.object({
  pending: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  stopped: z.number().int().nonnegative(),
});
export type WorkflowCounts = z.infer<typeof WorkflowCountsSchema>;

export const WorkflowPhaseSchema = z.object({
  /** The `phase()` title; null for agents started before the first `phase()` call. */
  title: z.string().nullable(),
  /** True when `meta.phases` lists it (a listed phase shows before its first agent starts). */
  declared: z.boolean(),
  counts: WorkflowCountsSchema,
  /**
   * Its agents in start order: every one that is not finished, and the latest of the rest, up to
   * a bound, so a wide fan-out stays a small event. `hidden` says how many are left out.
   */
  agents: z.array(WorkflowAgentSchema),
  hidden: z.number().int().nonnegative(),
});
export type WorkflowPhase = z.infer<typeof WorkflowPhaseSchema>;

export const WorkflowRunSchema = z.object({
  /** "wf-…": what `resumeFromRunId` and `workflow.cancel` take. Also the run's background task id. */
  runId: IdSchema,
  name: z.string(),
  description: z.string(),
  status: WorkflowRunStatusSchema,
  /** Declared phases first, in `meta.phases` order, then others as the script reaches them. */
  phases: z.array(WorkflowPhaseSchema),
  /** The latest of the script's `log()` messages, oldest first. */
  logs: z.array(z.string()),
  /** `agent()` calls so far. */
  agentCount: z.number().int().nonnegative(),
  /** The start of what the script returned, once it has. */
  result: z.string().nullable(),
  /** Why it failed or stopped, for people. */
  error: z.string().nullable(),
  startedAt: TimeSchema,
  endedAt: TimeSchema.nullable(),
  /** The turn that started it, or null. */
  turnId: z.string().nullable(),
  /** Where its script is kept for this session. */
  scriptPath: z.string(),
  /** The earlier run it resumed, or null. */
  resumedFrom: z.string().nullable(),
  /** Notes about the script's options dawg accepted but cannot apply here, one sentence each. */
  notes: z.array(z.string()),
  /**
   * Added (round 8): true while the person has paused the run (`workflow.pause`): no agent starts
   * and the script waits, while agents already at work carry on. `status` stays "running".
   * Absent or false otherwise.
   */
  paused: z.boolean().optional(),
  /**
   * Added (round 8): the large-workflow warning, in a sentence, once the run schedules more agents
   * than the size guideline's (25 unless the person chose one) or its projected tokens pass 1.5
   * million. Advisory: the run carries on. Absent while there is none, and when ultracode is on.
   */
  warning: z.string().optional(),
  /** Added (round 8): the size guideline in force when the run started. */
  sizeGuideline: WorkflowSizeGuidelineSchema.optional(),
  /** Added (round 8): tokens its agents have used so far, prompt and reply, every attempt included. */
  tokens: z.number().int().nonnegative().optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

/**
 * A run started, moved on or ended. Sent whole; the latest event for a `runId` is its state.
 * The common fields are written out here rather than taken from events.ts, which imports this file.
 */
export const WorkflowUpdatedEventSchema = z.object({
  sessionId: IdSchema,
  seq: z.number().int().positive(),
  time: TimeSchema,
  run: WorkflowRunSchema,
});

/** Stops a running workflow of an open session and every agent in it (the Tasks pane's Stop). */
export const WorkflowCancelParamsSchema = z.object({
  sessionId: IdSchema,
  runId: IdSchema,
});

export const WorkflowCancelResultSchema = z.object({
  /** False when it had already ended. */
  stopped: z.boolean(),
});

export const WorkflowCancelMethod = {
  params: WorkflowCancelParamsSchema,
  result: WorkflowCancelResultSchema,
};

/**
 * Added (round 8): pauses a running workflow of an open session (the Tasks pane's Pause,
 * `/workflows pause <id>`). No agent starts while it is paused and the script waits, so the
 * script's compute budget does not run down; agents already at work carry on and their results
 * wait for the resume. Stop still works on a paused run.
 */
export const WorkflowPauseParamsSchema = z.object({
  sessionId: IdSchema,
  runId: IdSchema,
});

export const WorkflowPauseResultSchema = z.object({
  /** True once the run is paused, also when it already was. */
  paused: z.boolean(),
  /** Why it could not be paused (it ended, or no such run), in a sentence; null when it was. */
  reason: z.string().nullable(),
});

export const WorkflowPauseMethod = {
  params: WorkflowPauseParamsSchema,
  result: WorkflowPauseResultSchema,
};

/** Added (round 8): resumes a paused workflow (the Tasks pane's Resume, `/workflows resume <id>`). */
export const WorkflowResumeParamsSchema = z.object({
  sessionId: IdSchema,
  runId: IdSchema,
});

export const WorkflowResumeResultSchema = z.object({
  /** True once the run is going again, also when it was not paused. */
  resumed: z.boolean(),
  /** Why it could not be resumed, in a sentence; null when it was. */
  reason: z.string().nullable(),
});

export const WorkflowResumeMethod = {
  params: WorkflowResumeParamsSchema,
  result: WorkflowResumeResultSchema,
};

/**
 * Added (round 8): restarts one running agent of a running workflow (the Tasks pane's Restart,
 * `/workflows restart <id> <agent>`): its subagent is stopped and a new one starts on the same
 * task, counting as one of the agent's attempts. `index` is the agent's `WorkflowAgent.index`.
 */
export const WorkflowRestartAgentParamsSchema = z.object({
  sessionId: IdSchema,
  runId: IdSchema,
  index: z.number().int().nonnegative(),
});

export const WorkflowRestartAgentResultSchema = z.object({
  restarted: z.boolean(),
  /** Why it was not restarted (not running, out of attempts, the run ended), in a sentence. */
  reason: z.string().nullable(),
});

export const WorkflowRestartAgentMethod = {
  params: WorkflowRestartAgentParamsSchema,
  result: WorkflowRestartAgentResultSchema,
};

/** Added (round 8): where `workflow.save` writes: the project's `.dawg/workflows` or `~/.dawg/workflows`. */
export const WorkflowSaveLocationSchema = z.enum(["project", "user"]);
export type WorkflowSaveLocation = z.infer<typeof WorkflowSaveLocationSchema>;

/**
 * Added (round 8): saves a run's script as a saved workflow, `<name>.js` in a `.dawg/workflows`
 * folder (never `.claude/`), so it runs again as `/<name>` (the Tasks pane's Save,
 * `/workflows save <id> [name]`). The file is the person's own from then on.
 */
export const WorkflowSaveParamsSchema = z.object({
  sessionId: IdSchema,
  runId: IdSchema,
  /**
   * The command name; the script's own `meta.name` when absent. A letter, then letters, digits,
   * `_` and `-`: 64 characters at most.
   */
  name: z.string().min(1).max(64).optional(),
  /** Default "project". */
  location: WorkflowSaveLocationSchema.optional(),
  /** Replace a file of that name; without it a clash is answered with `exists: true` and nothing written. */
  overwrite: z.boolean().optional(),
});

export const WorkflowSaveResultSchema = z.object({
  saved: z.boolean(),
  /** The file written, or the one that is in the way. Null when nothing was decided on. */
  path: z.string().nullable(),
  /** The name it was saved (or would be saved) under. */
  name: z.string().nullable(),
  /** True when a file of that name is already there and `overwrite` was not given. */
  exists: z.boolean(),
  /** Why it was not saved, in a sentence; null when it was. */
  reason: z.string().nullable(),
});

export const WorkflowSaveMethod = {
  params: WorkflowSaveParamsSchema,
  result: WorkflowSaveResultSchema,
};
