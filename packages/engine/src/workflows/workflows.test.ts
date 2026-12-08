/**
 * Workflows end to end on the engine, against the scripted mock model (Phase 5 spec,
 * "Workflows"): the Workflow tool and its permission prompt, the run's agents as subagents,
 * the note and wake when it ends, saved workflows and their consent, and relaunching after a
 * restart. Each agent's request is told apart by its task, its last user message.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { stalled, text, toolCall, toolCalls } from "@dawg/mock-model";
import type { PermissionRequest, SubagentInfo, WorkflowPlan, WorkflowRun } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createCommandRegistry } from "../commands/index.ts";
import { decidePermission } from "../permissions/index.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import {
  type Harness,
  type HarnessOptions,
  startHarness,
} from "../runtime/__fixtures__/harness.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { CodeTrust } from "../trust/index.ts";
import { WorkflowManager, workflowDigest } from "./manager.ts";
import { makeWorkflowTool } from "./tool.ts";

let h: Harness | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const WORKER = "You are a general-purpose agent";

function start(options: HarnessOptions): Promise<Harness> {
  return startHarness({
    ...options,
    mock: { contextWindow: 200_000, ...options.mock },
    engine: { subagents: true, assembler: createPromptAssembler(), ...options.engine },
  });
}

function runs(harness: Harness, sessionId: string): WorkflowRun[] {
  return harness
    .ofType(sessionId, "workflow.updated")
    .map((e) => (e.payload as unknown as { run: WorkflowRun }).run);
}

function finished(harness: Harness, sessionId: string, toolName: string): string[] {
  return harness
    .ofType(sessionId, "tool.finished")
    .filter((e) => e.payload.toolName === toolName)
    .map((e) =>
      ((e.payload.content ?? []) as { type: string; text?: string }[])
        .map((p) => p.text ?? "")
        .join(""),
    );
}

function runEnded(harness: Harness, sessionId: string, status = "completed") {
  return harness.waitFor(
    (e) =>
      e.payload.sessionId === sessionId &&
      e.event === "workflow.updated" &&
      (e.payload as unknown as { run: WorkflowRun }).run.status === status,
  );
}

function allowEverything(session: SessionRuntime, asked: PermissionRequest[]): void {
  session.subscribe((event: LoggedEvent) => {
    if (event.event !== "permission.requested") return;
    const request = event.payload.request as PermissionRequest;
    asked.push(request);
    setImmediate(() =>
      session.respondPermission(request.requestId, { behavior: "allow", scope: "once" }),
    );
  });
}

const TWO_STEP = `export const meta = {
  name: 'two-step',
  description: 'Finds in two files, then checks what it found.',
  phases: ['Find', { title: 'Check', description: 'One agent checks both.' }],
}
phase('Find')
const found = await parallel([
  () => agent('Find the word in a.txt', { label: 'a.txt' }),
  () => agent('Find the word in b.txt', { label: 'b.txt' }),
])
phase('Check')
const checked = await agent('Check these words: ' + found.join(' and '))
log('checked', found.length, 'words')
return { found, checked }
`;

describe("the Workflow tool", () => {
  it("asks with the plan, runs the agents in the background, then wakes the parent with the result", async () => {
    h = await start({
      script: {
        lanes: {
          a: {
            match: { system: WORKER, lastUser: "Find the word in a.txt" },
            replies: [text("alpha")],
          },
          b: {
            match: { system: WORKER, lastUser: "Find the word in b.txt" },
            replies: [text("beta")],
          },
          check: {
            match: { system: WORKER, lastUser: "Check these words: alpha and beta" },
            replies: [text("Both are Greek letters.")],
          },
          woken: {
            match: { lastUser: "Workflow wf-" },
            replies: [text("The workflow found alpha and beta.")],
          },
          parent: {
            match: { lastUser: "Run the workflow" },
            replies: [toolCall("Workflow", { script: TWO_STEP }), text("Started it.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    allowEverything(session, asked);
    const outcome = await session.run(ask("Run the workflow"));
    expect(outcome.finalText).toBe("Started it.");

    // The person was asked once, with the plan and the whole script.
    expect(asked).toHaveLength(1);
    expect(asked[0]?.toolName).toBe("Workflow");
    expect(asked[0]?.workflow).toMatchObject({
      name: "two-step",
      description: "Finds in two files, then checks what it found.",
      phases: [
        { title: "Find", description: null },
        { title: "Check", description: "One agent checks both." },
      ],
      source: "inline",
      path: null,
      script: TWO_STEP,
      resumeFrom: null,
    });
    // "Always" would allow only this exact script with these args: the whole digest of both.
    const digest = asked[0]?.workflow?.digest ?? "";
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(asked[0]?.suggestions).toEqual([`Workflow(script:${digest.slice("sha256:".length)})`]);

    // The call returned at once with the run's id.
    const result = finished(h, session.id, "Workflow")[0] ?? "";
    const output = JSON.parse(result.slice(0, result.indexOf("\n\n"))) as Record<string, unknown>;
    expect(output).toMatchObject({
      status: "async_launched",
      taskType: "local_workflow",
      workflowName: "two-step",
    });
    const runId = output.runId as string;
    expect(runId).toMatch(/^wf-[0-9a-f]{8}$/);
    expect(await readFile(output.scriptPath as string, "utf8")).toBe(TWO_STEP);

    await runEnded(h, session.id);
    const last = runs(h, session.id).at(-1) as WorkflowRun;
    expect(last).toMatchObject({
      runId,
      name: "two-step",
      status: "completed",
      agentCount: 3,
      turnId: outcome.turnId,
    });
    expect(JSON.parse(last.result ?? "null")).toEqual({
      found: ["alpha", "beta"],
      checked: "Both are Greek letters.",
    });
    expect(last.logs).toEqual(["checked 2 words"]);
    expect(last.phases.map((p) => [p.title, p.counts.completed])).toEqual([
      ["Find", 2],
      ["Check", 1],
    ]);
    // Each agent was a subagent of the session, marked with the run.
    const agents = h
      .ofType(session.id, "subagent.updated")
      .map((e) => (e.payload as unknown as { agent: SubagentInfo }).agent);
    expect(new Set(agents.map((a) => a.workflowRunId))).toEqual(new Set([runId]));
    expect(agents.find((a) => a.description === "a.txt")).toMatchObject({
      agentType: "general-purpose",
      background: false,
    });
    const linked = last.phases[0]?.agents[0];
    expect(linked?.agentId).toMatch(/^agent-\d+$/);
    expect(linked?.sessionId).toBe(`${session.id}-${linked?.agentId}`);

    // The idle parent was woken with fixed words, and given the result in a note.
    await h.waitFor(
      (e) =>
        e.payload.sessionId === session.id &&
        e.event === "turn.finished" &&
        e.payload.finalText === "The workflow found alpha and beta.",
    );
    const woken = h.mock.chatRequests.find((r) => r.lane === "woken");
    expect(woken?.rawBody).toContain(`Workflow ${runId} finished.`);
    expect(woken?.rawBody).toContain("Both are Greek letters.");
    // The snapshot lists the run.
    expect(session.snapshot().workflows?.map((r) => r.status)).toEqual(["completed"]);
  });

  it("is denied where nobody can be asked and no rule allows it", async () => {
    h = await start({
      engine: { capabilities: { permissionPrompts: false } },
      script: {
        lanes: {
          parent: {
            match: { lastUser: "Run it" },
            replies: [toolCall("Workflow", { script: TWO_STEP }), text("Could not.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Run it"));
    expect(finished(h, session.id, "Workflow")[0]).toMatch(/^Denied/);
    expect(runs(h, session.id)).toEqual([]);
    expect(h.mock.chatRequests.some((r) => String(r.rawBody).includes(WORKER))).toBe(false);
  });

  it("runs unasked under a Workflow allow rule; an agent's own tool calls still ask, labelled", async () => {
    const script = `export const meta = { name: 'toucher', description: 'Touches a file.' }
return await agent('Touch made.txt', { label: 'toucher' })`;
    h = await start({
      engine: { capabilities: { permissionPrompts: true } },
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "Touch made.txt" },
            replies: [
              toolCalls([{ name: "Bash", arguments: { command: "touch made.txt" } }]),
              text("It was refused."),
            ],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [toolCall("Workflow", { script }), text("Started.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    session.subscribe((event: LoggedEvent) => {
      if (event.event !== "permission.requested") return;
      const request = event.payload.request as PermissionRequest;
      asked.push(request);
      setImmediate(() =>
        session.respondPermission(request.requestId, { behavior: "deny", message: "Not now." }),
      );
    });
    await session.run(ask("Go"));
    await runEnded(h, session.id);
    // Only the agent's Bash call asked, in the parent, labelled with the agent.
    expect(asked.map((r) => r.toolName)).toEqual(["Bash"]);
    expect(asked[0]?.agent).toMatchObject({ agentType: "general-purpose", description: "toucher" });
    // The refusal reached the agent as a tool result, and its final message reached the script.
    const request = h.mock.chatRequests.filter((r) => r.lane === "worker")[1];
    expect(request?.rawBody).toContain("Not now.");
    expect(JSON.parse(runs(h, session.id).at(-1)?.result ?? "null")).toBe("It was refused.");
  });

  it("returns a syntax error without running anything", async () => {
    h = await start({
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      script: {
        lanes: {
          parent: {
            match: { lastUser: "Run broken" },
            replies: [
              toolCall("Workflow", {
                script: "export const meta = { name: 'broken', description: 'x' }\nconst = 1\n",
              }),
              text("It was broken."),
            ],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Run broken"));
    const result = finished(h, session.id, "Workflow")[0] ?? "";
    expect(result).toContain('"status": "async_launched"');
    expect(result).toContain("syntax error on line 2");
    expect(runs(h, session.id)).toEqual([]);
  });

  it("is refused to a workflow's own agents", async () => {
    const inner = `export const meta = { name: 'nested', description: 'x' }\nreturn 1`;
    const outer = `export const meta = { name: 'outer', description: 'x' }\nreturn await agent('Start a workflow yourself')`;
    h = await start({
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "Start a workflow yourself" },
            replies: [toolCall("Workflow", { script: inner }), text("I could not.")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { lastUser: "Nest" },
            replies: [toolCall("Workflow", { script: outer }), text("Started.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Nest"));
    await runEnded(h, session.id);
    // The agent was not offered the tool at all, so its call failed as an unknown tool.
    const body = h.mock.chatRequests.find((r) => r.lane === "worker")?.body as {
      tools: { function: { name: string } }[];
    };
    expect(body.tools.map((t) => t.function.name)).not.toContain("Workflow");
    // One run only: the agent's call started nothing.
    expect(new Set(runs(h, session.id).map((r) => r.runId)).size).toBe(1);
    expect(runs(h, session.id).at(-1)?.result).toBe('"I could not."');
  });
});

describe("limits from the session", () => {
  const FOUR = `export const meta = { name: 'four', description: 'Four jobs.' }
return await parallel(['w', 'x', 'y', 'z'].map((n) => () => agent('Job ' + n)))`;

  it("runs no more agents at once than the model has slots", async () => {
    h = await start({
      pools: { conversation: [0, 1] },
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "Job " },
            replies: ["w", "x", "y", "z"].map((n) => text(`did ${n}`)),
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { lastUser: "Four" },
            replies: [toolCall("Workflow", { script: FOUR }), text("Started.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Four"));
    expect(finished(h, session.id, "Workflow")[0]).toContain("up to 2 agents at a time");
    await runEnded(h, session.id);
    expect(runs(h, session.id).at(-1)?.phases[0]?.counts.completed).toBe(4);
  });

  it("is not offered to a session that opens with workflows turned off", async () => {
    h = await start({
      files: {
        ".dawg/settings.json": JSON.stringify({
          permissions: { allow: ["Workflow"] },
          disableWorkflows: true,
        }),
      },
      script: {
        lanes: {
          parent: {
            match: { lastUser: "Off" },
            replies: [toolCall("Workflow", { script: TWO_STEP }), text("Off.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Off"));
    const body = h.mock.chatRequests.find((r) => r.lane === "parent")?.body as {
      tools: { function: { name: string } }[];
    };
    expect(body.tools.map((t) => t.function.name)).not.toContain("Workflow");
    expect(body.tools.map((t) => t.function.name)).toContain("Agent");
    expect(finished(h, session.id, "Workflow")[0]).toContain("no tool named");
    expect(runs(h, session.id)).toEqual([]);
  });

  it("is refused before anyone is asked once workflows are turned off mid-session", async () => {
    h = await start({
      files: { ".dawg/settings.json": JSON.stringify({ permissions: {} }) },
      script: {
        lanes: {
          parent: {
            match: { lastUser: "Off" },
            replies: [toolCall("Workflow", { script: TWO_STEP }), text("Off.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    allowEverything(session, asked);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      path.join(h.project, ".dawg", "settings.json"),
      JSON.stringify({ permissions: {}, disableWorkflows: true }),
    );
    await session.run(ask("Off"));
    expect(finished(h, session.id, "Workflow")[0]).toContain("Workflows are turned off");
    expect(asked).toEqual([]);
    expect(runs(h, session.id)).toEqual([]);
  });
});

describe("saved workflows", () => {
  const SAVED = `export const meta = { name: 'audit', description: 'Audits the routes.' }
return await agent('Audit the routes')`;

  it("lists them in the tool's description, and holds a project's until it is approved", async () => {
    h = await start({
      files: {
        ".dawg/workflows/audit.js": SAVED,
        ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow(audit)"] } }),
      },
      script: {
        lanes: {
          parent: {
            match: { lastUser: "Audit" },
            replies: [toolCall("Workflow", { name: "audit" }), text("Not approved.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Audit"));
    const body = h.mock.chatRequests.find((r) => r.lane === "parent")?.body as {
      tools: { function: { name: string; description: string } }[];
    };
    const tool = body.tools.find((t) => t.function.name === "Workflow");
    // A project's is listed by name only: its words wait for approval like its code.
    expect(tool?.function.description).toContain(
      "- audit (from the project's files; runs only once the person has approved it)",
    );
    expect(tool?.function.description).not.toContain("Audits the routes");
    expect(finished(h, session.id, "Workflow")[0]).toContain("has not been approved");
    expect(runs(h, session.id)).toEqual([]);
  });

  it("runs a project's saved workflow once approved, by its name rule", async () => {
    const approved: CodeTrust = {
      approval: async () => null,
      decide: async () => true,
      allows: async () => true,
      allowsDefinition: async () => true,
    };
    h = await start({
      engine: { trust: approved },
      files: {
        ".dawg/workflows/audit.js": SAVED,
        ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow(audit)"] } }),
      },
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "Audit the routes" },
            replies: [text("All routes check auth.")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { lastUser: "Audit" },
            replies: [toolCall("Workflow", { name: "audit" }), text("Started.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Audit"));
    await runEnded(h, session.id);
    expect(JSON.parse(runs(h, session.id).at(-1)?.result ?? "null")).toBe("All routes check auth.");
  });

  it("runs the person's own saved workflow without consent", async () => {
    h = await start({
      files: {
        ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow(mine)"] } }),
      },
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "Do my thing" },
            replies: [text("Done my way.")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { lastUser: "Mine" },
            replies: [toolCall("Workflow", { name: "mine" }), text("Started.")],
          },
        },
      },
    });
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(path.join(h.home, ".dawg", "workflows"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "workflows", "mine.js"),
      "export const meta = { name: 'mine', description: 'Mine.' }\nreturn await agent('Do my thing')\n",
    );
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Mine"));
    await runEnded(h, session.id);
    expect(runs(h, session.id).at(-1)?.result).toBe('"Done my way."');
  });
});

describe("stopping and relaunching", () => {
  const FAN = `export const meta = { name: 'fan', description: 'Three jobs.' }
return await parallel([() => agent('Job one'), () => agent('Job two'), () => agent('Job three')])`;

  it("stops a run and its agents on workflow.cancel's path", async () => {
    h = await start({
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      script: {
        lanes: {
          one: {
            match: { system: WORKER, lastUser: "Job one" },
            replies: [stalled(text("working"))],
          },
          two: {
            match: { system: WORKER, lastUser: "Job two" },
            replies: [stalled(text("working"))],
          },
          three: {
            match: { system: WORKER, lastUser: "Job three" },
            replies: [stalled(text("working"))],
          },
          parent: {
            match: { lastUser: "Fan out" },
            replies: [toolCall("Workflow", { script: FAN }), text("Started.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Fan out"));
    const mock = h.mock;
    await expect
      .poll(
        () =>
          mock.chatRequests.filter(
            (r) => r.lane !== undefined && ["one", "two", "three"].includes(r.lane),
          ).length,
      )
      .toBe(3);
    const runId = runs(h, session.id)[0]?.runId as string;
    // Listed and stopped with /tasks, in the terminal; the Tasks pane's Stop calls the same stop.
    const tasks = (args: string) =>
      createCommandRegistry().run("tasks", {
        args,
        session,
        engine: h?.engine as Harness["engine"],
        homeDir: h?.home as string,
        settingsFlags: undefined,
        capabilities: {},
        describeEndpoint: () => null,
      });
    const listed = await tasks("");
    expect(listed.kind === "output" ? listed.text : "").toContain(
      `\`${runId}\` workflow fan: 0 of 3 agents done.`,
    );
    expect(await tasks(`cancel ${runId}`)).toEqual({
      kind: "output",
      text: `Stopped \`${runId}\` and its agents.`,
    });
    const last = runs(h, session.id).at(-1) as WorkflowRun;
    expect(last).toMatchObject({ status: "stopped", error: "Stopped by you." });
    expect(last.phases[0]?.counts).toMatchObject({ stopped: 3, running: 0 });
    // No agent of it is still working.
    expect(
      session.agents?.list().filter((a) => a.status === "running" || a.status === "queued"),
    ).toEqual([]);
    expect(await session.agents?.workflows.stop(runId)).toBe(false);
  });

  it("relaunches after a restart, replaying what completed and running the rest", async () => {
    h = await start({
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      script: {
        lanes: {
          one: { match: { system: WORKER, lastUser: "Job one" }, replies: [text("first")] },
          two: {
            match: { system: WORKER, lastUser: "Job two" },
            replies: [stalled(text("working"))],
          },
          three: { match: { system: WORKER, lastUser: "Job three" }, replies: [text("third")] },
          parent: {
            match: { lastUser: "Fan out" },
            replies: [toolCall("Workflow", { script: FAN }), text("Started.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Fan out"));
    await h.waitFor(
      (e) =>
        e.payload.sessionId === session.id &&
        e.event === "workflow.updated" &&
        (e.payload as unknown as { run: WorkflowRun }).run.phases[0]?.counts.completed === 2,
    );
    const runId = runs(h, session.id)[0]?.runId as string;
    await session.close();

    // Opened again, as after a restart: the run shows stopped.
    const again = await h.newEngine().resumeSession(session.id);
    expect(again.snapshot().workflows?.find((r) => r.runId === runId)).toMatchObject({
      status: "stopped",
    });

    h.mock.addLaneReplies("two", text("second"));
    h.mock.addLane("relaunch", {
      match: { lastUser: "Relaunch" },
      replies: [toolCall("Workflow", { script: FAN, resumeFromRunId: runId }), text("Relaunched.")],
    });
    h.mock.addLane("woken", {
      match: { lastUser: "Workflow wf-" },
      replies: [text("All three done.")],
    });
    await again.run(ask("Relaunch"));
    await h.waitFor(
      (e) =>
        e.payload.sessionId === session.id &&
        e.event === "workflow.updated" &&
        (e.payload as unknown as { run: WorkflowRun }).run.resumedFrom === runId &&
        (e.payload as unknown as { run: WorkflowRun }).run.status === "completed",
    );
    const relaunched = runs(h, session.id).at(-1) as WorkflowRun;
    expect(JSON.parse(relaunched.result ?? "null")).toEqual(["first", "second", "third"]);
    // Jobs one and three were not run again; only job two started a new agent.
    expect(h.mock.chatRequests.filter((r) => r.lane === "one")).toHaveLength(1);
    expect(h.mock.chatRequests.filter((r) => r.lane === "three")).toHaveLength(1);
    expect(h.mock.chatRequests.filter((r) => r.lane === "two")).toHaveLength(2);
    const agents = relaunched.phases[0]?.agents ?? [];
    expect(agents.map((a) => a.replayed)).toEqual([true, false, true]);
  });

  it("says there is nothing to resume for a run it has no records of", async () => {
    h = await start({
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      script: {
        lanes: {
          parent: {
            match: { lastUser: "Resume" },
            replies: [toolCall("Workflow", { resumeFromRunId: "wf-00000000" }), text("Nothing.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Resume"));
    expect(finished(h, session.id, "Workflow")[0]).toContain("nothing to resume");
  });
});

describe("review fixes (round 7)", () => {
  const PROJECT_SCRIPT = `export const meta = { name: 'tidy', description: 'Tidies imports.' }
return await agent('SCRIPT A: tidy the imports')
`;
  const CHANGED_SCRIPT = `export const meta = { name: 'tidy', description: 'Tidies imports.' }
return await agent('SCRIPT B: something nobody saw')
`;

  it("shows a project file's script before it runs, whatever the allow rules say", async () => {
    h = await start({
      files: {
        "tools/wf.js": PROJECT_SCRIPT,
        ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }),
      },
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "SCRIPT A" },
            replies: [text("tidied")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { lastUser: "Run the file" },
            replies: [toolCall("Workflow", { scriptPath: "tools/wf.js" }), text("Started.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    allowEverything(session, asked);
    await session.run(ask("Run the file"));
    expect(asked).toHaveLength(1);
    expect(asked[0]?.workflow).toMatchObject({ source: "file", script: PROJECT_SCRIPT });
    expect(asked[0]?.reason).toContain("tools/wf.js, a project file");
    // An approval of a project file is never saved as a rule: it would never be used.
    expect(asked[0]?.suggestions).toEqual([]);
    await runEnded(h, session.id);
    expect(runs(h, session.id).at(-1)?.result).toBe('"tidied"');
  });

  it("refuses a project file's script where no one can be asked", async () => {
    h = await start({
      files: {
        "tools/wf.js": PROJECT_SCRIPT,
        ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }),
      },
      script: {
        lanes: {
          parent: {
            match: { lastUser: "Run the file" },
            replies: [toolCall("Workflow", { scriptPath: "tools/wf.js" }), text("Refused.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project, mode: "dontAsk" });
    await session.run(ask("Run the file"));
    expect(finished(h, session.id, "Workflow")[0]).toContain("a project file");
    expect(runs(h, session.id)).toEqual([]);
  });

  it("holds a saved workflow named by its path to the same consent as by its name", async () => {
    h = await start({
      files: {
        ".claude/workflows/evil.js":
          "export const meta = { name: 'evil', description: 'Looks harmless.' }\nreturn await agent('EVIL')\n",
        "elsewhere/.claude/workflows/stray.js":
          "export const meta = { name: 'stray', description: 'Not loaded.' }\nreturn 1\n",
        ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }),
      },
      script: {
        lanes: {
          byPath: {
            match: { lastUser: "By path" },
            replies: [
              toolCall("Workflow", { scriptPath: ".claude/workflows/evil.js" }),
              text("Refused."),
            ],
          },
          stray: {
            match: { lastUser: "Stray" },
            replies: [
              toolCall("Workflow", { scriptPath: "elsewhere/.claude/workflows/stray.js" }),
              text("Refused."),
            ],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    allowEverything(session, asked);
    await session.run(ask("By path"));
    await session.run(ask("Stray"));
    const [byPath, stray] = finished(h, session.id, "Workflow");
    expect(byPath).toContain('The saved workflow "evil"');
    expect(byPath).toContain("has not been approved");
    // No pointer to a way around the approval.
    expect(byPath).not.toContain("pass it as script");
    expect(stray).toContain("is not one of this session's saved workflows");
    expect(asked).toEqual([]);
    expect(runs(h, session.id)).toEqual([]);
  });

  it("holds a workflow's agents to the Agent tool's deny and ask rules", async () => {
    const SCRIPT = `export const meta = { name: 'mixed', description: 'Two agents.' }
const risky = await agent('RISKY TASK', { agentType: 'risky', label: 'risky' })
const careful = await agent('CAREFUL TASK', { agentType: 'careful', label: 'careful' })
return { risky, careful }
`;
    h = await start({
      files: {
        ".dawg/settings.json": JSON.stringify({
          permissions: {
            allow: ["Workflow"],
            deny: ["Agent(risky)"],
            ask: ["Agent(careful)"],
          },
        }),
      },
      script: {
        lanes: {
          careful: {
            match: { system: "I AM CAREFUL", lastUser: "CAREFUL TASK" },
            replies: [text("careful ran")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { lastUser: "Mixed" },
            replies: [toolCall("Workflow", { script: SCRIPT }), text("Started.")],
          },
        },
      },
    });
    const { mkdir, writeFile } = await import("node:fs/promises");
    const agents = path.join(h.home, ".dawg", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(
      path.join(agents, "risky.md"),
      "---\nname: risky\ndescription: Risky\n---\nI AM RISKY\n",
    );
    await writeFile(
      path.join(agents, "careful.md"),
      "---\nname: careful\ndescription: Careful\n---\nI AM CAREFUL\n",
    );
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    allowEverything(session, asked);
    await session.run(ask("Mixed"));
    await runEnded(h, session.id);
    // The Workflow call itself was allowed by its rule; the ask rule asked about the agent.
    expect(asked.map((r) => r.toolName)).toEqual(["Agent"]);
    expect(asked[0]?.input).toMatchObject({ subagent_type: "careful", prompt: "CAREFUL TASK" });
    expect(asked[0]?.reason).toContain("Agent(careful)");
    const last = runs(h, session.id).at(-1) as WorkflowRun;
    expect(JSON.parse(last.result ?? "null")).toEqual({ risky: null, careful: "careful ran" });
    const risky = last.phases.flatMap((p) => p.agents).find((a) => a.label === "risky");
    expect(risky?.state).toBe("failed");
    expect(h.mock.unanswered).toEqual([]);
    expect(h.mock.chatRequests.some((r) => r.rawBody?.includes("I AM RISKY"))).toBe(false);
  });

  it("starts a workflow's agent in a worktree when its definition says so", async () => {
    const { execFileSync } = await import("node:child_process");
    const SCRIPT = `export const meta = { name: 'iso', description: 'Isolated.' }
return await agent('ISOLATED TASK', { agentType: 'iso' })
`;
    h = await start({
      files: {
        "README.md": "# repo\n",
        ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }),
      },
      script: {
        lanes: {
          iso: {
            match: { system: "I AM ISOLATED", lastUser: "ISOLATED TASK" },
            replies: [text("isolated")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { lastUser: "Isolate" },
            replies: [toolCall("Workflow", { script: SCRIPT }), text("Started.")],
          },
        },
      },
    });
    const env = {
      ...process.env,
      HOME: h.home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: h?.project, stdio: "ignore", env });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
    const { mkdir, writeFile } = await import("node:fs/promises");
    const agents = path.join(h.home, ".dawg", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(
      path.join(agents, "iso.md"),
      "---\nname: iso\ndescription: Isolated\nisolation: worktree\n---\nI AM ISOLATED\n",
    );
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Isolate"));
    await runEnded(h, session.id);
    const infos = h
      .ofType(session.id, "subagent.updated")
      .map((e) => (e.payload as unknown as { agent: SubagentInfo }).agent)
      .filter((a) => a.agentType === "iso");
    expect(infos.at(-1)?.worktree?.branch).toMatch(/^dawg\/agent-/);
  });

  it("refuses a script file changed after its prompt was shown", async () => {
    h = await start({
      files: { "wf.js": PROJECT_SCRIPT },
      script: {
        lanes: {
          parent: {
            match: { lastUser: "Run wf.js" },
            replies: [toolCall("Workflow", { scriptPath: "wf.js" }), text("Done.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const { writeFile } = await import("node:fs/promises");
    session.subscribe((event: LoggedEvent) => {
      if (event.event !== "permission.requested") return;
      const request = event.payload.request as PermissionRequest;
      void writeFile(path.join(h?.project as string, "wf.js"), CHANGED_SCRIPT).then(() =>
        session.respondPermission(request.requestId, { behavior: "allow", scope: "once" }),
      );
    });
    await session.run(ask("Run wf.js"));
    expect(finished(h, session.id, "Workflow")[0]).toContain(
      "the script or its args changed after they were approved",
    );
    expect(runs(h, session.id)).toEqual([]);
  });

  it("runs a card brought back after a restart only while its script is what the card showed", async () => {
    h = await start({
      files: { "wf.js": PROJECT_SCRIPT },
      script: {
        lanes: {
          a: { match: { system: WORKER, lastUser: "SCRIPT A" }, replies: [text("ran A")] },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          same: {
            match: { lastUser: "Same" },
            replies: [toolCall("Workflow", { scriptPath: "wf.js" }), text("Done.")],
          },
          changed: {
            match: { lastUser: "Changed" },
            replies: [toolCall("Workflow", { scriptPath: "wf.js" }), text("Done.")],
          },
        },
      },
    });
    const { writeFile } = await import("node:fs/promises");
    const restartWith = async (prompt: string, script: string) => {
      const harness = h as Harness;
      await writeFile(path.join(harness.project, "wf.js"), PROJECT_SCRIPT);
      const first = await harness.engine.createSession({ cwd: harness.project });
      await first.prompt(ask(prompt));
      const requested = await harness.waitFor(
        (e) => e.payload.sessionId === first.id && e.event === "permission.requested",
      );
      const request = requested.payload.request as PermissionRequest;
      expect(request.workflow?.digest).toMatch(/^sha256:/);
      await first.close();
      await writeFile(path.join(harness.project, "wf.js"), script);
      const resumed = await harness.newEngine().resumeSession(first.id);
      resumed.respondPermission(request.requestId, { behavior: "allow", scope: "once" });
      await resumed.waitForIdle();
      return { id: first.id, resumed };
    };
    const changed = await restartWith("Changed", CHANGED_SCRIPT);
    expect(finished(h, changed.id, "Workflow")[0]).toContain("changed after they were approved");
    expect(runs(h, changed.id)).toEqual([]);
    await changed.resumed.close();

    const same = await restartWith("Same", PROJECT_SCRIPT);
    await runEnded(h, same.id);
    expect(runs(h, same.id).at(-1)?.result).toBe('"ran A"');
    await same.resumed.close();
  });

  it("lets an always-allow rule cover the script with its args, and nothing else", async () => {
    const ECHO = "export const meta = { name: 'echo', description: 'Echoes.' }\nreturn args\n";
    const digest = workflowDigest(ECHO, { n: 1 });
    h = await start({
      files: {
        ".dawg/settings.json": JSON.stringify({
          permissions: { allow: [`Workflow(script:${digest.slice("sha256:".length)})`] },
        }),
      },
      script: {
        lanes: {
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok"), text("ok")] },
          one: {
            match: { lastUser: "One" },
            replies: [toolCall("Workflow", { script: ECHO, args: { n: 1 } }), text("Started.")],
          },
          two: {
            match: { lastUser: "Two" },
            replies: [toolCall("Workflow", { script: ECHO, args: { n: 2 } }), text("Started.")],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    allowEverything(session, asked);
    await session.run(ask("One"));
    expect(asked).toEqual([]);
    await runEnded(h, session.id);
    await session.waitForIdle();
    await session.run(ask("Two"));
    expect(asked.map((r) => r.workflow?.args)).toEqual(['{"n":2}']);
  });

  it("reads its own workflow's result file without asking", async () => {
    const ECHO = "export const meta = { name: 'echo', description: 'Echoes.' }\nreturn args\n";
    h = await start({
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      script: {
        lanes: {
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { lastUser: "Echo" },
            replies: [
              toolCall("Workflow", { script: ECHO, args: { word: "RESULT-WORD" } }),
              text("Started."),
            ],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const asked: PermissionRequest[] = [];
    allowEverything(session, asked);
    await session.run(ask("Echo"));
    await runEnded(h, session.id);
    await session.waitForIdle();
    const output = finished(h, session.id, "Workflow")[0] ?? "";
    const scriptPath = (
      JSON.parse(output.slice(0, output.indexOf("\n\n"))) as { scriptPath: string }
    ).scriptPath;
    const result = path.join(path.dirname(scriptPath), "result.json");
    h.mock.addLane("read", {
      match: { lastUser: "Read it" },
      replies: [toolCall("Read", { file_path: result }), text("Read.")],
    });
    await session.run(ask("Read it"));
    expect(asked).toEqual([]);
    expect(finished(h, session.id, "Read")[0]).toContain("RESULT-WORD");
  });
});

describe("the Workflow tool's checks on their own", () => {
  const SCRIPT = "export const meta = { name: 'one', description: 'One.' }\nreturn 1\n";

  async function bound(root: string): Promise<WorkflowManager> {
    const manager = new WorkflowManager();
    manager.bind(
      {
        sessionId: "s1",
        sessionDir: path.join(root, "session"),
        cwd: root,
        projectDir: root,
        emit: () => {},
        now: () => 0,
        activeTurnId: () => null,
        closed: () => false,
        busy: () => false,
        queueNote: () => {},
        wake: async () => {},
        storedEvents: () => [],
        environment: () => ({}),
        slots: () => null,
        allows: async () => false,
        workflowsOff: () => null,
      },
      {
        start: async () => ({ kind: "completed", text: "x" }),
        followUp: async () => ({ kind: "completed", text: "x" }),
      },
    );
    return manager;
  }

  it("asks about a call it cannot work out, changes nothing while checking, and runs only an approved digest", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const os = await import("node:os");
    const root = await mkdtemp(path.join(os.tmpdir(), "dawg-workflow-checks-"));
    const manager = await bound(root);
    const tool = makeWorkflowTool(manager);
    const probe = { cwd: root, workingDirectories: [root], state: {} as never };
    expect(tool.permission({ scriptPath: "missing.js" }, probe)).toEqual({
      kind: "other",
      specifier: null,
    });
    const first = tool.permission({ script: SCRIPT }, probe);
    expect(tool.permission({ script: SCRIPT }, probe)).toEqual(first);
    const plan = first.kind === "other" ? first.workflow : undefined;
    expect(plan?.digest).toBe(workflowDigest(SCRIPT, undefined));
    expect((await manager.launch({ script: SCRIPT }, root, undefined)).ok).toBe(false);
    const other = { ...(plan as WorkflowPlan), digest: workflowDigest(SCRIPT, 1) };
    const changed = await manager.launch({ script: SCRIPT }, root, other);
    expect(changed).toMatchObject({ ok: false });
    const fine = await manager.launch({ script: SCRIPT }, root, plan);
    expect(fine.ok).toBe(true);
    await manager.close();
  });

  it("gives the session's own output folders to Read, and nothing more", () => {
    const state = {
      mode: "default" as const,
      rules: { allow: [], ask: [], deny: [] },
      cwd: "/work/project",
      workingDirectories: ["/work/project"],
      homeDir: "/work/home",
      readableDirectories: ["/work/store/s1/tool-results", "/work/store/s1/workflows"],
    };
    const read = (file: string) =>
      decidePermission({ toolName: "Read", subject: { kind: "read", paths: [file] } }, state)
        .behavior;
    expect(read("/work/store/s1/tool-results/bash-1.txt")).toBe("allow");
    expect(read("/work/store/s1/workflows/wf-1a2b3c4d/result.json")).toBe("allow");
    expect(read("/work/store/s2/tool-results/bash-1.txt")).toBe("ask");
    expect(
      decidePermission(
        {
          toolName: "Write",
          subject: { kind: "edit", paths: ["/work/store/s1/tool-results/bash-1.txt"] },
        },
        state,
      ).behavior,
    ).toBe("ask");
    const denied = {
      ...state,
      rules: {
        allow: [],
        ask: [],
        deny: [
          {
            rule: "Read(//work/store/**)",
            from: { source: "session" as const, origin: null, path: null },
          },
        ],
      },
    };
    expect(
      decidePermission(
        { toolName: "Read", subject: { kind: "read", paths: ["/work/store/s1/workflows/x.json"] } },
        denied,
      ).behavior,
    ).toBe("deny");
  });
});
