/**
 * Tools for background tasks started by Bash with `run_in_background`.
 *
 * `TaskStop` follows the documented name and inputs (`task_id`, and the older `shell_id`).
 * `TaskOutput` is the documented name of the tool that read a task's output; the public
 * reference now lists it as removed (the model reads the output file instead) and no longer
 * documents its inputs, so its inputs here are our own choice.
 *
 * Round 7 follow-up: `TaskStop` also stops a workflow run by its run id, the way Stop in the Tasks
 * pane does: the run and every agent it started (../../workflows/runs.ts). Only a main session has
 * runs to stop; a subagent's TaskStop, a workflow's own agents included, finds none.
 */
import type { CommandDisplay } from "@dawg/protocol";
import type { PermissionSubject } from "../../contracts/permissions.ts";
import {
  DEFAULT_TOOL_LIMITS,
  type ToolContext,
  type ToolDefinition,
  type ToolOutput,
} from "../../contracts/tools.ts";
import { type WorkflowRuns, workflowRunsOf } from "../../workflows/runs.ts";
import { type BackgroundTaskInfo, getBackgroundTasks } from "./background.ts";
import { formatDuration } from "./bash.ts";

export interface TaskStopInput {
  task_id?: string;
  /** The older name for `task_id`. */
  shell_id?: string;
}

export interface TaskOutputInput {
  task_id: string;
  block?: boolean;
  timeout?: number;
}

const TASK_OUTPUT_DEFAULT_WAIT_MS = 30_000;

export const taskStopTool: ToolDefinition<TaskStopInput> = {
  name: "TaskStop",
  description: `Stop a background task that Bash started with run_in_background, given the task id that call returned. The task's command and every process it started are ended. Also stops a running workflow run, given its run id (wf-…), with every agent it started.`,
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", description: "The id of the task to stop." },
      shell_id: { type: "string", description: "Older name for task_id; use task_id." },
    },
    additionalProperties: false,
  },
  readOnly: false,

  permission(): PermissionSubject {
    return { kind: "none" };
  },

  async execute(input: TaskStopInput, ctx: ToolContext): Promise<ToolOutput> {
    const id = (input.task_id ?? input.shell_id ?? "").trim();
    const tasks = getBackgroundTasks(ctx.state);
    const runs = workflowRunsOf(ctx.state);
    if (!id)
      return errorOutput(
        `Give the task_id of the task to stop.${runningList(tasks.running(), runs)}`,
      );
    const before = tasks.get(id);
    if (!before) {
      // Round 7 follow-up: a workflow run, by its run id.
      const run = runs?.list().find((r) => r.runId === id);
      if (runs !== null && run !== undefined) return stopRun(runs, id, run.status);
      return errorOutput(
        `There is no background task ${shortId(id)}.${runningList(tasks.running(), runs)}`,
      );
    }
    if (before.status !== "running") {
      const text = `Task ${id} had already ended: ${describeEnd(before)}.`;
      return { content: [{ type: "text", text }], display: displayOf(before, null, [text]) };
    }
    const after = (await tasks.stop(id, "requested")) ?? before;
    const text = `Stopped task ${id} (${after.command}).`;
    return { content: [{ type: "text", text }], display: displayOf(after, null, [text]) };
  },
};

