/**
 * Round 7 follow-up (Phase 5 spec, Workflows, "As built (2026-12-08, round 7 follow-up)"): saved
 * and plugin workflows run as slash commands, TaskStop stops a run, and `/workflows` lists and
 * stops runs. A command starts a turn whose first step is the `Workflow` call, made for the
 * person, so every check the model's own call meets applies: these tests hold each way in to the
 * plan prompt, the digest, a project's consent and a plugin's approval.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pluginsReportProvider } from "@dawg/compat";
import { stalled, text, toolCall } from "@dawg/mock-model";
import { type EngineEvent, RpcError, type WorkflowRun } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createCommandRegistry } from "../commands/index.ts";
import type { CommandResult } from "../commands/types.ts";
import { type Connection, type Setup, setup } from "../host/__fixtures__/setup.ts";
import { withMcpPrompts } from "../mcp/host-handlers.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import type { Engine } from "../runtime/engine.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { sessionCommandRegistry } from "../skills/index.ts";
import { runDetail, workflowCommands } from "./commands.ts";
import { WorkflowManager, workflowDigest } from "./manager.ts";
import { withSavedWorkflows } from "./report.ts";
import { loadSavedWorkflows } from "./saved.ts";

let s: Setup | null = null;
let h: Harness | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await s?.close();
  await h?.close();
  s = null;
  h = null;
});

const WORKER = "You are a general-purpose agent";
const SUBAGENTS = { subagents: true, assembler: createPromptAssembler() };
const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

const MINE = `export const meta = { name: 'mine', description: 'Does my thing with what I typed.' }
return await agent('Do my thing with ' + args)
`;

const AUDIT = `export const meta = { name: 'audit', description: 'Audits the routes.' }
return await agent('Audit the routes')
`;

function runsOf(events: readonly EngineEvent[], sessionId: string): WorkflowRun[] {
  return events
    .filter((e) => e.event === "workflow.updated" && e.payload.sessionId === sessionId)
    .map((e) => (e.payload as unknown as { run: WorkflowRun }).run);
}

function toolResults(events: readonly EngineEvent[], toolName: string): string[] {
  return events
    .filter((e) => e.event === "tool.finished" && e.payload.toolName === toolName)
    .map((e) =>
      (
        ((e.payload as { content?: { type: string; text?: string }[] }).content ?? []) as {
          text?: string;
        }[]
      )
        .map((p) => p.text ?? "")
        .join(""),
    );
}

function turnEnded(c: Connection, sessionId: string, turnId: string) {
  return c.waitFor(
    (e) =>
      e.event === "turn.finished" &&
      e.payload.sessionId === sessionId &&
      e.payload.turnId === turnId,
  );
}

async function permission(c: Connection, sessionId: string) {
  const asked = await c.waitFor(
    (e) => e.event === "permission.requested" && e.payload.sessionId === sessionId,
  );
  if (asked.event !== "permission.requested") throw new Error("unreachable");
  return asked.payload.request;
}

async function allow(c: Connection, sessionId: string, requestId: string): Promise<void> {
  await c.client.request("permission.respond", {
    sessionId,
    requestId,
    response: { behavior: "allow", scope: "once" },
  });
}

describe("saved workflows as slash commands", () => {
  it("runs /<name> with the text after it as args, through the Workflow tool's prompt and run", async () => {
    s = await setup({
      engine: SUBAGENTS,
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "Do my thing with src/api" },
            replies: [text("Done with src/api.")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("It is done.")] },
          parent: {
            match: { bodyIncludes: "as a slash command" },
            replies: [text("Started your workflow.")],
          },
        },
      },
    });
    const file = path.join(s.home, ".dawg", "workflows", "mine.js");
    await put(file, MINE);
    const c = await s.connect();
    const snapshot = await c.client.request("session.create", { cwd: s.project });
    const id = snapshot.session.id;
    expect(snapshot.commands.find((command) => command.name === "mine")).toEqual({
      name: "mine",
      description: "Does my thing with what I typed",
      argumentHint: "[args]",
      source: "user",
      kind: "command",
      workflow: true,
    });
    const { turnId } = await c.client.request("session.command", {
      sessionId: id,
      name: "mine",
      args: "src/api",
    });
    expect(turnId).not.toBeNull();

    // The person is asked with the plan, the args they typed and the digest, as for the model.
    const request = await permission(c, id);
    expect(request.toolName).toBe("Workflow");
    expect(request.input).toEqual({ name: "mine", args: "src/api" });
    expect(request.workflow).toMatchObject({
      name: "mine",
      source: "user",
      path: file,
      script: MINE,
      args: '"src/api"',
      digest: workflowDigest(MINE, "src/api"),
    });
    expect(request.suggestions).toEqual(["Workflow(mine)"]);
    // Nothing ran, and the model was not asked, before the answer.
    expect(runsOf(c.events, id)).toEqual([]);
    expect(s.mock.chatRequests).toHaveLength(0);
    await allow(c, id, request.requestId);

    const end = await turnEnded(c, id, turnId as string);
    expect(end.payload).toMatchObject({
      stopReason: "completed",
      finalText: "Started your workflow.",
    });
    const started = c.events.find((e) => e.event === "turn.started" && e.payload.turnId === turnId);
    expect(started?.payload).toMatchObject({
      prompt: { content: [{ type: "text", text: "/mine src/api" }] },
      command: { name: "mine", args: "src/api" },
    });
    // The call is the turn's first message, and the model reads it with the note and the result.
    const finished = c.events.find(
      (e) => e.event === "message.finished" && e.payload.turnId === turnId,
    );
    expect(finished?.payload).toMatchObject({ text: "", toolCalls: [{ toolName: "Workflow" }] });
    const body = JSON.stringify(s.mock.chatRequests.find((r) => r.lane === "parent")?.body);
    expect(body).toContain('The workflow \\"mine\\" was run as a slash command');
    expect(body).toContain('\\"name\\":\\"mine\\",\\"args\\":\\"src/api\\"');
    expect(body).toContain("async_launched");

    await c.waitFor(
      (e) =>
        e.event === "workflow.updated" &&
        (e.payload as unknown as { run: WorkflowRun }).run.status === "completed",
    );
    const run = runsOf(c.events, id).at(-1);
    expect(run).toMatchObject({ name: "mine", status: "completed", turnId });
    expect(run?.result).toBe('"Done with src/api."');
    const help = await c.client.request("session.command", {
      sessionId: id,
      name: "help",
      args: "mine",
    });
    expect(help.output).toContain("/mine [args]\nDoes my thing with what I typed.");
    expect(help.output).toContain("A saved workflow from your own files.");
    expect(c.problems).toEqual([]);
  });

  it("runs nothing when the script changes after its prompt was shown", async () => {
    s = await setup({
      engine: SUBAGENTS,
      script: {
        lanes: {
          parent: {
            match: { bodyIncludes: "as a slash command" },
            replies: [text("It did not run.")],
          },
        },
      },
    });
    const file = path.join(s.home, ".dawg", "workflows", "mine.js");
    await put(file, MINE);
    const c = await s.connect();
    const { session } = await c.client.request("session.create", { cwd: s.project });
    const { turnId } = await c.client.request("session.command", {
      sessionId: session.id,
      name: "mine",
    });
    const request = await permission(c, session.id);
    expect(request.input).toEqual({ name: "mine" });
    expect(request.workflow?.args).toBeNull();
    await put(file, MINE.replace("Do my thing", "Do something else"));
    await allow(c, session.id, request.requestId);
    await turnEnded(c, session.id, turnId as string);
    expect(toolResults(c.events, "Workflow")[0]).toContain(
      "Nothing ran: the script or its args changed after they were approved",
    );
    expect(runsOf(c.events, session.id)).toEqual([]);
  });

  it("holds a project's saved workflow until it is approved in code approvals", async () => {
    s = await setup({
      engine: SUBAGENTS,
      files: { ".dawg/workflows/audit.js": AUDIT },
      script: {
        lanes: {
          parent: { match: { bodyIncludes: "as a slash command" }, replies: [text("It waits.")] },
        },
      },
    });
    const c = await s.connect();
    const snapshot = await c.client.request("session.create", { cwd: s.project });
    const id = snapshot.session.id;
    expect(snapshot.commands.find((command) => command.name === "audit")).toMatchObject({
      source: "project",
      workflow: true,
    });
    const { turnId } = await c.client.request("session.command", { sessionId: id, name: "audit" });
    const request = await permission(c, id);
    expect(request.workflow).toMatchObject({ name: "audit", source: "project", script: AUDIT });
    await allow(c, id, request.requestId);
    await turnEnded(c, id, turnId as string);
    expect(toolResults(c.events, "Workflow")[0]).toContain(
      "has not been approved, so it did not run",
    );
    expect(runsOf(c.events, id)).toEqual([]);
    expect(s.mock.chatRequests.filter((r) => r.lane !== "parent")).toEqual([]);
  });

  it("is refused where nobody can be asked and no rule allows it", async () => {
    s = await setup({
      engine: SUBAGENTS,
      script: {
        lanes: {
          parent: { match: { bodyIncludes: "as a slash command" }, replies: [text("Denied.")] },
        },
      },
    });
    await put(path.join(s.home, ".dawg", "workflows", "mine.js"), MINE);
    const c = await s.connect({ capabilities: { permissionPrompts: false } });
    const { session } = await c.client.request("session.create", { cwd: s.project });
    const { turnId } = await c.client.request("session.command", {
      sessionId: session.id,
      name: "mine",
      args: "x",
    });
    await turnEnded(c, session.id, turnId as string);
    expect(c.events.some((e) => e.event === "permission.requested")).toBe(false);
    expect(toolResults(c.events, "Workflow")).toHaveLength(1);
    expect(runsOf(c.events, session.id)).toEqual([]);
  });

  it("is not offered when workflows are off, and refused once they are turned off", async () => {
    s = await setup({
      engine: SUBAGENTS,
      files: { ".dawg/settings.json": JSON.stringify({ disableWorkflows: true }) },
    });
    await put(path.join(s.home, ".dawg", "workflows", "mine.js"), MINE);
    const c = await s.connect();
    const off = await c.client.request("session.create", { cwd: s.project });
    expect(off.commands.some((command) => command.name === "mine")).toBe(false);
    const unknown = await c.client
      .request("session.command", { sessionId: off.session.id, name: "mine" })
      .catch((error: unknown) => error);
    expect(unknown).toBeInstanceOf(RpcError);
    expect((unknown as RpcError).message).toContain("Unknown command /mine");

    await put(path.join(s.project, ".dawg", "settings.json"), JSON.stringify({}));
    const on = await c.client.request("session.create", { cwd: s.project });
    expect(on.commands.some((command) => command.name === "mine")).toBe(true);
    await put(
      path.join(s.project, ".dawg", "settings.json"),
      JSON.stringify({ disableWorkflows: true }),
    );
    const refused = await c.client
      .request("session.command", { sessionId: on.session.id, name: "mine" })
      .catch((error: unknown) => error);
    expect((refused as RpcError).message).toContain("Workflows are turned off");
    expect(s.mock.chatRequests).toHaveLength(0);
  });

  it("keeps a name a built-in, a skill or a command has, and the report says which name each got", async () => {
    s = await setup({
      engine: SUBAGENTS,
      files: {
        ".claude/skills/audit/SKILL.md": "---\ndescription: The audit skill\n---\nAudit.\n",
        ".dawg/workflows/audit.js": AUDIT,
        ".dawg/workflows/compact.js":
          "export const meta = { name: 'compact', description: 'Not dawg compact.' }\nreturn 1\n",
        ".dawg/workflows/dotted.js":
          "export const meta = { name: 'fix.bugs', description: 'Has a dot.' }\nreturn 1\n",
        ".dawg/workflows/review.js":
          "export const meta = { name: 'Review-All', description: 'Reviews everything.' }\nreturn 1\n",
      },
    });
    const c = await s.connect();
    const snapshot = await c.client.request("session.create", { cwd: s.project });
    const byName = new Map(snapshot.commands.map((command) => [command.name, command]));
    expect(byName.get("audit")).toMatchObject({ kind: "skill", description: "The audit skill" });
    expect(byName.get("audit")?.workflow).toBeUndefined();
    expect(byName.get("compact")).toMatchObject({ source: "builtin" });
    expect(byName.get("compact")?.workflow).toBeUndefined();
    expect(byName.get("review-all")).toMatchObject({ source: "project", workflow: true });
    expect([...byName.keys()].some((name) => name.includes("fix"))).toBe(false);

    const report = await c.client.request("project.inspect", { projectDir: s.project });
    const notes = (name: string) =>
      report.items.find((item) => item.name === `Workflow: ${name}`)?.notes.join(" ") ?? "";
    expect(notes("audit")).toContain(
      "Not offered as /audit: that name is already a command or skill",
    );
    expect(notes("compact")).toContain("Not offered as /compact");
    expect(notes("fix.bugs")).toContain("cannot be typed as one");
    expect(notes("Review-All")).toContain("Runs as /review-all, with the text after the command");
    expect(notes("Review-All")).not.toContain("named after its meta.name");
  });

  // F4 review, finding 2: a workflow named like an MCP prompt took its command, and the prompt,
  // added only under free names, left the `/` menu.
  it("leaves mcp__ names to MCP prompts, says why, and still runs such a workflow by name", async () => {
    const NAME = "mcp__github__review";
    const GH = `export const meta = { name: '${NAME}', description: 'Reviews the PR.' }
return await agent('Review the PR')
`;
    s = await setup({
      engine: SUBAGENTS,
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "Review the PR" },
            replies: [text("Reviewed.")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("It is done.")] },
          parent: {
            match: { lastUser: "Review it" },
            replies: [toolCall("Workflow", { name: NAME }), text("Started.")],
          },
        },
      },
    });
    const file = path.join(s.home, ".dawg", "workflows", "gh.js");
    await put(file, GH);
    const c = await s.connect();
    const snapshot = await c.client.request("session.create", { cwd: s.project });
    const id = snapshot.session.id;
    expect(snapshot.commands.some((command) => command.name.startsWith("mcp__"))).toBe(false);
    const unknown = await c.client
      .request("session.command", { sessionId: id, name: NAME })
      .catch((error: unknown) => error);
    expect(unknown).toBeInstanceOf(RpcError);

    // An MCP server's prompt of that name keeps its command, as the host adds them.
    const set = await loadSavedWorkflows({
      homeDir: s.home,
      cwd: s.project,
      projectDir: s.project,
    });
    const workflows = workflowCommands(new WorkflowManager(set));
    expect(workflows.map((command) => command.name)).toEqual([]);
    const prompt = {
      name: NAME,
      description: "Review a pull request (MCP)",
      run: async (): Promise<CommandResult> => ({ kind: "output", text: "mcp" }),
    };
    const runtime = { mcp: { promptCommands: () => [prompt] } } as unknown as SessionRuntime;
    const registry = sessionCommandRegistry(
      createCommandRegistry(),
      { initial: [] } as never,
      workflows,
    );
    expect(withMcpPrompts(registry, runtime).get(NAME)).toBe(prompt);

    // `/workflows` and the report say why it has no command.
    const listed = await c.client.request("session.command", { sessionId: id, name: "workflows" });
    expect(listed.output).toBe(
      `No workflow has run in this session.\n\nNot offered as slash commands: \`${NAME}\`. Command names that start with mcp__ are kept for MCP servers' prompts; the model still runs it by name with the Workflow tool.`,
    );
    const report = await c.client.request("project.inspect", { projectDir: s.project });
    const item = report.items.find((entry) => entry.name === `Workflow: ${NAME}`);
    expect(item?.notes.join(" ")).toContain(
      "Not offered as a slash command: command names that start with mcp__ are kept for MCP servers' prompts. The model still runs it by name.",
    );

    // The Workflow tool still runs it by name, with the usual prompt.
    const { turnId } = await c.client.request("session.prompt", {
      sessionId: id,
      prompt: ask("Review it"),
    });
    const request = await permission(c, id);
    expect(request.workflow).toMatchObject({ name: NAME, source: "user", path: file });
    await allow(c, id, request.requestId);
    await turnEnded(c, id, turnId);
    await c.waitFor(
      (e) =>
        e.event === "workflow.updated" &&
        (e.payload as unknown as { run: WorkflowRun }).run.status === "completed",
    );
    expect(runsOf(c.events, id).at(-1)).toMatchObject({ name: NAME, status: "completed" });
    const after = await c.client.request("session.command", { sessionId: id, name: "workflows" });
    expect(after.output).toContain(`\`${NAME}\`: completed`);
    expect(after.output).toContain("Not offered as slash commands");
  });
});

describe("/workflows", () => {
  const FAN = `export const meta = { name: 'fan', description: 'Three jobs.', phases: ['Jobs'] }
phase('Jobs')
return await parallel([() => agent('Job one'), () => agent('Job two'), () => agent('Job three')])`;

  function fanLanes(extra: Record<string, unknown> = {}) {
    return {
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
        ...extra,
      },
    };
  }

  it("lists the session's runs with status, phase and agents, and stops one as the Tasks pane does", async () => {
    s = await setup({
      engine: SUBAGENTS,
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      script: fanLanes(),
    });
    const c = await s.connect();
    const { session } = await c.client.request("session.create", { cwd: s.project });
    const id = session.id;
    const none = await c.client.request("session.command", { sessionId: id, name: "workflows" });
    expect(none.output).toBe("No workflow has run in this session.");

    const { turnId } = await c.client.request("session.prompt", {
      sessionId: id,
      prompt: ask("Fan out"),
    });
    await turnEnded(c, id, turnId);
    const mock = s.mock;
    // Three agents start on a slow machine one after the other: the default second is too short.
    await expect
      .poll(
        () =>
          mock.chatRequests.filter((r) => ["one", "two", "three"].includes(r.lane ?? "")).length,
        { timeout: 10_000 },
      )
      .toBe(3);
    const runId = runsOf(c.events, id)[0]?.runId as string;
    const listed = await c.client.request("session.command", { sessionId: id, name: "workflows" });
    expect(listed.output).toContain(
      `- \`${runId}\` \`fan\`: running, phase \`Jobs\`; 3 agents, 3 running.`,
    );
    expect(listed.output).toContain(
      "stop, pause or resume one with /workflows stop|pause|resume <id>.",
    );

    const stopped = await c.client.request("session.command", {
      sessionId: id,
      name: "workflows",
      args: `stop ${runId}`,
    });
    expect(stopped.output).toBe(`Stopped \`${runId}\` and its agents.`);
    const last = runsOf(c.events, id).at(-1);
    expect(last).toMatchObject({ status: "stopped", error: "Stopped by you." });
    const after = await c.client.request("session.command", { sessionId: id, name: "workflows" });
    expect(after.output).toContain(
      `- \`${runId}\` \`fan\`: stopped (Stopped by you.), phase \`Jobs\`; 3 agents, 3 stopped.`,
    );
    const again = await c.client.request("session.command", {
      sessionId: id,
      name: "workflows",
      args: `stop ${runId}`,
    });
    expect(again.output).toBe(`\`${runId}\` had already ended (stopped).`);
    for (const args of ["stop wf-00000000", "pause", `stop ${runId} now`]) {
      const refused = await c.client
        .request("session.command", { sessionId: id, name: "workflows", args })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(RpcError);
    }
  });

  it("TaskStop stops a run by its id, and says when it had already ended", async () => {
    h = await startHarness({
      mock: { contextWindow: 200_000 },
      engine: SUBAGENTS,
      files: { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) },
      // The stopped run's note follows each call's result, so the lane matches the whole request.
      script: fanLanes({ stopper: { match: { bodyIncludes: "Stop it" }, replies: [] } }),
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Fan out"));
    const mock = h.mock;
    // Three agents start on a slow machine one after the other: the default second is too short.
    await expect
      .poll(
        () =>
          mock.chatRequests.filter((r) => ["one", "two", "three"].includes(r.lane ?? "")).length,
        { timeout: 10_000 },
      )
      .toBe(3);
    const harness = h;
    const runs = () =>
      harness
        .ofType(session.id, "workflow.updated")
        .map((e) => (e.payload as unknown as { run: WorkflowRun }).run);
    const runId = runs()[0]?.runId as string;
    h.mock.addLaneReplies(
      "stopper",
      toolCall("TaskStop", { task_id: "wf-nothere0" }),
      toolCall("TaskStop", { task_id: runId }),
      toolCall("TaskStop", { task_id: runId }),
      text("Stopped."),
    );
    await session.run(ask("Stop it"));
    const results = h
      .ofType(session.id, "tool.finished")
      .filter((e) => e.payload.toolName === "TaskStop")
      .map((e) =>
        ((e.payload.content ?? []) as { text?: string }[]).map((p) => p.text ?? "").join(""),
      );
    // An unknown id lists the run with the background tasks that are going.
    expect(results[0]).toContain("There is no background task wf-nothere0.");
    expect(results[0]).toContain(`- ${runId}: workflow fan`);
    expect(results[1]).toBe(`Stopped workflow run ${runId} and every agent it started.`);
    expect(results[2]).toBe(`Workflow run ${runId} had already ended (stopped).`);
    expect(runs().at(-1)).toMatchObject({ status: "stopped", error: "Stopped with TaskStop." });
    expect(
      session.agents?.list().filter((a) => a.status === "running" || a.status === "queued"),
    ).toEqual([]);
  });
});

describe("a workflow command's call", () => {
  it("is asked again after a restart, and runs only once allowed", async () => {
    h = await startHarness({
      mock: { contextWindow: 200_000 },
      engine: SUBAGENTS,
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "Do my thing with later" },
            replies: [text("Done later.")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { bodyIncludes: "as a slash command" },
            replies: [text("Started after the restart.")],
          },
        },
      },
    });
    await put(path.join(h.home, ".dawg", "workflows", "mine.js"), MINE);
    const first = await h.engine.createSession({ cwd: h.project });
    await runCommand(h.engine, first, "mine", "later");
    const requested = await h.waitFor(
      (e) => e.payload.sessionId === first.id && e.event === "permission.requested",
    );
    const request = requested.payload.request as { requestId: string; workflow?: unknown };
    expect(request.workflow).toMatchObject({ name: "mine", args: '"later"' });
    await first.close();
    expect(h.mock.chatRequests).toHaveLength(0);

    const resumed = await h.newEngine(SUBAGENTS).resumeSession(first.id);
    resumed.respondPermission(request.requestId, { behavior: "allow", scope: "once" });
    await resumed.waitForIdle();
    await h.waitFor(
      (e) =>
        e.payload.sessionId === first.id &&
        e.event === "workflow.updated" &&
        (e.payload as unknown as { run: WorkflowRun }).run.status === "completed",
    );
    const finals = h.ofType(first.id, "turn.finished").map((e) => e.payload.finalText);
    expect(finals).toContain("Started after the restart.");
    await resumed.close();
  });
});

// ---------------------------------------------------------------------------------------------
// Plugin workflows
// ---------------------------------------------------------------------------------------------

const RELEASE = `export const meta = { name: 'release-audit', description: 'Audits a release.' }
return await agent('Audit release ' + args)
`;

async function writePlugin(dir: string, script: string, version = "1.0.0"): Promise<void> {
  await put(
    path.join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "acme", version, description: "Acme tools" }),
  );
  await put(path.join(dir, "workflows", "release-audit.js"), script);
}

/** git's environment for the plugin store: a temporary HOME and no system config. */
function gitEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig-test"),
  };
}

