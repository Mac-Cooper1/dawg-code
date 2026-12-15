/**
 * Phase 6, milestone 10: the rules around background sessions: what makes one, what it passes
 * on, what holds it back besides a request, and the settings, against the scripted model server.
 * How its replies are stopped and sent again is in ./background-sessions.test.ts.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { type ScriptReply, stalled, text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type ModelClient, ModelError } from "../contracts/model.ts";
import type { AnyTool } from "../contracts/tools.ts";
import { type Setup, setup } from "../host/__fixtures__/setup.ts";
import { FakeClock } from "../model/__fixtures__/clock.ts";
import { type BackgroundBehaviour, DRAFT_HOLD_MS, QUIET_MS } from "../model/gate.ts";
import { createModelClient, sideClient } from "../model/index.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import { createWebFetchTool } from "../tools/web-fetch/index.ts";
import { type Harness, type HarnessOptions, startHarness } from "./__fixtures__/harness.ts";
import { Holds } from "./__fixtures__/holds.ts";
import type { Engine } from "./engine.ts";
import { rewindSession } from "./rewind.ts";
import type { SessionRuntime } from "./session.ts";
import type { EngineOptions, ModelConnection } from "./types.ts";

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const MINE = { match: { lastUser: "Mine" } };
const DAWGS = { match: { lastUser: "Work" } };
const place = (session: SessionRuntime) => session.summary().queuePosition;

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function echoTool(ran: string[] = []): AnyTool {
  return {
    name: "Echo",
    description: "Says it back.",
    inputSchema: { type: "object", properties: { say: { type: "string" } }, required: ["say"] },
    readOnly: true,
    permission: () => ({ kind: "none" }),
    execute: async (input: { say: string }) => {
      ran.push(input.say);
      return { content: [{ type: "text", text: input.say }] };
    },
  };
}

interface World {
  h: Harness;
  engine: Engine;
  holds: Holds;
  clock: FakeClock;
  setting: { behaviour: BackgroundBehaviour };
}

/** An engine on the mock whose requests the test can hold in flight. */
async function start(
  options: Omit<HarnessOptions, "pools"> & {
    pooled?: boolean;
    engine?: Partial<EngineOptions>;
    /** Side requests go to a helper model that cannot be reached, and on to the main one. */
    helperDown?: boolean;
  },
): Promise<World> {
  const { pooled, helperDown, engine: overrides, ...rest } = options;
  const h = await startHarness(rest);
  closing.push(async () => {
    const { problems } = h;
    await h.close();
    expect(problems).toEqual([]);
    expect(h.mock.unanswered).toEqual([]);
  });
  const holds = new Holds();
  const clock = new FakeClock();
  const setting: World["setting"] = { behaviour: "stop" };
  const client = holds.wrap(createModelClient(h.mock.endpoint));
  const connection: ModelConnection =
    pooled === false
      ? { client }
      : { client, pool: { slots: [0] }, utility: { client, pool: { slots: [1] } } };
  if (helperDown === true) {
    const nobody = { ...h.mock.endpoint, baseUrl: "http://helper.invalid:1/v1" };
    const down: ModelClient = {
      endpoint: nobody,
      // biome-ignore lint/correctness/useYield: it fails before it says anything
      async *stream() {
        throw new ModelError("connection", "the helper is down");
      },
      countTokens: async () => null,
    };
    connection.utility = {
      client: sideClient({
        routes: async () => ({ helper: { client: down }, main: { client } }),
        endpoint: () => nobody,
      }),
    };
  }
  const engine = h.newEngine({
    tools: [echoTool()],
    models: { connect: async () => connection },
    backgroundWork: { clock, behaviour: () => setting.behaviour },
    ...overrides,
  });
  return { h, engine, holds, clock, setting };
}

