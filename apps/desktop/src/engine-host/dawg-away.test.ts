/**
 * Phase 6, milestone 16: the engine host tells main of the work that goes on while the person is
 * away, on the mock engine's team "alone": how many runs are at work (Rex's), what work there is
 * when main asks (who works, who needs the person, whose messages wait, whose jobs are set), and
 * "Pause all" from the menu bar item; and the battery's hold, which starts nothing until the Mac is plugged in.
 */
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import type { ModelClient } from "@dawg/engine";
import { createClient, createMemoryTransportPair, type DawgRunInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALONE_IDS } from "../mock-engine/dawg-team.ts";
import { createMockEngine, type MockEngine } from "../mock-engine/index.ts";
import type { AwayState } from "../shared/away.ts";
import type { HostToMain } from "../shared/engine-host-messages.ts";
import { type DawgAway, watchAway } from "./dawg-away.ts";
import { createRealEngine } from "./real-engine.ts";

let mock: MockEngine | null = null;
let away: DawgAway | null = null;

afterEach(() => {
  away?.close();
  away = null;
  mock?.dispose();
  mock = null;
});

function start(): { engine: MockEngine; sent: HostToMain[] } {
  mock = createMockEngine({
    homeDir: "/Users/tester",
    speed: Number.POSITIVE_INFINITY,
    dawgs: "alone",
  });
  const engine = mock;
  const sent: HostToMain[] = [];
  away = watchAway({
    connect: (transport) => engine.connect(transport),
    send: (message) => sent.push(message),
    log: () => {},
  });
  return { engine, sent };
}

async function ask(sent: HostToMain[], requestId: string): Promise<AwayState> {
  away?.receive({ type: "away-ask", requestId });
  let found: AwayState | undefined;
  await vi.waitFor(() => {
    const answer = sent.find((m) => m.type === "away-state" && m.requestId === requestId);
    expect(answer).toBeDefined();
    if (answer?.type === "away-state") found = answer.state;
  });
  return found as AwayState;
}

async function window(engine: MockEngine) {
  const [clientEnd, engineEnd] = createMemoryTransportPair();
  engine.connect(engineEnd);
  const client = createClient(clientEnd, { timeoutMs: 0 });
  await client.initialize({ client: { name: "window", version: "0" }, capabilities: {} });
  return client;
}

