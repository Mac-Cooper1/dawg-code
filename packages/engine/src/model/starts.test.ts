import type { Endpoint } from "@dawg/models";
import { describe, expect, it } from "vitest";
import {
  type ModelClient,
  ModelError,
  type ModelReply,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolSchema,
} from "../contracts/model.ts";
import { FakeClock } from "./__fixtures__/clock.ts";
import { BackgroundGate, Drafts, QUIET_MS } from "./gate.ts";
import { SlotScheduler, scheduledClient } from "./slots.ts";
import {
  MIN_START_CHARS,
  type SavedStarts,
  type StartRequest,
  savedStartClient,
  withConversation,
} from "./starts.ts";

const endpoint: Endpoint = {
  kind: "bundled",
  baseUrl: "http://127.0.0.1:1/v1",
  model: "m",
  contextWindow: 32_768,
  capabilities: { tools: true, vision: false, reasoning: true, cacheControl: true },
};

function finished(content: string, promptTokens: number | null = 5_000): ModelStreamEvent {
  const reply: ModelReply = {
    content,
    reasoning: "",
    toolCalls: [],
    finishReason: "stop",
    usage: {
      promptTokens,
      completionTokens: 1,
      cachedTokens: 0,
      promptTokensPerSecond: null,
      completionTokensPerSecond: null,
      promptMs: null,
      completionMs: null,
    },
    model: null,
  };
  return { type: "finished", reply };
}

type Answer = (request: ModelRequest) => AsyncGenerator<ModelStreamEvent>;

const says = (text: string, promptTokens?: number | null): Answer =>
  async function* () {
    yield { type: "text_delta", text };
    yield finished(text, promptTokens);
  };

const fails = (error: Error): Answer =>
  // biome-ignore lint/correctness/useYield: a stream that breaks before its first event
  async function* () {
    throw error;
  };

/** Never answers; ends as a client does when its signal aborts. */
const hangs: Answer = async function* (request) {
  yield { type: "prompt_progress", processed: 100, total: 5_000, cached: 0 };
  await new Promise<void>((resolve) => {
    if (request.signal?.aborted) resolve();
    else request.signal?.addEventListener("abort", () => resolve(), { once: true });
  });
  throw new ModelError("aborted", "the request was aborted");
};

/** A model whose answers the test gives, in order; the last one goes on. */
function model(...answers: Answer[]) {
  const sent: ModelRequest[] = [];
  const client: ModelClient = {
    endpoint,
    stream(request) {
      const answer = answers[Math.min(sent.length, answers.length - 1)] ?? says("ok");
      sent.push(request);
      return answer(request);
    },
    countTokens: async () => 7,
  };
  return { client, sent };
}

/** Starts that do what the test says, and what they were asked. */
function starts(act: (request: StartRequest) => ReturnType<SavedStarts["prepare"]>) {
  const asked: StartRequest[] = [];
  const saved: SavedStarts = {
    prepare: (request) => {
      asked.push(request);
      return act(request);
    },
  };
  return { saved, asked };
}
const nothing = () => starts(async () => "none");
/** Reads every start, as for the first time. */
const reading = () =>
  starts(async ({ read, onState }) => {
    onState?.("reading");
    try {
      await read();
      return "saved";
    } catch {
      return "none";
    } finally {
      onState?.(null);
    }
  });

const tool: ToolSchema = {
  name: "Read",
  description: "Reads a file.",
  parameters: { type: "object", properties: { path: { type: "string" } } },
};
const TOOLS = [tool];
const SYSTEM = { role: "system" as const, content: "Be brief. ".repeat(MIN_START_CHARS / 10) };

function ask(text: string, more: Partial<ModelRequest> = {}): ModelRequest {
  return {
    messages: [SYSTEM, { role: "user", kind: "prompt", content: [{ type: "text", text }] }],
    tools: TOOLS,
    slot: 0,
    ...more,
  };
}

async function drain(client: ModelClient, request: ModelRequest): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of client.stream(request)) events.push(event);
  return events;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("what is asked for", () => {
  it("each request with a slot, before it is sent; the others go straight through", async () => {
    const m = model();
    const s = nothing();
    const client = savedStartClient(m.client, s.saved);
    const request = ask("hi");
    await drain(client, request);
    expect(s.asked.map((r) => [r.slot, typeof r.start])).toEqual([[0, "string"]]);
    // Sent as it is.
    expect(m.sent).toEqual([request]);
    expect(m.sent[0]).toBe(request);
    await drain(client, ask("hi", { slot: undefined }));
    expect(s.asked).toHaveLength(1);
    expect(m.sent).toHaveLength(2);
    expect(client.endpoint).toBe(endpoint);
    expect(await client.countTokens(request)).toBe(7);
  });

  it("a short start, or none, is not worth a file, but the slot is named", async () => {
    const s = nothing();
    const client = savedStartClient(model().client, s.saved);
    const [, user] = ask("hi").messages;
    await drain(client, ask("hi", { messages: [{ role: "system", content: "Short." }] }));
    await drain(client, ask("hi", { messages: user === undefined ? [] : [user], slot: 1 }));
    expect(s.asked.map((r) => [r.slot, r.start])).toEqual([
      [0, null],
      [1, null],
    ]);
    // The tools count towards its size.
    await drain(
      client,
      ask("hi", {
        messages: [{ role: "system", content: "Short." }],
        tools: [{ ...tool, description: "x".repeat(MIN_START_CHARS) }],
      }),
    );
    expect(s.asked.at(-1)?.start).toEqual(expect.any(String));
  });
});

