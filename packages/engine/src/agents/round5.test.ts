/**
 * Subagents, round 5 (Phase 4 spec, "Subagents"): an agent as the main session (`--agent`, the
 * `agent` setting, `session.create`'s `agent`) with its prompt, tools, effort and initialPrompt,
 * across a resume too; the person's message to a finished or stopped agent from its transcript
 * (`subagent.send`), which the model's SendMessage cannot do; and the variables that choose a
 * subagent's model and every request's effort.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { stalled, text, toolCall } from "@dawg/mock-model";
import { ErrorCodes, RpcError, type SubagentInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Setup as HostSetup, setup as hostSetup } from "../host/__fixtures__/setup.ts";
import { CORE_INSTRUCTIONS } from "../prompt/core.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import {
  type Harness,
  type HarnessOptions,
  startHarness,
} from "../runtime/__fixtures__/harness.ts";
import { RuntimeError } from "../runtime/errors.ts";
import { agentEffortChoice, agentModelChoice, readAgentEnvironment } from "./env.ts";

let h: Harness | null = null;
let host: HostSetup | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
  await host?.close();
  host = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** A harness with subagents on, the real prompt assembler and room. */
function start(options: HarnessOptions): Promise<Harness> {
  return startHarness({
    ...options,
    mock: { contextWindow: 200_000, ...options.mock },
    engine: { subagents: true, assembler: createPromptAssembler(), ...options.engine },
  });
}

