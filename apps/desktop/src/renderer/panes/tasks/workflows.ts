/** Round 7: how the Tasks pane words a workflow run, its phases and its agents. */
import {
  visibleLine,
  visibleText,
  type WorkflowAgent,
  type WorkflowCounts,
  type WorkflowPhase,
  type WorkflowRun,
  type WorkflowRunStatus,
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

/** Round 8: whether the person paused it: it still runs, but starts nothing until resumed. */
export function runPaused(run: WorkflowRun): boolean {
  return run.status === "running" && run.paused === true;
}

/** Round 8: "48k tokens", "1.2M tokens", "640 tokens". */
export function tokensText(tokens: number): string {
  if (tokens < 1_000) return tokens === 1 ? "1 token" : `${tokens} tokens`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k tokens`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M tokens`;
}

/** "Running · 3 agents", "Paused · 3 agents", and (round 8) the tokens they have used. */
export function runMeta(run: WorkflowRun): string {
  const agents = run.agentCount === 1 ? "1 agent" : `${run.agentCount} agents`;
  const word = runPaused(run) ? "Paused" : runStatusWord(run.status);
  const tokens = run.tokens === undefined || run.tokens === 0 ? "" : ` · ${tokensText(run.tokens)}`;
  return `${word} · ${agents}${tokens}`;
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

/**
 * One line of text, cut at `max` characters. Review (round 8): what could hide or reorder part of
 * it is written out first (@dawg/protocol's `visibleLine`), as on the plan card.
 */
export function oneLine(text: string, max = 120): string {
  return visibleLine(text, max);
}

/**
 * Review (round 8): a run with every text a script, a model or an agent wrote in it (its name,
 * description, messages, result, error and warning, its phases' titles, its agents' labels,
 * activities, results and errors) written out as the plan card writes it, so nothing in it can
 * hide or reorder what the person reads. Ids and counts are as they were.
 */
export function visibleRun(run: WorkflowRun): WorkflowRun {
  const v = visibleText;
  const maybe = (text: string | null) => (text === null ? null : v(text));
  return {
    ...run,
    name: v(run.name),
    description: v(run.description),
    logs: run.logs.map(v),
    notes: run.notes.map(v),
    result: maybe(run.result),
    error: maybe(run.error),
    resumedFrom: maybe(run.resumedFrom),
    ...(run.warning === undefined ? {} : { warning: v(run.warning) }),
    phases: run.phases.map((phase) => ({
      ...phase,
      title: maybe(phase.title),
      agents: phase.agents.map((agent) => ({
        ...agent,
        label: v(agent.label),
        phase: maybe(agent.phase),
        activity: maybe(agent.activity),
        result: maybe(agent.result),
        error: maybe(agent.error),
      })),
    })),
  };
}

const RETRY_WORDS: Record<NonNullable<WorkflowAgent["retryReason"]>, string> = {
  stalled: "restarted after it stalled",
  lost_reply: "restarted after its reply broke off",
  restarted: "restarted by you",
};

/**
 * Round 8: "attempt 2, restarted after it stalled", once an agent has started over; null on its
 * first attempt.
 */
export function attemptText(agent: WorkflowAgent): string | null {
  if (agent.attempt === undefined || agent.attempt <= 1) return null;
  const why = agent.retryReason === undefined ? "" : `, ${RETRY_WORDS[agent.retryReason]}`;
  return `attempt ${agent.attempt}${why}`;
}

/** What follows the state: what it does now, what it found, or why it failed. */
export function agentDetail(agent: WorkflowAgent): string | null {
  if (agent.state === "running" && agent.activity !== null) return oneLine(agent.activity);
  if (agent.state === "failed" && agent.error !== null) return oneLine(agent.error);
  if (agent.state === "completed" && agent.result !== null) return oneLine(agent.result);
  return null;
}

/** Whether the run still works: it can be stopped, paused or resumed. */
export function runActive(run: WorkflowRun): boolean {
  return run.status === "running";
}

/** Round 8: whether an agent can be restarted: it is at work in a run that still runs. */
export function agentRestartable(run: WorkflowRun, agent: WorkflowAgent): boolean {
  return runActive(run) && agent.state === "running";
}

/** Round 8: a name `workflow.save` can use that is also typed as a command: `/name`. */
const COMMAND_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Round 8: why a name cannot be saved as a command, or null when it can. */
export function saveNameProblem(name: string): string | null {
  if (name === "") return "Give it a name.";
  if (name.length > 64) return "Use 64 characters at most.";
  if (!COMMAND_NAME.test(name)) {
    return "Start with a letter, then use letters, digits, dashes or underscores, so it can be typed as a command.";
  }
  return null;
}

/** Round 8: the name the save dialog offers: the script's own, made typeable where it is not. */
export function suggestedSaveName(run: WorkflowRun): string {
  const name = run.name
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^[^A-Za-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
  return saveNameProblem(name) === null ? name : "";
}
