/**
 * Phase 6, milestone 10: background sessions on the model a person codes with, against the
 * scripted model server. A stopped reply is one the script never finishes (`stalled`), so a turn
 * that ends at all was stopped there and sent its request again. Time is the test's own: nothing
 * here waits 30 seconds, or any fixed time.
 */
import { readFile } from "node:fs/promises";
import {
  type Script,
  type ScriptReply,
  stalled,
  text,
  toolCall,
  toolCalls,
} from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { childPaths } from "../agents/store.ts";
import { createCompactor } from "../context/index.ts";
import type { AnyTool } from "../contracts/tools.ts";
import { FakeClock } from "../model/__fixtures__/clock.ts";
import { type BackgroundBehaviour, QUIET_MS } from "../model/gate.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import { CORE_TOOLS } from "../tools/index.ts";
import {
  type Harness,
  type HarnessOptions,
  historyProblems,
  startHarness,
  textOf,
} from "./__fixtures__/harness.ts";
import type { LoggedEvent } from "./event-log.ts";
import type { SessionRuntime } from "./session.ts";

const open: Harness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) {
    const { problems } = h;
    await h.close();
    expect(problems).toEqual([]);
    expect(h.mock.unanswered).toEqual([]);
  }
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** Two runs of a script report the same cache hits only when they are scripted. */
const uncached = (reply: ScriptReply): ScriptReply => ({
  ...reply,
  usage: { cachedTokens: 0, ...reply.usage },
});

const echo: AnyTool = {
  name: "Echo",
  description: "Says it back.",
  inputSchema: {
    type: "object",
    properties: { say: { type: "string" } },
    required: ["say"],
    additionalProperties: false,
  },
  readOnly: true,
  permission: () => ({ kind: "none" }),
  execute: async (input: { say: string }) => ({ content: [{ type: "text", text: input.say }] }),
};

interface World {
  h: Harness;
  clock: FakeClock;
  setting: { behaviour: BackgroundBehaviour };
}

async function start(options: HarnessOptions): Promise<World> {
  const clock = new FakeClock();
  const setting: World["setting"] = { behaviour: "stop" };
  const h = await startHarness({
    ...options,
    engine: {
      tools: [echo],
      ...options.engine,
      backgroundWork: { clock, behaviour: () => setting.behaviour },
    },
  });
  open.push(h);
  return { h, clock, setting };
}

/** A condition that comes true by itself, however slow the machine. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const requestsOf = (h: Harness, lane: string) => h.mock.chatRequests.filter((r) => r.lane === lane);

/** What a session last said about waiting for the model. */
const place = (session: SessionRuntime) => session.summary().queuePosition;

function streamed(h: Harness, sessionId: string): LoggedEvent[] {
  return h.events.filter((e) => e.payload.sessionId === sessionId);
}

/** A stored transcript with what differs between any two runs taken out. */
async function transcript(h: Harness, file: string, ids: string[]): Promise<unknown[]> {
  let raw = (await readFile(file, "utf8")).replaceAll(h.root, "<root>");
  ids.forEach((id, i) => {
    raw = raw.replaceAll(id, `<session-${i}>`);
  });
  return raw
    .split("\n")
    .filter((line) => line !== "")
    .map((line) =>
      JSON.parse(line, (key, value) => (key === "time" || key === "durationMs" ? 0 : value)),
    );
}

async function transcriptOf(h: Harness, session: SessionRuntime): Promise<unknown[]> {
  const { file } = await h.engine.store.paths(session.cwd, session.id);
  return transcript(h, file, [session.id]);
}

const MINE = { match: { lastUser: "Mine" } };
const EXPLORE = { system: "You are the Explore agent" };

/** The person asks something, and has the answer before this resolves. */
async function myTurn(me: SessionRuntime): Promise<void> {
  const outcome = await me.run(ask("Mine, please."));
  expect(outcome).toMatchObject({ stopReason: "completed", finalText: "Yours." });
}

