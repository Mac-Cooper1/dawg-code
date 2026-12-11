/**
 * Round 8: a workflow run's controls through the store and the fake engine: Pause and Resume,
 * restarting an agent (a refusal becomes a notice), and saving the script, whose command then
 * reaches the composer's `/` menu without reopening the session.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeBridge, type FakeBridge } from "./__fixtures__/fake-bridge.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import { PROJECT } from "./__fixtures__/streams.ts";
import { makeWorkflowRun } from "./__fixtures__/workflows.ts";
import { selectComposer } from "./selectors.ts";
import { type AppStoreApi, createAppStore } from "./store.ts";

interface Harness {
  engine: FakeEngine;
  bridge: FakeBridge;
  store: AppStoreApi;
}

const harnesses: Harness[] = [];

afterEach(() => {
  for (const { store, bridge } of harnesses.splice(0)) {
    store.getState().actions.stop();
    bridge.close();
  }
});

const RUN = "wf-1a2b3c4d";

async function started(): Promise<Harness> {
  const engine = new FakeEngine();
  engine.addSession("s1", { cwd: PROJECT, projectDir: PROJECT });
  engine.emit("s1", "workflow.updated", { run: makeWorkflowRun(RUN) });
  const bridge = createFakeBridge({ engine });
  const store = createAppStore({ bridge });
  const harness = { engine, bridge, store };
  harnesses.push(harness);
  await store.getState().actions.start();
  await vi.waitFor(() => expect(store.getState().sessions.s1?.loaded).toBe(true));
  return harness;
}

function run(harness: Harness) {
  return harness.store.getState().sessions.s1?.workflows.find((r) => r.runId === RUN);
}

function notices(harness: Harness): string[] {
  return harness.store.getState().notices.map((notice) => notice.text);
}

describe("workflow controls", () => {
  it("pauses and resumes a run", async () => {
    const harness = await started();
    const { actions } = harness.store.getState();
    expect(await actions.pauseWorkflow("s1", RUN)).toBe(true);
    await vi.waitFor(() => expect(run(harness)?.paused).toBe(true));
    expect(await actions.resumeWorkflow("s1", RUN)).toBe(true);
    await vi.waitFor(() => expect(run(harness)?.paused).toBe(false));
    expect(harness.engine.callsOf("workflow.pause")).toEqual([{ sessionId: "s1", runId: RUN }]);
    expect(notices(harness)).toEqual([]);
  });

  it("restarts a running agent, and says why one cannot be", async () => {
    const harness = await started();
    const { actions } = harness.store.getState();
    expect(await actions.restartWorkflowAgent("s1", RUN, 2)).toBe(true);
    await vi.waitFor(() =>
      expect(run(harness)?.phases[1]?.agents[1]).toMatchObject({
        attempt: 2,
        retryReason: "restarted",
      }),
    );
    // The failed one cannot: the engine's sentence is the notice.
    expect(await actions.restartWorkflowAgent("s1", RUN, 1)).toBe(false);
    expect(notices(harness)).toEqual(["Only a running agent can be restarted."]);
  });

  it("saves the script, names the command, and the / menu lists it at once", async () => {
    const harness = await started();
    const { actions } = harness.store.getState();
    const first = await actions.saveWorkflow("s1", RUN, { name: "triage", location: "project" });
    expect(first).toMatchObject({ saved: true, name: "triage" });
    expect(notices(harness)).toEqual([
      "Saved the workflow to .dawg/workflows/triage.js. Run it again with /triage.",
    ]);
    await vi.waitFor(() =>
      expect(
        selectComposer(harness.store.getState(), "s1")?.commands.some(
          (command) => command.name === "triage" && command.workflow === true,
        ),
      ).toBe(true),
    );

    // The same name again: nothing is written, and no notice; the dialog asks to replace it.
    const again = await actions.saveWorkflow("s1", RUN, { name: "triage", location: "project" });
    expect(again).toMatchObject({ saved: false, exists: true });
    expect(notices(harness)).toHaveLength(1);
    const replaced = await actions.saveWorkflow("s1", RUN, {
      name: "triage",
      location: "project",
      overwrite: true,
    });
    expect(replaced).toMatchObject({ saved: true });
    expect(harness.engine.callsOf("workflow.save").at(-1)).toEqual({
      sessionId: "s1",
      runId: RUN,
      name: "triage",
      location: "project",
      overwrite: true,
    });
  });
});
