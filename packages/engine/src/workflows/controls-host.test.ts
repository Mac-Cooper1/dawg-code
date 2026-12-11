/**
 * Round 8, through the engine host as a client sees it: `workflow.pause`, `workflow.resume`,
 * `workflow.restartAgent` and `workflow.save`, and the same from `/workflows`; `/effort
 * ultracode`; and a workflow saved while a session is open reaching it without a restart.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stalled, text, toolCall } from "@dawg/mock-model";
import { type EngineEvent, RpcError, type WorkflowRun } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Connection, type Setup, setup } from "../host/__fixtures__/setup.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import type { CodeTrust } from "../trust/index.ts";
import { createTrustStore, type TrustStore } from "../trust/store.ts";
import { ULTRACODE_KEYWORD_NOTE, ULTRACODE_NOTE } from "./ultracode.ts";

let s: Setup | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const WORKER = "You are a general-purpose agent";
const SUBAGENTS = { subagents: true, assembler: createPromptAssembler() };
const ALLOW = { ".dawg/settings.json": JSON.stringify({ permissions: { allow: ["Workflow"] } }) };
const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

const FAN = `export const meta = { name: 'fan', description: 'Three jobs.', phases: ['Jobs'] }
phase('Jobs')
return await parallel([() => agent('Job one'), () => agent('Job two'), () => agent('Job three')])`;

const MINE = `export const meta = { name: 'mine', description: 'Does my thing.' }
return await agent('Do my thing')`;

/** The real trust store, made once the setup's folders exist. */
function lateTrust(): { trust: CodeTrust; set(store: TrustStore): void } {
  let store: TrustStore | null = null;
  const get = () => {
    if (store === null) throw new Error("trust store not set");
    return store;
  };
  return {
    trust: {
      approval: (dir) => get().approval(dir),
      decide: (dir, hash, approved) => get().decide(dir, hash, approved),
      allows: (source, dir) => get().allows(source, dir),
      allowsDefinition: (source, id, dir) => get().allowsDefinition(source, id, dir),
      approveDefinition: (source, id, dir) => get().approveDefinition(source, id, dir),
    },
    set: (value) => {
      store = value;
    },
  };
}

/** Waits for what a test checks, generously: agents and interpreters start on other threads. */
const until = <T>(fn: () => T) => expect.poll(fn, { timeout: 20_000, interval: 20 });

function runsOf(events: readonly EngineEvent[], sessionId: string): WorkflowRun[] {
  return events
    .filter((e) => e.event === "workflow.updated" && e.payload.sessionId === sessionId)
    .map((e) => (e.payload as unknown as { run: WorkflowRun }).run);
}

function turnEnded(c: Connection, sessionId: string, turnId: string) {
  return c.waitFor(
    (e) =>
      e.event === "turn.finished" &&
      e.payload.sessionId === sessionId &&
      e.payload.turnId === turnId,
  );
}

function agentOf(run: WorkflowRun | undefined, index: number) {
  return run?.phases.flatMap((p) => p.agents).find((a) => a.index === index);
}

async function command(c: Connection, sessionId: string, name: string, args?: string) {
  const out = await c.client.request("session.command", {
    sessionId,
    name,
    ...(args === undefined ? {} : { args }),
  });
  return out.output ?? "";
}

