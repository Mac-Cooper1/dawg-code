/** Early reads on their own (./early.ts): the slot, who goes before whom, and how one ends. */
import type { Endpoint } from "@dawg/models";
import { describe, expect, it } from "vitest";
import {
  type ModelClient,
  ModelError,
  type ModelReply,
  type ModelRequest,
  type ModelStreamEvent,
} from "../contracts/model.ts";
import { FakeClock } from "./__fixtures__/clock.ts";
import { EarlyRead, type EarlyReadOptions, earlyStartEnabled } from "./early.ts";
import { BackgroundGate, Drafts } from "./gate.ts";
import { SlotScheduler, scheduledClient } from "./slots.ts";
import {
  MIN_START_CHARS,
  type SavedStarts,
  type StartRequest,
  savedStartClient,
} from "./starts.ts";

const endpoint: Endpoint = {
  kind: "bundled",
  baseUrl: "http://127.0.0.1:1/v1",
  model: "m",
  contextWindow: 32_768,
  capabilities: { tools: true, vision: false, reasoning: true, cacheControl: true },
};

const reply: ModelReply = {
  content: "x",
  reasoning: "",
  toolCalls: [],
  finishReason: "stop",
  usage: {
    promptTokens: 5_000,
    completionTokens: 1,
    cachedTokens: 0,
    promptTokensPerSecond: null,
    completionTokensPerSecond: null,
    promptMs: null,
    completionMs: null,
  },
  model: null,
};

/** A model whose requests the test answers one by one. */
function model() {
  const sent: { request: ModelRequest; tell(event: ModelStreamEvent): void; end(): void }[] = [];
  const client: ModelClient = {
    endpoint,
    async *stream(request) {
      const events: ModelStreamEvent[] = [];
      let wake = () => {};
      let over = false;
      const settle = () => {
        over = true;
        wake();
      };
      request.signal?.addEventListener("abort", settle, { once: true });
      sent.push({
        request,
        tell: (event) => {
          events.push(event);
          wake();
        },
        end: settle,
      });
      while (true) {
        for (let next = events.shift(); next !== undefined; next = events.shift()) yield next;
        if (request.signal?.aborted) throw new ModelError("aborted", "the request was aborted");
        if (over) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      yield { type: "finished", reply };
    },
    countTokens: async () => null,
  };
  return { client, sent };
}

/** Starts that read each start once, as the store does for one it has no file for. */
function readOnce() {
  const asked: StartRequest[] = [];
  const outcomes: string[] = [];
  const seen = new Set<string | null>([null]);
  const starts: SavedStarts = {
    async prepare(request) {
      asked.push(request);
      let outcome: "saved" | "none" = "none";
      if (!seen.has(request.start)) {
        request.onState?.("reading");
        try {
          await request.read();
          seen.add(request.start);
          outcome = "saved";
        } catch {
          // Stopped or failed: nothing is saved.
        } finally {
          request.onState?.(null);
        }
      }
      outcomes.push(outcome);
      return outcome;
    },
  };
  return { starts, asked, outcomes };
}

const system = (name: string) => ({
  role: "system" as const,
  content: `${name} is brief. `.repeat(Math.ceil(MIN_START_CHARS / 10)),
});
const starting = (name: string): ModelRequest => ({ messages: [system(name)], tools: [] });
const asking = (name: string, more: Partial<ModelRequest> = {}): ModelRequest => ({
  messages: [
    system(name),
    { role: "user", kind: "prompt", content: [{ type: "text", text: "Hi" }] },
  ],
  tools: [],
  ...more,
});
const progress = (processed: number): ModelStreamEvent => ({
  type: "prompt_progress",
  processed,
  total: 5_000,
  cached: 0,
});

/** Lets everything that is ready run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function world(slots: number[] = [0]) {
  const clock = new FakeClock();
  const gate = new BackgroundGate({ clock, drafts: new Drafts(clock), behaviour: () => "stop" });
  const scheduler = new SlotScheduler(slots);
  const m = model();
  const store = readOnce();
  const told: boolean[] = [];
  const early = (owner: string, options: Partial<EarlyReadOptions> = {}) =>
    new EarlyRead({
      client: m.client,
      starts: store.starts,
      scheduler,
      gate,
      owner,
      request: async () => starting(owner),
      onReading: (reading) => told.push(reading),
      ...options,
    });
  /** The session's requests, which go on where its early read is. */
  const session = (owner: string, read: () => EarlyRead | null) =>
    scheduledClient(savedStartClient(m.client, store.starts), scheduler, {
      owner,
      gate,
      held: (request) => read()?.join(request),
    });
  return { clock, gate, scheduler, m, store, told, early, session };
}

