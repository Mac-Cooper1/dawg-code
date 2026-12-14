import type { Endpoint } from "@dawg/models";
import { describe, expect, it } from "vitest";
import {
  type ModelClient,
  ModelError,
  type ModelReply,
  type ModelRequest,
  type ModelStreamEvent,
} from "../contracts/model.ts";
import { SessionWork } from "../runtime/work.ts";
import { FakeClock } from "./__fixtures__/clock.ts";
import { BackgroundReply, gatedClient, resendingClient, withPriority } from "./background.ts";
import { type BackgroundBehaviour, BackgroundGate, Drafts, QUIET_MS } from "./gate.ts";
import { sideClient } from "./side.ts";
import { SlotScheduler, scheduledClient } from "./slots.ts";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(behaviour: BackgroundBehaviour = "stop") {
  const clock = new FakeClock();
  const drafts = new Drafts(clock);
  const setting = { behaviour };
  const gate = new BackgroundGate({ clock, drafts, behaviour: () => setting.behaviour });
  return { clock, drafts, setting, gate };
}

const endpoint: Endpoint = {
  kind: "bundled",
  baseUrl: "http://127.0.0.1:1/v1",
  model: "m",
  contextWindow: 8_192,
  capabilities: { tools: true, vision: false, reasoning: false, cacheControl: true },
};

function reply(content: string): ModelReply {
  return {
    content,
    reasoning: "",
    toolCalls: [],
    finishReason: "stop",
    usage: {
      promptTokens: 1,
      completionTokens: 1,
      cachedTokens: 0,
      promptTokensPerSecond: null,
      completionTokensPerSecond: null,
      promptMs: null,
      completionMs: null,
    },
    model: null,
  };
}

/** One request as the server sees it, played by the test. */
class Sent {
  readonly request: ModelRequest;
  /** Aborts of its signal so far. */
  aborts = 0;
  /** The server has stopped writing: its stream has ended. */
  closed = false;
  #queue: (ModelStreamEvent | ModelError | "end")[] = [];
  #wake = () => {};

  constructor(request: ModelRequest) {
    this.request = request;
    request.signal?.addEventListener("abort", () => {
      this.aborts += 1;
    });
  }

  say(text: string): void {
    this.#push({ type: "text_delta", text });
  }
  finish(content: string): void {
    this.#push({ type: "finished", reply: reply(content) });
    this.#push("end");
  }
  /** The stream breaks, as a client's does once it noticed the abort. */
  fail(kind: ModelError["kind"] = "aborted"): void {
    this.#push(new ModelError(kind, "the request was aborted"));
  }

  #push(item: ModelStreamEvent | ModelError | "end"): void {
    this.#queue.push(item);
    this.#wake();
  }

  async *events(): AsyncGenerator<ModelStreamEvent> {
    try {
      while (true) {
        while (this.#queue.length === 0) {
          await new Promise<void>((resolve) => {
            this.#wake = resolve;
          });
        }
        const item = this.#queue.shift();
        if (item === "end" || item === undefined) return;
        if (item instanceof ModelError) throw item;
        yield item;
      }
    } finally {
      this.closed = true;
    }
  }
}

/** A model server whose replies the test writes; `prompt: true` ends a reply as it is aborted. */
function server(options: { prompt?: boolean } = {}) {
  const sent: Sent[] = [];
  const client: ModelClient = {
    endpoint,
    stream(request) {
      const one = new Sent(request);
      sent.push(one);
      if (options.prompt !== false) {
        request.signal?.addEventListener("abort", () => one.fail());
      }
      return one.events();
    },
    countTokens: async () => null,
  };
  return { client, sent, at: (index: number) => sent[index] as Sent };
}