describe("the start's text", () => {
  /** The start of the first request of a session. */
  async function startOf(more: Partial<ModelRequest> = {}, text = "hi"): Promise<string | null> {
    const s = nothing();
    await drain(savedStartClient(model().client, s.saved), ask(text, more));
    return s.asked[0]?.start ?? null;
  }

  it("is the same whatever does not change how the start is rendered", async () => {
    const plain = await startOf();
    expect(plain).toContain("Be brief.");
    expect(await startOf({}, "something else")).toBe(plain);
    expect(await startOf({ sampling: { temperature: 1, seed: 3 } })).toBe(plain);
    expect(await startOf({ maxOutputTokens: 9 })).toBe(plain);
    expect(await startOf({ slot: 1 })).toBe(plain);
    expect(await startOf({ priority: "background" })).toBe(plain);
    expect(await startOf({ extraBody: { grammar: "root ::= x", json_schema: {} } })).toBe(plain);
    expect(await startOf({ responseFormat: { name: "a", schema: {} } })).toBe(plain);
    // Equal, though not the same objects.
    expect(await startOf({ tools: structuredClone(TOOLS) })).toBe(plain);
  });

  it.each([
    ["the system message", { messages: [{ role: "system", content: `${SYSTEM.content}!` }] }],
    ["a tool's description", { tools: [{ ...tool, description: "Reads." }] }],
    ["a tool's parameters", { tools: [{ ...tool, parameters: { type: "object" } }] }],
    ["the parameters sent in their place", { tools: [{ ...tool, requestParameters: {} }] }],
    ["another tool", { tools: [tool, { ...tool, name: "Glob" }] }],
    ["the tool choice", { toolChoice: "required" }],
    ["the reasoning effort", { reasoningEffort: "high" }],
    ["parallel tool calls", { parallelToolCalls: true }],
    ["the template's options", { extraBody: { chat_template_kwargs: { thinking: false } } }],
  ] as [string, Partial<ModelRequest>][])("changes with %s", async (_what, more) => {
    const other = await startOf(more);
    expect(other).toEqual(expect.any(String));
    expect(other).not.toBe(await startOf());
  });

  it("says when only a setting has changed in mid-conversation", async () => {
    const s = nothing();
    const client = savedStartClient(model().client, s.saved);
    await drain(client, ask("one"));
    await drain(client, ask("two", { toolChoice: "required" }));
    await drain(client, ask("three", { toolChoice: "required" }));
    await drain(client, ask("four"));
    // Whoever keeps the starts leaves the conversation's slot as it is then.
    expect(s.asked.map((r) => r.settingChanged)).toEqual([undefined, true, true, undefined]);
    const [first, second, third, fourth] = s.asked.map((r) => r.start);
    // It is the start all the same, for a slot that holds something else by now.
    expect(first).not.toBe(second);
    expect([third, fourth]).toEqual([second, first]);
    // New instructions are another matter: nothing of the conversation is left on the slot then.
    const messages = [{ role: "system" as const, content: `${SYSTEM.content} And kind.` }];
    await drain(client, ask("five", { messages, toolChoice: "required" }));
    expect(s.asked.at(-1)?.start).toContain("And kind.");
    expect(s.asked.at(-1)?.settingChanged).toBeUndefined();
  });

  it("goes with the conversation the request says, as it is when the request is sent", async () => {
    const s = nothing();
    let current = "a#0";
    const m = model();
    const client = withConversation(savedStartClient(m.client, s.saved), () => current);
    await drain(client, ask("one"));
    current = "a#1";
    await drain(client, ask("two"));
    expect(s.asked.map((r) => r.conversation)).toEqual(["a#0", "a#1"]);
    // Whoever sends it may tell too, and a start read alone is the conversation's.
    expect(m.sent.map((r) => r.conversation)).toEqual(["a#0", "a#1"]);
    // Never an early read, which says so itself.
    expect(s.asked.map((r) => r.early)).toEqual([undefined, undefined]);
    await drain(savedStartClient(m.client, s.saved), ask("three"));
    expect(s.asked.at(-1)).not.toHaveProperty("conversation");
  });
});