describe("a run's controls from a client", () => {
  it("pauses, resumes, restarts one agent and saves the script, by method and by /workflows", async () => {
    const late = lateTrust();
    s = await setup({
      engine: { ...SUBAGENTS, trust: late.trust },
      files: ALLOW,
      script: {
        lanes: {
          one: {
            match: { system: WORKER, lastUser: "Job one" },
            replies: [stalled(text("working")), text("One done.")],
          },
          two: {
            match: { system: WORKER, lastUser: "Job two" },
            replies: [stalled(text("working")), stalled(text("working again"))],
          },
          three: {
            match: { system: WORKER, lastUser: "Job three" },
            replies: [stalled(text("working"))],
          },
          parent: {
            match: { lastUser: "Fan out" },
            replies: [toolCall("Workflow", { script: FAN }), text("Started.")],
          },
          saved: {
            match: { bodyIncludes: "as a slash command" },
            replies: [text("Started your workflow.")],
          },
        },
      },
    });
    late.set(createTrustStore({ storeRoot: s.storeRoot, homeDir: s.home }));
    const c = await s.connect();
    const { session } = await c.client.request("session.create", { cwd: s.project });
    const id = session.id;
    const { turnId } = await c.client.request("session.prompt", {
      sessionId: id,
      prompt: ask("Fan out"),
    });
    await turnEnded(c, id, turnId);
    const mock = s.mock;
    const asked = (lane: string) => mock.chatRequests.filter((r) => r.lane === lane).length;
    await until(() => asked("one") + asked("two") + asked("three")).toBe(3);
    const runId = runsOf(c.events, id)[0]?.runId as string;
    const latest = () => runsOf(c.events, id).at(-1);

    // Pause and resume.
    expect(await c.client.request("workflow.pause", { sessionId: id, runId })).toEqual({
      paused: true,
      reason: null,
    });
    await until(() => latest()?.paused).toBe(true);
    expect(await command(c, id, "workflows")).toContain(`\`fan\`: paused, phase \`Jobs\``);
    expect(await command(c, id, "workflows", `resume ${runId}`)).toBe(`Resumed \`${runId}\`.`);
    await until(() => latest()?.paused).toBeUndefined();
    expect(await command(c, id, "workflows", `pause ${runId}`)).toContain(
      `Paused \`${runId}\`: no agent starts until you resume it`,
    );
    expect(await c.client.request("workflow.resume", { sessionId: id, runId })).toEqual({
      resumed: true,
      reason: null,
    });

    // Restart one agent: by method, then by its number.
    expect(
      await c.client.request("workflow.restartAgent", { sessionId: id, runId, index: 0 }),
    ).toEqual({ restarted: true, reason: null });
    await until(() => asked("one")).toBe(2);
    await until(() => agentOf(latest(), 0)).toMatchObject({
      state: "completed",
      attempt: 2,
      retryReason: "restarted",
    });
    expect(await command(c, id, "workflows", `restart ${runId} 2`)).toBe(
      `Restarting agent 2 of \`${runId}\`: it starts over on the same task.`,
    );
    await until(() => asked("two")).toBe(2);
    const detail = await command(c, id, "workflows", runId);
    expect(detail).toContain("  - 1 `Job one`: completed, attempt 2 (restarted by you): One done.");
    expect(detail).toContain(`Pause it with /workflows pause ${runId}`);
    expect(
      await c.client.request("workflow.restartAgent", { sessionId: id, runId, index: 0 }),
    ).toEqual({
      restarted: false,
      reason: 'Only a running agent can be restarted, and "Job one" is completed.',
    });
    const unknown = await c.client
      .request("workflow.pause", { sessionId: id, runId: "wf-00000000" })
      .catch((error: unknown) => error);
    expect(unknown).toBeInstanceOf(RpcError);

    // Save: into the project's .dawg, a clash, a replacement, and the person's own folder.
    const projectFile = path.join(s.project, ".dawg", "workflows", "fan-out.js");
    expect(
      await c.client.request("workflow.save", { sessionId: id, runId, name: "fan-out" }),
    ).toEqual({ saved: true, path: projectFile, name: "fan-out", exists: false, reason: null });
    expect(await readFile(projectFile, "utf8")).toContain("name");
    const clash = await c.client.request("workflow.save", {
      sessionId: id,
      runId,
      name: "fan-out",
    });
    expect(clash).toMatchObject({ saved: false, exists: true, path: projectFile });
    expect(await command(c, id, "workflows", `save ${runId} fan-out`)).toContain(
      `To replace it, run /workflows save ${runId} fan-out --replace.`,
    );
    expect(await command(c, id, "workflows", `save ${runId} fan-out --replace`)).toBe(
      `Saved as \`${projectFile}\`. Run it with /fan-out; the file is yours to edit from now on.`,
    );
    expect(await command(c, id, "workflows", `save ${runId} --user`)).toContain(
      path.join(s.home, ".dawg", "workflows", "fan.js"),
    );
    const bad = await c.client
      .request("session.command", { sessionId: id, name: "workflows", args: `save ${runId} 9x` })
      .catch((error: unknown) => error);
    expect(bad).toBeInstanceOf(RpcError);
    // Nothing was ever written under a .claude folder.
    expect(existsSync(path.join(s.project, ".claude"))).toBe(false);
    expect(existsSync(path.join(s.home, ".claude"))).toBe(false);

    // The saved workflows are commands at once, and the one saved into the project needs no
    // further approval: saving it was the person's own consent to that text.
    await c.waitFor(
      (e) =>
        e.event === "workflowCommands.updated" &&
        e.payload.sessionId === id &&
        (e.payload as { commands: { name: string }[] }).commands.some((x) => x.name === "fan-out"),
    );
    await command(c, id, "workflows", `stop ${runId}`);
    mock.addLaneReplies("one", text("One again."));
    mock.addLaneReplies("two", text("Two again."));
    mock.addLaneReplies("three", text("Three again."));
    const again = await c.client.request("session.command", { sessionId: id, name: "fan-out" });
    await turnEnded(c, id, again.turnId as string);
    const results = c.events
      .filter((e) => e.event === "tool.finished" && e.payload.toolName === "Workflow")
      .map((e) => JSON.stringify(e.payload));
    expect(results.at(-1)).not.toContain("has not been approved");
    await until(
      () => runsOf(c.events, id).filter((r) => r.name === "fan-out").length,
    ).toBeGreaterThan(0);
  });
});