describe.each([
  { name: "on the one slot of our own", pools: { conversation: [0] } },
  { name: "on a server whose slots are not ours", pools: undefined },
])("a background turn $name", ({ pools }) => {
  const steps = {
    read: uncached(toolCall("Echo", { say: "one" }, { id: "call-1", text: "First I look." })),
    more: uncached(
      toolCalls(
        [
          { id: "call-2", name: "Echo", arguments: { say: "two" } },
          { id: "call-3", name: "Echo", arguments: { say: "three" } },
        ],
        { reasoning: "Two more to go." },
      ),
    ),
    end: uncached(text("All three are said.")),
  };
  const options = (replies: ScriptReply[], mine: number): HarnessOptions => ({
    ...(pools === undefined ? {} : { pools }),
    script: {
      lanes: {
        mine: { ...MINE, replies: Array.from({ length: mine }, () => text("Yours.")) },
        dawg: { match: { lastUser: "Say three things." }, replies },
      },
    },
  });

  it("is stopped again and again, and ends with the transcript of an undisturbed one", async () => {
    const calm = await start(options([steps.read, steps.more, steps.end], 0));
    const undisturbed = await calm.h.engine.createSession({
      cwd: calm.h.project,
      priority: "background",
    });
    expect((await undisturbed.run(ask("Say three things."))).stopReason).toBe("completed");

    const world = await start(
      options(
        [
          // Stopped while it writes text, while it reads its prompt, while it thinks, and while
          // it writes a call's arguments.
          stalled(text("First I lo", { pacing: { chunkSize: 5 } }), 5),
          steps.read,
          stalled(text("never"), 1),
          stalled(uncached({ reasoning: "Two more, so", text: "" }), 4),
          stalled(steps.more, 5),
          steps.more,
          steps.end,
        ],
        4,
      ),
    );
    const { h, clock } = world;
    const me = await h.engine.createSession({ cwd: h.project });
    const dawg = await h.engine.createSession({ cwd: h.project, priority: "background" });
    expect([me.priority, dawg.priority]).toEqual(["foreground", "background"]);
    const said = (event: string, count: number) =>
      until(
        () => streamed(h, dawg.id).filter((e) => e.event === event).length >= count,
        `${count} ${event}`,
      );
    await dawg.prompt(ask("Say three things."));

    const stops: [number, string, number][] = [
      [1, "message.delta", 2],
      [3, "prompt.progress", 5],
      [4, "reasoning.delta", 1],
      [5, "message.started", 4],
    ];
    for (const [request, event, count] of stops) {
      await until(() => requestsOf(h, "dawg").length === request, `request ${request}`);
      await said(event, count);
      await myTurn(me);
      await until(() => place(dawg) === 1, "its place in line");
      expect(dawg.summary()).toMatchObject({ status: "working" });
      // Nothing of it goes out before the 30 seconds are over.
      clock.advance(QUIET_MS - 1);
      expect(requestsOf(h, "dawg")).toHaveLength(request);
      clock.advance(1);
    }
    const outcome = await dawg.waitForIdle();
    expect(outcome).toMatchObject({
      stopReason: "completed",
      finalText: "All three are said.",
      error: null,
    });
    expect(requestsOf(h, "dawg")).toHaveLength(7);
    expect(historyProblems(dawg.view)).toEqual([]);
    expect(await transcriptOf(h, dawg)).toEqual(await transcriptOf(calm.h, undisturbed));
    // The same request each time, and no error said about it.
    const bodies = requestsOf(h, "dawg").map((r) => r.rawBody);
    expect(bodies[1]).toBe(bodies[0]);
    expect(new Set(bodies.slice(2, 6)).size).toBe(1);
    expect(h.ofType(dawg.id, "error")).toEqual([]);
    expect(clock.timers).toBe(0);
  });

  it("replaces what a watcher was shown, and keeps none of it", async () => {
    const world = await start(
      options(
        [
          stalled(text("Half a reply", { pacing: { chunkSize: 5 } }), 6),
          stalled(text("never"), 1),
          uncached(text("A whole reply.")),
        ],
        2,
      ),
    );
    const { h, clock } = world;
    const me = await h.engine.createSession({ cwd: h.project });
    const dawg = await h.engine.createSession({ cwd: h.project, priority: "background" });
    await dawg.prompt(ask("Say three things."));
    await until(() => h.ofType(dawg.id, "message.delta").length === 3, "its text");
    const before = dawg.lastSeq;
    await myTurn(me);
    await until(() => place(dawg) === 1, "its place in line");
    const told = streamed(h, dawg.id).filter((e) => e.payload.seq > before);
    const first = h.ofType(dawg.id, "message.started")[0]?.payload.messageId;
    // The message ends with no text: what a client puts in place of the deltas it has.
    expect(told.map((e) => e.event)).toEqual(["message.finished", "session.status"]);
    expect(told[0]?.payload).toMatchObject({
      messageId: first,
      text: "",
      reasoning: null,
      toolCalls: [],
    });
    // Nor does a client that comes now see any of it.
    expect(JSON.stringify(dawg.eventsAfter(0))).not.toContain("Half");

    clock.advance(QUIET_MS);
    await until(() => h.ofType(dawg.id, "prompt.progress").length === 3, "its progress");
    await myTurn(me);
    await until(() => place(dawg) === 1, "its place in line");
    // Stopped while it read its prompt: nothing goes on showing how far it was.
    expect(h.ofType(dawg.id, "prompt.progress").at(-1)?.payload).toMatchObject({
      total: 0,
      processed: 0,
    });
    const kept = dawg.eventsAfter(0).events.filter((e) => e.event === "prompt.progress");
    expect(kept).toHaveLength(1);

    clock.advance(QUIET_MS);
    expect((await dawg.waitForIdle())?.finalText).toBe("A whole reply.");
    const finished = h.ofType(dawg.id, "message.finished");
    expect(finished.map((e) => e.payload.text)).toEqual(["", "A whole reply."]);
    expect(finished[1]?.payload.messageId).not.toBe(first);
    expect(dawg.view.filter((m) => m.role === "assistant").map(textOf)).toEqual(["A whole reply."]);
  });

  it("uses up no retry, however often it is stopped", async () => {
    const world = await start(
      options(
        [
          ...Array.from({ length: 12 }, () => stalled(text("again"), 3)),
          // Its own one retry of each kind is still there.
          { ...text("broken off"), fault: { type: "drop", afterEvents: 3 } },
          stalled(text("again"), 3),
          text(""),
          uncached(text("Done.")),
        ],
        13,
      ),
    );
    const { h, clock } = world;
    const me = await h.engine.createSession({ cwd: h.project });
    const dawg = await h.engine.createSession({ cwd: h.project, priority: "background" });
    await dawg.prompt(ask("Say three things."));
    for (const request of [...Array(12).keys(), 13]) {
      await until(() => requestsOf(h, "dawg").length === request + 1, `request ${request + 1}`);
      await myTurn(me);
      await until(() => place(dawg) === 1, "its place in line");
      // What is kept for a client that comes later does not grow with it.
      const streaming = dawg
        .eventsAfter(0)
        .events.filter((e) => e.event.endsWith(".delta") || e.event === "prompt.progress");
      expect(streaming.length).toBeLessThanOrEqual(1);
      clock.advance(QUIET_MS);
    }
    expect(await dawg.waitForIdle()).toMatchObject({ stopReason: "completed", finalText: "Done." });
    expect(requestsOf(h, "dawg")).toHaveLength(16);
  });

  it("ends at once when the person stops it: writing, waiting, or in between", async () => {
    const world = await start(
      options(
        [
          stalled(text("Half a reply", { pacing: { chunkSize: 5 } }), 5),
          stalled(text("Half a reply", { pacing: { chunkSize: 5 } }), 5),
          stalled(text("Half a reply", { pacing: { chunkSize: 5 } }), 5),
        ],
        2,
      ),
    );
    const { h, clock } = world;
    const me = await h.engine.createSession({ cwd: h.project });
    const dawg = await h.engine.createSession({ cwd: h.project, priority: "background" });
    const writing = async (count: number) => {
      await dawg.prompt(ask("Say three things."));
      await until(() => requestsOf(h, "dawg").length === count, "its request");
      await until(
        () => h.ofType(dawg.id, "message.delta").length === 2 * count,
        "the start of its reply",
      );
    };
    const replies = () => dawg.view.filter((m) => m.role === "assistant").map(textOf);

    // Writing: what it wrote stays, as it does for any session.
    await writing(1);
    expect(dawg.interrupt()).toBe(true);
    expect((await dawg.waitForIdle())?.stopReason).toBe("interrupted");
    expect(replies()).toEqual(["Half a rep"]);

    // Waiting to be sent again: what it wrote went when it gave way.
    await writing(2);
    await myTurn(me);
    await until(() => place(dawg) === 1, "its place in line");
    expect(dawg.interrupt()).toBe(true);
    expect((await dawg.waitForIdle())?.stopReason).toBe("interrupted");
    expect(place(dawg)).toBeNull();
    expect(replies()).toEqual(["Half a rep"]);
    expect(clock.timers).toBe(0);

    // In between: the person's request stops its reply, and they stop it in the same breath.
    clock.advance(QUIET_MS);
    await writing(3);
    const mine = me.prompt(ask("Mine, please."));
    await until(() => h.ofType(me.id, "turn.started").length === 2, "the person's turn");
    expect(dawg.interrupt()).toBe(true);
    expect((await dawg.waitForIdle())?.stopReason).toBe("interrupted");
    await mine;
    expect((await me.waitForIdle())?.finalText).toBe("Yours.");
    expect(requestsOf(h, "dawg")).toHaveLength(3);
    expect(historyProblems(dawg.view)).toEqual([]);
    expect(h.ofType(dawg.id, "error")).toEqual([]);
  });
});