/** Reads a stream to its end: what it said, and how it ended. */
function read(client: ModelClient, signal?: AbortSignal) {
  const out = { text: "", reply: null as string | null, error: null as string | null, done: false };
  const run = (async () => {
    try {
      const request: ModelRequest = {
        messages: [],
        tools: [],
        ...(signal === undefined ? {} : { signal }),
      };
      for await (const event of client.stream(request)) {
        if (event.type === "text_delta") out.text += event.text;
        if (event.type === "finished") out.reply = event.reply.content;
      }
    } catch (error) {
      out.error = (error as ModelError).kind;
    }
    out.done = true;
  })();
  return Object.assign(out, { run });
}

/** A person's session and dawgs on one server, with slots of ours. */
function slots(
  list: readonly number[],
  behaviour?: BackgroundBehaviour,
  how?: { prompt?: boolean },
) {
  const world = setup(behaviour);
  const scheduler = new SlotScheduler(list);
  const model = server(how);
  const places: Record<string, (number | null)[]> = {};
  const client = (owner: string, priority: "foreground" | "background") =>
    withPriority(
      scheduledClient(model.client, scheduler, {
        owner,
        gate: world.gate,
        onQueue: (place) => {
          places[owner] ??= [];
          places[owner].push(place);
        },
      }),
      priority,
    );
  return { ...world, ...model, scheduler, places, client };
}

describe("order on one slot", () => {
  it("serves waiting foreground requests first, each class first come, first served", async () => {
    const w = slots([0], "share");
    const first = read(w.client("now", "foreground"));
    await settle();
    const names: [string, "foreground" | "background"][] = [
      ["dawg-1", "background"],
      ["me-1", "foreground"],
      ["dawg-2", "background"],
      ["me-2", "foreground"],
    ];
    const all = names.map(([name, priority]) => read(w.client(name, priority)));
    await settle();
    // Each place is what it is at that moment: a foreground request moves the background ones back.
    expect(w.places).toEqual({
      "dawg-1": [1, 2, 3],
      "me-1": [1],
      "dawg-2": [3, 4],
      "me-2": [2],
    });
    const order: string[] = [];
    all.forEach((r, i) => {
      void r.run.then(() => order.push(names[i]?.[0] as string));
    });
    for (let i = 0; i < 5; i += 1) {
      w.at(i).finish("done");
      await settle();
    }
    expect(first.reply).toBe("done");
    expect(order).toEqual(["me-1", "me-2", "dawg-1", "dawg-2"]);
    expect(w.sent.map((s) => s.request.priority ?? "foreground")).toEqual([
      "foreground",
      "foreground",
      "foreground",
      "background",
      "background",
    ]);
  });

  it("changes nothing for foreground requests alone", async () => {
    const w = slots([0]);
    const a = read(w.client("a", "foreground"));
    const b = read(w.client("b", "foreground"));
    await settle();
    expect(w.sent).toHaveLength(1);
    expect(w.places).toEqual({ b: [1] });
    // The request is sent as it was given, with its slot and nothing more.
    expect(w.at(0).request).toEqual({ messages: [], tools: [], slot: 0 });
    w.at(0).finish("one");
    await a.run;
    await settle();
    w.at(1).finish("two");
    await b.run;
    expect([a.reply, b.reply]).toEqual(["one", "two"]);
    expect([w.clock.timers, w.scheduler.inUse, w.scheduler.waiting]).toEqual([0, 0, 0]);
  });
});