describe("a session's priority", () => {
  it("is the person's unless the engine is told otherwise, and stays as it was opened", async () => {
    const { engine, h } = await start({ script: [text("one")] });
    const mine = await engine.createSession({ cwd: h.project });
    const dawg = await engine.createSession({ cwd: h.project, priority: "background" });
    expect([mine.priority, dawg.priority]).toEqual(["foreground", "background"]);
    // Opened again while it is open, it is as it is, and nobody can make it another.
    expect((await engine.resumeSession(dawg.id)).priority).toBe("background");
    await expect(engine.resumeSession(dawg.id, { priority: "foreground" })).rejects.toMatchObject({
      code: "InvalidState",
    });
    await expect(engine.resumeSession(mine.id, { priority: "background" })).rejects.toMatchObject({
      code: "InvalidState",
    });
    // It is not kept with the session: whoever opens it next says so again.
    await dawg.run(ask("Work."));
    await dawg.close();
    expect((await engine.resumeSession(dawg.id)).priority).toBe("foreground");
    await engine.get(dawg.id)?.close();
    const again = await engine.resumeSession(dawg.id, { priority: "background" });
    expect(again.priority).toBe("background");
  });

  it("passes to what is made from an open background session", async () => {
    const { engine, h } = await start({ script: [text("one")] });
    const dawg = await engine.createSession({ cwd: h.project, priority: "background" });
    const { turnId } = await dawg.prompt(ask("Work."));
    await dawg.waitForIdle();
    const fork = await engine.forkSession(dawg.id);
    const taken = await engine.forkSession(dawg.id, { priority: "foreground" });
    const rewound = await rewindSession(engine, dawg, {
      checkpointId: turnId,
      action: "conversation",
      overwrite: false,
      instructions: null,
    });
    const cleared = await engine.clearSession(dawg.id);
    expect([fork, taken, rewound.session, cleared].map((session) => session?.priority)).toEqual([
      "background",
      "foreground",
      "background",
      "background",
    ]);
  });

  it("is its agents', those of its workflows too", async () => {
    const script = `export const meta = { name: 'one-step', description: 'One agent.' }
return await agent('The part of the workflow.')
`;
    const { engine, h } = await start({
      mock: { contextWindow: 200_000 },
      engine: {
        tools: undefined as never,
        subagents: true,
        assembler: createPromptAssembler(),
      },
      script: {
        lanes: {
          part: { match: { lastUser: "The part of the workflow." }, replies: [text("Done.")] },
          forked: { match: { lastUser: "The part of a copy." }, replies: [text("Copied.")] },
          woken: { match: { lastUser: "Workflow wf-" }, replies: [text("All done.")] },
          parent: {
            match: { lastUser: "Work in parts." },
            replies: [
              toolCall("Agent", {
                description: "A copy",
                prompt: "The part of a copy.",
                subagent_type: "fork",
              }),
              toolCall("Workflow", { script }),
              text("Started."),
            ],
          },
        },
      },
    });
    const seen = new Map<string, string | undefined>();
    const dawg = await engine.createSession({ cwd: h.project, priority: "background" });
    dawg.subscribe((event) => {
      if (event.event === "permission.requested") {
        const request = event.payload.request as PermissionRequest;
        setImmediate(() =>
          dawg.respondPermission(request.requestId, { behavior: "allow", scope: "once" }),
        );
      }
      if (event.event !== "subagent.updated") return;
      const { sessionId, agentType } = event.payload.agent as {
        sessionId: string;
        agentType: string;
      };
      const runtime = dawg.agents?.runtimeOf(sessionId);
      if (runtime !== undefined) seen.set(agentType, runtime.priority);
    });
    await dawg.run(ask("Work in parts."));
    await until(
      () => h.ofType(dawg.id, "turn.finished").at(-1)?.payload.finalText === "All done.",
      "the workflow's result",
    );
    expect(Object.fromEntries(seen)).toEqual({
      fork: "background",
      "general-purpose": "background",
    });
  });
});

