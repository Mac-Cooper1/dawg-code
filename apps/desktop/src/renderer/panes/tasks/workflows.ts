/** Round 7: how the Tasks pane words a workflow run, its phases and its agents. */
import type {
  WorkflowAgent,
  WorkflowCounts,
  WorkflowPhase,
  WorkflowRun,
  WorkflowRunStatus,
} from "@dawg/protocol";

/** "Running", "Done", "Failed" or "Stopped". */
export function runStatusWord(status: WorkflowRunStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
  }
}

/** "Running · 3 agents". */
export function runMeta(run: WorkflowRun): string {
  const agents = run.agentCount === 1 ? "1 agent" : `${run.agentCount} agents`;
  return `${runStatusWord(run.status)} · ${agents}`;
}

/** A phase's title; agents started before the first `phase()` call are just "Agents". */
export function phaseTitle(phase: WorkflowPhase): string {
  return phase.title ?? "Agents";
}

const COUNT_ORDER: readonly (keyof WorkflowCounts)[] = [
  "running",
  "queued",
  "pending",
  "completed",
  "failed",
  "stopped",
];

const COUNT_WORD: Record<keyof WorkflowCounts, string> = {
  running: "running",
  queued: "waiting for the model",
  pending: "waiting to start",
  completed: "done",
  failed: "failed",
  stopped: "stopped",
};

/** "2 done · 1 running · 1 failed", or "Not started" for a listed phase no agent reached yet. */
export function countsText(counts: WorkflowCounts): string {
  const parts = COUNT_ORDER.filter((key) => counts[key] > 0).map(
    (key) => `${counts[key]} ${COUNT_WORD[key]}`,
  );
  return parts.length === 0 ? "Not started" : parts.join(" · ");
}

/** Every agent the phase counts, shown or not. */
export function phaseTotal(counts: WorkflowCounts): number {
  return COUNT_ORDER.reduce((sum, key) => sum + counts[key], 0);
}

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** "Waiting to start", "Waiting for the model (2nd in line)", "Running", "Done"… */
export function agentStateText(agent: WorkflowAgent): string {
  switch (agent.state) {
    case "pending":
      return "Waiting to start";
    case "queued":
      return agent.queuePosition === null
        ? "Waiting for the model"
        : agent.queuePosition === 1
          ? "Waiting for the model (next)"
          : `Waiting for the model (${ordinal(agent.queuePosition)} in line)`;
    case "running":
      return "Running";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
  }
}

/** One line of text, cut at `max` characters. */
export function oneLine(text: string, max = 120): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** What follows the state: what it does now, what it found, or why it failed. */
export function agentDetail(agent: WorkflowAgent): string | null {
  if (agent.state === "running" && agent.activity !== null) return oneLine(agent.activity);
  if (agent.state === "failed" && agent.error !== null) return oneLine(agent.error);
  if (agent.state === "completed" && agent.result !== null) return oneLine(agent.result);
  return null;
}

/** Whether the run still works: it can be stopped. */
export function runActive(run: WorkflowRun): boolean {
  return run.status === "running";
}