describe("a foreground request that finds a background reply in flight", () => {
  it("has it stopped at once, and it is sent again after 30 quiet seconds", async () => {
    const w = slots([0]);
    const dawg = read(w.client("dawg", "background"));
    await settle();
    w.at(0).say("half of it");
    await settle();
    const me = read(w.client("me", "foreground"));
    await settle();
    expect(dawg).toMatchObject({ done: true, error: "preempted", reply: null });
    expect(w.at(1).request.priority).toBeUndefined();

    const again = read(w.client("dawg", "background"));
    await settle();
    w.at(1).finish("the person's");
    await me.run;
    w.clock.advance(QUIET_MS - 1);
    await settle();
    expect(w.sent).toHaveLength(2);
    expect(w.places.dawg).toEqual([1]);
    w.clock.advance(1);
    await settle();
    expect(w.places.dawg).toEqual([1, null]);
    w.at(2).finish("the dawg's");
    await again.run;
    expect([me.reply, again.reply]).toEqual(["the person's", "the dawg's"]);
    expect([w.clock.timers, w.scheduler.inUse]).toEqual([0, 0]);
  });

  it("does not get the slot until the stopped stream has ended", async () => {
    const w = slots([0], "stop", { prompt: false });
    read(w.client("dawg", "background"));
    await settle();
    const me = read(w.client("me", "foreground"));
    await settle();
    // Told to stop, and still writing: the slot is not free on the server.
    expect([w.at(0).aborts, w.at(0).closed]).toEqual([1, false]);
    w.at(0).say("a little more");
    await settle();
    expect([w.sent.length, w.scheduler.inUse, w.places.me]).toEqual([1, 1, [1]]);
    w.at(0).fail();
    await settle();
    expect(w.at(0).closed).toBe(true);
    expect(w.sent).toHaveLength(2);
    expect(w.places.me).toEqual([1, null]);
    w.at(1).finish("the person's");
    await me.run;
  });

  it("stops every background reply of the server, and takes a free slot without waiting", async () => {
    const w = slots([0, 1, 2], "stop", { prompt: false });
    const dawgs = [read(w.client("dawg-1", "background")), read(w.client("dawg-2", "background"))];
    await settle();
    read(w.client("me", "foreground"));
    await settle();
    expect(w.sent.map((s) => [s.request.slot, s.aborts])).toEqual([
      [0, 1],
      [1, 1],
      [2, 0],
    ]);
    w.at(0).fail();
    w.at(1).fail();
    await Promise.all(dawgs.map((d) => d.run));
    expect(dawgs.map((d) => d.error)).toEqual(["preempted", "preempted"]);
  });

  it("sends nothing for a reply stopped between getting its slot and being sent", async () => {
    const w = slots([0]);
    const dawg = read(w.client("dawg", "background"));
    // In the same tick: the slot is the dawg's, and its request has not gone out.
    const me = read(w.client("me", "foreground"));
    await settle();
    expect(dawg.error).toBe("preempted");
    expect(w.sent.map((s) => s.request.priority ?? "foreground")).toEqual(["foreground"]);
    w.at(0).finish("the person's");
    await me.run;
  });

  it('waits for it to finish under "finish", ahead of every background request', async () => {
    const w = slots([0], "finish");
    const dawg = read(w.client("dawg", "background"));
    await settle();
    const next = read(w.client("dawg-2", "background"));
    const me = read(w.client("me", "foreground"));
    await settle();
    expect([w.at(0).aborts, w.sent.length]).toEqual([0, 1]);
    w.at(0).finish("the dawg's");
    await dawg.run;
    await settle();
    expect(w.sent[1]?.request.priority).toBeUndefined();
    w.at(1).finish("the person's");
    await me.run;
    await settle();
    expect(w.sent).toHaveLength(2);
    w.clock.advance(QUIET_MS);
    await settle();
    w.at(2).finish("the other dawg's");
    await next.run;
    expect([dawg.reply, me.reply, next.reply]).toEqual([
      "the dawg's",
      "the person's",
      "the other dawg's",
    ]);
  });

  it('only goes ahead of those waiting under "share", with no 30 seconds after it', async () => {
    const w = slots([0], "share");
    read(w.client("dawg", "background"));
    await settle();
    read(w.client("dawg-2", "background"));
    read(w.client("me", "foreground"));
    await settle();
    expect(w.at(0).aborts).toBe(0);
    w.at(0).finish("one");
    await settle();
    expect(w.sent[1]?.request.priority).toBeUndefined();
    w.at(1).finish("two");
    await settle();
    expect(w.sent[2]?.request.priority).toBe("background");
    expect(w.clock.timers).toBe(0);
  });
});