describe("through the protocol", () => {
  async function connected(script: ScriptReply[] | Parameters<typeof setup>[0]): Promise<{
    s: Setup;
    clock: FakeClock;
  }> {
    const clock = new FakeClock();
    const s = await setup({
      ...(Array.isArray(script) ? { script } : script),
      engine: { tools: [echoTool()], backgroundWork: { clock } },
    });
    closing.push(() => s.close());
    return { s, clock };
  }

  it("no client makes a session background, or a background one its own", async () => {
    const { s } = await connected([]);
    const c = await s.connect();
    const made = await c.client.request("session.create", {
      cwd: s.project,
      priority: "background",
    } as { cwd: string });
    expect(s.engine.get(made.session.id)?.priority).toBe("foreground");
    const dawg = await s.engine.createSession({ cwd: s.project, priority: "background" });
    await c.client.request("session.resume", {
      sessionId: dawg.id,
      priority: "foreground",
    } as { sessionId: string });
    expect(dawg.priority).toBe("background");
  });

  it("a draft holds background replies back: the person's, and for 5 minutes", async () => {
    const { s, clock } = await connected({
      script: { lanes: { dawg: { ...DAWGS, replies: [text("1"), text("2"), text("3")] } } },
    });
    const c = await s.connect();
    const mine = (await c.client.request("session.create", { cwd: s.project })).session.id;
    const dawg = await s.engine.createSession({ cwd: s.project, priority: "background" });
    const draft = (sessionId: string, held: boolean) =>
      c.client.request("schedules.hold", { sessionId, held });

    await draft(mine, true);
    await dawg.prompt(ask("Work."));
    await until(() => place(dawg) === 1, "its place in line");
    expect(s.mock.chatRequests).toHaveLength(0);
    await draft(mine, false);
    expect((await dawg.waitForIdle())?.finalText).toBe("1");

    // Left there, and reported again by a window that comes back to it.
    await draft(mine, true);
    await dawg.prompt(ask("Work."));
    await until(() => place(dawg) === 1, "its place in line");
    clock.advance(DRAFT_HOLD_MS - 1);
    await draft(mine, true);
    expect(s.mock.chatRequests).toHaveLength(1);
    clock.advance(1);
    expect((await dawg.waitForIdle())?.finalText).toBe("2");
    await draft(mine, false);

    // One in the background session's own composer is no reason to wait.
    await c.client.request("session.resume", { sessionId: dawg.id });
    await draft(dawg.id, true);
    expect((await dawg.run(ask("Work."))).finalText).toBe("3");
    expect(place(dawg)).toBeNull();
  });

  it("a draft goes with its session and with its window", async () => {
    const { s, clock } = await connected({
      script: { lanes: { dawg: { ...DAWGS, replies: [text("1"), text("2")] } } },
    });
    const a = await s.connect();
    const b = await s.connect();
    const mine = (await a.client.request("session.create", { cwd: s.project })).session.id;
    await b.client.request("session.resume", { sessionId: mine });
    const dawg = await s.engine.createSession({ cwd: s.project, priority: "background" });
    await a.client.request("schedules.hold", { sessionId: mine, held: true });
    await dawg.prompt(ask("Work."));
    await until(() => place(dawg) === 1, "its place in line");
    await b.client.request("session.command", { sessionId: mine, name: "clear", args: "" });
    expect((await dawg.waitForIdle())?.finalText).toBe("1");

    const other = (await b.client.request("session.create", { cwd: s.project })).session.id;
    await b.client.request("schedules.hold", { sessionId: other, held: true });
    await dawg.prompt(ask("Work."));
    await until(() => place(dawg) === 1, "its place in line");
    b.client.close();
    await b.host.done;
    expect((await dawg.waitForIdle())?.finalText).toBe("2");
    expect(clock.timers).toBe(0);
  });
});

describe("the behaviour", () => {
  it("may change while the engine runs, and holds from the next decision", async () => {
    const { engine, h, holds, clock, setting } = await start({
      script: {
        lanes: {
          mine: { ...MINE, replies: [text("a"), text("b"), text("c")] },
          dawg: { ...DAWGS, replies: [text("1"), text("2"), text("3")] },
        },
      },
    });
    const me = await engine.createSession({ cwd: h.project });
    const dawg = await engine.createSession({ cwd: h.project, priority: "background" });

    // "finish": the person waits for the reply in flight, and the next one waits for them.
    setting.behaviour = "finish";
    const first = holds.hold("Work");
    await dawg.prompt(ask("Work."));
    await first.reached;
    await me.prompt(ask("Mine."));
    await until(() => place(me) === 1, "the person's place in line");
    first.release();
    expect((await dawg.waitForIdle())?.finalText).toBe("1");
    expect((await me.waitForIdle())?.finalText).toBe("a");
    expect(h.ofType(dawg.id, "message.finished").map((e) => e.payload.text)).toEqual(["1"]);
    await dawg.prompt(ask("Work."));
    await until(() => place(dawg) === 1, "its place in line");

    // "share": nothing waits for quiet, and only the line has an order.
    setting.behaviour = "share";
    expect((await me.run(ask("Mine."))).finalText).toBe("b");
    expect((await dawg.waitForIdle())?.finalText).toBe("2");

    // "stop", as it is when nobody chose: the reply in flight goes.
    setting.behaviour = "stop";
    const last = holds.hold("Work");
    clock.advance(QUIET_MS);
    await dawg.prompt(ask("Work."));
    await last.reached;
    const mine = me.run(ask("Mine."));
    await until(() => place(me) === 1, "the person's place in line");
    last.release();
    expect((await mine).finalText).toBe("c");
    expect(h.mock.chatRequests.filter((r) => r.lane === "dawg")).toHaveLength(2);
    clock.advance(QUIET_MS);
    expect((await dawg.waitForIdle())?.finalText).toBe("3");
  });
});

