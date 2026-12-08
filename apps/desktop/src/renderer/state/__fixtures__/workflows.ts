/** Round 7: workflow runs for tests (`workflow.updated`, `SessionSnapshot.workflows`). */
import type {
  WorkflowAgent,
  WorkflowCounts,
  WorkflowPhase,
  WorkflowPlan,
  WorkflowRun,
} from "@dawg/protocol";
import { PROJECT, T0 } from "./streams.ts";

export function makeWorkflowAgent(
  index: number,
  overrides: Partial<WorkflowAgent> = {},
): WorkflowAgent {
  return {
    index,
    label: `Agent ${index}`,
    phase: null,
    state: "running",
    agentId: `agent-${index + 1}`,
    sessionId: `s1-agent-${index + 1}`,
    queuePosition: null,
    replayed: false,
    activity: null,
    result: null,
    error: null,
    startedAt: T0,
    endedAt: null,
    ...overrides,
  };
}

/** Counts the agents listed, by state. */
export function countAgents(agents: readonly WorkflowAgent[]): WorkflowCounts {
  const counts: WorkflowCounts = {
    pending: 0,
    queued: 0,
    running: 0,
    completed: 0,
    failed: 0,
    stopped: 0,
  };
  for (const agent of agents) counts[agent.state] += 1;
  return counts;
}

export function makePhase(
  title: string | null,
  agents: WorkflowAgent[],
  overrides: Partial<WorkflowPhase> = {},
): WorkflowPhase {
  return {
    title,
    declared: title !== null,
    counts: countAgents(agents),
    agents: agents.map((agent) => ({ ...agent, phase: title })),
    hidden: 0,
    ...overrides,
  };
}

/** A running run with two declared phases: one agent done in Find, one failed and one running in Audit. */
export function makeWorkflowRun(
  runId = "wf-1a2b3c4d",
  overrides: Partial<WorkflowRun> = {},
): WorkflowRun {
  return {
    runId,
    name: "audit-routes",
    description: "Audit every route handler for missing auth checks",
    status: "running",
    phases: [
      makePhase("Find", [
        makeWorkflowAgent(0, {
          label: "List the route files",
          state: "completed",
          result: "src/routes/users.ts, src/routes/admin.ts",
          endedAt: T0 + 30_000,
        }),
      ]),
      makePhase("Audit", [
        makeWorkflowAgent(1, {
          label: "src/routes/users.ts",
          state: "failed",
          error: "The model's server stopped answering.",
          endedAt: T0 + 50_000,
        }),
        makeWorkflowAgent(2, {
          label: "src/routes/admin.ts",
          state: "running",
          activity: "Read src/routes/admin.ts",
        }),
      ]),
    ],
    logs: ["Found 2 route files."],
    agentCount: 3,
    result: null,
    error: null,
    startedAt: T0,
    endedAt: null,
    turnId: "t1",
    scriptPath: `/Users/you/.dawg/projects/tally/s1/workflows/${runId}/script.js`,
    resumedFrom: null,
    notes: [],
    ...overrides,
  };
}

/** The plan a Workflow call's permission request carries. */
export function makeWorkflowPlan(overrides: Partial<WorkflowPlan> = {}): WorkflowPlan {
  return {
    name: "audit-routes",
    description: "Audit every route handler for missing auth checks",
    phases: [
      { title: "Find", description: null },
      { title: "Audit", description: "One agent per file" },
    ],
    source: "project",
    path: `${PROJECT}/.claude/workflows/audit-routes.js`,
    script:
      "export const meta = { name: 'audit-routes', description: 'Audit every route handler' }\nphase('Find')\nconst found = await agent('List the route files.')\nreturn found\n",
    args: null,
    resumeFrom: null,
    ...overrides,
  };
}
