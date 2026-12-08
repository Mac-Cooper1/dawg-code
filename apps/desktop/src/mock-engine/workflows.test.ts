/** Round 7 in the mock engine: a workflow run's progress, Stop, and the run in a snapshot. */
import { ErrorCodes, type WorkflowRun } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { checkConformance } from "./conformance.ts";
import { all, type Harness, HOME, harness, type Peer } from "./test-support.ts";
import { asksForWorkflow, MOCK_WORKFLOW_HOLD_MS } from "./workflows.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

async function session(speed = 1): Promise<{ peer: Peer; id: string }> {
  h = harness({ speed });
  const peer = await h.connect();
  const snapshot = await peer.request("session.create", { cwd: `${HOME}/code/tally` });
  return { peer, id: snapshot.session.id };
}

function runs(peer: Peer, id: string): WorkflowRun[] {
  return all(peer.of(id), "workflow.updated").map((e) => e.payload.run);
}

/** Each phase as "title: state, state". */
function shape(run: WorkflowRun | undefined): string[] {
  return (run?.phases ?? []).map(
    (p) => `${p.title}: ${p.agents.map((a) => `${a.label} ${a.state}`).join(", ")}`,
  );
}

describe("workflows in the mock engine", () => {
  it("knows a prompt that asks for one", () => {
    expect(asksForWorkflow("Run a workflow that audits the routes")).toBe(true);
    expect(asksForWorkflow("Find the config loader")).toBe(false);
  });

  it("starts a run from a Workflow call and plays it in the background", async () => {
    const { peer, id } = await session();
    await peer.request("session.prompt", {
      sessionId: id,
      prompt: { content: [{ type: "text", text: "Run a workflow that audits the routes" }] },
    });
    await h.advance(2_000);
    const started = all(peer.of(id), "tool.started").map((e) => e.payload);
    expect(started).toEqual([
      expect.objectContaining({ toolName: "Workflow", input: { script: expect.any(String) } }),
    ]);
    // The turn ends while the run goes on.
    expect(all(peer.of(id), "turn.finished")).toHaveLength(1);
    const first = runs(peer, id)[0];
    expect(first).toMatchObject({
      name: "audit-routes",
      status: "running",
      agentCount: 0,
      turnId: started[0]?.turnId,
    });
    expect(first?.runId).toMatch(/^wf-[0-9a-f]{8}$/);
    expect(first?.phases.map((p) => [p.title, p.declared, p.agents.length])).toEqual([
      ["Find", true, 0],
      ["Audit", true, 0],
    ]);

    await h.advance(5_000);
    const latest = runs(peer, id).at(-1);
    expect(latest?.status).toBe("running");
    expect(shape(latest)).toEqual([
      "Find: List the route files completed",
      "Audit: src/routes/users.ts failed, src/routes/admin.ts running",
    ]);
    expect(latest?.phases[1]?.counts).toMatchObject({ failed: 1, running: 1, queued: 0 });
    expect(latest?.logs).toEqual(["Found 2 route files."]);
    expect(latest?.agentCount).toBe(3);
    // On the way, the second audit waited for the model.
    expect(runs(peer, id).some((r) => r.phases[1]?.agents[1]?.queuePosition === 1)).toBe(true);

    // Left alone, the last agent finishes and the script returns.
    await h.advance(MOCK_WORKFLOW_HOLD_MS);
    const done = runs(peer, id).at(-1);
    expect(done).toMatchObject({ status: "completed", error: null });
    expect(done?.result).toMatch(/deleteUser has no auth check/);
    expect(shape(done)).toEqual([
      "Find: List the route files completed",
      "Audit: src/routes/users.ts failed, src/routes/admin.ts completed",
    ]);
    expect(
      await peer.request("workflow.cancel", { sessionId: id, runId: done?.runId ?? "" }),
    ).toEqual({ stopped: false });
    expect(checkConformance(peer.of(id), { requireClosed: true })).toEqual([]);
    expect(peer.problems).toEqual([]);
  });

  it("stops a run and its running agent, even when playback is instant", async () => {
    const { peer, id } = await session(Number.POSITIVE_INFINITY);
    await peer.request("session.prompt", {
      sessionId: id,
      prompt: { content: [{ type: "text", text: "Start the audit workflow" }] },
    });
    // Everything up to the last agent plays at once; that one keeps running.
    await h.advance(0);
    await h.advance(0);
    const running = runs(peer, id).at(-1);
    expect(running?.status).toBe("running");
    expect(shape(running)[1]).toBe(
      "Audit: src/routes/users.ts failed, src/routes/admin.ts running",
    );
    const runId = running?.runId ?? "";

    expect(await peer.request("workflow.cancel", { sessionId: id, runId })).toEqual({
      stopped: true,
    });
    const stopped = runs(peer, id).at(-1);
    expect(stopped).toMatchObject({ status: "stopped", error: "Stopped by you.", result: null });
    expect(stopped?.endedAt).not.toBeNull();
    expect(shape(stopped)[1]).toBe(
      "Audit: src/routes/users.ts failed, src/routes/admin.ts stopped",
    );
    expect(stopped?.phases[1]?.counts).toMatchObject({ running: 0, stopped: 1, failed: 1 });

    // Nothing more comes, and a second Stop finds it ended.
    const count = runs(peer, id).length;
    await h.runAll();
    expect(runs(peer, id)).toHaveLength(count);
    expect(await peer.request("workflow.cancel", { sessionId: id, runId })).toEqual({
      stopped: false,
    });
    const error = await peer.failure("workflow.cancel", { sessionId: id, runId: "wf-00000000" });
    expect(error.code).toBe(ErrorCodes.InvalidParams);

    // A client that comes back gets the run in the snapshot, and in a replay.
    const snapshot = await peer.request("session.resume", { sessionId: id });
    expect(snapshot.workflows).toEqual([stopped]);
    const replay = await peer.request("session.replay", { sessionId: id, afterSeq: 0 });
    expect(
      replay.events.filter((e) => e.event === "workflow.updated").at(-1)?.payload,
    ).toMatchObject({ run: { status: "stopped" } });
    expect(checkConformance(peer.of(id), { requireClosed: true })).toEqual([]);
    expect(peer.problems).toEqual([]);
  });

  it("lists no runs in the snapshot of a session that has none", async () => {
    const { peer, id } = await session();
    const snapshot = await peer.request("session.resume", { sessionId: id });
    expect(snapshot.workflows).toBeUndefined();
  });
});