describe("side requests", () => {
  it("of a background session wait for the person's request, and 30 seconds after it", async () => {
    const { engine, h, holds, clock, setting } = await start({
      engine: { generateTitles: true },
      script: {
        lanes: {
          titles: { match: { system: "Write a short title" }, replies: [text("Its title")] },
          mine: { ...MINE, replies: [text("a")] },
          dawg: { ...DAWGS, replies: [text("1")] },
        },
      },
    });
    // "finish", so its turn ends while the person's request is there.
    setting.behaviour = "finish";
    const me = await engine.createSession({ cwd: h.project, title: "Mine" });
    const dawg = await engine.createSession({ cwd: h.project, priority: "background" });
    const turn = holds.hold("Work");
    const mine = holds.hold("Mine");
    await dawg.prompt(ask("Work."));
    await turn.reached;
    await me.prompt(ask("Mine."));
    await until(() => place(me) === 1, "the person's place in line");
    turn.release();
    await dawg.waitForIdle();
    await mine.reached;
    expect(h.mock.chatRequests.map((r) => r.lane)).toEqual(["dawg"]);
    mine.release();
    await me.waitForIdle();
    clock.advance(QUIET_MS - 1);
    expect(h.mock.chatRequests.map((r) => r.lane)).toEqual(["dawg", "mine"]);
    clock.advance(1);
    await until(() => dawg.summary().title === "Its title", "its title");
    expect(h.mock.chatRequests.map((r) => r.lane)).toEqual(["dawg", "mine", "titles"]);
    // The session never showed as waiting for it.
    expect(h.ofType(dawg.id, "session.status").every((e) => e.payload.queuePosition == null)).toBe(
      true,
    );
  });

  it.each([
    { helper: "with no helper model", helperDown: false },
    { helper: "sent on by a helper model that failed", helperDown: true },
  ])("of the person have background replies of the same server stopped, $helper", async (how) => {
    const { engine, h, clock } = await start({
      pooled: false,
      helperDown: how.helperDown,
      script: {
        lanes: {
          asked: { match: { lastUser: "Review" }, replies: [text("Fine.")] },
          dawg: { ...DAWGS, replies: [stalled(text("half"), 3), text("1")] },
        },
      },
    });
    const dawg = await engine.createSession({ cwd: h.project, priority: "background" });
    await dawg.prompt(ask("Work."));
    await until(() => h.mock.chatRequests.length === 1, "its request");
    const { client } = await engine.sideTarget();
    let answer = "";
    for await (const event of client.stream({
      messages: [{ role: "user", kind: "prompt", content: [{ type: "text", text: "Review it." }] }],
      tools: [],
    })) {
      if (event.type === "finished") answer = event.reply.content;
    }
    expect(answer).toBe("Fine.");
    await until(() => place(dawg) === 1, "its place in line");
    clock.advance(QUIET_MS);
    expect((await dawg.waitForIdle())?.finalText).toBe("1");
  });
});

