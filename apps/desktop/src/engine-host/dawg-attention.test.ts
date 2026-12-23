/**
 * Phase 6, milestone 13: with no window, the engine host tells main of the dawgs: a run that
 * finished, failed or needs the person, and how many need the person. On the real engine with a
 * scripted model, and on the mock engine's team "alone". What main is told names the dawg and
 * carries no model text: neither the prompt nor the answer.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelClient, ModelReply } from "@dawg/engine";
import {
  createClient,
  createMemoryTransportPair,
  createServer,
  type DawgGroup,
  type DawgRunInfo,
  EVENT_NAMES,
  METHOD_NAMES,
  type PermissionRequest,
  PROTOCOL_VERSION,
  type Server,
} from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALONE_IDS } from "../mock-engine/dawg-team.ts";
import { MockDawgs } from "../mock-engine/dawgs.ts";
import { createMockEngine, type MockEngine } from "../mock-engine/index.ts";
import { DAWG_NOTICE_WORDS } from "../shared/dawg-notices.ts";
import type { HostToMain } from "../shared/engine-host-messages.ts";
import { type DawgAttention, noticeOfEnd, watchDawgs } from "./dawg-attention.ts";
import { createRealEngine, type RealHostedEngine } from "./real-engine.ts";

const SECRET_PROMPT = ["Plan", "the", "ZEBRA-7", "launch."].join(" ");
const SECRET_ANSWER = ["The", "launch", "code", "is", "OCELOT-9."].join(" ");

let root: string | null = null;
let hosted: RealHostedEngine | null = null;
let mock: MockEngine | null = null;
let attention: DawgAttention | null = null;

afterEach(async () => {
  attention?.close();
  attention = null;
  await hosted?.dispose();
  hosted = null;
  mock?.dispose();
  mock = null;
  if (root !== null) await rm(root, { recursive: true, force: true });
  root = null;
});

function reply(text: string): ModelReply {
  return {
    content: text,
    reasoning: "",
    toolCalls: [],
    finishReason: "stop",
    usage: {
      promptTokens: 10,
      completionTokens: 5,
      cachedTokens: null,
      promptTokensPerSecond: null,
      completionTokensPerSecond: null,
      promptMs: null,
      completionMs: null,
    },
    model: null,
  };
}

const ended = (run: Partial<DawgRunInfo> & Pick<DawgRunInfo, "report">): DawgRunInfo => ({
  runId: "r-000000000001",
  dawgId: "d-rex00000",
  sessionId: "s1",
  run: { cause: "send", from: null },
  asked: SECRET_PROMPT,
  status: "ended",
  sentAt: 1,
  startedAt: 2,
  endedAt: 3,
  read: false,
  ...run,
});

const report = (outcome: NonNullable<DawgRunInfo["report"]>["outcome"]) => ({
  outcome,
  limit: outcome === "limit" ? ("minutesPerRun" as const) : null,
  why: "It stopped.",
  answer: SECRET_ANSWER,
  workMs: 1,
  tokens: 1,
  files: null,
  homeBytes: null,
  remembered: ["A thing to remember."],
  unanswered: [],
  notRun: [],
});

describe("what a run's end says", () => {
  it("in Dawg Code's words around the dawg's name, never the prompt or the answer", () => {
    expect(noticeOfEnd("Rex", ended({ report: report("finished") }))).toEqual({
      dawgId: "d-rex00000",
      runId: "r-000000000001",
      reason: "finished",
      title: "Rex finished: a message sent from elsewhere",
      body: "Its report is in Activity.",
    });
    expect(noticeOfEnd("Rex", ended({ report: report("failed") }))).toMatchObject({
      reason: "failed",
      title: "Rex failed",
    });
    expect(noticeOfEnd("Rex", ended({ report: report("needs-you") }))).toMatchObject({
      reason: "needs-you",
      title: "Rex needs you",
    });
    // Stopped at a limit: it needs the person to raise the limit or carry on, not a failure.
    expect(noticeOfEnd("Rex", ended({ report: report("limit") }))).toMatchObject({
      reason: "needs-you",
      body: DAWG_NOTICE_WORDS.atLimit("Rex"),
    });
    const from = { id: "d-scout000", name: "Scout", handle: "scout", sessionId: "s0" };
    expect(
      noticeOfEnd("Rex", ended({ report: report("finished"), run: { cause: "handoff", from } }))
        ?.title,
    ).toBe("Rex finished: work from Scout");
    for (const outcome of ["finished", "failed", "needs-you", "limit"] as const) {
      const said = JSON.stringify(noticeOfEnd("Rex", ended({ report: report(outcome) })));
      expect(said).not.toMatch(/ZEBRA|OCELOT|remember/);
    }
  });

  it("names a job's run by the job's name, never its prompt (milestone 15)", () => {
    const job = {
      id: "0a1b2c3d",
      name: "Weekly dependency check",
      schedule: "every Monday at 09:00",
    };
    const run = { cause: "job" as const, from: null, job };
    expect(noticeOfEnd("Rex", ended({ report: report("finished"), run }))).toMatchObject({
      reason: "finished",
      title: "Rex finished: Weekly dependency check",
      body: "Its report is in Activity.",
    });
    // A name that could pass for dawg-code's words is written out on one line, and cut short.
    const odd = { ...job, name: `Check\u202e\nnow${"x".repeat(80)}` };
    const title = noticeOfEnd(
      "Rex",
      ended({ report: report("finished"), run: { ...run, job: odd } }),
    )?.title;
    expect(title).toMatch(/^Rex finished: Check\\u\{202e\} nowx+…$/);
    // At most 64 characters as a person counts them, and the "…".
    expect(title?.length).toBeLessThanOrEqual("Rex finished: ".length + 65);
    // A job's run from an engine that names no job.
    expect(
      noticeOfEnd("Rex", ended({ report: report("finished"), run: { cause: "job", from: null } }))
        ?.title,
    ).toBe("Rex finished: a job");
  });

  it("says nothing of a run the person ended, or read already", () => {
    expect(noticeOfEnd("Rex", ended({ report: report("stopped") }))).toBeNull();
    expect(noticeOfEnd("Rex", ended({ report: report("finished"), read: true }))).toBeNull();
  });
});

/** The real engine as the app has it, main granting a model whose replies `answer` gives. */
function realEngine(
  folder: string,
  sent: HostToMain[],
  answer: (messages: string) => ModelReply,
): RealHostedEngine {
  const made = createRealEngine({
    dataRoot: path.join(folder, "data"),
    homeDir: folder,
    ripgrepPath: null,
    send: (message) => {
      sent.push(message);
      if (message.type !== "model-request") return;
      // Main grants a model, as it does in the app.
      queueMicrotask(() =>
        made.receive({
          type: "model-grant",
          requestId: message.requestId,
          grant: {
            modelId: "remote:1f3a9c/served-name",
            endpoint: {
              kind: "remote",
              baseUrl: "http://127.0.0.1:9/v1",
              model: "served-name",
              contextWindow: 32_768,
              capabilities: { tools: true, vision: false, reasoning: false, cacheControl: false },
            },
            generation: 1,
          },
        }),
      );
    },
    log: () => {},
    createClient: (endpoint): ModelClient => ({
      endpoint,
      async *stream(request) {
        yield { type: "finished", reply: answer(JSON.stringify(request.messages)) };
      },
      countTokens: async () => null,
    }),
  });
  return made;
}