describe("a reply that ends as it is stopped", () => {
  const finished = (content: string): ModelStreamEvent => ({
    type: "finished",
    reply: reply(content),
  });

  /** Plays a stream by hand: every event it yields, then how it ended. */
  async function play(
    stream: (signal: AbortSignal, stop: () => void) => AsyncIterable<ModelStreamEvent>,
    person?: AbortController,
  ): Promise<string[]> {
    const one = new BackgroundReply();
    const client: ModelClient = {
      endpoint,
      stream: (request) => stream(request.signal as AbortSignal, one.stop),
      countTokens: async () => null,
    };
    const said: string[] = [];
    try {
      const request: ModelRequest = {
        messages: [],
        tools: [],
        ...(person === undefined ? {} : { signal: person.signal }),
      };
      for await (const event of one.stream(client, request)) said.push(event.type);
    } catch (error) {
      said.push((error as ModelError).kind);
    }
    return said;
  }

  const aborted = () => new ModelError("aborted", "the request was aborted");

  it("is a reply once its last event came, whatever the stream does then", async () => {
    expect(
      await play(async function* (signal, stop) {
        yield finished("whole");
        stop();
        if (signal.aborted) throw aborted();
      }),
    ).toEqual(["finished"]);
  });

  it("is a reply when its last event was on its way", async () => {
    expect(
      await play(async function* (_signal, stop) {
        stop();
        yield finished("whole");
        throw aborted();
      }),
    ).toEqual(["finished"]);
  });

  it("gave way when the stream ended without one, with an error or with nothing", async () => {
    for (const quietly of [true, false]) {
      expect(
        // biome-ignore lint/correctness/useYield: the stream ends before it says anything
        await play(async function* (_signal, stop) {
          stop();
          if (!quietly) throw new ModelError("connection", "the socket went", { retryable: true });
        }),
      ).toEqual(["preempted"]);
    }
  });

  it("was stopped by the person when they did too, before or after", async () => {
    for (const first of ["person", "foreground"]) {
      const person = new AbortController();
      expect(
        // biome-ignore lint/correctness/useYield: the stream ends before it says anything
        await play(async function* (signal, stop) {
          if (first === "person") person.abort();
          stop();
          person.abort();
          if (signal.aborted) throw aborted();
        }, person),
      ).toEqual(["aborted"]);
    }
  });

  it("keeps nothing of what was written in its error", async () => {
    const one = new BackgroundReply();
    const client: ModelClient = {
      endpoint,
      // biome-ignore lint/correctness/useYield: the stream ends before it says anything
      async *stream() {
        one.stop();
        throw new ModelError("aborted", "the request was aborted", {
          partial: { content: "a long reply", reasoning: "", toolCalls: [] },
        });
      },
      countTokens: async () => null,
    };
    const error = await (async () => {
      for await (const _ of one.stream(client, { messages: [], tools: [] })) {
        // Nothing comes.
      }
    })().catch((e: unknown) => e as ModelError);
    expect(error).toMatchObject({ kind: "preempted", partial: null });
    expect((error as ModelError).cause).toBeUndefined();
  });
});

describe("the person's Stop on a background request", () => {
  it("ends it while it waits for the gate, while it waits for the slot, and while it writes", async () => {
    const w = slots([0]);
    const waiting = new AbortController();
    w.gate.foreground()();
    const held = read(w.client("dawg", "background"), waiting.signal);
    await settle();
    expect(w.clock.timers).toBe(1);
    waiting.abort();
    await held.run;
    expect([held.error, w.clock.timers, w.scheduler.waiting]).toEqual(["aborted", 0, 0]);

    const inLine = new AbortController();
    read(w.client("me", "foreground"));
    await settle();
    const queued = read(w.client("dawg", "background"), inLine.signal);
    await settle();
    inLine.abort();
    await queued.run;
    expect([queued.error, w.scheduler.waiting]).toEqual(["aborted", 0]);
    w.at(0).finish("the person's");
    await settle();
    w.clock.advance(QUIET_MS);

    const writing = new AbortController();
    const written = read(w.client("dawg", "background"), writing.signal);
    await settle();
    w.at(1).say("half");
    await settle();
    writing.abort();
    await written.run;
    expect(written).toMatchObject({ error: "aborted", text: "half" });
    expect(w.scheduler.inUse).toBe(0);
  });

  it("ends it between being stopped and its stream's end", async () => {
    const w = slots([0], "stop", { prompt: false });
    const person = new AbortController();
    const dawg = read(w.client("dawg", "background"), person.signal);
    await settle();
    read(w.client("me", "foreground"));
    await settle();
    person.abort();
    w.at(0).fail();
    await dawg.run;
    expect(dawg.error).toBe("aborted");
  });
});