describe("a background compaction", () => {
  const script = (summaries: ScriptReply[], mine: number): Script => ({
    lanes: {
      mine: { ...MINE, replies: Array.from({ length: mine }, () => text("Yours.")) },
      summary: {
        match: { bodyIncludes: "This conversation is being compacted" },
        replies: summaries,
      },
      dawg: {
        match: { lastUser: "Tell me" },
        replies: [uncached(text("A long story.")), uncached(text("And its end."))],
      },
    },
  });

  it("is stopped more than once, and leaves the transcript of an undisturbed one", async () => {
    const compactor = () => ({ engine: { compactor: createCompactor() } });
    const whole = uncached(text("What was said so far."));
    const calm = await start({
      pools: { conversation: [0] },
      ...compactor(),
      script: script([whole], 0),
    });
    const run = async (world: World, during: (dawg: SessionRuntime) => Promise<void>) => {
      const { h } = world;
      const dawg = await h.engine.createSession({ cwd: h.project, priority: "background" });
      await dawg.run(ask("Tell me a story."));
      const compaction = dawg.compact();
      await during(dawg);
      expect(await compaction).toMatchObject({
        outcome: "completed",
        summary: "What was said so far.",
      });
      await dawg.run(ask("Tell me how it ends."));
      return dawg;
    };
    const undisturbed = await run(calm, async () => {});

    const world = await start({
      pools: { conversation: [0] },
      ...compactor(),
      script: script([stalled(text("What was"), 3), stalled(text("What"), 1), whole], 2),
    });
    const { h, clock } = world;
    const me = await h.engine.createSession({ cwd: h.project });
    const dawg = await run(world, async (session) => {
      for (const request of [1, 2]) {
        await until(() => requestsOf(h, "summary").length === request, `summary ${request}`);
        await myTurn(me);
        await until(() => place(session) === 1, "its place in line");
        clock.advance(QUIET_MS);
      }
    });
    expect(requestsOf(h, "summary")).toHaveLength(3);
    expect(await transcriptOf(h, dawg)).toEqual(await transcriptOf(calm.h, undisturbed));
    // One compaction to whoever watches, however often its request was sent.
    expect(h.ofType(dawg.id, "compaction.started")).toHaveLength(1);
    expect(h.ofType(dawg.id, "compaction.finished").map((e) => e.payload.outcome)).toEqual([
      "completed",
    ]);
  });

  it("ends when the person stops it while it waits", async () => {
    const world = await start({
      pools: { conversation: [0] },
      engine: { compactor: createCompactor() },
      script: script([stalled(text("What was"), 3)], 1),
    });
    const { h } = world;
    const me = await h.engine.createSession({ cwd: h.project });
    const dawg = await h.engine.createSession({ cwd: h.project, priority: "background" });
    await dawg.run(ask("Tell me a story."));
    const compaction = dawg.compact();
    await until(() => requestsOf(h, "summary").length === 1, "the summary's request");
    await myTurn(me);
    await until(() => place(dawg) === 1, "its place in line");
    expect(dawg.interrupt()).toBe(true);
    expect((await compaction).outcome).toBe("interrupted");
  });
});