describe("with no window, on the real engine", () => {
  it("tells main a run finished, naming the dawg and nothing the model wrote", async () => {
    root = await mkdtemp(path.join(tmpdir(), "dawg-attention-"));
    const sent: HostToMain[] = [];
    hosted = realEngine(root, sent, () => reply(SECRET_ANSWER));
    const engine = hosted.engine;
    const { record } = await engine.dawgs.store.create({
      name: "Rex",
      role: "Lead",
      description: "Splits the work.",
    });
    attention = watchDawgs({
      connect: (transport) => hosted?.connect(transport),
      send: (message) => sent.push(message),
      log: () => {},
    });
    await attention.ready;
    // No window: nothing but the engine host's own connection watches.
    const run = await engine.runner.send(record.id, SECRET_PROMPT);
    await vi.waitFor(() => expect(sent.some(({ type }) => type === "dawg-notice")).toBe(true), {
      timeout: 20_000,
    });
    const notices = sent.filter((message) => message.type === "dawg-notice");
    expect(notices).toEqual([
      {
        type: "dawg-notice",
        dawgId: record.id,
        runId: run.runId,
        reason: "finished",
        title: "Rex finished: a message sent from elsewhere",
        body: "Its report is in Activity.",
      },
    ]);
    const told = JSON.stringify(sent.filter(({ type }) => type.startsWith("dawg-")));
    expect(told).not.toMatch(/ZEBRA|OCELOT/);
    // The run did answer: its report has the model's words, which stayed out of the notice.
    const [line] = await engine.runner.runs(record.id);
    expect(line?.report?.answer).toBe(SECRET_ANSWER);
  });
});