describe("a page a background session reads", () => {
  it("is read again after the person's request, and its answer comes once, whole", async () => {
    const page = `<html><body>${"<p>A line of the page.</p>".repeat(4_000)}</body></html>`;
    const webFetch = createWebFetchTool({
      resolve: async () => [{ address: "93.184.215.14", family: 4 }],
      transport: async () => ({
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: (async function* () {
          yield Buffer.from(page);
        })(),
        destroy: () => {},
      }),
    });
    const { engine, h, clock } = await start({
      mock: { contextWindow: 200_000 },
      engine: { tools: [webFetch] },
      script: {
        lanes: {
          page: {
            match: { system: "You read one web page" },
            replies: [stalled(text("It is about"), 3), text("It is about lines.")],
          },
          mine: { ...MINE, replies: [text("a")] },
          dawg: {
            ...DAWGS,
            replies: [
              toolCall("WebFetch", { url: "https://docs.example.com/long", prompt: "What is it?" }),
              text("1"),
            ],
          },
        },
      },
    });
    const me = await engine.createSession({ cwd: h.project });
    const dawg = await engine.createSession({
      cwd: h.project,
      mode: "bypassPermissions",
      priority: "background",
    });
    const pages = () => h.mock.chatRequests.filter((r) => r.lane === "page");
    await dawg.prompt(ask("Work."));
    await until(() => pages().length === 1, "the page's request");
    expect((await me.run(ask("Mine."))).finalText).toBe("a");
    // A day of the person's work is no limit on it either.
    clock.advance(QUIET_MS - 1);
    expect(pages()).toHaveLength(1);
    clock.advance(1);
    expect((await dawg.waitForIdle())?.finalText).toBe("1");
    expect(pages().map((r) => r.rawBody)).toEqual([pages()[0]?.rawBody, pages()[0]?.rawBody]);
    const results = dawg.view.filter((m) => m.role === "tool").map((m) => JSON.stringify(m));
    expect(results).toHaveLength(1);
    expect(results[0]?.split("It is about")).toHaveLength(2);
    expect(results[0]).toContain("It is about lines.");
    expect(h.ofType(dawg.id, "tool.finished")[0]?.payload.display).toMatchObject({
      answeredBy: "model",
    });
    // Two replies of the conversation and one of the page: the one thrown away is in no total.
    const usage = h.ofType(dawg.id, "usage.updated").at(-1)?.payload.usage;
    expect(usage).toMatchObject({ totals: { requests: 3 } });
  });
});

describe("a hook that asks the model before a background session's call", () => {
  it("has its own five seconds, whatever the person's work takes, and guards the call", async () => {
    const ran: string[] = [];
    const { engine, h, holds, clock, setting } = await start({
      engine: { tools: [echoTool(ran)] },
      script: {
        lanes: {
          hook: {
            match: { lastUser: "May it?" },
            replies: [
              stalled(text('{"ok": true, "rea'), 3),
              text('{"ok": false, "reason": "Not that."}'),
              stalled(text("…"), 3),
            ],
          },
          mine: { ...MINE, replies: [text("a"), text("b")] },
          dawg: {
            ...DAWGS,
            replies: [
              toolCall("Echo", { say: "guarded" }),
              toolCall("Echo", { say: "unanswered" }),
              text("1"),
            ],
          },
        },
      },
    });
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({
        hooks: { PreToolUse: [{ hooks: [{ type: "prompt", prompt: "May it?", timeout: 5 }] }] },
      }),
    );
    const asked = () => h.mock.chatRequests.filter((r) => r.lane === "hook").length;
    // "finish", so the call is made while the person's request is there.
    setting.behaviour = "finish";
    const me = await engine.createSession({ cwd: h.project });
    const dawg = await engine.createSession({ cwd: h.project, priority: "background" });
    const turn = holds.hold("Work");
    const mine = holds.hold("Mine");
    await dawg.prompt(ask("Work."));
    await turn.reached;
    await me.prompt(ask("Mine."));
    await until(() => place(me) === 1, "the person's place in line");
    turn.release();
    await mine.reached;
    await until(() => h.ofType(dawg.id, "message.finished").length === 1, "its call");
    // The hook's question waits an hour.
    await until(() => clock.timers === 1, "the hook's limit");
    clock.advance(3_600_000);
    expect(asked()).toBe(0);
    mine.release();
    await me.waitForIdle();
    clock.advance(QUIET_MS);

    // It is asked, and has half an answer after four seconds, which the person's work throws away.
    await until(() => asked() === 1, "the hook's question");
    clock.advance(4_000);
    setting.behaviour = "stop";
    const again = holds.hold("May it?");
    expect((await me.run(ask("Mine."))).finalText).toBe("b");
    clock.advance(QUIET_MS);
    await again.reached;
    // Four more: eight in all, and only these are the hook's.
    clock.advance(4_000);
    expect(h.ofType(dawg.id, "hook.ran")).toEqual([]);
    again.release();
    await dawg.waitForIdle();
    expect(h.ofType(dawg.id, "tool.finished").map((e) => e.payload.outcome)).toEqual(["denied"]);
    expect(h.ofType(dawg.id, "hook.ran")).toHaveLength(1);
    expect(ran).toEqual([]);

    // Asked and not answered is late after its five seconds, as in any session.
    await dawg.prompt(ask("Work."));
    await until(() => asked() === 3, "the hook's second question");
    clock.advance(5_000);
    expect((await dawg.waitForIdle())?.finalText).toBe("1");
    expect(ran).toEqual(["unanswered"]);
  });
});