describe("a reply stopped many times", () => {
  it("leaves no listener, timer or wait behind", async () => {
    const w = slots([0]);
    const turn = new AbortController();
    let listeners = 0;
    const { signal } = turn;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => {
      listeners += 1;
      add(...args);
    }) as typeof add;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      listeners -= 1;
      remove(...args);
    }) as typeof remove;
    const dawg = w.client("dawg", "background");
    const me = w.client("me", "foreground");
    for (let i = 0; i < 200; i += 1) {
      const stopped = read(dawg, signal);
      await settle();
      const mine = read(me);
      await stopped.run;
      expect(stopped.error).toBe("preempted");
      await settle();
      w.at(w.sent.length - 1).finish("the person's");
      await mine.run;
      // The next one waits first, as a turn's does.
      const waits = read(dawg, signal);
      await settle();
      expect(listeners).toBe(1);
      w.clock.advance(QUIET_MS);
      await settle();
      w.at(w.sent.length - 1).finish("one step");
      await waits.run;
      expect(waits.reply).toBe("one step");
    }
    expect([listeners, w.clock.timers, w.scheduler.waiting, w.scheduler.inUse]).toEqual([
      0, 0, 0, 0,
    ]);
  });
});

describe("a server whose slots are not ours", () => {
  function open(behaviour?: BackgroundBehaviour) {
    const world = setup(behaviour);
    const model = server();
    const places: (number | null)[] = [];
    const client = (priority: "foreground" | "background", kind: "reply" | "side" = "reply") =>
      withPriority(
        gatedClient(model.client, {
          gate: () => world.gate,
          kind,
          onQueue: (place) => places.push(place),
        }),
        priority,
      );
    return { ...world, ...model, places, client };
  }

  it("is sent foreground requests straight away, as they were given", async () => {
    const w = open();
    const all = [read(w.client("foreground")), read(w.client("foreground"))];
    await settle();
    expect(w.sent.map((s) => s.request)).toEqual([
      { messages: [], tools: [] },
      { messages: [], tools: [] },
    ]);
    w.at(1).finish("two");
    w.at(0).finish("one");
    await Promise.all(all.map((r) => r.run));
    expect([w.clock.timers, w.places]).toEqual([0, []]);
  });

  it("has background replies stopped, and sent again after 30 quiet seconds", async () => {
    const w = open();
    const dawg = read(w.client("background"));
    await settle();
    const me = read(w.client("foreground"));
    await settle();
    expect([dawg.error, w.sent.length]).toEqual(["preempted", 2]);
    const again = read(w.client("background"));
    await settle();
    expect(w.places).toEqual([1]);
    w.at(1).finish("the person's");
    await me.run;
    w.clock.advance(QUIET_MS - 1);
    await settle();
    expect(w.sent).toHaveLength(2);
    w.clock.advance(1);
    await settle();
    w.at(2).finish("the dawg's");
    await again.run;
    expect([again.reply, w.places]).toEqual(["the dawg's", [1, null]]);
  });

  it("finishes or shares as the behaviour says", async () => {
    const finish = open("finish");
    const dawg = read(finish.client("background"));
    await settle();
    read(finish.client("foreground"));
    const next = read(finish.client("background"));
    await settle();
    expect([finish.at(0).aborts, finish.sent.length]).toEqual([0, 2]);
    finish.at(0).finish("the dawg's");
    await dawg.run;
    await settle();
    expect([dawg.reply, finish.sent.length, next.done]).toEqual(["the dawg's", 2, false]);

    const share = open("share");
    read(share.client("foreground"));
    read(share.client("background"));
    await settle();
    expect([share.sent.length, share.at(1).aborts, share.places]).toEqual([2, 0, []]);
  });

  it("has a background side request wait for foreground ones only, and never stopped", async () => {
    const w = open();
    const me = read(w.client("foreground"));
    const side = read(w.client("background", "side"));
    await settle();
    expect(w.sent).toHaveLength(1);
    w.at(0).finish("the person's");
    await me.run;
    await settle();
    // No 30 seconds: it is short, and what waits for it may have a limit of its own.
    expect(w.sent).toHaveLength(2);
    const more = read(w.client("foreground", "side"));
    await settle();
    expect([w.at(1).aborts, w.sent.length]).toEqual([0, 3]);
    w.at(1).finish("a title");
    await side.run;
    w.at(2).finish("another title");
    await more.run;
    expect([side.reply, more.reply]).toEqual(["a title", "another title"]);
  });
});