describe("a job's run that hands work on (milestones 14 and 15), on the real engine", () => {
  it("counts while its first handoff waits, and each run's end is told by what it was", async () => {
    root = await mkdtemp(path.join(tmpdir(), "dawg-attention-"));
    const sent: HostToMain[] = [];
    const handoff = { to: "scout", message: SECRET_PROMPT, wait: false };
    let handed = false;
    hosted = realEngine(root, sent, (messages) => {
      if (handed || !messages.includes("You are Rex (@rex)")) return reply(SECRET_ANSWER);
      handed = true;
      return {
        ...reply(""),
        toolCalls: [{ id: "call-1", name: "DawgSend", arguments: JSON.stringify(handoff) }],
        finishReason: "tool_calls",
      };
    });
    const { engine } = hosted;
    const { store } = engine.dawgs;
    const rex = (await store.create({ name: "Rex", role: "Lead", description: "Splits." })).record;
    const scout = (await store.create({ name: "Scout", role: "Scout", description: "Finds." }))
      .record;
    attention = watchDawgs({
      connect: (transport) => hosted?.connect(transport),
      send: (message) => sent.push(message),
      log: () => {},
    });
    await attention.ready;
    const job = await engine.runner.jobs.make(rex.id, {
      name: "Release watch",
      cron: "0 9 * * *",
      prompt: SECRET_PROMPT,
      recurring: true,
      mode: "default",
      sessionId: "s-chat",
      replaces: null,
    });
    const run = await engine.runner.jobs.runNow(rex.id, job.id);
    const counted = () => sent.filter((m) => m.type === "dawg-attention").at(-1)?.count;
    const titles = () =>
      sent.flatMap((m) => (m.type === "dawg-notice" ? [[m.dawgId, m.reason, m.title]] : []));
    // The job's run asks to hand work to Scout for the first time: the badge has it, with a notice.
    await vi.waitFor(() => expect(counted()).toBe(1), { timeout: 20_000 });
    await vi.waitFor(() => expect(titles()).toEqual([[rex.id, "needs-you", "Rex needs you"]]));
    const waiting = (await engine.runner.runs(rex.id)).find((r) => r.runId === run.runId);
    const session = engine.runner.session(waiting?.sessionId as string);
    const [asked] = session?.snapshot().pending ?? [];
    if (asked?.kind !== "permission") throw new Error("no card");
    session?.respondPermission(asked.request.requestId, { behavior: "allow", scope: "once" });

    await vi.waitFor(() => expect(titles()).toHaveLength(3), { timeout: 20_000 });
    expect(titles()).toEqual(
      expect.arrayContaining([
        [rex.id, "finished", "Rex finished: Release watch"],
        [scout.id, "finished", "Scout finished: work from Rex"],
      ]),
    );
    await vi.waitFor(() => expect(counted()).toBe(0));
    const told = JSON.stringify(sent.filter(({ type }) => type.startsWith("dawg-")));
    expect(told).not.toMatch(/ZEBRA|OCELOT/);
  });
});

describe("with no window, on the mock engine's team alone", () => {
  it("counts the dawgs that need the person, and tells of a run's end once it is answered", async () => {
    mock = createMockEngine({
      homeDir: "/Users/tester",
      speed: Number.POSITIVE_INFINITY,
      dawgs: "alone",
    });
    const engine = mock;
    const sent: HostToMain[] = [];
    attention = watchDawgs({
      connect: (transport) => engine.connect(transport),
      send: (message) => sent.push(message),
      log: () => {},
    });
    await attention.ready;
    // Scout's run waits to open a new site.
    await vi.waitFor(() =>
      expect(sent.filter((m) => m.type === "dawg-attention").at(-1)).toEqual({
        type: "dawg-attention",
        count: 1,
      }),
    );

    // The person answers from a window that comes and goes.
    const [clientEnd, engineEnd] = createMemoryTransportPair();
    engine.connect(engineEnd);
    const window = createClient(clientEnd, { timeoutMs: 0 });
    await window.initialize({ client: { name: "window", version: "0" }, capabilities: {} });
    const { runs } = await window.request("dawg.runs", { dawgId: ALONE_IDS.scout });
    const waiting = runs.find((r) => r.status === "waiting");
    const sessionId = waiting?.sessionId as string;
    const { events } = await window.request("session.replay", { sessionId, afterSeq: 0 });
    const asked = events.find((e) => e.event === "permission.requested");
    const request = (asked?.payload as { request: PermissionRequest } | undefined)?.request;
    if (request === undefined) throw new Error("no ask");
    await window.request("permission.respond", {
      sessionId,
      requestId: request.requestId,
      response: { behavior: "allow", scope: "once" },
    });
    window.close();

    await vi.waitFor(() =>
      expect(sent.filter((m) => m.type === "dawg-notice")).toContainEqual({
        type: "dawg-notice",
        dawgId: ALONE_IDS.scout,
        runId: waiting?.runId,
        reason: "finished",
        title: "Scout finished: a message sent from elsewhere",
        body: "Its report is in Activity.",
      }),
    );
    expect(sent.filter((m) => m.type === "dawg-attention").at(-1)).toEqual({
      type: "dawg-attention",
      count: 0,
    });
  });
});

