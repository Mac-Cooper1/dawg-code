/**
 * Phase 6, milestone 10: with no background session, priorities change nothing. What foreground
 * sessions send (every request's body, in order) and say (every event, in order, streaming ones
 * included) was recorded with the engine as it was before priorities, in
 * `__fixtures__/foreground-unchanged.*.txt`; these tests play the same turns and compare whole.
 *
 * The recordings are of sessions that queue for one slot, sessions on a server whose slots are
 * not ours, and a session with agents. Nothing in them depends on the machine: the test's folder
 * is `<root>` wherever it is, and the token counts are made on the text with `<root>` in it. A change to what a turn sends or says on purpose records
 * them again with `vitest run -u`; a change to scheduling must not.
 */
import { dropped, text, toolCall } from "@dawg/mock-model";
import { afterEach, expect, it } from "vitest";
import type { TokenEstimator } from "../contracts/prompt.ts";
import type { AnyTool } from "../contracts/tools.ts";
import { createModelClient } from "../model/index.ts";
import { fakeCompactor } from "./__fixtures__/fakes.ts";
import { type Harness, type HarnessOptions, startHarness } from "./__fixtures__/harness.ts";
import { Holds } from "./__fixtures__/holds.ts";
import type { LoggedEvent } from "./event-log.ts";
import type { ModelConnection } from "./types.ts";