describe("a background session's waits", () => {
  it("are counted for each request, from asking to its turn, and foreground ones never", async () => {
    const w = setup();
    const model = server();
    const scheduler = new SlotScheduler([0]);
    const work = new SessionWork(null, () => w.clock.now());
    const waiting = () => work.waiting();
    const replies = scheduledClient(model.client, scheduler, {
      owner: "dawg",
      gate: w.gate,
      waiting,
    });
    const sides = gatedClient(model.client, { gate: () => w.gate, kind: "side", waiting });
    const mine = read(replies);
    await settle();
    w.clock.advance(1_000);
    expect(work.waitedMs).toBe(0);
    const person = new AbortController();
    const stopped = read(withPriority(sides, "background"), person.signal);
    const kept = read(withPriority(sides, "background"));
    const reply = read(withPriority(replies, "background"));
    await settle();
    w.clock.advance(500);
    person.abort();
    await stopped.run;
    // One of them stopped waiting; the others still do.
    w.clock.advance(500);
    model.at(0).finish("the person's");
    await mine.run;
    await settle();
    expect(model.sent).toHaveLength(2);
    w.clock.advance(QUIET_MS);
    await settle();
    expect(work.waitedMs).toBe(1_000 + QUIET_MS);
    w.clock.advance(5_000);
    model.at(1).finish("a title");
    model.at(2).finish("the dawg's");
    await Promise.all([kept.run, reply.run]);
    expect(work.waitedMs).toBe(1_000 + QUIET_MS);
  });
});

describe("side requests on a slot of their own", () => {
  it("are ordered by priority, through the client a provider shares between sessions", async () => {
    const model = server();
    const scheduler = new SlotScheduler([1]);
    const client = sideClient({
      endpoint: () => endpoint,
      routes: async () => ({ helper: null, main: { client: model.client, scheduler } }),
    });
    const background = withPriority(client, "background");
    const all = [read(background), read(background), read(client)];
    await settle();
    expect(model.sent).toHaveLength(1);
    model.at(0).finish("1");
    await settle();
    // Asked last, served next; the one being served was not stopped.
    expect(model.at(1).request.priority).toBeUndefined();
    expect(model.at(0).aborts).toBe(0);
    model.at(1).finish("2");
    await settle();
    model.at(2).finish("3");
    await Promise.all(all.map((r) => r.run));
    expect(all.map((r) => r.reply)).toEqual(["1", "3", "2"]);
  });
});