async function drain(client: ModelClient, request: ModelRequest): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of client.stream(request)) events.push(event);
  return events;
}

describe("an early read", () => {
  it("holds a slot as foreground work until it is over, then gives it back", async () => {
    const w = world([4]);
    const read = w.early("a");
    await settle();
    expect(w.m.sent.map((s) => [s.request.slot, s.request.maxOutputTokens])).toEqual([[4, 1]]);
    expect([w.scheduler.inUse, w.gate.open, w.told]).toEqual([1, false, [true]]);
    // The store is told that nobody has asked for anything yet.
    expect(w.store.asked.map((r) => r.early)).toEqual([true]);
    w.m.sent[0]?.end();
    await read.ended;
    expect([w.scheduler.inUse, w.told, w.store.outcomes]).toEqual([0, [true, false], ["saved"]]);
    // The gate counts from its end, as from any foreground request's.
    w.clock.advance(30_000);
    expect(w.gate.open).toBe(true);
  });

  it("of a start too short for a file takes no slot", async () => {
    const w = world();
    const short: ModelRequest = { messages: [{ role: "system", content: "Short." }], tools: [] };
    await w.early("a", { request: async () => short }).ended;
    expect([w.store.asked.length, w.scheduler.inUse, w.gate.open]).toEqual([0, 0, true]);
  });

  it("waits in line, and lets those go first that came meanwhile", async () => {
    const w = world();
    const busy = await w.scheduler.acquire({ owner: "busy" });
    const alone = w.early("a");
    await settle();
    expect(w.scheduler.waiting).toBe(1);
    const late = w.scheduler.acquire({ owner: "late" });
    busy.release();
    await alone.ended;
    // It never began, and is not tried again.
    (await late).release();
    expect([w.m.sent.length, w.store.asked.length, w.scheduler.inUse]).toEqual([0, 0, 0]);
  });

  it("does not stop another one: the second is read after the first", async () => {
    const w = world();
    const a = w.early("a");
    await settle();
    const b = w.early("b");
    await settle();
    expect(w.m.sent[0]?.request.signal?.aborted).toBe(false);
    w.m.sent[0]?.end();
    await a.ended;
    await settle();
    w.m.sent[1]?.end();
    await b.ended;
    expect(w.store.outcomes).toEqual(["saved", "saved"]);
  });

  it("ends quietly whatever goes wrong", async () => {
    const w = world();
    const problems: Partial<EarlyReadOptions>[] = [
      { request: () => Promise.reject(new Error("no instructions")) },
      { starts: { prepare: () => Promise.reject(new ModelError("unavailable", "No model.")) } },
      { starts: { prepare: () => Promise.reject(new Error("disk on fire")) } },
    ];
    for (const problem of problems) {
      await expect(w.early("a", problem).ended).resolves.toBeUndefined();
      expect([w.scheduler.inUse, w.scheduler.waiting]).toEqual([0, 0]);
    }
    expect(w.told).toEqual([]);
  });

  it("can be stopped at every step, and its slot is free when that is done", async () => {
    const w = world();
    // While the session still finds out what it starts with.
    await w.early("a", { request: () => new Promise(() => {}) }).stop();
    // In line.
    const busy = await w.scheduler.acquire({ owner: "busy" });
    const inLine = w.early("a");
    await settle();
    expect(w.scheduler.waiting).toBe(1);
    await inLine.stop();
    expect(w.scheduler.waiting).toBe(0);
    busy.release();
    // Reading.
    const reading = w.early("a");
    await settle();
    await reading.stop();
    expect(w.m.sent[0]?.request.signal?.aborted).toBe(true);
    expect([w.scheduler.inUse, w.store.outcomes, w.told]).toEqual([0, ["none"], [true, false]]);
    // Over.
    await reading.stop();
  });
});