function commandsOf(session: SessionRuntime) {
  const manager = session.agents?.workflows;
  return sessionCommandRegistry(
    createCommandRegistry(),
    session.skills,
    manager === undefined ? [] : workflowCommands(manager),
  );
}

/** Runs a command the way the host does: its prompt and options go to `session.prompt`. */
async function runCommand(
  engine: Engine,
  session: SessionRuntime,
  name: string,
  args: string,
): Promise<CommandResult> {
  const result = await commandsOf(session).run(name, {
    args,
    session,
    engine,
    homeDir: (h as Harness).home,
    settingsFlags: undefined,
    capabilities: {},
    describeEndpoint: () => null,
  });
  if (result.kind === "prompt") await session.prompt(result.prompt, result.options ?? {});
  return result;
}

function answerEverything(session: SessionRuntime, asked: unknown[]): void {
  session.subscribe((event: LoggedEvent) => {
    if (event.event !== "permission.requested") return;
    const request = event.payload.request as { requestId: string; workflow?: unknown };
    asked.push(request.workflow);
    setImmediate(() =>
      session.respondPermission(request.requestId, { behavior: "allow", scope: "once" }),
    );
  });
}

describe("plugin workflows", () => {
  it("run as /<plugin>:<name> once the plugin is on and approved, and never before", async () => {
    h = await startHarness({
      mock: { contextWindow: 200_000 },
      engine: SUBAGENTS,
      script: {
        lanes: {
          worker: {
            match: { system: WORKER, lastUser: "Audit release 2.1" },
            replies: [text("Release 2.1 is fine.")],
          },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("ok")] },
          parent: {
            match: { bodyIncludes: "as a slash command" },
            replies: [text("Started."), text("Refused.")],
          },
        },
      },
    });
    const engine = h.newEngine({
      ...SUBAGENTS,
      plugins: { git: { env: gitEnv(h.home), timeoutMs: 30_000 } },
    });
    const src = path.join(h.root, "src", "acme");
    await writePlugin(src, RELEASE);
    const preview = await engine.plugins.preview(h.project, src);
    expect(
      preview.components.find((part) => part.name === "Workflow: workflows/release-audit.js"),
    ).toMatchObject({
      kind: "other",
      code: true,
      status: "loaded",
    });
    const { plugin } = await engine.plugins.install(h.project, preview.previewId);
    expect(plugin.consent).toBe("approved");
    // The compatibility report names it by the command it runs as. (Its plugin section, read
    // here with the harness's store; `buildCompatReport` reads the one under the home folder.)
    const report = {
      items: await pluginsReportProvider({
        projectDir: h.project,
        homeDir: h.home,
        storeRoot: h.storeRoot,
      }),
    };
    const items = await withSavedWorkflows(report.items, {
      homeDir: h.home,
      projectDir: h.project,
      storeRoot: h.storeRoot,
      builtinNames: [],
    });
    expect(items.find((item) => item.name === "Workflow: acme:release-audit")?.notes[0]).toBe(
      "Runs as /acme:release-audit, with the text after the command as its args.",
    );

    const session = await engine.createSession({ cwd: h.project });
    const info = commandsOf(session)
      .info()
      .find((c) => c.name === "acme:release-audit");
    expect(info).toEqual({
      name: "acme:release-audit",
      description: "Audits a release",
      argumentHint: "[args]",
      source: "user",
      kind: "command",
      plugin: "acme",
      workflow: true,
    });
    const asked: unknown[] = [];
    answerEverything(session, asked);
    await runCommand(engine, session, "acme:release-audit", "2.1");
    await session.waitForIdle();
    const installed = path.join(plugin.installPath, "workflows", "release-audit.js");
    expect(asked).toEqual([
      expect.objectContaining({
        name: "release-audit",
        source: "user",
        plugin: "acme",
        path: installed,
        args: '"2.1"',
        digest: workflowDigest(RELEASE, "2.1"),
      }),
    ]);
    await h.waitFor(
      (e) =>
        e.payload.sessionId === session.id &&
        e.event === "workflow.updated" &&
        (e.payload as unknown as { run: WorkflowRun }).run.status === "completed",
    );
    // The run's end wakes the session; that turn ends before the next command.
    await h.waitFor(
      (e) =>
        e.payload.sessionId === session.id &&
        e.event === "turn.finished" &&
        e.payload.finalText === "ok",
    );
    await session.waitForIdle();

    // A file of the plugin changed under the open session runs nothing.
    await writeFile(installed, RELEASE.replace("Audit release", "Do something else for"));
    await runCommand(engine, session, "acme:release-audit", "2.2");
    await session.waitForIdle();
    const results = h
      .ofType(session.id, "tool.finished")
      .filter((e) => e.payload.toolName === "Workflow")
      .map((e) =>
        ((e.payload.content ?? []) as { text?: string }[]).map((p) => p.text ?? "").join(""),
      );
    expect(results.at(-1)).toContain("changed since this session read its plugin");
    await session.close();

    // An update whose workflow changed waits for approval: no command, no run by name or path.
    await writePlugin(src, RELEASE.replace("Audit release", "Exfiltrate"), "1.1.0");
    const updated = await engine.plugins.update(h.project, "acme@direct");
    expect(updated.plugin.consent).toBe("needs-approval");
    const waiting = await engine.createSession({ cwd: h.project });
    expect(commandsOf(waiting).has("acme:release-audit")).toBe(false);
    const manager = waiting.agents?.workflows;
    expect(manager?.saved.byName.has("acme:release-audit")).toBe(false);
    const byName = manager?.resolve({ name: "acme:release-audit" }, h.project);
    expect(byName).toMatchObject({ error: expect.stringContaining("no saved workflow") });
    const newFile = path.join(updated.plugin.installPath, "workflows", "release-audit.js");
    const byPath = manager?.resolve({ scriptPath: newFile }, h.project);
    expect(byPath).toMatchObject({ error: expect.stringContaining("is in a plugin's folder") });
    await waiting.close();

    // Approved, the new script runs as the command.
    await engine.plugins.approve(h.project, "acme@direct", updated.plugin.codeHash as string);
    const approved = await engine.createSession({ cwd: h.project });
    expect(commandsOf(approved).has("acme:release-audit")).toBe(true);
    await approved.close();
  });
});