describe("a request sent again until it is done", () => {
  it("goes on after every stop, and passes other failures and the person's Stop on", async () => {
    const w = slots([0]);
    const dawg = resendingClient(w.client("dawg", "background"));
    const summary = read(dawg);
    for (let i = 0; i < 3; i += 1) {
      await settle();
      w.at(w.sent.length - 1).say("half");
      const me = read(w.client("me", "foreground"));
      await settle();
      w.at(w.sent.length - 1).finish("the person's");
      await me.run;
      w.clock.advance(QUIET_MS);
    }
    await settle();
    w.at(w.sent.length - 1).finish("the summary");
    await summary.run;
    expect(summary).toMatchObject({ reply: "the summary", error: null });
    expect(w.sent).toHaveLength(7);

    const broken = read(dawg);
    await settle();
    w.at(7).fail("http");
    await broken.run;
    expect(broken.error).toBe("http");

    const person = new AbortController();
    const stopped = read(dawg, person.signal);
    await settle();
    read(w.client("me", "foreground"));
    await settle();
    expect(stopped.done).toBe(false);
    person.abort();
    await stopped.run;
    expect(stopped.error).toBe("aborted");
  });
});

describe("any order of events", () => {
  /** A small seeded generator, so a failure can be played again. */
  function random(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
  }

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "keeps one request to a slot, the person first, and loses none (seed %i)",
    async (seed) => {
      const next = random(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
      const w = slots([0, 1], "stop", { prompt: false });
      const live = () => w.sent.filter((s) => !s.closed);
      const isMine = (s: Sent) => s.request.priority !== "background";
      const mine: ReturnType<typeof read>[] = [];
      const dawgs: ReturnType<typeof read>[] = [];
      const persons: AbortController[] = [];
      let waitingForMe = 0;
      for (let step = 0; step < 250; step += 1) {
        const move = Math.floor(next() * 8);
        if (move === 0) {
          const before = w.sent.length;
          const free = w.scheduler.inUse < 2;
          mine.push(read(w.client(pick(["me", "me-2"]), "foreground")));
          await settle();
          // A free slot is the person's at once, whatever waits for it.
          if (free && waitingForMe === 0) expect(w.sent.length).toBe(before + 1);
        } else if (move === 1 && dawgs.filter((d) => !d.done).length < 4) {
          const person = new AbortController();
          persons.push(person);
          dawgs.push(
            read(
              resendingClient(w.client(pick(["dawg", "dawg-2", "dawg-3"]), "background")),
              person.signal,
            ),
          );
        } else if (move === 2 && persons.length > 0) {
          pick(persons).abort();
        } else if (move === 3) {
          w.clock.advance(pick([1, 10_000, QUIET_MS]));
        } else if (move === 4) {
          w.drafts.set("me", next() < 0.5);
        } else if (move === 5) {
          w.setting.behaviour = pick(["stop", "stop", "finish", "share"]);
        } else if (live().length > 0) {
          // The server ends one: a stopped one by breaking off or, as it may, by finishing.
          const one = pick(live());
          if (one.aborts > 0 && next() < 0.8) one.fail();
          else one.finish("done");
        }
        await settle();
        const onSlots = live().map((s) => s.request.slot);
        expect(new Set(onSlots).size).toBe(onSlots.length);
        expect(live().length).toBeLessThanOrEqual(2);
        waitingForMe = mine.filter((r) => !r.done).length - live().filter((s) => isMine(s)).length;
        expect(waitingForMe === 0 || w.scheduler.inUse === 2).toBe(true);
      }
      // Everything ends once the server answers and the person is quiet.
      w.setting.behaviour = "stop";
      w.drafts.set("me", false);
      for (let i = 0; i < 200 && (w.scheduler.waiting > 0 || live().length > 0); i += 1) {
        for (const one of live()) one.finish("done");
        await settle();
        w.clock.advance(QUIET_MS);
        await settle();
      }
      expect(mine.every((r) => r.reply === "done" && r.error === null)).toBe(true);
      expect(dawgs.every((r) => (r.reply === "done") !== (r.error === "aborted"))).toBe(true);
      expect([w.scheduler.waiting, w.scheduler.inUse, w.clock.timers]).toEqual([0, 0, 0]);
    },
  );
});
