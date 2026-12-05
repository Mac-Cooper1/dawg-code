/**
 * Subagents, round 4 (Phase 4 spec, "Subagents"): the `Agent` tool's `name`, `model` and
 * `effort`; `SendMessage` by name; custom agents starting in the background; "stopped by you"
 * kept across a resume; an agent definition's own hooks, effort, compaction window and
 * `omitClaudeMd`; and the session's own agents (`--agents`, `session.create`'s `agents`).
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stalled, text, toolCall } from "@dawg/mock-model";
import { ErrorCodes, RpcError, type SubagentInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { setup as hostSetup } from "../host/__fixtures__/setup.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import {
  type Harness,
  type HarnessOptions,
  startHarness,
  textOf,
} from "../runtime/__fixtures__/harness.ts";
import { RuntimeError } from "../runtime/errors.ts";
import { NO_CODE_TRUST } from "../trust/index.ts";
import { createTrustStore } from "../trust/store.ts";
import { projectSubagents } from "./list.ts";
import { mapEffort } from "./manager.ts";
import { childPaths } from "./store.ts";

let h: Harness | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

/** A harness with subagents on, the real prompt assembler (agents' prompts differ) and room. */
function start(options: HarnessOptions): Promise<Harness> {
  return startHarness({
    ...options,
    mock: { contextWindow: 200_000, ...options.mock },
    engine: { subagents: true, assembler: createPromptAssembler(), ...options.engine },
  });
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

/** An agent file in the person's own `~/.dawg/agents`, which needs no approval. */
async function ownAgent(harness: Harness, name: string, extra = "", body = "Do the task.") {
  const dir = path.join(harness.home, ".dawg", "agents");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${name}.md`),
    `---\nname: ${name}\ndescription: The ${name} agent\n${extra}---\n${body}\n`,
  );
}

/** Matches a request whose last message holds `needle` (a tool result, or the person's text). */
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

describe("mapping an effort level onto the model's", () => {
  it("keeps a level the model has, else the nearest below, else the lowest above", () => {
    expect(mapEffort("high", ["low", "medium", "high"])).toBe("high");
    expect(mapEffort("max", ["low", "medium", "high"])).toBe("high");
    expect(mapEffort("xhigh", ["low", "max"])).toBe("low");
    expect(mapEffort("low", ["medium", "high"])).toBe("medium");
    // Nothing to map to: no levels, levels the docs do not name, or a level they do not.
    expect(mapEffort("high", [])).toBeNull();
    expect(mapEffort("high", ["none", "minimal"])).toBeNull();
    expect(mapEffort("extreme", ["high"])).toBeNull();
  });
});

describe("names", () => {
  it("reach an agent by name; a name a newer agent took is refused rather than misrouted", async () => {
    h = await start({
      script: {
        lanes: {
          taskA: { match: { lastUser: "TASK-A" }, replies: [text("A done")] },
          taskB: { match: { lastUser: "TASK-B" }, replies: [text("B done")] },
          taskC: { match: { lastUser: "TASK-C" }, replies: [text("C done")] },
          one: {
            match: { lastUser: "Turn one" },
            replies: [
              toolCall("Agent", { description: "Review", prompt: "TASK-A", name: "reviewer" }),
              text("one over"),
            ],
          },
          two: {
            match: { lastUser: "Turn two" },
            replies: [toolCall("SendMessage", { to: "reviewer", message: "TASK-B" }), text("two")],
          },
          three: {
            match: { lastUser: "Turn three" },
            replies: [
              toolCall("Agent", { description: "Again", prompt: "TASK-C", name: "reviewer" }),
              text("three over"),
            ],
          },
          four: {
            match: { lastUser: "Turn four" },
            replies: [toolCall("SendMessage", { to: "reviewer", message: "TASK-D" }), text("four")],
          },
          five: {
            match: { lastUser: "Turn five" },
            replies: [
              toolCall("Agent", { description: "Bad", prompt: "TASK-E", name: "agent-7" }),
              text("five"),
            ],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Turn one"));
    expect(results(h, session.id, "Agent")[0]).toContain(
      'use SendMessage with to: "reviewer" (or "agent-1")',
    );
    expect(latest(h, session.id).get("agent-1")?.name).toBe("reviewer");

    await session.run(ask("Turn two"));
    expect(results(h, session.id, "SendMessage")[0]).toContain("B done");

    // The first has finished, so a newer agent may take its name.
    await session.run(ask("Turn three"));
    expect(results(h, session.id, "Agent")[1]).toContain("C done");
    expect(latest(h, session.id).get("agent-2")?.name).toBe("reviewer");

    // The name reached agent-1 before; it now reaches agent-2, so the send is refused.
    await session.run(ask("Turn four"));
    const refused = results(h, session.id, "SendMessage")[1] ?? "";
    expect(refused).toContain('The name "reviewer" now reaches agent-2');
    expect(refused).toContain("not agent-1");
    expect(h.mock.chatRequests.some((r) => lastHas("TASK-D")(r))).toBe(false);

    // A name that looks like an id is refused.
    await session.run(ask("Turn five"));
    expect(results(h, session.id, "Agent")[2]).toContain("looks like an agent id");
  });

  it("are unique among working agents, and a stopped agent refuses by name, after a resume too", async () => {
    h = await start({
      script: {
        lanes: {
          slow: { match: { lastUser: "TASK-SLOW" }, replies: [stalled(text("working"))] },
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
          clash: {
            match: { lastUser: "Clash" },
            replies: [
              toolCall("Agent", { description: "Other", prompt: "TASK-OTHER", name: "slow" }),
              text("Refused."),
            ],
          },
          send: {
            match: { lastUser: "Send by name" },
            replies: [1, 2].flatMap(() => [
              toolCall("SendMessage", { to: "slow", message: "More." }),
              text("ok"),
            ]),
          },
          woken: { match: { lastUser: "Background agent" }, replies: [text("ok")] },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Start"));
    expect(results(h, session.id, "Agent")[0]).toContain('agent-1 (general-purpose, named "slow")');
    const mock = h.mock;
    await expect.poll(() => mock.chatRequests.some((r) => r.lane === "slow")).toBe(true);

    await session.run(ask("Clash"));
    expect(results(h, session.id, "Agent")[1]).toContain(
      'The name "slow" belongs to agent-1, which is still working',
    );
    expect(mock.chatRequests.some((r) => lastHas("TASK-OTHER")(r))).toBe(false);

    expect(await session.agents?.stop("agent-1")).toBe(true);
    expect(latest(h, session.id).get("agent-1")).toMatchObject({
      status: "stopped",
      stoppedByPerson: true,
    });
    await session.run(ask("Send by name"));
    expect(results(h, session.id, "SendMessage")[0]).toContain(
      "agent-1 was stopped by the user, so it takes no more messages.",
    );

    // Closed and opened again (as after a restart): the refusal holds.
    await session.close();
    const again = await h.newEngine().resumeSession(session.id);
    expect(again.agents?.list().find((a) => a.agentId === "agent-1")).toMatchObject({
      name: "slow",
      stoppedByPerson: true,
    });
    await again.run(ask("Send by name"));
    expect(results(h, session.id, "SendMessage")[1]).toContain(
      "agent-1 was stopped by the user, so it takes no more messages.",
    );
    expect(mock.chatRequests.some((r) => lastHas("More.")(r))).toBe(false);
  });
});

describe("the Agent tool's model and effort", () => {
  it("maps both, notes what it did, and runs the agent at the mapped level", async () => {
    h = await start({
      script: {
        lanes: {
          first: { match: { lastUser: "TASK-ONE" }, replies: [text("one done")] },
          second: { match: { lastUser: "TASK-TWO" }, replies: [text("two done")] },
          third: { match: { lastUser: "TASK-THREE" }, replies: [text("three done")] },
          parent: {
            match: { lastUser: "Think" },
            replies: [
              toolCall("Agent", {
                description: "One",
                prompt: "TASK-ONE",
                subagent_type: "thinker",
                model: "opus",
                effort: "max",
              }),
              toolCall("Agent", {
                description: "Two",
                prompt: "TASK-TWO",
                subagent_type: "thinker",
              }),
              toolCall("Agent", {
                description: "Three",
                prompt: "TASK-THREE",
                subagent_type: "thinker",
                model: "gpt-x",
                effort: "extreme",
              }),
              text("done"),
            ],
          },
        },
      },
    });
    h.mock.endpoint.template = { reasoningEffortLevels: ["low", "medium", "high"] };
    await ownAgent(h, "thinker", "model: sonnet\neffort: low\nbackground: false\n");
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Think"));
    const [one, two, three] = results(h, session.id, "Agent");
    expect(one).toContain("one done");
    expect(one).toContain("model “opus” is mapped to the session's model");
    expect(one).toContain("It takes the place of the definition's “sonnet”");
    expect(one).toContain("effort “max” (the call's) is mapped to “high”");
    // The definition's level, which the model has: nothing to say.
    expect(two).toContain("two done");
    expect(two).not.toContain("Notes:");
    expect(three).toContain("model “gpt-x” is not one of the aliases");
    expect(three).toContain("effort “extreme” is not low, medium, high, xhigh or max");
    const effortOf = (lane: string) =>
      (
        (h?.mock.chatRequests.find((r) => r.lane === lane)?.body ?? {}) as {
          reasoning_effort?: string;
        }
      ).reasoning_effort;
    expect(effortOf("first")).toBe("high");
    expect(effortOf("second")).toBe("low");
    expect(effortOf("third")).toBe("low");
  });

  it("accepts an effort the model has no levels for, and says so", async () => {
    h = await start({
      script: {
        lanes: {
          child: { match: { lastUser: "TASK" }, replies: [text("done")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [
              toolCall("Agent", { description: "Go", prompt: "TASK", effort: "high" }),
              text("ok"),
            ],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Go"));
    const [result] = results(h, session.id, "Agent");
    expect(result).toContain("done");
    expect(result).toContain("the session's model has no effort levels to map it to");
  });
});

describe("custom agents in the background", () => {
  it("start in the background unless the call or `background: false` asks to wait", async () => {
    h = await start({
      script: {
        lanes: {
          bg: { match: { lastUser: "TASK-BG" }, replies: [stalled(text("x"))] },
          fg: { match: { lastUser: "TASK-FG" }, replies: [text("fg done")] },
          waited: { match: { lastUser: "TASK-WAIT" }, replies: [text("waited done")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [
              toolCall("Agent", { description: "Bg", prompt: "TASK-BG", subagent_type: "bg" }),
              toolCall("Agent", { description: "Fg", prompt: "TASK-FG", subagent_type: "fg" }),
              toolCall("Agent", {
                description: "Wait",
                prompt: "TASK-WAIT",
                subagent_type: "bg",
                run_in_background: false,
              }),
              text("done"),
            ],
          },
        },
      },
    });
    await ownAgent(h, "bg");
    await ownAgent(h, "fg", "background: false\n");
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Go"));
    const [bg, fg, waited] = results(h, session.id, "Agent");
    expect(bg).toContain("Started agent-1 (bg) in the background");
    expect(fg).toContain("fg done");
    expect(waited).toContain("waited done");
    const infos = latest(h, session.id);
    expect(infos.get("agent-1")?.background).toBe(true);
    expect(infos.get("agent-2")?.background).toBe(false);
    expect(infos.get("agent-3")?.background).toBe(false);
    // The tool's description says which types start that way.
    const parent = h.mock.chatRequests.find((r) => r.lane === "parent")?.rawBody ?? "";
    expect(parent).toContain("bg (background): The bg agent");
    expect(parent).toContain("fg: The fg agent");
    expect(parent).toContain("Explore: Read-only");
  });
});

describe("an agent definition's own hooks", () => {
  const HOOKS = (log: string) =>
    [
      "hooks:",
      "  PreToolUse:",
      "    - matcher: Read",
      "      hooks:",
      "        - type: command",
      `          command: "cat >> ${log}; echo >> ${log}"`,
      "  Stop:",
      "    - hooks:",
      "        - type: command",
      `          command: "echo stopped >> stops-${log}"`,
      "background: false",
      "",
    ].join("\n");

  /** The parent reads, starts the agent (which reads), and reads again; `times` over. */
  const script = (type: string, times = 1) => ({
    lanes: {
      child: {
        match: { lastUser: "TASK-HOOKED" },
        replies: Array.from({ length: times }).flatMap(() => [
          toolCall("Read", { file_path: "b.txt" }),
          text("hooked done"),
        ]),
      },
      parent: {
        match: { lastUser: "Go" },
        replies: Array.from({ length: times }).flatMap(() => [
          toolCall("Read", { file_path: "a.txt" }),
          toolCall("Agent", { description: "Hooked", prompt: "TASK-HOOKED", subagent_type: type }),
          toolCall("Read", { file_path: "c.txt" }),
          text("done"),
        ]),
      },
    },
  });

  it("run only while the agent runs, its Stop hooks as SubagentStop", async () => {
    h = await start({
      files: { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" },
      script: script("hooked"),
    });
    await ownAgent(h, "hooked", HOOKS("hooks.log"));
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Go"));
    expect(textOf(session.view.at(-1))).toBe("done");
    const log = await readFile(path.join(h.project, "hooks.log"), "utf8");
    expect(log).toContain("b.txt");
    expect(log).toContain('"agent_type":"hooked"');
    // The parent's own reads, before and after the agent, did not fire them.
    expect(log).not.toContain("a.txt");
    expect(log).not.toContain("c.txt");
    expect(await readFile(path.join(h.project, "stops-hooks.log"), "utf8")).toBe("stopped\n");
  });

  it("wait for the person's approval in a project's file", async () => {
    h = await start({
      files: {
        "a.txt": "a\n",
        "b.txt": "b\n",
        "c.txt": "c\n",
        ".claude/agents/hooked.md": `---\nname: hooked\ndescription: Hooked\n${HOOKS("proj.log")}---\nDo it.\n`,
      },
      script: script("hooked", 2),
    });
    // Without approval (the default trust lets only the person's own ~/.dawg code run).
    const first = await h.engine.createSession({ cwd: h.project });
    await first.run(ask("Go"));
    expect(textOf(first.view.at(-1))).toBe("done");
    expect(await exists(path.join(h.project, "proj.log"))).toBe(false);
    expect(await exists(path.join(h.project, "stops-proj.log"))).toBe(false);
    await first.close();

    // Approved: the next session's agent runs them.
    const trust = createTrustStore({ storeRoot: h.storeRoot, homeDir: h.home });
    const approval = await trust.approval(h.project);
    expect(approval?.items.map((i) => [i.kind, i.name])).toEqual([["agent", "hooked"]]);
    await trust.decide(h.project, approval?.hash ?? "", true);
    const second = await h.newEngine({ trust }).createSession({ cwd: h.project });
    await second.run(ask("Go"));
    expect(await readFile(path.join(h.project, "proj.log"), "utf8")).toContain("b.txt");
    expect(await readFile(path.join(h.project, "stops-proj.log"), "utf8")).toBe("stopped\n");
  });
});

describe("omitClaudeMd and autoCompactWindow", () => {
  it("leaves the CLAUDE.md files out, and compacts against the smaller window", async () => {
    h = await start({
      files: { "CLAUDE.md": "PROJECT-RULE-MARKER: use tabs.\n" },
      script: {
        lanes: {
          bare: { match: { lastUser: "TASK-BARE" }, replies: [text("bare done")] },
          full: { match: { lastUser: "TASK-FULL" }, replies: [text("full done")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [
              toolCall("Agent", {
                description: "Bare",
                prompt: "TASK-BARE",
                subagent_type: "bare",
              }),
              toolCall("Agent", {
                description: "Full",
                prompt: "TASK-FULL",
                subagent_type: "full",
              }),
              text("done"),
            ],
          },
        },
      },
    });
    await ownAgent(h, "bare", "omitClaudeMd: true\nautoCompactWindow: 100000\nbackground: false\n");
    await ownAgent(h, "full", "background: false\n");
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run(ask("Go"));
    const body = (lane: string) => h?.mock.chatRequests.find((r) => r.lane === lane)?.rawBody ?? "";
    expect(body("bare")).not.toContain("PROJECT-RULE-MARKER");
    expect(body("full")).toContain("PROJECT-RULE-MARKER");
    // The agent's usage counts its compaction against 100000 tokens, not the model's 200000.
    const dir = (await h.engine.store.paths(session.cwd, session.id)).dir;
    const compactAt = async (agentId: string) => {
      const info = latest(h as Harness, session.id).get(agentId);
      const events = await readFile(
        path.join(childPaths(dir, info?.sessionId ?? "").dir, "events.jsonl"),
        "utf8",
      );
      const usages = events
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as { event: string; payload: { usage?: { compactAt: number } } },
        )
        .filter((e) => e.event === "usage.updated");
      return usages.at(-1)?.payload.usage?.compactAt;
    };
    expect(await compactAt("agent-1")).toBe(65_000);
    expect(await compactAt("agent-2")).toBe(130_000);
  });
});

describe("the session's own agents (--agents)", () => {
  const AGENTS = {
    helper: {
      description: "Helps with the task",
      prompt: "SESSION-HELPER-PROMPT",
      tools: ["Read"],
      background: false,
    },
  };

  it("come before a file of the same name, need no approval, and last for one opening", async () => {
    h = await start({
      files: {
        ".claude/agents/helper.md":
          "---\nname: helper\ndescription: From a file\n---\nFILE-HELPER-PROMPT\n",
      },
      script: {
        lanes: {
          helper: { match: { system: "SESSION-HELPER-PROMPT" }, replies: [text("helped")] },
          parent: {
            match: { lastUser: "Help" },
            replies: [
              toolCall("Agent", { description: "Help", prompt: "Help.", subagent_type: "helper" }),
              text("ok"),
            ],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project, agents: AGENTS });
    expect(session.agents?.registry.find("helper")?.source?.scope).toBe("flags");
    await session.run(ask("Help"));
    expect(results(h, session.id, "Agent")[0]).toContain("helped");
    const request = h.mock.chatRequests.find((r) => r.lane === "helper")?.body as {
      tools: { function: { name: string } }[];
    };
    expect(request.tools.map((t) => t.function.name)).toEqual(["Read"]);

    // Given again while it is open: refused, as for its MCP servers.
    const engine = h.engine;
    await expect(engine.resumeSession(session.id, { agents: AGENTS })).rejects.toMatchObject({
      code: "InvalidState",
    });
    await session.close();
    // Opened again without them, the file's helper is back; with them, the session's.
    const plain = await engine.resumeSession(session.id);
    expect(plain.agents?.registry.find("helper")?.source?.scope).toBe("project");
    await plain.close();
    const withAgents = await engine.resumeSession(session.id, { agents: AGENTS });
    expect(withAgents.agents?.registry.find("helper")?.source?.scope).toBe("flags");
  });

  it("are refused whole when any cannot be read", async () => {
    h = await start({});
    const engine = h.engine;
    const error = await engine
      .createSession({
        cwd: h.project,
        agents: { ok: { description: "Fine" }, "-bad": { description: "Bad" }, empty: {} },
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuntimeError);
    expect((error as RuntimeError).code).toBe("InvalidParams");
    expect((error as Error).message).toContain("starts with “-”");
    expect((error as Error).message).toContain("“empty” needs a description");
    expect(await engine.listSessions({})).toMatchObject({ sessions: [] });
  });

  it("travel on session.create", async () => {
    const s = await hostSetup({ engine: { subagents: true } });
    try {
      const c = await s.connect();
      const snap = await c.client.request("session.create", { cwd: s.project, agents: AGENTS });
      const runtime = s.engine.openSessions().find((r) => r.id === snap.session.id);
      expect(runtime?.agents?.registry.find("helper")?.prompt).toContain("SESSION-HELPER-PROMPT");
      const error = await c.client
        .request("session.create", { cwd: s.project, agents: { x: { prompt: "no description" } } })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RpcError);
      expect((error as RpcError).code).toBe(ErrorCodes.InvalidParams);
    } finally {
      await s.close();
    }
  });
});

describe("Settings → Subagents' listing", () => {
  it("shows each round-4 field, and the hooks' consent state", async () => {
    h = await start({
      files: {
        ".claude/agents/reviewer.md": [
          "---",
          "name: reviewer",
          "description: Reviews",
          "hooks:",
          "  Stop:",
          "    - hooks: [{ type: command, command: ./notify.sh }]",
          "  UserPromptSubmit:",
          "    - hooks: [{ type: command, command: ./never.sh }]",
          "effort: high",
          "color: purple",
          "omitClaudeMd: true",
          "autoCompactWindow: 150000",
          "initialPrompt: Begin",
          "background: false",
          "---",
          "",
        ].join("\n"),
      },
    });
    await ownAgent(h, "mine", "color: green\n");
    const input = { homeDir: h.home, storeRoot: h.storeRoot, projectDir: h.project };
    const listing = await projectSubagents({ ...input, trust: NO_CODE_TRUST });
    const reviewer = listing.agents.find((a) => a.name === "reviewer");
    expect(reviewer).toMatchObject({
      status: "needs-approval",
      consent: "needs-approval",
      effort: "high",
      color: "purple",
      omitClaudeMd: true,
      autoCompactWindow: 150_000,
      initialPrompt: "Begin",
      background: false,
      hooks: [
        { event: "SubagentStop", matcher: null, name: "SubagentStop: ./notify.sh", runs: true },
        { event: "UserPromptSubmit", name: "UserPromptSubmit: ./never.sh", runs: false },
      ],
    });
    // Round 5 (review): its initialPrompt waits for the approval too.
    expect(reviewer?.notes[0]).toContain(
      "its hooks and its initialPrompt wait for you to approve the project's code",
    );
    const mine = listing.agents.find((a) => a.name === "mine");
    expect(mine).toMatchObject({ consent: "not-needed", color: "green", background: true });
    expect(listing.agents.find((a) => a.name === "Explore")).toMatchObject({
      hooks: [],
      consent: "not-needed",
      color: null,
      background: false,
    });

    const trust = createTrustStore({ storeRoot: h.storeRoot, homeDir: h.home });
    const approval = await trust.approval(h.project);
    await trust.decide(h.project, approval?.hash ?? "", true);
    const after = await projectSubagents({ ...input, trust });
    expect(after.agents.find((a) => a.name === "reviewer")).toMatchObject({
      consent: "approved",
      status: "partly-supported",
    });
  });
});
