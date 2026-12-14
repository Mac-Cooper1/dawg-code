import type { Endpoint } from "@dawg/models";
import { describe, expect, it } from "vitest";
import { FakeClock } from "./__fixtures__/clock.ts";
import {
  type BackgroundBehaviour,
  BackgroundGate,
  BackgroundGates,
  DRAFT_HOLD_MS,
  Drafts,
  QUIET_MS,
  realGateClock,
} from "./gate.ts";

function setup(behaviour: BackgroundBehaviour = "stop") {
  const clock = new FakeClock();
  const drafts = new Drafts(clock);
  const setting = { behaviour };
  const gate = new BackgroundGate({ clock, drafts, behaviour: () => setting.behaviour });
  return { clock, drafts, setting, gate };
}

/** What settled promises have said so far. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("when a background reply may start", () => {
  it("is at once before any foreground request, and 30 seconds after the last one ended", () => {
    const { clock, gate } = setup();
    expect(gate.admits("reply")).toBe(true);
    const first = gate.foreground();
    const second = gate.foreground();
    expect(gate.admits("reply")).toBe(false);
    let opened = 0;
    gate.whenOpen("reply", () => {
      opened += 1;
    });
    first();
    first();
    clock.advance(QUIET_MS * 10);
    // The second is still there, however long it takes.
    expect([opened, gate.admits("reply")]).toEqual([0, false]);
    second();
    clock.advance(QUIET_MS - 1);
    expect([opened, gate.admits("reply")]).toEqual([0, false]);
    clock.advance(1);
    expect([opened, gate.admits("reply")]).toEqual([1, true]);
    expect(clock.timers).toBe(0);
  });

  it("counts the 30 seconds again from each foreground request", () => {
    const { clock, gate } = setup();
    let opened = 0;
    gate.foreground()();
    gate.whenOpen("reply", () => {
      opened += 1;
    });
    for (let i = 0; i < 5; i += 1) {
      clock.advance(QUIET_MS - 1);
      gate.foreground()();
    }
    expect(opened).toBe(0);
    expect(clock.timers).toBe(1);
    clock.advance(QUIET_MS);
    expect(opened).toBe(1);
  });

  it("waits for a draft to go, and at most 5 minutes from when it was first reported", () => {
    const { clock, drafts, gate } = setup();
    const opened: string[] = [];
    drafts.set("a", true);
    expect(gate.admits("reply")).toBe(false);
    gate.whenOpen("reply", () => opened.push("cleared"));
    clock.advance(60_000);
    drafts.set("a", false);
    expect(opened).toEqual(["cleared"]);

    // Another draft, reported again and again while it lies there.
    drafts.set("a", true);
    gate.whenOpen("reply", () => opened.push("left"));
    for (let i = 0; i < 4; i += 1) {
      clock.advance(60_000);
      drafts.set("a", true);
    }
    clock.advance(DRAFT_HOLD_MS - 4 * 60_000 - 1);
    expect(opened).toEqual(["cleared"]);
    clock.advance(1);
    expect(opened).toEqual(["cleared", "left"]);
    // It still lies there, and holds nothing any more; a new one does.
    expect(gate.admits("reply")).toBe(true);
    drafts.set("b", true);
    expect(gate.admits("reply")).toBe(false);
    drafts.set("b", false);
    drafts.set("a", false);
    drafts.set("a", true);
    expect(gate.admits("reply")).toBe(false);
  });

  it("waits for both the 30 seconds and the last draft", () => {
    const { clock, drafts, gate } = setup();
    let opened = 0;
    gate.foreground()();
    drafts.set("a", true);
    clock.advance(1_000);
    drafts.set("b", true);
    gate.whenOpen("reply", () => {
      opened += 1;
    });
    drafts.set("a", false);
    clock.advance(QUIET_MS);
    expect(opened).toBe(0);
    drafts.set("b", false);
    expect(opened).toBe(1);

    gate.foreground()();
    drafts.set("a", true);
    gate.whenOpen("reply", () => {
      opened += 1;
    });
    drafts.set("a", false);
    expect(opened).toBe(1);
    clock.advance(QUIET_MS);
    expect(opened).toBe(2);
  });

  it("for a side request is whenever no foreground request is there", () => {
    const { drafts, gate } = setup();
    let opened = 0;
    drafts.set("a", true);
    const ended = gate.foreground();
    expect(gate.admits("side")).toBe(false);
    gate.whenOpen("side", () => {
      opened += 1;
    });
    ended();
    expect([opened, gate.admits("side"), gate.admits("reply")]).toEqual([1, true, false]);
  });
});

describe("background replies in flight", () => {
  it("are stopped by each foreground request that arrives, until they end", () => {
    const { gate } = setup();
    const stopped: string[] = [];
    const a = gate.replying(() => stopped.push("a"));
    const b = gate.replying(() => stopped.push("b"));
    gate.foreground()();
    expect(stopped).toEqual(["a", "b"]);
    a();
    gate.foreground()();
    expect(stopped).toEqual(["a", "b", "b"]);
    b();
    gate.foreground()();
    expect(stopped).toHaveLength(3);
  });

  it("find the gate shut when they ask again as they are stopped", () => {
    const { gate } = setup();
    const seen: boolean[] = [];
    gate.replying(() => seen.push(gate.admits("reply")));
    gate.foreground();
    expect(seen).toEqual([false]);
  });

  it('are left to finish under "finish", and nothing new starts', () => {
    const { clock, gate } = setup("finish");
    let stops = 0;
    gate.replying(() => {
      stops += 1;
    });
    const ended = gate.foreground();
    expect([stops, gate.admits("reply")]).toEqual([0, false]);
    ended();
    expect(gate.admits("reply")).toBe(false);
    clock.advance(QUIET_MS);
    expect(gate.admits("reply")).toBe(true);
  });

  it('are left alone under "share", and nothing waits for time', () => {
    const { drafts, gate } = setup("share");
    let stops = 0;
    gate.replying(() => {
      stops += 1;
    });
    drafts.set("a", true);
    gate.foreground();
    expect([stops, gate.admits("reply"), gate.admits("side")]).toEqual([0, true, true]);
  });
});

describe("the behaviour", () => {
  it("is read at each decision", () => {
    const { clock, gate, setting } = setup("share");
    let stops = 0;
    let opened = 0;
    gate.replying(() => {
      stops += 1;
    });
    const first = gate.foreground();
    expect(stops).toBe(0);
    setting.behaviour = "stop";
    const second = gate.foreground();
    expect([stops, gate.admits("reply")]).toEqual([1, false]);
    gate.whenOpen("reply", () => {
      opened += 1;
    });
    setting.behaviour = "share";
    // The next decision is the end of a request, with another still there.
    second();
    expect(opened).toBe(1);
    first();
    expect(clock.timers).toBe(0);
  });

  it('is "stop" when there is none, when it is unknown, and when it cannot be read', async () => {
    const pool = {};
    const connection = { client: { endpoint: endpoint("http://127.0.0.1:1/v1") }, pool };
    const broken: (() => BackgroundBehaviour)[] = [
      () => undefined as unknown as BackgroundBehaviour,
      () => "nothing like it" as BackgroundBehaviour,
      () => {
        throw new Error("the settings file is broken");
      },
    ];
    for (const options of [{}, ...broken.map((behaviour) => ({ behaviour }))]) {
      const gate = new BackgroundGates({ clock: new FakeClock(), ...options }).of(connection);
      let stops = 0;
      gate.replying(() => {
        stops += 1;
      });
      gate.foreground();
      expect([stops, gate.admits("reply")]).toEqual([1, false]);
    }
  });
});

describe("waiting costs nothing that stays", () => {
  it("keeps no timer when nobody waits, and none for a wait that was cancelled", () => {
    const { clock, drafts, gate } = setup();
    gate.foreground()();
    drafts.set("a", true);
    expect(clock.timers).toBe(0);
    const cancel = gate.whenOpen("reply", () => {
      throw new Error("cancelled");
    });
    expect(clock.timers).toBe(1);
    cancel();
    cancel();
    expect(clock.timers).toBe(0);
    drafts.set("a", false);
    clock.advance(DRAFT_HOLD_MS);
  });

  it("does not keep the process alive", () => {
    const before = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const cancel = realGateClock.after(60_000, () => {});
    // An unref'd timer is not among what keeps the process running.
    expect(process.getActiveResourcesInfo().filter((r) => r === "Timeout").length).toBe(before);
    cancel();
  });
});

describe("the line for a server whose slots are not ours", () => {
  it("tells each its place, lets them all go when the gate opens, in order of arrival", async () => {
    const { clock, gate } = setup();
    const places: Record<string, number[]> = { a: [], b: [], c: [] };
    const went: string[] = [];
    const stops: string[] = [];
    const ends: (() => void)[] = [];
    const enter = (name: string, signal?: AbortSignal) =>
      gate
        .enter({
          kind: "reply",
          ...(signal === undefined ? {} : { signal }),
          onQueue: (place) => places[name]?.push(place),
          stop: () => stops.push(name),
        })
        .then((end) => {
          went.push(name);
          ends.push(end);
        });
    gate.foreground()();
    const controller = new AbortController();
    const a = enter("a", controller.signal);
    void enter("b");
    void enter("c");
    expect(places).toEqual({ a: [1], b: [2], c: [3] });
    controller.abort();
    await expect(a).rejects.toMatchObject({ name: "ModelError", kind: "aborted" });
    expect(places).toEqual({ a: [1], b: [2, 1], c: [3, 2] });
    clock.advance(QUIET_MS);
    await settle();
    expect(went).toEqual(["b", "c"]);

    // Both are in flight now, and both stop; one that has ended does not.
    ends[0]?.();
    gate.foreground()();
    expect(stops).toEqual(["c"]);
    await expect(gate.enter({ kind: "reply", signal: controller.signal })).rejects.toMatchObject({
      kind: "aborted",
    });
  });

  it("lets those who waited go before a newcomer when the behaviour changed meanwhile", async () => {
    const { gate, setting } = setup();
    const went: string[] = [];
    gate.foreground();
    void gate.enter({ kind: "reply" }).then(() => went.push("first"));
    setting.behaviour = "share";
    void gate.enter({ kind: "reply" }).then(() => went.push("second"));
    await settle();
    expect(went).toEqual(["first", "second"]);
  });
});

function endpoint(baseUrl: string): Endpoint {
  return {
    kind: "ollama",
    baseUrl,
    model: "m",
    contextWindow: 8_192,
    capabilities: { tools: true, vision: false, reasoning: false, cacheControl: false },
  };
}

describe("one gate per server", () => {
  const at = (url: string) => ({ client: { endpoint: endpoint(url) } });

  it("whatever the model, the path or the name for this machine", () => {
    const gates = new BackgroundGates({ clock: new FakeClock() });
    const gate = gates.of(at("http://localhost:11434/v1"));
    expect(gates.of(at("http://127.0.0.1:11434/v1/"))).toBe(gate);
    expect(gates.of(at("http://[::1]:11434/other"))).toBe(gate);
    expect(gates.of(at("http://127.0.0.1:1234/v1"))).not.toBe(gate);
    expect(gates.of(at("http://mac-studio.local:11434/v1"))).not.toBe(gate);
    expect(gates.of(at("not a url"))).toBe(gates.of(at("not a url")));
  });

  it("is its pool's, whatever address the server has now", () => {
    const gates = new BackgroundGates({ clock: new FakeClock() });
    const pool = { slots: [0] };
    const gate = gates.of({ ...at("http://127.0.0.1:5001/v1"), pool });
    expect(gates.of({ ...at("http://127.0.0.1:5002/v1"), pool })).toBe(gate);
    expect(gates.of({ ...at("http://127.0.0.1:5001/v1"), pool: { slots: [0] } })).not.toBe(gate);
  });

  it("is shared by side requests to the same server, and not by a helper model's", () => {
    const gates = new BackgroundGates({ clock: new FakeClock() });
    const main = { ...at("http://127.0.0.1:5001/v1"), pool: { slots: [0] } };
    expect(gates.ofSide(main)).toBe(gates.of(main));
    expect(gates.ofSide({ ...main, utility: at("http://127.0.0.1:5001/v1") })).toBe(gates.of(main));
    const helped = { ...main, utility: at("http://127.0.0.1:6001/v1") };
    expect(gates.ofSide(helped)).not.toBe(gates.of(helped));
    expect(gates.ofSide(helped)).toBe(gates.ofSide(helped));
  });
});