describe("the session's own request", () => {
  it("waits for the read, hears how far it is, and has its slot before anyone who waits", async () => {
    const w = world();
    const read = w.early("a");
    await settle();
    w.m.sent[0]?.tell(progress(1_000));
    await settle();
    read.turnStarted();
    const mine = drain(
      w.session("a", () => read),
      asking("a"),
    );
    await settle();
    const other = drain(
      w.session("b", () => null),
      asking("b"),
    );
    await settle();
    w.m.sent[0]?.tell(progress(3_000));
    await settle();
    expect(w.m.sent).toHaveLength(1);
    expect(w.m.sent[0]?.request.signal?.aborted).toBe(false);
    w.m.sent[0]?.end();
    await settle();
    // The read, then the session's request on the slot it left.
    expect(w.m.sent.map((s) => s.request.messages[0])).toEqual([system("a"), system("a")]);
    expect(w.scheduler.waiting).toBe(1);
    w.m.sent[1]?.end();
    expect(await mine).toEqual([progress(1_000), progress(3_000), { type: "finished", reply }]);
    await settle();
    w.m.sent[2]?.end();
    await settle();
    w.m.sent[3]?.end();
    await other;
    // a's start was read once.
    expect(w.store.outcomes).toEqual(["saved", "none", "saved"]);
    expect(w.scheduler.inUse).toBe(0);
  });

  it("with another start ends the read, and takes a slot as usual", async () => {
    for (const other of [asking("new"), asking("a", { reasoningEffort: "high" })]) {
      const w = world();
      const read = w.early("a");
      await settle();
      read.turnStarted();
      const mine = drain(
        w.session("a", () => read),
        other,
      );
      await settle();
      expect(w.m.sent[0]?.request.signal?.aborted).toBe(true);
      w.m.sent[1]?.end();
      await settle();
      w.m.sent[2]?.end();
      await mine;
      expect(w.store.outcomes).toEqual(["none", "saved"]);
      expect(w.store.asked[1]?.start).not.toBe(w.store.asked[0]?.start);
      expect(w.scheduler.inUse).toBe(0);
    }
  });

  it("ends a read that has not begun rather than wait in line behind it", async () => {
    const w = world();
    const busy = await w.scheduler.acquire({ owner: "busy" });
    const read = w.early("a");
    await settle();
    const mine = drain(
      w.session("a", () => read),
      asking("a"),
    );
    await settle();
    expect(w.scheduler.waiting).toBe(1);
    busy.release();
    await settle();
    // One read, in the request's own time, then the request.
    w.m.sent[0]?.end();
    await settle();
    w.m.sent[1]?.end();
    await mine;
    expect(w.store.outcomes).toEqual(["saved"]);
  });

  it("stopped while it waits leaves the read, which gives way again once the turn is over", async () => {
    const w = world();
    const read = w.early("a");
    await settle();
    read.turnStarted();
    const person = new AbortController();
    const mine = drain(
      w.session("a", () => read),
      asking("a", { signal: person.signal }),
    );
    await settle();
    person.abort();
    await expect(mine).rejects.toMatchObject({ kind: "aborted" });
    const reading = w.m.sent[0]?.request.signal;
    const other = w.scheduler.acquire({ owner: "b" });
    await settle();
    // Not before the turn is over.
    expect(reading?.aborted).toBe(false);
    read.turnEnded();
    expect(reading?.aborted).toBe(true);
    await read.ended;
    (await other).release();
    expect(w.store.outcomes).toEqual(["none"]);
    expect(w.scheduler.inUse).toBe(0);
  });

  it("stopped just as the read ends does not keep the slot", async () => {
    const w = world();
    const read = w.early("a");
    await settle();
    const person = new AbortController();
    const mine = drain(
      w.session("a", () => read),
      asking("a", { signal: person.signal }),
    );
    await settle();
    w.m.sent[0]?.end();
    person.abort();
    await expect(mine).rejects.toMatchObject({ kind: "aborted" });
    await read.ended;
    expect(w.scheduler.inUse).toBe(0);
    expect(w.m.sent).toHaveLength(1);
  });

  it("after the read finds its start ready, on the same slot", async () => {
    const w = world([0, 1]);
    const read = w.early("a");
    await settle();
    w.m.sent[0]?.end();
    await read.ended;
    (await w.scheduler.acquire({ owner: "b" })).release();
    const mine = drain(
      w.session("a", () => read),
      asking("a"),
    );
    await settle();
    w.m.sent[1]?.end();
    await mine;
    expect(w.m.sent.map((s) => s.request.slot)).toEqual([0, 0]);
    expect(w.store.asked[1]?.start).toBe(w.store.asked[0]?.start);
    expect(w.store.outcomes).toEqual(["saved", "none"]);
  });
});

it("DAWG_EARLY_START=0 turns it off; the first environment that says anything decides", () => {
  expect(earlyStartEnabled([])).toBe(true);
  expect(earlyStartEnabled([{}, {}])).toBe(true);
  expect(earlyStartEnabled([{ DAWG_EARLY_START: "0" }])).toBe(false);
  expect(earlyStartEnabled([{}, { DAWG_EARLY_START: " 0 " }])).toBe(false);
  expect(earlyStartEnabled([{ DAWG_EARLY_START: "" }, { DAWG_EARLY_START: "0" }])).toBe(false);
  expect(earlyStartEnabled([{ DAWG_EARLY_START: "1" }, { DAWG_EARLY_START: "0" }])).toBe(true);
});