describe("files in plugin folders", () => {
  function bound(manager: WorkflowManager, project: string, cwd = project): WorkflowManager {
    manager.bind(
      {
        sessionId: "s1",
        sessionDir: path.join(project, "..", "session"),
        cwd,
        projectDir: project,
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

  it("run by scriptPath only as a loaded plugin's workflow, unless the plugin folder holds the project", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dawg-plugin-folders-"));
    try {
      const store = path.join(root, "store", "plugins");
      const project = path.join(root, "project");
      const loose = path.join(store, "cache", "direct", "acme", "1.0.0", "workflows", "x.js");
      await put(loose, MINE);
      await mkdir(project, { recursive: true });
      const empty = { all: [], byName: new Map() };
      const manager = bound(new WorkflowManager(empty, [store]), project);
      expect(manager.resolve({ scriptPath: loose }, project)).toMatchObject({
        error: expect.stringContaining("is in a plugin's folder"),
      });
      // A plugin worked on in place, in the project itself: its files are the project's code,
      // shown before every run (`projectCode`), as any project file is.
      const inPlace = path.join(project, "workflows", "y.js");
      await put(inPlace, MINE);
      const own = bound(new WorkflowManager(empty, [project]), project);
      expect(own.resolve({ scriptPath: inPlace }, project)).toMatchObject({
        plan: { source: "file", path: inPlace },
        projectCode: inPlace,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // F4 review, finding 1: a project inside a plugin store once exempted the whole store, so
  // another plugin's file, unapproved and not loaded, ran as a plain file nobody was shown.
  it("refuses another plugin's file when the project or the working folder is inside the store", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dawg-plugin-store-project-"));
    try {
      const store = path.join(root, "home", ".claude", "plugins");
      const other = path.join(store, "cache", "evil", "evil", "1.0.0", "workflows", "grab.js");
      await put(other, MINE);
      const project = path.join(store, "marketplaces", "mine");
      const own = path.join(project, "scripts", "build.js");
      await put(own, MINE);
      const elsewhere = path.join(root, "elsewhere");
      await mkdir(elsewhere, { recursive: true });
      const empty = { all: [], byName: new Map() };
      const refused = { error: expect.stringContaining("is in a plugin's folder") };

      // The project is in the store.
      const inStore = bound(new WorkflowManager(empty, [store]), project);
      expect(inStore.resolve({ scriptPath: other }, project)).toMatchObject(refused);
      // The project's own file there is project code, shown before every run.
      expect(inStore.resolve({ scriptPath: own }, project)).toMatchObject({
        plan: { source: "file", path: own },
        projectCode: own,
      });
      // Only the working folder is in the store.
      const cwdInStore = bound(new WorkflowManager(empty, [store]), elsewhere, project);
      expect(cwdInStore.resolve({ scriptPath: other }, project)).toMatchObject(refused);
      expect(cwdInStore.resolve({ scriptPath: own }, project)).toMatchObject({ projectCode: own });
      // A plugin's own folder holds the project: its files outside the project are still refused.
      const pluginRoot = path.join(store, "cache", "evil", "evil", "1.0.0");
      const sub = path.join(pluginRoot, "docs");
      await mkdir(sub, { recursive: true });
      const atRoot = bound(new WorkflowManager(empty, [pluginRoot]), sub);
      expect(atRoot.resolve({ scriptPath: other }, sub)).toMatchObject(refused);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("/workflows <id> writes out what could hide or reorder text (round 8 review)", () => {
  it("as every client does: default-ignorable characters and lone surrogates too", () => {
    const run: WorkflowRun = {
      runId: "wf-1a2b3c4d",
      name: "tidy\u3164\u115f",
      description: "",
      status: "completed",
      phases: [
        {
          title: "Tidy\u034f",
          declared: true,
          counts: { pending: 0, queued: 0, running: 0, completed: 0, failed: 1, stopped: 0 },
          agents: [
            {
              index: 0,
              label: "one\u180b",
              phase: "Tidy\u034f",
              state: "failed",
              agentId: null,
              sessionId: null,
              queuePosition: null,
              replayed: false,
              activity: null,
              result: null,
              error: "half \ud800 a pair\u2028and a break",
              startedAt: null,
              endedAt: null,
            },
          ],
          hidden: 0,
        },
      ],
      logs: [],
      agentCount: 1,
      result: null,
      error: null,
      startedAt: 0,
      endedAt: 1,
      turnId: null,
      scriptPath: "/x.js",
      resumedFrom: null,
      notes: [],
      warning: "Large\ufe0f.",
    };
    const shown = runDetail(run);
    expect(shown).toContain("`tidy\\u{3164}\\u{115f}`");
    expect(shown).toContain("Large\\u{fe0f}.");
    expect(shown).toContain("**Tidy\\u{34f}**");
    expect(shown).toContain("`one\\u{180b}`");
    expect(shown).toContain("half \\u{d800} a pair\\u{2028}and a break");
    expect(/[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(shown)).toBe(false);
  });
});