export const taskOutputTool: ToolDefinition<TaskOutputInput> = {
  name: "TaskOutput",
  description: `Check on a background task that Bash started with run_in_background: whether it is still running, its exit code once it has ended, and the output it printed since the last check. Set block to true to wait for the task to end first, for up to timeout milliseconds.`,
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", description: "The id of the task." },
      block: {
        type: "boolean",
        description: "Wait for the task to end before answering. Defaults to false.",
      },
      timeout: {
        type: "integer",
        minimum: 0,
        maximum: DEFAULT_TOOL_LIMITS.bashMaxTimeoutMs,
        description: `How long to wait when block is true, in milliseconds. Defaults to ${TASK_OUTPUT_DEFAULT_WAIT_MS}.`,
      },
    },
    required: ["task_id"],
    additionalProperties: false,
  },
  readOnly: true,

  permission(): PermissionSubject {
    return { kind: "none" };
  },

  async execute(input: TaskOutputInput, ctx: ToolContext): Promise<ToolOutput> {
    const tasks = getBackgroundTasks(ctx.state);
    const id = input.task_id.trim();
    if (!tasks.get(id)) {
      return errorOutput(`There is no background task ${id}.${runningList(tasks.running())}`);
    }
    if (input.block) {
      const wait = Math.min(
        Math.max(0, input.timeout ?? TASK_OUTPUT_DEFAULT_WAIT_MS),
        ctx.limits.bashMaxTimeoutMs,
      );
      await tasks.waitFor(id, wait, ctx.signal);
      if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error("aborted");
    }
    const read = await tasks.readOutput(id, ctx.limits.bashMaxOutputChars);
    if (!read) return errorOutput(`There is no background task ${id}.`);
    const { info } = read;
    const status =
      info.status === "running"
        ? `Task ${id} is still running (${formatDuration(Date.now() - info.startedAt)} so far).`
        : `Task ${id} has ended: ${describeEnd(info)}.`;
    const output = read.text.replace(/\n+$/, "");
    const text = output
      ? `${status}\nNew output:\n${output}`
      : `${status}\nNo new output since the last check.`;
    return {
      content: [{ type: "text", text }],
      display: displayOf(info, output === "" ? null : output, [status]),
    };
  },
};

function describeEnd(info: BackgroundTaskInfo): string {
  const ran = info.endedAt ? ` after ${formatDuration(info.endedAt - info.startedAt)}` : "";
  switch (info.stopReason) {
    case "requested":
      return `it was stopped on request${ran}`;
    case "time_limit":
      return `it was stopped at its time limit${ran}`;
    case "output_limit":
      return `it was stopped for printing too much output${ran}`;
    case "session_end":
      return `it was stopped when the session ended${ran}`;
    default:
      if (info.signal) return `it was ended by ${info.signal}${ran}`;
      return `it exited with code ${info.exitCode}${ran}`;
  }
}

function runningList(running: BackgroundTaskInfo[], runs: WorkflowRuns | null = null): string {
  const lines = running.map((t) => `\n- ${t.id}: ${t.description ?? t.command}`);
  // Round 7 follow-up: and the session's workflow runs that are going, for TaskStop.
  for (const run of runs?.list() ?? []) {
    if (run.status === "running") lines.push(`\n- ${run.runId}: workflow ${oneLine(run.name)}`);
  }
  if (lines.length === 0) return " No background tasks are running.";
  return ` Running background tasks:${lines.join("")}`;
}

/** A task id from the model, cut short for a message. */
function shortId(id: string): string {
  return id.length > 80 ? `${id.slice(0, 79)}…` : id;
}

function oneLine(value: string): string {
  const flat = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
}

/** Stops a workflow run as Stop in the Tasks pane does: the run and every agent it started. */
async function stopRun(runs: WorkflowRuns, id: string, status: string): Promise<ToolOutput> {
  if (status !== "running") {
    return {
      content: [{ type: "text", text: `Workflow run ${id} had already ended (${status}).` }],
    };
  }
  let stopped: boolean;
  try {
    stopped = await runs.stop(id, "Stopped with TaskStop.");
  } catch (error) {
    return errorOutput(`Workflow run ${id} could not be stopped: ${(error as Error).message}`);
  }
  const text = stopped
    ? `Stopped workflow run ${id} and every agent it started.`
    : `Workflow run ${id} had already ended.`;
  return { content: [{ type: "text", text }] };
}

/**
 * `output` is the new output this call returns, if any: a background task's whole output is in
 * its file, never in one call.
 */
function displayOf(
  info: BackgroundTaskInfo,
  output: string | null,
  notes: string[],
): CommandDisplay {
  return {
    kind: "command",
    command: info.command,
    cwd: info.cwd,
    exitCode: info.exitCode,
    durationMs: info.endedAt ? info.endedAt - info.startedAt : null,
    timedOut: info.stopReason === "time_limit",
    interrupted: info.stopReason === "requested" || info.stopReason === "session_end",
    backgroundTaskId: info.id,
    // Review fix (round 8): a group a foreground command left running has no output file.
    outputPath: info.outputPath === "" ? null : info.outputPath,
    output,
    notes,
  };
}

function errorOutput(message: string): ToolOutput {
  return { content: [{ type: "text", text: message }], isError: true };
}
