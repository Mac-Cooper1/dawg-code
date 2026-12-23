/**
 * Phase 6, milestone 14: `agent({ dawg })` in a Workflow. A step handed to a dawg is a run of the
 * dawg's own, under its grants, budgets and confinement, which the workflow waits for as for any
 * agent: from a dawg's chat under that dawg's grants and its turn's chain, from a coding session
 * as the person's own.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest, PermissionResponse, WorkflowRun } from "@dawg/protocol";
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
function allowWorkflows(
  session: SessionRuntime,
  asked: PermissionRequest[],
  /** Milestone 14 (review): how the person answers a coding session's first step to a dawg. */
  steps: "once" | "session" | "deny" | null = null,
): () => void {
  return session.subscribe((event: LoggedEvent) => {
    if (event.event !== "permission.requested") return;
    const request = (event.payload as unknown as { request: PermissionRequest }).request;
    asked.push(request);
    const answer: PermissionResponse | null =
      request.dawgStep !== undefined
        ? steps === "deny"
          ? { behavior: "deny", message: "Not that dawg." }
          : steps === "once"
            ? { behavior: "allow", scope: "once" }
            : steps === "session"
              ? { behavior: "allow", scope: "always", rules: [] }
              : null
        : request.toolName === "Workflow"
          ? { behavior: "allow", scope: "once" }
          : null;
    if (answer !== null) setImmediate(() => session.respondPermission(request.requestId, answer));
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
  it("from a coding session is the person's own: no grant, but a card for each dawg, once", async () => {
    h = await startRuns({ share: true });
    const { scout, biscuit } = await makeTeam(h);
    laneFor(h, "scout", "scout", text("The launch is on 2 March."), text("Still 2 March."));
    laneFor(h, "biscuit", "biscuit", text("Tally launched."), text("Tally launched again."));
    h.mock.addLane("coding", {
      match: { system: "You are Dawg Code" },
      replies: [
        toolCall("Workflow", { script: TWO_DAWGS }),
        text("Started."),
        text("Done."),
        toolCall("Workflow", { script: TWO_DAWGS }),
        text("Again."),
        text("Done again."),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    const stop = allowWorkflows(session, asked, "session");
    try {
      await session.run(say("Get the launch written up."));
      const run = await runEnded(session.id);
      expect(run.status).toBe("completed");
      expect(run.result).toContain("Tally launched.");
      // Review: each dawg's first step asked the person, on a card of its own; allowed for the
      // session, the next run's steps to the same dawgs ask nothing more.
      const cards = asked.filter((request) => request.dawgStep !== undefined);
      expect(cards.map((card) => card.dawgStep?.to.id).sort()).toEqual([scout, biscuit].sort());
      expect(cards[0]?.title).toMatch(/^Let this session's workflow hand work to /);
      // The run's end wakes the session; then the person asks once more.
      const woke = await h.waitFor(
        (e) =>
          e.event === "turn.started" &&
          e.payload.sessionId === session.id &&
          e.payload.wake === true,
        30_000,
      );
      await h.waitFor(
        (e) =>
          e.event === "turn.finished" &&
          e.payload.sessionId === session.id &&
          e.payload.turnId === woke.payload.turnId,
        30_000,
      );
      await session.run(say("Once more."));
      await h.waitFor(
        (e) =>
          e.event === "workflow.updated" &&
          e.payload.sessionId === session.id &&
          (e.payload.run as WorkflowRun).runId !== run.runId &&
          (e.payload.run as WorkflowRun).status === "completed",
        30_000,
      );
      expect(asked.filter((request) => request.dawgStep !== undefined)).toHaveLength(2);
    } finally {
      stop();
    }
    const [line] = await activityOf(h, scout);
    // Sent by nobody named: a coding session is no dawg, and the run says it was its workflow.
    expect(line?.run).toEqual({ cause: "send", from: null, workflow: { sessionId: session.id } });
    expect(await activityOf(h, biscuit)).toHaveLength(2);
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
      match: { system: "You are Dawg Code" },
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

describe("a coding session's Workflow step to a dawg (review)", () => {
  it("asks the person whatever the rules and the mode say, and a no hands nothing over", async () => {
    h = await startRuns({ share: true });
    const { scout } = await makeTeam(h);
    // Every allow there is, in the loosest mode a coding session has: none answers the card.
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Workflow", "Agent", "Bash(*)"] } }),
    );
    const script = `export const meta = { name: 'to-scout', description: 'One step to Scout.' }
return await agent('Find the date.', { dawg: 'scout' })`;
    laneFor(h, "scout", "scout", text("Should never run."));
    h.mock.addLane("coding", {
      match: { system: "You are Dawg Code" },
      replies: [toolCall("Workflow", { script }), text("Started."), text("Done.")],
    });
    const session = await h.engine.createSession({ cwd: h.project, mode: "bypassPermissions" });
    const asked: PermissionRequest[] = [];
    const stop = allowWorkflows(session, asked, "deny");
    try {
      await session.run(say("Find the date."));
      const run = await runEnded(session.id);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("did not let this workflow hand a step to Scout");
    } finally {
      stop();
    }
    const cards = asked.filter((request) => request.dawgStep !== undefined);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.dawgStep).toMatchObject({ to: { id: scout }, message: "Find the date." });
    expect(await activityOf(h, scout)).toEqual([]);
    expect(await readdir(h.of(scout)).catch(() => [])).not.toContain("runs");
  });
});

describe("a coding session's card for a step to a dawg (second look)", () => {
  it("allowed for this step alone, asks again at the dawg's next step", async () => {
    h = await startRuns({ share: true });
    const { scout } = await makeTeam(h);
    const script = (what: string) =>
      `export const meta = { name: 'one', description: 'One step to Scout.' }
return await agent('Find the ${what}.', { dawg: 'scout' })`;
    laneFor(h, "scout", "scout", text("2 March."), text("Lisbon."));
    h.mock.addLane("coding", {
      match: { system: "You are Dawg Code" },
      replies: [
        toolCall("Workflow", { script: script("date") }),
        text("Started."),
        text("Done."),
        toolCall("Workflow", { script: script("place") }),
        text("Again."),
        text("Done again."),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    const stop = allowWorkflows(session, asked, "once");
    try {
      await session.run(say("Find the date."));
      expect((await runEnded(session.id)).status).toBe("completed");
      const woke = await h.waitFor(
        (e) =>
          e.event === "turn.started" &&
          e.payload.sessionId === session.id &&
          e.payload.wake === true,
        30_000,
      );
      await h.waitFor(
        (e) =>
          e.event === "turn.finished" &&
          e.payload.sessionId === session.id &&
          e.payload.turnId === woke.payload.turnId,
        30_000,
      );
      await session.run(say("Now the place."));
      await h.waitFor(
        (e) =>
          e.event === "workflow.updated" &&
          e.payload.sessionId === session.id &&
          (e.payload.run as WorkflowRun).status === "completed" &&
          JSON.stringify(e.payload.run).includes("Lisbon."),
        30_000,
      );
    } finally {
      stop();
    }
    // Once was that step: Scout's next one asked again.
    const cards = asked.filter((request) => request.dawgStep !== undefined);
    expect(cards.map((card) => card.dawgStep?.message)).toEqual([
      "Find the date.",
      "Find the place.",
    ]);
    expect(await activityOf(h, scout)).toHaveLength(2);
  });
});