let h: Harness | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  expect(h?.mock.unanswered ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** The only tool of the recorded sessions, so their requests hold nothing written elsewhere. */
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

/**
 * The test's own folder, wherever the machine keeps temporary files: the bodies carry it, and
 * sizes counted on them would differ from one machine to another by its length.
 */
const ROOT = /[^"\s\\]*dawg-runtime-[A-Za-z0-9]+/g;
const rooted = (text: string) => text.replace(ROOT, "<root>");

/** The mock's and the fake estimator's counts, on the text as the recordings show it. */
const countTokens = (text: string) => Math.ceil(rooted(text).length / 4);
const estimator: TokenEstimator = {
  estimate: ({ messages, tools }) =>
    Math.ceil((rooted(JSON.stringify(messages)).length + JSON.stringify(tools).length) / 4),
};

/** An engine whose requests the test can hold back, on slots of its own or on none. */
async function start(
  options: HarnessOptions & { pooled: boolean },
): Promise<{ h: Harness; engine: Harness["engine"]; holds: Holds }> {
  const { pooled, ...rest } = options;
  const harness = await startHarness({ ...rest, mock: { countTokens, ...rest.mock } });
  h = harness;
  const holds = new Holds();
  const client = holds.wrap(createModelClient(harness.mock.endpoint));
  const connection: ModelConnection = pooled
    ? { client, pool: { slots: [0] }, utility: { client, pool: { slots: [1] } } }
    : { client };
  const engine = harness.newEngine({ models: { connect: async () => connection }, estimator });
  return { h: harness, engine, holds };
}

function titled(sessionId: string) {
  return (e: LoggedEvent) =>
    e.event === "session.updated" &&
    e.payload.sessionId === sessionId &&
    (e.payload.changed as string[]).includes("title");
}

function queued(sessionId: string) {
  return (e: LoggedEvent) =>
    e.event === "session.status" &&
    e.payload.sessionId === sessionId &&
    e.payload.queuePosition === 1;
}

/** Everything sent and said, one line each, with what differs between two runs taken out. */
function record(harness: Harness, sessions: Record<string, string>): string {
  const plain = (value: unknown, replace: (key: string, v: unknown) => unknown): string => {
    let out = JSON.stringify(value, replace);
    for (const [name, id] of Object.entries(sessions)) out = out.replaceAll(id, name);
    return out.replaceAll(harness.root, "<root>").replaceAll("/private<root>", "<root>");
  };
  const requests = harness.mock.requests.map((r) => {
    const body = r.body as { tools?: { function: { name: string } }[] };
    // The agent tools' descriptions are written elsewhere, and may change there.
    const tools = body.tools?.map((t) => (t.function.name === "Echo" ? t : t.function.name));
    return `${r.method} ${r.path} ${plain({ ...body, ...(tools === undefined ? {} : { tools }) }, (_k, v) => v)}`;
  });
  const events = harness.events.map((e) => {
    const { time: _time, ...payload } = e.payload;
    return `${e.event} ${plain(payload, (key, v) => {
      // Sized from the agent tools' descriptions, like the list above.
      if (key === "breakdown") return undefined;
      return typeof v === "number" && /(?:Ms|At)$/.test(key) && key !== "compactAt" ? 0 : v;
    })}`;
  });
  return `${["# Requests", ...requests, "", "# Events", ...events].join("\n")}\n`;
}

it("sessions that queue for one slot send and say what they did before priorities", async () => {
  const {
    h: harness,
    engine,
    holds,
  } = await start({
    pooled: true,
    engine: {
      tools: [echo],
      generateTitles: true,
      compactor: fakeCompactor({ useModel: true }),
    },
    script: [
      toolCall("Echo", { say: "hello" }, { text: "One moment." }),
      text("The first answer."),
      text("First title"),
      toolCall("Echo", { say: "again" }),
      text("The second session's answer, while the first one's tool ran."),
      text("Second title"),
      text("The first session's next answer."),
      dropped(text("A reply that breaks off."), 4),
      text("The same reply, whole."),
      text("The summary."),
      text("After the summary."),
    ],
  });
  const a = await engine.createSession({ cwd: harness.project });
  const b = await engine.createSession({ cwd: harness.project });
  const sessions = { "<session-a>": a.id, "<session-b>": b.id };

  await a.run(ask("Say hello."));
  await harness.waitFor(titled(a.id));

  // b waits for the slot a's reply is on, then runs while a's tool does; a waits in its turn.
  const first = holds.hold("Say it again.");
  const second = holds.hold("And you?");
  await a.prompt(ask("Say it again."));
  await first.reached;
  await b.prompt(ask("And you?"));
  await harness.waitFor(queued(b.id));
  first.release();
  await second.reached;
  await harness.waitFor(queued(a.id));
  const later = holds.hold("again");
  second.release();
  await later.reached;
  await b.waitForIdle();
  await harness.waitFor(titled(b.id));
  later.release();
  await a.waitForIdle();

  // A reply that breaks off is sent again; a wait that is interrupted sends nothing.
  await b.run(ask("Break off."));
  const summary = holds.hold("Summarise");
  const compaction = a.compact();
  await summary.reached;
  const before = b.lastSeq;
  await b.prompt(ask("Never sent."));
  await harness.waitFor((e) => queued(b.id)(e) && e.payload.seq > before);
  b.interrupt();
  await b.waitForIdle();
  summary.release();
  await compaction;
  await a.run(ask("Go on."));

  await expect(record(harness, sessions)).toMatchFileSnapshot(
    "./__fixtures__/foreground-unchanged.slots.txt",
  );
});

it("sessions on a server whose slots are not ours send and say what they did before", async () => {
  const {
    h: harness,
    engine,
    holds,
  } = await start({
    pooled: false,
    mock: { kind: "ollama" },
    engine: { tools: [echo], generateTitles: true },
    script: [
      toolCall("Echo", { say: "side by side" }),
      text("The second session's answer, while the first one waits for its own."),
      text("Second title"),
      text("The first session's answer."),
      text("First title"),
    ],
  });
  const a = await engine.createSession({ cwd: harness.project });
  const b = await engine.createSession({ cwd: harness.project });
  const sessions = { "<session-a>": a.id, "<session-b>": b.id };
  const held = holds.hold("side by side");
  await a.prompt(ask("Echo something."));
  await held.reached;
  await b.run(ask("And you?"));
  await harness.waitFor(titled(b.id));
  held.release();
  await a.waitForIdle();
  await harness.waitFor(titled(a.id));

  await expect(record(harness, sessions)).toMatchFileSnapshot(
    "./__fixtures__/foreground-unchanged.no-slots.txt",
  );
});

it("a session and its agents send and say what they did before priorities", async () => {
  const { h: harness, engine } = await start({
    pooled: true,
    mock: { contextWindow: 200_000, countTokens: () => 1000 },
    engine: { tools: [echo], subagents: true },
    script: {
      lanes: {
        waited: {
          match: { lastUser: "The task it waits for." },
          replies: [toolCall("Echo", { say: "working" }), text("The task is done.")],
        },
        background: {
          match: { lastUser: "The task in the background." },
          replies: [text("The other task is done.")],
        },
        woken: {
          match: { lastUser: "Background agent agent-2 finished." },
          replies: [text("Both tasks are done.")],
        },
        parent: {
          match: { lastUser: "Two tasks, please." },
          replies: [
            toolCall("Agent", {
              description: "The first task",
              prompt: "The task it waits for.",
              subagent_type: "general-purpose",
            }),
            toolCall("Agent", {
              description: "The second task",
              prompt: "The task in the background.",
              subagent_type: "general-purpose",
              run_in_background: true,
            }),
            text("One of them is done."),
          ],
        },
      },
    },
  });
  const session = await engine.createSession({ cwd: harness.project });
  await session.run(ask("Two tasks, please."));
  await harness.waitFor(
    (e) => e.event === "turn.finished" && e.payload.finalText === "Both tasks are done.",
  );
  await session.waitForIdle();

  await expect(record(harness, { "<session>": session.id })).toMatchFileSnapshot(
    "./__fixtures__/foreground-unchanged.agents.txt",
  );
});