describe("the work while the person is away, on the team alone", () => {
  it("counts the runs at work, and says what work there is when asked", async () => {
    const { sent } = start();
    await away?.ready;
    // Rex's run is at work.
    await vi.waitFor(() =>
      expect(sent.filter((m) => m.type === "dawg-working").at(-1)).toEqual({
        type: "dawg-working",
        runs: 1,
      }),
    );
    const state = await ask(sent, "a1");
    expect(state.running).toEqual([{ dawgId: ALONE_IDS.rex, name: "Rex" }]);
    expect(state.working).toMatchObject([{ dawgId: ALONE_IDS.rex, name: "Rex" }]);
    expect(state.working[0]?.runId).toMatch(/^r-/);
    // Scout's run waits on the person; its message stays in the inbox until its report.
    expect(state.needs).toMatchObject([{ dawgId: ALONE_IDS.scout, line: "open a new site" }]);
    expect(state.needs[0]?.runId).toMatch(/^r-/);
    expect(state.waiting.map(({ dawgId }) => dawgId)).toContain(ALONE_IDS.scout);
    expect(state.pauseAll).toBe(false);
  });

  it("counts the jobs that run while Dawg Code is open, never a paused one (milestone 15)", async () => {
    const { engine, sent } = start();
    await away?.ready;
    const rex = { dawgId: ALONE_IDS.rex, name: "Rex" };
    const moose = { dawgId: ALONE_IDS.moose, name: "Moose" };
    // Milestone 18: Biscuit's three start on an event, and have no next time.
    const biscuit = { dawgId: ALONE_IDS.biscuit, name: "Biscuit", count: 3 };
    const byName = (state: AwayState) =>
      state.jobs.toSorted((a, b) => a.name.localeCompare(b.name, "en"));
    // Of Rex's three, one is paused.
    expect(byName(await ask(sent, "j1"))).toEqual([
      biscuit,
      { ...moose, count: 1 },
      { ...rex, count: 2 },
    ]);
    const client = await window(engine);
    const { jobs } = await client.request("dawg.jobs", { dawgId: moose.dawgId });
    const jobId = jobs[0]?.id as string;
    await client.request("dawg.job.update", { dawgId: moose.dawgId, jobId, paused: true });
    expect(byName(await ask(sent, "j2"))).toEqual([biscuit, { ...rex, count: 2 }]);
    // A paused dawg's run neither way, nor any under "Pause all".
    await client.request("dawg.job.update", { dawgId: moose.dawgId, jobId, paused: false });
    await client.request("dawg.update", { dawgId: rex.dawgId, paused: true });
    expect(byName(await ask(sent, "j3"))).toEqual([biscuit, { ...moose, count: 1 }]);
    const onEvent = await client.request("dawg.jobs", { dawgId: biscuit.dawgId });
    await client.request("dawg.job.update", {
      dawgId: biscuit.dawgId,
      jobId: onEvent.jobs[0]?.id as string,
      paused: true,
    });
    expect(byName(await ask(sent, "j5"))).toEqual([
      { ...biscuit, count: 2 },
      { ...moose, count: 1 },
    ]);
    await client.request("dawg.setSettings", { pauseAll: true });
    expect((await ask(sent, "j4")).jobs).toEqual([]);
  });

  it("pauses and resumes all dawgs from the menu bar item, stopping the run at work", async () => {
    const { engine, sent } = start();
    await away?.ready;
    away?.receive({ type: "dawg-pause-all", on: true });
    const client = await window(engine);
    await vi.waitFor(async () =>
      expect((await client.request("dawg.settings", {})).settings.pauseAll).toBe(true),
    );
    await vi.waitFor(() =>
      expect(sent.filter((m) => m.type === "dawg-working").at(-1)).toEqual({
        type: "dawg-working",
        runs: 0,
      }),
    );
    expect((await ask(sent, "a2")).pauseAll).toBe(true);
    away?.receive({ type: "dawg-pause-all", on: false });
    await vi.waitFor(async () =>
      expect((await client.request("dawg.settings", {})).settings.pauseAll).toBe(false),
    );
  });
});

