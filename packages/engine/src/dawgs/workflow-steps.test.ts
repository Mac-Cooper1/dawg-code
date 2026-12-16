/**
 * Phase 6, milestone 14: `agent({ dawg })` in a Workflow. A step handed to a dawg is a run of the
 * dawg's own, under its grants, budgets and confinement, which the workflow waits for as for any
 * agent: from a dawg's chat under that dawg's grants and its turn's chain, from a coding session
 * as the person's own.
 */
import { readdir } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest, WorkflowRun } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { type ChatHarness, MAIN, say, systemOf } from "./__fixtures__/chats.ts";
import { bodiesOf, grantHandoffs, laneFor, makeTeam } from "./__fixtures__/handoffs.ts";
import { activityOf, startRuns } from "./__fixtures__/runs.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const TWO_DAWGS = `export const meta = { name: 'two-dawgs', description: 'Scout finds, Biscuit writes.' }
const [found, written] = await parallel([
  () => agent('Find the launch date.', { dawg: 'scout', label: 'Scout finds the date' }),
  () => agent('Write one line about the launch.', { dawg: '@biscuit' }),
])
return { found, written }
`;

/** Allows the workflow itself, as the person would, and counts what else was asked. */
function allowWorkflows(session: SessionRuntime, asked: PermissionRequest[]): () => void {
  return session.subscribe((event: LoggedEvent) => {
    if (event.event !== "permission.requested") return;
    const request = (event.payload as unknown as { request: PermissionRequest }).request;
    asked.push(request);
    if (request.toolName === "Workflow") {
      setImmediate(() =>
        session.respondPermission(request.requestId, { behavior: "allow", scope: "once" }),
      );
    }
  });
}

async function runEnded(sessionId: string): Promise<WorkflowRun> {
  const event = await h.waitFor(
    (e) =>
      e.event === "workflow.updated" &&
      e.payload.sessionId === sessionId &&
      ["completed", "failed"].includes((e.payload.run as WorkflowRun).status),
    30_000,
  );
  return event.payload.run as WorkflowRun;
}

describe.each([
  { sandbox: true, where: "with the sandbox" },
  { sandbox: false, where: "where the sandbox cannot run" },
])("$where", ({ sandbox }) => {
  it("a Workflow in a dawg's chat hands two steps to two dawgs under its grants", async () => {
    h = await startRuns({ sandbox, share: true });
    const { rex, scout, biscuit } = await makeTeam(h);
    await grantHandoffs(h, rex, scout, biscuit);
    laneFor(h, "scout", "scout", text("The launch is on 2 March."));
    laneFor(h, "biscuit", "biscuit", text("Tally launched."));
    laneFor(
      h,
      "rex",
      "rex",
      toolCall("Workflow", { script: TWO_DAWGS }),
      text("Started."),
      text("Both steps are back."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    const asked: PermissionRequest[] = [];
    const stop = allowWorkflows(chat, asked);
    try {
      await chat.run(say("Get the launch written up."));
      const run = await runEnded(chat.id);
      expect(run.status).toBe("completed");
      expect(run.result).toContain("The launch is on 2 March.");
      expect(run.result).toContain("Tally launched.");
      // Each step was its dawg's, shown as such, with its run's session.
      const agents = run.phases.flatMap((phase) => phase.agents);
      expect(agents.map((agent) => agent.dawg?.id).sort()).toEqual([scout, biscuit].sort());
      for (const agent of agents) {
        expect(agent.agentId).toBeNull();
        expect(agent.sessionId).not.toBeNull();
      }
    } finally {
      stop();
    }
    // Under Rex's grants: nothing was asked but the workflow itself.
    expect(asked.map((request) => request.toolName)).toEqual(["Workflow"]);
    // Each ran in its own folder, with its own instructions, and left a report there.
    expect(systemOf(bodiesOf(h, "scout")[0])).toContain("Scout's own rule");
    expect(systemOf(bodiesOf(h, "biscuit")[0])).toContain("Biscuit's own rule");
    const [scoutLine] = await activityOf(h, scout);
    expect(scoutLine?.run).toEqual({
      cause: "handoff",
      from: { id: rex, name: "Rex", handle: "rex", sessionId: chat.id },
    });
    expect(await readdir(h.of(biscuit, "runs"))).toContain(
      `${(await activityOf(h, biscuit))[0]?.sessionId}.jsonl`,
    );
  });
});

describe("a Workflow's step handed to a dawg", () => {
  it("from a coding session is the person's own: no grant is asked for", async () => {
    h = await startRuns({ share: true });
    const { scout, biscuit } = await makeTeam(h);
    laneFor(h, "scout", "scout", text("The launch is on 2 March."));
    laneFor(h, "biscuit", "biscuit", text("Tally launched."));
    h.mock.addLane("coding", {
      match: { system: "You are dawg" },
      replies: [toolCall("Workflow", { script: TWO_DAWGS }), text("Started."), text("Done.")],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    const stop = allowWorkflows(session, asked);
    try {
      await session.run(say("Get the launch written up."));
      const run = await runEnded(session.id);
      expect(run.status).toBe("completed");
      expect(run.result).toContain("Tally launched.");
    } finally {
      stop();
    }
    expect(asked.map((request) => request.toolName)).toEqual(["Workflow"]);
    const [line] = await activityOf(h, scout);
    // Sent by nobody named: a coding session is no dawg.
    expect(line?.run).toEqual({ cause: "send", from: null });
    expect(await activityOf(h, biscuit)).toHaveLength(1);
    // Its words are the script's, after dawg-code's note: never the person's.
    const said = JSON.stringify(bodiesOf(h, "scout")[0]?.messages);
    expect(said).toContain("a script wrote it, not the person");
  });

  it("takes none of a subagent's options", async () => {
    h = await startRuns({ share: true });
    await makeTeam(h);
    const script = `export const meta = { name: 'typed', description: 'A dawg with a type.' }
return await agent('Find it.', { dawg: 'scout', agentType: 'Explore' })`;
    h.mock.addLane("coding", {
      match: { system: "You are dawg" },
      replies: [toolCall("Workflow", { script }), text("Started."), text("Done.")],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const stop = allowWorkflows(session, []);
    try {
      await session.run(say("Go."));
      const run = await runEnded(session.id);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("agent()'s dawg takes no agentType");
    } finally {
      stop();
    }
    expect(await readdir(path.join(h.storeRoot, "dawgs")).catch(() => [])).not.toContain("runs");
  });
});
