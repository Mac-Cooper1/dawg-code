/**
 * Round 7 follow-up: a session's workflow runs, as tools reach them. TaskStop stops a run by its
 * id, the way Stop in the Tasks pane does (`workflow.cancel`). Only the main session puts its
 * runs here: a subagent, a workflow's own agents included, finds none and cannot stop one.
 */
import type { WorkflowRun } from "@dawg/protocol";
import type { ToolContext } from "../contracts/tools.ts";

export const WORKFLOW_RUNS_STATE_KEY = "workflows.runs";

/** What TaskStop and `/workflows` need of the session's workflows (../workflows/manager.ts). */
export interface WorkflowRuns {
  /** Every run of the session, oldest first. */
  list(): WorkflowRun[];
  /** Stops a running run; false when it had already ended, and throws for an unknown one. */
  stop(runId: string, reason?: string): Promise<boolean>;
}

/** The session's workflow runs, from a tool's context; null in a subagent's session. */
export function workflowRunsOf(state: ToolContext["state"]): WorkflowRuns | null {
  return state.get<WorkflowRuns | null>(WORKFLOW_RUNS_STATE_KEY, () => null);
}