/** An agent file in the person's own `~/.dawg/agents`, which needs no approval. */
async function ownAgent(home: string, name: string, extra = "", body = "Do the task.") {
  const dir = path.join(home, ".dawg", "agents");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${name}.md`),
    `---\nname: ${name}\ndescription: The ${name} agent\n${extra}---\n${body}\n`,
  );
}

/** The person's own dawg settings file. */
async function personalSettings(home: string, value: Record<string, unknown>): Promise<void> {
  const file = path.join(home, ".dawg", "settings.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** Every text of a tool's results in a session, in order. */
function results(harness: Harness, sessionId: string, toolName: string): string[] {
  return harness
    .ofType(sessionId, "tool.finished")
    .filter((e) => e.payload.toolName === toolName)
    .map((e) =>
      ((e.payload.content ?? []) as { text?: string }[]).map((p) => p.text ?? "").join("\n"),
    );
}

/** Each agent's latest state. */
function latest(harness: Harness, sessionId: string): Map<string, SubagentInfo> {
  const out = new Map<string, SubagentInfo>();
  for (const e of harness.ofType(sessionId, "subagent.updated")) {
    const info = (e.payload as unknown as { agent: SubagentInfo }).agent;
    out.set(info.agentId, info);
  }
  return out;
}

/** The flat text of a request's messages, by role. */
function textsOf(body: unknown, role: string): string[] {
  const messages = (body as { messages?: { role: string; content?: unknown }[] }).messages ?? [];
  return messages
    .filter((m) => m.role === role)
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p: { text?: string }) => p.text ?? "").join("")
          : "",
    );
}

const toolNames = (body: unknown) =>
  ((body as { tools?: { function: { name: string } }[] }).tools ?? []).map((t) => t.function.name);

/** Matches a request whose last message holds `needle`. */
const lastHas = (needle: string) => (request: { body: unknown }) => {
  const messages = (request.body as { messages?: { content?: unknown }[] }).messages ?? [];
  const content = messages.at(-1)?.content;
  const flat =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((p: { text?: string }) => p.text ?? "").join("")
        : "";
  return flat.includes(needle);
};

// -----------------------------------------------------------------------------------------------

describe("the subagent model and effort variables", () => {
  it("read valid values, and say why an invalid one is not used", () => {
    expect(
      readAgentEnvironment({
        CLAUDE_CODE_SUBAGENT_MODEL: " haiku ",
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
        CLAUDE_CODE_EFFORT_LEVEL: "XHIGH",
        CLAUDE_CODE_SUBAGENT_EFFORT: "low",
      }),
    ).toEqual({
      subagentModel: "haiku",
      forceSubagentModel: true,
      effortLevel: "xhigh",
      subagentEffort: "low",
      problems: [],
    });
    expect(readAgentEnvironment({ CLAUDE_CODE_EFFORT_LEVEL: "auto" }).effortLevel).toBe("none");
    expect(readAgentEnvironment({ CLAUDE_CODE_EFFORT_LEVEL: "unset" }).effortLevel).toBe("none");
    expect(
      readAgentEnvironment({ CLAUDE_CODE_SUBAGENT_MODEL: "inherit" }).subagentModel,
    ).toBeNull();
    expect(readAgentEnvironment({}).problems).toEqual([]);

    const bad = readAgentEnvironment({
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "yes",
      CLAUDE_CODE_EFFORT_LEVEL: "turbo",
      CLAUDE_CODE_SUBAGENT_EFFORT: "auto",
    });
    expect(bad).toMatchObject({
      forceSubagentModel: false,
      effortLevel: null,
      subagentEffort: null,
    });
    expect(bad.problems).toEqual([
      "CLAUDE_CODE_SUBAGENT_MODEL_FORCE is “yes”, not 1, so it is not on.",
      "CLAUDE_CODE_EFFORT_LEVEL is “turbo”, not low, medium, high, xhigh, max, auto or unset, so it is ignored.",
      "CLAUDE_CODE_SUBAGENT_EFFORT is “auto”, not low, medium, high, xhigh or max, so it is ignored.",
    ]);
  });

  it("choose the model in the documented order", () => {
    const env = (vars: Record<string, string>) => readAgentEnvironment(vars);
    const withModel = env({ CLAUDE_CODE_SUBAGENT_MODEL: "haiku" });
    // The call, then the definition (inherit counts), then the variable, then the session's.
    expect(agentModelChoice({ call: "opus", definition: "sonnet", env: withModel })).toEqual({
      name: "opus",
      from: "call",
    });
    expect(agentModelChoice({ call: null, definition: "sonnet", env: withModel })).toEqual({
      name: "sonnet",
      from: "definition",
    });
    expect(agentModelChoice({ call: null, definition: "inherit", env: withModel })).toEqual({
      name: null,
      from: "definition",
    });
    expect(agentModelChoice({ call: null, definition: null, env: withModel })).toEqual({
      name: "haiku",
      from: "environment",
    });
    expect(agentModelChoice({ call: null, definition: null, env: env({}) })).toEqual({
      name: null,
      from: "session",
    });
    // Forced: the variable wins over both, or the main conversation's model when it is unset.
    const forced = env({
      CLAUDE_CODE_SUBAGENT_MODEL: "haiku",
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
    });
    expect(agentModelChoice({ call: "opus", definition: "sonnet", env: forced })).toEqual({
      name: "haiku",
      from: "environment",
    });
    const forcedBare = env({ CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" });
    expect(agentModelChoice({ call: "opus", definition: null, env: forcedBare })).toEqual({
      name: null,
      from: "session",
    });
  });

  it("choose the effort in the documented order, the subagent variable not for a fork", () => {
    const both = readAgentEnvironment({
      CLAUDE_CODE_EFFORT_LEVEL: "max",
      CLAUDE_CODE_SUBAGENT_EFFORT: "low",
    });
    expect(
      agentEffortChoice({ call: "high", definition: "medium", fork: false, env: both }),
    ).toEqual({ level: "max", from: "environment" });
    const sub = readAgentEnvironment({ CLAUDE_CODE_SUBAGENT_EFFORT: "low" });
    expect(
      agentEffortChoice({ call: "high", definition: "medium", fork: false, env: sub }),
    ).toEqual({ level: "high", from: "call" });
    expect(agentEffortChoice({ call: null, definition: "medium", fork: false, env: sub })).toEqual({
      level: "medium",
      from: "definition",
    });
    expect(agentEffortChoice({ call: null, definition: null, fork: false, env: sub })).toEqual({
      level: "low",
      from: "subagent-environment",
    });
    expect(agentEffortChoice({ call: null, definition: null, fork: true, env: sub })).toEqual({
      level: null,
      from: null,
    });
  });

  it("reach a session's agents from the settings' env, mapped and noted", async () => {
    h = await start({
      script: {
        lanes: {
          child: { match: { lastUser: "TASK-CHILD" }, replies: [text("child done")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [
              toolCall("Agent", { description: "Child", prompt: "TASK-CHILD" }),
              text("done"),
            ],
          },
        },
      },
    });
    h.mock.endpoint.template = { reasoningEffortLevels: ["low", "medium", "high"] };
    await personalSettings(h.home, {
      env: { CLAUDE_CODE_SUBAGENT_MODEL: "haiku", CLAUDE_CODE_SUBAGENT_EFFORT: "max" },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Go"));
    const [result] = results(h, session.id, "Agent");
    expect(result).toContain("child done");
    expect(result).toContain(
      "CLAUDE_CODE_SUBAGENT_MODEL “haiku” is mapped to the session's model: model names are mapped, not obeyed.",
    );
    expect(result).toContain(
      "effort “max” (CLAUDE_CODE_SUBAGENT_EFFORT) is mapped to “high”, the nearest level the session's model has.",
    );
    const child = h.mock.chatRequests.find((r) => r.lane === "child")?.body as {
      reasoning_effort?: string;
    };
    expect(child.reasoning_effort).toBe("high");
  });

  it("CLAUDE_CODE_EFFORT_LEVEL sets every request's effort, and auto sends none", async () => {
    h = await start({
      script: {
        lanes: {
          child: { match: { lastUser: "TASK-CHILD" }, replies: [text("child done")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [
              toolCall("Agent", { description: "Child", prompt: "TASK-CHILD", effort: "high" }),
              text("done"),
            ],
          },
          plain: { match: { lastUser: "Plain" }, replies: [text("plain")] },
        },
      },
    });
    h.mock.endpoint.template = { reasoningEffortLevels: ["low", "medium", "high"] };
    await personalSettings(h.home, { env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } });
    const session = await h.engine.createSession({ cwd: h.project, effort: "high" });
    await session.run(ask("Go"));
    expect(results(h, session.id, "Agent")[0]).toContain(
      "effort “high” (the call's) gives way to CLAUDE_CODE_EFFORT_LEVEL, which sets the effort of every request.",
    );
    const efforts = h.mock.chatRequests.map(
      (r) => (r.body as { reasoning_effort?: string }).reasoning_effort,
    );
    expect(efforts.length).toBeGreaterThan(1);
    expect(new Set(efforts)).toEqual(new Set(["low"]));

    await personalSettings(h.home, { env: { CLAUDE_CODE_EFFORT_LEVEL: "auto" } });
    const other = await h.engine.createSession({ cwd: h.project, effort: "high" });
    await other.run(ask("Plain"));
    const plain = h.mock.chatRequests.find((r) => r.lane === "plain")?.body as Record<
      string,
      unknown
    >;
    expect("reasoning_effort" in plain).toBe(false);
  });
});

// -----------------------------------------------------------------------------------------------

describe("an agent as the main session", () => {
  const REVIEWER =
    "tools: Read, Grep\neffort: low\nmodel: opus\ninitialPrompt: INITIAL-MARKER review the diff\n";

  it("runs with the agent's prompt, tools and effort, and says the model was mapped", async () => {
    h = await start({
      script: { lanes: { any: { match: { lastUser: "Look" }, replies: [text("looked")] } } },
    });
    h.mock.endpoint.template = { reasoningEffortLevels: ["low", "medium", "high"] };
    await ownAgent(h.home, "reviewer", REVIEWER, "REVIEWER-PROMPT: review code with care.");
    const session = await h.engine.createSession({ cwd: h.project, agent: "reviewer" });
    expect(session.agentName).toBe("reviewer");
    expect(session.summary().agent).toBe("reviewer");
    expect(session.initialPromptPending).toBe(true);
    await session.run(ask("Look"));
    // A prompt given at once is the first turn: the initialPrompt no longer waits.
    expect(session.initialPromptPending).toBe(false);
    const body = h.mock.chatRequests[0]?.body;
    const system = textsOf(body, "system").join("\n");
    expect(system).toContain("REVIEWER-PROMPT");
    expect(system).not.toContain(CORE_INSTRUCTIONS.slice(0, 80));
    expect(toolNames(body).sort()).toEqual(["Grep", "Read"]);
    expect((body as { reasoning_effort?: string }).reasoning_effort).toBe("low");
    const notices = h
      .ofType(session.id, "error")
      .map((e) => (e.payload as unknown as { error: { message: string } }).error.message);
    expect(notices).toContain(
      "The reviewer agent's model “opus” is mapped to the session's model: model names are mapped, not obeyed.",
    );
  });

  it("keeps the session's own instructions for an agent with an empty prompt", async () => {
    h = await start({
      script: { lanes: { any: { match: { lastUser: "Hi" }, replies: [text("hi")] } } },
    });
    await ownAgent(h.home, "blank", "", "");
    const session = await h.engine.createSession({ cwd: h.project, agent: "blank" });
    await session.run(ask("Hi"));
    const system = textsOf(h.mock.chatRequests[0]?.body, "system").join("\n");
    expect(system).toContain(CORE_INSTRUCTIONS.slice(0, 80));
  });

  it("takes the agent setting, which session.create's agent overrides", async () => {
    h = await start({});
    await ownAgent(h.home, "reviewer", REVIEWER);
    await ownAgent(h.home, "writer", "");
    await personalSettings(h.home, { agent: "reviewer" });
    const fromSetting = await h.engine.createSession({ cwd: h.project });
    expect(fromSetting.agentName).toBe("reviewer");
    const chosen = await h.engine.createSession({ cwd: h.project, agent: "writer" });
    expect(chosen.agentName).toBe("writer");

    // A setting that names no agent: the session runs as dawg itself, and says so.
    await personalSettings(h.home, { agent: "nobody" });
    const plain = await h.engine.createSession({ cwd: h.project });
    expect(plain.agentName).toBeNull();
    const notice = await h.waitFor((e) => e.event === "error" && e.payload.sessionId === plain.id);
    expect((notice.payload as unknown as { error: { message: string } }).error.message).toContain(
      "There is no agent named nobody",
    );

    // Named on its own, an unknown agent is refused, and no session is made.
    const error = await h.engine
      .createSession({ cwd: h.project, agent: "nobody" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuntimeError);
    expect((error as RuntimeError).code).toBe("InvalidParams");
    expect((error as Error).message).toContain("There is no agent named nobody");
  });

  it("is still the agent after a resume, and its initialPrompt is not sent again", async () => {
    h = await start({
      script: {
        lanes: {
          first: { match: { lastUser: "INITIAL-MARKER" }, replies: [text("first done")] },
          later: { match: { lastUser: "Later" }, replies: [text("later done")] },
        },
      },
    });
    await ownAgent(h.home, "reviewer", REVIEWER, "REVIEWER-PROMPT");
    const session = await h.engine.createSession({ cwd: h.project, agent: "reviewer" });
    const initial = session.takeInitialPrompt();
    expect(initial).toBe("INITIAL-MARKER review the diff");
    await session.run(ask(initial ?? ""));
    await session.close();

    const again = await h.newEngine().resumeSession(session.id);
    expect(again.agentName).toBe("reviewer");
    expect(again.summary().agent).toBe("reviewer");
    expect(again.initialPromptPending).toBe(false);
    await again.run(ask("Later"));
    const later = h.mock.chatRequests.find((r) => r.lane === "later")?.body;
    expect(textsOf(later, "system").join("\n")).toContain("REVIEWER-PROMPT");
    expect(toolNames(later).sort()).toEqual(["Grep", "Read"]);
    expect(h.mock.chatRequests.filter((r) => r.lane === "first")).toHaveLength(1);
  });

  it("may start only the agent types its tools name", async () => {
    h = await start({
      script: {
        lanes: {
          child: { match: { lastUser: "TASK" }, replies: [text("child done")] },
          lead: {
            match: { lastUser: "Delegate" },
            replies: [
              toolCall("Agent", { description: "No", prompt: "TASK", subagent_type: "Plan" }),
              toolCall("Agent", { description: "Yes", prompt: "TASK", subagent_type: "helper" }),
              text("ok"),
            ],
          },
        },
      },
    });
    await ownAgent(h.home, "helper", "background: false\n");
    await ownAgent(h.home, "lead", "tools: Read, Agent(helper)\n", "LEAD-PROMPT");
    const session = await h.engine.createSession({ cwd: h.project, agent: "lead" });
    await session.run(ask("Delegate"));
    const body = h.mock.chatRequests.find((r) => r.lane === "lead")?.body;
    expect(toolNames(body)).toContain("Agent");
    const [refused, ran] = results(h, session.id, "Agent");
    expect(refused).not.toContain("child done");
    expect(ran).toContain("child done");
  });
});

describe("session.create's agent, through the host", () => {
  async function connect(script: NonNullable<Parameters<typeof hostSetup>[0]>["script"]) {
    host = await hostSetup({
      engine: { subagents: true, assembler: createPromptAssembler() },
      script,
    });
    await ownAgent(
      host.home,
      "reviewer",
      "tools: Read\ninitialPrompt: INITIAL-MARKER review the diff\n",
      "REVIEWER-PROMPT",
    );
    return host.connect();
  }

  it("submits the initialPrompt as the first turn, and shows the agent on the session", async () => {
    const c = await connect({
      lanes: { first: { match: { lastUser: "INITIAL-MARKER" }, replies: [text("first done")] } },
    });
    const snap = await c.client.request("session.create", {
      cwd: host?.project ?? "",
      agent: "reviewer",
    });
    expect(snap.session.agent).toBe("reviewer");
    const started = await c.waitFor(
      (e) => e.event === "turn.started" && e.payload.sessionId === snap.session.id,
    );
    expect(JSON.stringify(started.payload)).toContain("INITIAL-MARKER review the diff");
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === snap.session.id);
    const listed = await c.client.request("session.list", {});
    expect(listed.sessions.find((s) => s.id === snap.session.id)?.agent).toBe("reviewer");
  });

  it("puts the initialPrompt before the client's first prompt when one follows", async () => {
    const c = await connect({
      lanes: { both: { match: { lastUser: "PERSON-TEXT" }, replies: [text("both done")] } },
    });
    const snap = await c.client.request("session.create", {
      cwd: host?.project ?? "",
      agent: "reviewer",
      promptFollows: true,
    });
    const { turnId } = await c.client.request("session.prompt", {
      sessionId: snap.session.id,
      prompt: ask("PERSON-TEXT"),
    });
    expect(turnId).toBeTruthy();
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === snap.session.id);
    const requests = host?.mock.chatRequests ?? [];
    expect(requests).toHaveLength(1);
    const user = textsOf(requests[0]?.body, "user").at(-1) ?? "";
    expect(user).toContain("INITIAL-MARKER review the diff\n\nPERSON-TEXT");
  });

  it("refuses an agent that does not exist", async () => {
    const c = await connect([]);
    const error = await c.client
      .request("session.create", { cwd: host?.project ?? "", agent: "nobody" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).code).toBe(ErrorCodes.InvalidParams);
    expect((error as Error).message).toContain("There is no agent named nobody");
  });
});

// -----------------------------------------------------------------------------------------------

describe("the person's message to an agent from its transcript", () => {
  it("resumes an agent the person stopped, which the model's SendMessage cannot", async () => {
    h = await start({
      script: {
        lanes: {
          slow: { match: { lastUser: "TASK-SLOW" }, replies: [stalled(text("working"))] },
          resumed: { match: { lastUser: "PERSON-MESSAGE" }, replies: [text("resumed and done")] },
          startIt: {
            match: { lastUser: "Start" },
            replies: [
              toolCall("Agent", {
                description: "Slow",
                prompt: "TASK-SLOW",
                name: "slow",
                run_in_background: true,
              }),
              text("Started."),
            ],
          },
          send: {
            match: { lastUser: "Send by name" },
            replies: [toolCall("SendMessage", { to: "slow", message: "MODEL-MORE" }), text("ok")],
          },
          woken: { match: { lastUser: "Background agent" }, replies: [text("noted")] },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Start"));
    const mock = h.mock;
    await expect.poll(() => mock.chatRequests.some((r) => r.lane === "slow")).toBe(true);
    const agents = session.agents;
    if (agents === null) throw new Error("no agents");

    // While it works, the person's message waits for it to finish.
    await expect(agents.sendFromPerson("agent-1", "PERSON-MESSAGE")).rejects.toMatchObject({
      code: "InvalidState",
    });
    await expect(agents.sendFromPerson("agent-9", "PERSON-MESSAGE")).rejects.toMatchObject({
      code: "InvalidParams",
    });

    expect(await agents.stop("agent-1")).toBe(true);
    await session.run(ask("Send by name"));
    expect(results(h, session.id, "SendMessage")[0]).toContain(
      "agent-1 was stopped by the user, so it takes no more messages.",
    );
    expect(mock.chatRequests.some((r) => lastHas("MODEL-MORE")(r))).toBe(false);

    // The person may: the agent goes on with their message, in the background.
    const info = await agents.sendFromPerson("agent-1", "PERSON-MESSAGE");
    expect(info).toMatchObject({ stoppedByPerson: false, background: true });
    expect(["queued", "running"]).toContain(info.status);
    await expect
      .poll(() => latest(h as Harness, session.id).get("agent-1")?.status)
      .toBe("completed");
    expect(mock.chatRequests.some((r) => r.lane === "resumed")).toBe(true);
    expect(latest(h, session.id).get("agent-1")?.result).toContain("resumed and done");
    // The parent hears that the person sent it the message.
    await expect
      .poll(() =>
        mock.chatRequests.some((r) =>
          JSON.stringify(r.body).includes("which the user sent a message to"),
        ),
      )
      .toBe(true);
  });

  it("travels as subagent.send, which refuses an agent that is not there", async () => {
    host = await hostSetup({
      engine: { subagents: true },
      script: {
        lanes: {
          child: { match: { lastUser: "TASK" }, replies: [text("first")] },
          again: { match: { lastUser: "AGAIN" }, replies: [text("second")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [toolCall("Agent", { description: "Child", prompt: "TASK" }), text("ok")],
          },
          woken: { match: { lastUser: "Background agent" }, replies: [text("noted")] },
        },
      },
    });
    const c = await host.connect();
    const { session } = await c.client.request("session.create", { cwd: host.project });
    await c.client.request("session.prompt", { sessionId: session.id, prompt: ask("Go") });
    await c.waitFor((e) => e.event === "turn.finished" && e.payload.sessionId === session.id);
    const sent = await c.client.request("subagent.send", {
      sessionId: session.id,
      agentId: "agent-1",
      message: "AGAIN",
    });
    expect(sent.agent.agentId).toBe("agent-1");
    expect(["queued", "running"]).toContain(sent.agent.status);
    await c.waitFor(
      (e) =>
        e.event === "subagent.updated" &&
        (e.payload as unknown as { agent: SubagentInfo }).agent.status === "completed" &&
        (e.payload as unknown as { agent: SubagentInfo }).agent.result?.includes("second") === true,
    );
    const error = await c.client
      .request("subagent.send", { sessionId: session.id, agentId: "agent-9", message: "x" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).code).toBe(ErrorCodes.InvalidParams);
  });
});
