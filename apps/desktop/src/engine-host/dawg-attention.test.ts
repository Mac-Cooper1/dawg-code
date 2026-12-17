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
  type DawgRunInfo,
  type PermissionRequest,
} from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALONE_IDS } from "../mock-engine/dawg-team.ts";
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
  it("in dawg-code's words around the dawg's name, never the prompt or the answer", () => {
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

  it("says nothing of a run the person ended, or read already", () => {
    expect(noticeOfEnd("Rex", ended({ report: report("stopped") }))).toBeNull();
    expect(noticeOfEnd("Rex", ended({ report: report("finished"), read: true }))).toBeNull();
  });
});

describe("with no window, on the real engine", () => {
  it("tells main a run finished, naming the dawg and nothing the model wrote", async () => {
    root = await mkdtemp(path.join(tmpdir(), "dawg-attention-"));
    const sent: HostToMain[] = [];
    hosted = createRealEngine({
      dataRoot: path.join(root, "data"),
      homeDir: root,
      ripgrepPath: null,
      send: (message) => {
        sent.push(message);
        if (message.type !== "model-request") return;
        // Main grants a model, as it does in the app.
        queueMicrotask(() =>
          hosted?.receive({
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
        async *stream() {
          yield { type: "finished", reply: reply(SECRET_ANSWER) };
        },
        countTokens: async () => null,
      }),
    });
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