describe("while a session is open", () => {
  it("a workflow saved in another window becomes a command and the model is told of it", async () => {
    s = await setup({
      engine: SUBAGENTS,
      script: {
        lanes: {
          told: {
            match: { bodyIncludes: "The saved workflows changed while this session was open" },
            replies: [text("Noted.")],
          },
          first: { match: { lastUser: "Hello" }, replies: [text("Hi.")] },
        },
      },
    });
    const c = await s.connect();
    const snapshot = await c.client.request("session.create", { cwd: s.project });
    const id = snapshot.session.id;
    expect(snapshot.commands.some((x) => x.name === "mine")).toBe(false);
    const one = await c.client.request("session.prompt", { sessionId: id, prompt: ask("Hello") });
    await turnEnded(c, id, one.turnId);

    const file = path.join(s.home, ".dawg", "workflows", "mine.js");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, MINE);
    const two = await c.client.request("session.prompt", {
      sessionId: id,
      prompt: ask("What can I run?"),
    });
    await turnEnded(c, id, two.turnId);
    const told = s.mock.chatRequests.find((r) => r.lane === "told");
    expect(JSON.stringify(told?.body)).toContain("- mine: Does my thing.");
    const updated = c.events.find(
      (e) => e.event === "workflowCommands.updated" && e.payload.sessionId === id,
    );
    expect(updated?.payload).toMatchObject({
      commands: [{ name: "mine", workflow: true, source: "user" }],
    });
    // The command runs at once; it is asked about as any workflow command is.
    const run = await c.client.request("session.command", { sessionId: id, name: "mine" });
    expect(run.turnId).not.toBeNull();
    const asked = await c.waitFor(
      (e) => e.event === "permission.requested" && e.payload.sessionId === id,
    );
    if (asked.event !== "permission.requested") throw new Error("unreachable");
    expect(asked.payload.request.workflow).toMatchObject({ name: "mine", path: file });
    await c.client.request("permission.respond", {
      sessionId: id,
      requestId: asked.payload.request.requestId,
      response: { behavior: "deny" },
    });
  });

  it("/effort ultracode notes every prompt, and the keyword notes one typed prompt", async () => {
    s = await setup({
      engine: SUBAGENTS,
      script: {
        lanes: {
          // Each request carries the earlier prompts too, so the latest prompt's lane comes first.
          attached: { match: { bodyIncludes: "Why did CI fail?" }, replies: [text("A flake.")] },
          pasted: { match: { bodyIncludes: "ultracode said the hook" }, replies: [text("OK.")] },
          typed: { match: { bodyIncludes: "ultracode: fix it" }, replies: [text("Will do.")] },
          off: { match: { bodyIncludes: "Quick one" }, replies: [text("Done.")] },
          on: { match: { bodyIncludes: "Plan it" }, replies: [text("Planned.")] },
        },
      },
    });
    const c = await s.connect();
    const { session } = await c.client.request("session.create", { cwd: s.project });
    const id = session.id;
    expect(await command(c, id, "effort", "ultracode")).toContain(
      "Ultracode is on for this session",
    );
    expect(await command(c, id, "effort")).toContain("Ultracode is on.");
    const bad = await c.client
      .request("session.command", { sessionId: id, name: "effort", args: "ultracode maybe" })
      .catch((error: unknown) => error);
    expect(bad).toBeInstanceOf(RpcError);
    const prompt = async (words: string, typed: boolean) => {
      const { turnId } = await c.client.request("session.prompt", {
        sessionId: id,
        prompt: ask(words),
        ...(typed ? { typed: true } : {}),
      });
      await turnEnded(c, id, turnId);
    };
    const body = (lane: string) =>
      JSON.stringify(s?.mock.chatRequests.find((r) => r.lane === lane)?.body ?? null);
    // Notes stay in the conversation, so each request is checked for how many it holds.
    const times = (lane: string, note: string) =>
      body(lane).split(JSON.stringify(note).slice(1, 60)).length - 1;
    await prompt("Plan it", true);
    expect(times("on", ULTRACODE_NOTE)).toBe(1);
    expect(await command(c, id, "effort", "ultracode off")).toBe(
      "Ultracode is off for this session.",
    );
    await prompt("Quick one", true);
    expect(times("off", ULTRACODE_NOTE)).toBe(1);
    expect(times("off", ULTRACODE_KEYWORD_NOTE)).toBe(0);
    await prompt("ultracode: fix it", true);
    expect(times("typed", ULTRACODE_KEYWORD_NOTE)).toBe(1);
    // Text nobody typed (a hook's, a scheduled task's) does not ask for a workflow.
    await prompt("ultracode said the hook", false);
    expect(times("pasted", ULTRACODE_KEYWORD_NOTE)).toBe(1);
    // Review (round 8): nor does a failing check's log, a file an editor attached, or the file
    // and lines a review comment quotes (as the app sends them), that the person sent with words
    // of their own.
    const { turnId } = await c.client.request("session.prompt", {
      sessionId: id,
      prompt: {
        content: [
          { type: "text", text: "Failing check: ultracode (CI)\nstep 3: run ultracode lint" },
          {
            type: "text",
            text: 'A comment on the changes:\n\nsrc/ultracode.ts:3\n>   "ultracode": true,',
          },
          { type: "text", text: "Why did CI fail?" },
          { type: "text", text: "// ultracode settings\nexport default {}" },
        ],
        checkLogParts: [0],
        attachedParts: [1, 3],
      },
      typed: true,
    });
    await turnEnded(c, id, turnId);
    expect(times("attached", ULTRACODE_KEYWORD_NOTE)).toBe(1);
  });
});