describe("the read", () => {
  it("is the same request with the system message alone and one token, then the request", async () => {
    const m = model(async function* () {
      yield { type: "prompt_progress", processed: 512, total: 5_000, cached: 0 };
      yield { type: "text_delta", text: "x" };
      yield finished("x");
    }, says("hello"));
    const told: boolean[] = [];
    const client = savedStartClient(m.client, reading().saved, {
      onReading: (now) => told.push(now),
    });
    const request = ask("hi", {
      maxOutputTokens: 900,
      reasoningEffort: "high",
      sampling: { temperature: 0 },
      slot: 3,
    });
    const events = await drain(client, request);
    const { signal, ...alone } = m.sent[0] as ModelRequest;
    expect(alone).toEqual({ ...request, messages: [SYSTEM], maxOutputTokens: 1 });
    expect(signal?.aborted).toBe(false);
    expect(m.sent[1]).toBe(request);
    // How far the read is goes on; its token does not.
    expect(events).toEqual([
      { type: "prompt_progress", processed: 512, total: 5_000, cached: 0 },
      { type: "text_delta", text: "hello" },
      finished("hello"),
    ]);
    expect(told).toEqual([true, false]);
  });

  it.each([
    ["refuses a conversation without a user message", fails(new ModelError("http", "HTTP 400"))],
    ["leaves its system message out", says("x", 9)],
  ])("adds a user message for a template that %s", async (_what, first) => {
    const m = model(first, says("x"), says("hello"));
    const s = reading();
    await drain(savedStartClient(m.client, s.saved), ask("hi"));
    expect(m.sent).toHaveLength(3);
    expect(m.sent[1]?.messages).toEqual([
      SYSTEM,
      { role: "user", kind: "prompt", content: [{ type: "text", text: "." }] },
    ]);
    expect(m.sent[1]?.maxOutputTokens).toBe(1);
  });

  it("fails when the server renders no start at all, or cannot be reached", async () => {
    const problems: unknown[] = [];
    const reads = () =>
      starts(async ({ read }) => {
        await read().catch((error: unknown) => problems.push(error));
        return "none";
      }).saved;
    const empty = model(says("x", 9), says("x", 9), says("hello"));
    expect((await drain(savedStartClient(empty.client, reads()), ask("hi"))).at(-1)).toEqual(
      finished("hello"),
    );
    const gone = model(fails(new ModelError("connection", "refused")), says("hello"));
    await drain(savedStartClient(gone.client, reads()), ask("hi"));
    expect(gone.sent).toHaveLength(2);
    expect(problems.map(String)).toEqual([
      "Error: the server left the system message out of the prompt",
      "ModelError: refused",
    ]);
  });
});

describe("what goes wrong", () => {
  it("a failure to prepare does not stop the request; having no model does", async () => {
    const m = model(says("hello"));
    const broken = starts(() => Promise.reject(new Error("disk on fire")));
    expect(await drain(savedStartClient(m.client, broken.saved), ask("hi"))).toHaveLength(2);
    const none = starts(() => Promise.reject(new ModelError("unavailable", "No model is loaded.")));
    await expect(drain(savedStartClient(m.client, none.saved), ask("hi"))).rejects.toMatchObject({
      kind: "unavailable",
      message: "No model is loaded.",
    });
    expect(m.sent).toHaveLength(1);
  });

  it("an abort stops the read, and the request is never sent", async () => {
    const m = model(hangs);
    const stop = new AbortController();
    const run = drain(
      savedStartClient(m.client, reading().saved),
      ask("hi", { signal: stop.signal }),
    );
    while (m.sent.length === 0) await tick();
    stop.abort();
    await expect(run).rejects.toMatchObject({ kind: "aborted" });
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0]?.signal?.aborted).toBe(true);
  });

  it("a reader that leaves stops the read, and is let go only once it has ended", async () => {
    const m = model(hangs);
    let ended = false;
    const s = starts(async ({ read }) => {
      await read().catch(() => {});
      await tick();
      ended = true;
      return "none";
    });
    for await (const event of savedStartClient(m.client, s.saved).stream(ask("hi"))) {
      expect(event.type).toBe("prompt_progress");
      break;
    }
    expect(m.sent[0]?.signal?.aborted).toBe(true);
    expect(ended).toBe(true);
    expect(m.sent).toHaveLength(1);
  });

  it("a background session's read gives way to a foreground request, then starts over", async () => {
    const clock = new FakeClock();
    const gate = new BackgroundGate({
      clock,
      drafts: new Drafts(clock),
      behaviour: () => "stop",
    });
    const scheduler = new SlotScheduler([0]);
    const m = model(hangs, says("yours"), says("x"), says("done"));
    const s = reading();
    const client = scheduledClient(savedStartClient(m.client, s.saved), scheduler, {
      owner: "dawg",
      gate,
    });
    const mine = scheduledClient(m.client, scheduler, { owner: "me", gate });
    const background = drain(client, ask("work", { priority: "background" }));
    const stopped = expect(background).rejects.toMatchObject({ kind: "preempted" });
    while (m.sent.length === 0) await tick();
    expect((await drain(mine, ask("hi"))).at(-1)).toEqual(finished("yours"));
    await stopped;
    expect(m.sent[0]?.signal?.aborted).toBe(true);
    expect(scheduler.inUse).toBe(0);
    // Asked again once it is quiet: the start is read again, and the work goes on.
    clock.advance(QUIET_MS);
    const again = await drain(client, ask("work", { priority: "background" }));
    expect(again.at(-1)).toEqual(finished("done"));
    expect(s.asked).toHaveLength(2);
    expect(s.asked[1]?.start).toBe(s.asked[0]?.start);
  });
});