describe("what a background session starts", () => {
  const agentScript = (replies: ScriptReply[], mine: number): Script => ({
    lanes: {
      mine: { ...MINE, replies: Array.from({ length: mine }, () => text("Yours.")) },
      agent: { match: EXPLORE, replies },
      dawg: {
        match: { lastUser: "Find out." },
        replies: [
          uncached(
            toolCall(
              "Agent",
              { description: "Look", prompt: "Look it up.", subagent_type: "Explore" },
              { id: "call-agent" },
            ),
          ),
          uncached(text("Found out.")),
        ],
      },
    },
  });
  const withAgents = {
    pools: { conversation: [0] },
    mock: { contextWindow: 200_000 },
    files: { "a.txt": "alpha\n" },
    engine: { subagents: true, assembler: createPromptAssembler(), tools: CORE_TOOLS },
  } satisfies HarnessOptions;

  it("is background too: its agent is stopped, and both end with undisturbed transcripts", async () => {
    const look = uncached(toolCall("Read", { file_path: "a.txt" }, { id: "call-read" }));
    const report = uncached(text("It says alpha."));
    const both = async (world: World, session: SessionRuntime) => {
      const { dir } = await world.h.engine.store.paths(session.cwd, session.id);
      const childId = `${session.id}-agent-1`;
      return {
        own: await transcriptOf(world.h, session),
        agent: await transcript(world.h, childPaths(dir, childId).file, [session.id]),
      };
    };
    const calm = await start({ ...withAgents, script: agentScript([look, report], 0) });
    const undisturbed = await calm.h.engine.createSession({
      cwd: calm.h.project,
      priority: "background",
    });
    expect((await undisturbed.run(ask("Find out."))).finalText).toBe("Found out.");

    const world = await start({
      ...withAgents,
      script: agentScript([stalled(look, 3), look, stalled(text("It sa"), 3), report], 2),
    });
    const { h, clock } = world;
    const me = await h.engine.createSession({ cwd: h.project });
    const dawg = await h.engine.createSession({ cwd: h.project, priority: "background" });
    await dawg.prompt(ask("Find out."));
    for (const request of [1, 3]) {
      await until(() => requestsOf(h, "agent").length === request, `agent request ${request}`);
      const agent = dawg.agents?.runtimeOf(`${dawg.id}-agent-1`);
      expect(agent?.priority).toBe("background");
      await myTurn(me);
      await until(() => agent !== undefined && place(agent) === 1, "its place in line");
      clock.advance(QUIET_MS);
    }
    expect((await dawg.waitForIdle())?.finalText).toBe("Found out.");
    expect(await both(world, dawg)).toEqual(await both(calm, undisturbed));
  });

  it("never keeps the person's agent from its seat, on the one slot there is", async () => {
    const world = await start({
      ...withAgents,
      script: {
        lanes: {
          dawgs: {
            match: { ...EXPLORE, lastUser: "Its part." },
            replies: [stalled(text("It"), 3)],
          },
          mine: {
            match: { ...EXPLORE, lastUser: "My part." },
            replies: [text("My part is done.")],
          },
          dawg: {
            match: { lastUser: "Find out." },
            replies: [
              toolCall("Agent", {
                description: "Look",
                prompt: "Its part.",
                subagent_type: "Explore",
              }),
            ],
          },
          me: {
            match: { lastUser: "Mine, please." },
            replies: [
              toolCall("Agent", {
                description: "Look",
                prompt: "My part.",
                subagent_type: "Explore",
              }),
              text("Yours."),
            ],
          },
        },
      },
    });
    const { h } = world;
    // Its agent holds the model's only seat, and goes on holding it while it waits.
    const dawg = await h.engine.createSession({ cwd: h.project, priority: "background" });
    await dawg.prompt(ask("Find out."));
    await until(() => requestsOf(h, "dawgs").length === 1, "its agent's request");
    const me = await h.engine.createSession({ cwd: h.project });
    await myTurn(me);
    expect(me.agents?.list().map((a) => [a.status, a.result])).toEqual([
      ["completed", "My part is done."],
    ]);
    expect(dawg.agents?.list().map((a) => a.status)).toEqual(["running"]);
    dawg.interrupt();
    await dawg.waitForIdle();
  });
});