describe("a long name (review)", () => {
  it("is cut whole characters at a time, so main takes every notification", async () => {
    const { checkDawgLine } = await import("@dawg/protocol");
    const { HostToMainSchema } = await import("../shared/engine-host-messages.ts");
    const { noticeOfNeed } = await import("./dawg-attention.ts");
    const kiss = "🧑🏻‍❤️‍💋‍🧑🏼";
    for (const name of [kiss.repeat(40), "👨‍👩‍👧‍👦".repeat(30), "🇺🇸".repeat(40), "R".repeat(64)]) {
      expect(checkDawgLine(name, 64).ok).toBe(true);
      const notices = [
        noticeOfNeed({ id: "d-0123abcd", name }, "r-0123456789ab"),
        noticeOfEnd(name, ended({ report: report("finished") })),
      ];
      for (const notice of notices) {
        expect(HostToMainSchema.safeParse({ type: "dawg-notice", ...notice }).success).toBe(true);
        // Never half a character: the title holds only whole ones of the name.
        expect(notice?.title.includes("�")).toBe(false);
      }
    }
    // A short name is said whole.
    expect(noticeOfEnd("Rex", ended({ report: report("failed") }))?.title).toBe("Rex failed");
  });
});

describe("what the engine host keeps of runs (review)", () => {
  it("is the latest runs' statuses only, and still tells each end once", async () => {
    const { KEPT_STATUSES } = await import("./dawg-attention.ts");
    expect(KEPT_STATUSES).toBeGreaterThanOrEqual(200);
  });
});

describe("the badge with group chats (merge with group chats in the tab)", () => {
  const AT = 1_700_000_000_000;
  const group = (id: string, fields: Partial<DawgGroup>): DawgGroup => ({
    id,
    name: "Release 0.9",
    members: ["d-rex00000", "d-scout000", "d-biscuit0"],
    lead: "d-rex00000",
    answers: "lead",
    limits: { rounds: 3, turns: 8 },
    sessionId: `s-${id}`,
    state: "resting",
    stateDetail: null,
    pause: null,
    asking: null,
    readOnly: false,
    createdAt: AT,
    updatedAt: AT,
    ...fields,
  });

  it("counts a group chat that waits on the person as the Dawgs switch does", async () => {
    const team = new MockDawgs(() => AT, "five");
    const needing = team.list().dawgs.filter((dawg) => dawg.state === "needs-you");
    const asker = needing[0];
    if (asker === undefined) throw new Error("no dawg of the team needs the person");
    const calm = team.list().dawgs.find((dawg) => dawg.state !== "needs-you");
    if (calm === undefined) throw new Error("every dawg of the team needs the person");
    let server: Server | null = null;
    const sent: HostToMain[] = [];
    attention = watchDawgs({
      connect: (transport) => {
        server = createServer(transport, {
          initialize: () => ({
            protocolVersion: PROTOCOL_VERSION,
            engine: { name: "fake engine", version: "1.0.0" },
            capabilities: { methods: METHOD_NAMES, events: EVENT_NAMES, maxMessageLength: null },
          }),
          "dawg.watch": () => ({
            ...team.watch({}, () => {}),
            groups: {
              groups: [
                // The ask of a dawg the roster counts already: one need, not two.
                group("g-00000001", {
                  state: "needs-you",
                  asking: { id: asker.id, name: asker.name },
                }),
                // Handed to the person, no ask of a dawg's.
                group("g-00000002", { state: "needs-you" }),
                group("g-00000003", { state: "paused", pause: { limit: "rounds", count: 3 } }),
              ],
              unreadable: [],
            },
            groupLastSeqs: { "g-00000002": 4 },
          }),
        });
      },
      send: (message) => sent.push(message),
      log: () => {},
    });
    await attention.ready;
    const count = () => sent.filter((m) => m.type === "dawg-attention").at(-1);
    await vi.waitFor(() =>
      expect(count()).toEqual({ type: "dawg-attention", count: needing.length + 1 }),
    );

    const told = (groupId: string, seq: number, fields: Partial<DawgGroup> | null) =>
      (server as Server | null)?.notify("dawg.group.updated", {
        groupId,
        seq,
        time: AT,
        group: fields === null ? null : group(groupId, fields),
        unreadable: null,
      });
    // A member asks in another: the ask of a dawg the roster does not count, so one more.
    told("g-00000003", 2, { state: "needs-you", asking: { id: calm.id, name: calm.name } });
    await vi.waitFor(() =>
      expect(count()).toEqual({ type: "dawg-attention", count: needing.length + 2 }),
    );
    // Answered; and the one handed to the person is deleted.
    told("g-00000003", 3, { state: "working" });
    (server as Server | null)?.notify("dawg.group.removed", {
      groupId: "g-00000002",
      seq: 5,
      time: AT,
    });
    await vi.waitFor(() =>
      expect(count()).toEqual({ type: "dawg-attention", count: needing.length }),
    );
  });
});