describe("while another process runs the dawgs' work, on the real engine", () => {
  it("names none of it as stopped by quitting here, until this process hosts", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dawg-away-host-"));
    const dataRoot = path.join(root, "data");
    const dawgs = path.join(dataRoot, "dawgs");
    // A terminal's `dawg dawgs host`, as its lock shows it: this test's own parent lives.
    await mkdir(dawgs, { recursive: true });
    const lock = path.join(dawgs, "host.lock");
    await writeFile(
      lock,
      JSON.stringify({
        pid: process.ppid,
        hostname: hostname(),
        // Since the machine started: an older lock is an earlier boot's, and nobody holds it.
        since: new Date().toISOString(),
        token: "held-elsewhere",
        by: "terminal",
      }),
    );
    const hosted = createRealEngine({
      dataRoot,
      homeDir: path.join(root, "home"),
      ripgrepPath: null,
      send: () => {},
      log: () => {},
    });
    try {
      const { dawg } = await hosted.engine.dawgs.store
        .create({ name: "Rex", role: "Researcher", description: "Finds things." })
        .then(({ record }) => ({ dawg: record }));
      // On battery, so the message still waits once this process hosts.
      hosted.engine.runner.holdForBattery(true);
      await hosted.engine.runner.send(dawg.id, "Read the notes.");
      await hosted.engine.runner.jobs.make(dawg.id, {
        name: "Weekly check",
        cron: "0 9 * * 1",
        prompt: "Check the notes.",
        recurring: true,
        mode: "default",
        sessionId: "s-approved",
        replaces: null,
      });
      // Milestone 18: and one that starts on an event, which is a job as much.
      await mkdir(path.join(dawgs, dawg.id, "home"), { recursive: true, mode: 0o700 });
      await hosted.engine.runner.triggers.make(dawg.id, {
        name: "New files",
        event: { kind: "folder", own: true, path: "" },
        prompt: "Read what is new.",
        mode: "default",
        sessionId: "s-approved",
        replaces: null,
      });
      const sent: HostToMain[] = [];
      away = watchAway({
        connect: (transport) => hosted.connect(transport),
        send: (message) => sent.push(message),
        log: () => {},
      });
      const elsewhere = await ask(sent, "h1");
      expect(elsewhere).toMatchObject({ running: [], waiting: [], jobs: [] });
      // The terminal's process is gone: this one takes the lock, and the message is its to run.
      await rm(lock);
      await vi.waitFor(
        async () => expect((await hosted.engine.runner.hostInfo()).here).toBe(true),
        { timeout: 15_000 },
      );
      const one = [{ dawgId: dawg.id, name: "Rex", count: 1 }];
      const two = [{ dawgId: dawg.id, name: "Rex", count: 2 }];
      expect(await ask(sent, "h2")).toMatchObject({ waiting: one, jobs: two });
    } finally {
      away?.close();
      away = null;
      await hosted.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("a run a terminal works on itself, on the real engine (milestone 19)", () => {
  it("is not what quitting stops, nor counted as at work here, though this process hosts", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dawg-away-wait-"));
    const dataRoot = path.join(root, "data");
    const hosted = createRealEngine({
      dataRoot,
      homeDir: path.join(root, "home"),
      ripgrepPath: null,
      send: () => {},
      log: () => {},
    });
    try {
      const { dawgs, runner } = hosted.engine;
      const { record } = await dawgs.store.create({
        name: "Rex",
        role: "Researcher",
        description: "Finds things.",
      });
      // Held back here, so this process starts nothing while the test arranges the terminal's run.
      runner.holdForBattery(true);
      const left = await runner.send(record.id, "Read the notes.");
      const inbox = path.join(dataRoot, "dawgs", record.id, "inbox");
      // `dawg dawgs send --wait` at work on it: it holds the inbox, and says the run has begun.
      const since = new Date().toISOString();
      const held = { pid: process.ppid, hostname: hostname(), since, token: "a-terminal" };
      await writeFile(path.join(inbox, "run.lock"), JSON.stringify(held));
      const run = { v: 1, startedAt: Date.now(), workMs: 0 };
      const started = { ...run, sessionId: "s-terminal", by: held.token };
      await writeFile(path.join(inbox, `${left.runId}.started.json`), JSON.stringify(started));
      await vi.waitFor(async () => expect((await runner.hostInfo()).here).toBe(true), {
        timeout: 15_000,
      });
      const sent: HostToMain[] = [];
      away = watchAway({
        connect: (transport) => hosted.connect(transport),
        send: (message) => sent.push(message),
        log: () => {},
      });
      await away.ready;
      const state = await ask(sent, "w1");
      expect(state).toMatchObject({ running: [], waiting: [], jobs: [] });
      // Milestone 18: a job on an event is this process's to watch for, so quitting stops that; the
      // terminal's run still goes on.
      await mkdir(path.join(dataRoot, "dawgs", record.id, "home"), { recursive: true });
      await runner.triggers.make(record.id, {
        name: "New files",
        event: { kind: "folder", own: true, path: "" },
        prompt: "Read what is new.",
        mode: "default",
        sessionId: "s-approved",
        replaces: null,
      });
      const set = [{ dawgId: record.id, name: "Rex", count: 1 }];
      expect(await ask(sent, "w0")).toMatchObject({ running: [], waiting: [], jobs: set });
      // The menu still says that it works.
      expect(state.working).toMatchObject([{ dawgId: record.id, runId: left.runId }]);
      expect(sent.filter((m) => m.type === "dawg-working").at(-1)).toMatchObject({ runs: 0 });
      // Second look: one of this process's own, left waiting on the person when dawg-code last
      // closed, is beside it: that one is not the terminal's, and quitting leaves it waiting.
      const parked = await runner.send(record.id, "Ask me first.");
      const session = path.join(dataRoot, "dawgs", record.id, "runs", "s-parked");
      await mkdir(session, { recursive: true });
      await writeFile(path.join(session, "runtime.json"), '{"waitingOn":"permission"}');
      const earlier = { ...run, sessionId: "s-parked", by: "dawg-code-before" };
      await writeFile(path.join(inbox, `${parked.runId}.started.json`), JSON.stringify(earlier));
      const beside = await ask(sent, "w2");
      expect(beside.waiting).toEqual([{ dawgId: record.id, name: "Rex", count: 1 }]);
      expect(beside.running).toEqual([]);
      // And one cut off at work, which waits for nobody but this process.
      await rm(path.join(session, "runtime.json"));
      expect((await ask(sent, "w3")).running).toEqual([{ dawgId: record.id, name: "Rex" }]);
      // Let go of by a process that died, it is this one's to carry on.
      await rm(path.join(inbox, "run.lock"));
      const now = await runner.runs(record.id);
      expect(now.map(({ elsewhere }) => elsewhere)).toEqual([undefined, undefined]);
    } finally {
      away?.close();
      away = null;
      await hosted.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("a run at work here, on the real engine (review)", () => {
  it("is what quitting stops, though another process has the host lock now", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dawg-away-lost-"));
    let asked = false;
    const hosted = createRealEngine({
      dataRoot: path.join(root, "data"),
      homeDir: path.join(root, "home"),
      ripgrepPath: null,
      log: () => {},
      send: (message) => {
        if (message.type !== "model-request") return;
        const endpoint = {
          kind: "remote" as const,
          baseUrl: "http://127.0.0.1:9/v1",
          model: "served-name",
          contextWindow: 32_768,
          capabilities: { tools: true, vision: false, reasoning: false, cacheControl: false },
        };
        const { requestId } = message;
        const grant = { modelId: "remote:x/served-name", endpoint, generation: 1 };
        queueMicrotask(() => hosted.receive({ type: "model-grant", requestId, grant }));
      },
      // A reply that never comes, until it is stopped.
      createClient: (endpoint): ModelClient => ({
        endpoint,
        stream: ({ signal }) => ({
          [Symbol.asyncIterator]: () => ({
            next: () => {
              asked = true;
              return new Promise((_resolve, reject) => {
                signal?.addEventListener("abort", () => reject(new Error("stopped")));
              });
            },
          }),
        }),
        countTokens: async () => null,
      }),
    });
    try {
      const { runner, dawgs } = hosted.engine;
      const { record } = await dawgs.store.create({
        name: "Rex",
        role: "Researcher",
        description: "Finds things.",
      });
      const sent: HostToMain[] = [];
      away = watchAway({
        connect: (transport) => hosted.connect(transport),
        send: (message) => sent.push(message),
        log: () => {},
      });
      await away.ready;
      await runner.send(record.id, "Read the notes.");
      await vi.waitFor(() => expect(asked).toBe(true), { timeout: 15_000 });
      // Another process's lock in this one's place, in one step; the runner has not looked since.
      const { file } = runner.hostLock;
      await writeFile(
        `${file}.new`,
        JSON.stringify({
          pid: process.ppid,
          hostname: hostname(),
          since: new Date().toISOString(),
          token: "other",
          by: "terminal",
        }),
      );
      const stillAtWork = (await runner.runs(record.id))[0]?.status;
      await rename(`${file}.new`, file);
      const state = await ask(sent, "l1");
      expect(stillAtWork).toBe("working");
      expect(state.running).toEqual([{ dawgId: record.id, name: "Rex" }]);
      // And then it stops, as a host that lost its lock does: nothing is left for a quit to stop.
      await vi.waitFor(
        async () => expect((await ask(sent, `l${sent.length}`)).running).toEqual([]),
        {
          timeout: 15_000,
        },
      );
    } finally {
      away?.close();
      away = null;
      await hosted.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the battery's hold, in the mock engine", () => {
  it("starts nothing by itself until the Mac is plugged in, and says so", async () => {
    const { engine } = start();
    const client = await window(engine);
    engine.holdForBattery?.(true);
    expect((await client.request("dawg.settings", {})).host).toEqual({
      here: true,
      holder: null,
      problem: null,
      onBattery: true,
    });
    // Moose is neither paused nor at work: its message waits on the battery alone.
    const sent = await client.request("dawg.send", {
      dawgId: ALONE_IDS.moose,
      message: "Look at the open issues.",
    });
    const status = async (dawgId: string, runId: string) =>
      (await client.request("dawg.runs", { dawgId })).runs.find(
        (one: DawgRunInfo) => one.runId === runId,
      )?.status;
    expect(await status(ALONE_IDS.moose, sent.run.runId)).toBe("queued");
    engine.holdForBattery?.(false);
    await vi.waitFor(async () =>
      expect(await status(ALONE_IDS.moose, sent.run.runId)).not.toBe("queued"),
    );
  });
});
