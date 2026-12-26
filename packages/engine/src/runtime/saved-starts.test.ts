/**
 * Saved starts in a session (../model/starts.ts): which requests are prepared, on which slot, and
 * what the person is told. The rule for when a start is read, saved or restored is the store's
 * (@dawg/models), which these tests stand in for. A new session's start is read before its first
 * turn (./early-start.test.ts); here that is off, so each turn finds its start as after a resume.
 */
import { stalled, text, toolCall } from "@dawg/mock-model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelClient } from "../contracts/model.ts";
import { createModelClient } from "../model/index.ts";
import type { SavedStarts, StartRequest } from "../model/starts.ts";
import { fakeCompactor } from "./__fixtures__/fakes.ts";
import { type Harness, type HarnessOptions, startHarness } from "./__fixtures__/harness.ts";
import type { LoggedEvent } from "./event-log.ts";
import type { ModelConnection } from "./types.ts";

let h: Harness | null = null;
beforeEach(() => {
  vi.stubEnv("DAWG_EARLY_START", "0");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  expect(h?.problems ?? []).toEqual([]);
  expect(h?.mock.unanswered ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const READING = "Reading its instructions for the first time. Later chats start sooner.";
/** Instructions long enough for a start worth saving. */
const FILES = { "CLAUDE.md": "Keep it short.\n".repeat(700) };

/** Reads a start the first time it is asked for, as the store does for one it has no file for. */
function firstTimeOnly() {
  const asked: StartRequest[] = [];
  const seen = new Set<string | null>([null]);
  const starts: SavedStarts = {
    async prepare(request) {
      asked.push(request);
      if (seen.has(request.start)) return "none";
      request.onState?.("reading");
      try {
        await request.read();
        seen.add(request.start);
        return "saved";
      } catch {
        return "none";
      } finally {
        request.onState?.(null);
      }
    },
  };
  return { starts, asked };
}

async function start(
  options: HarnessOptions,
  connect: (client: ModelClient) => Partial<ModelConnection>,
) {
  const harness = await startHarness({ files: FILES, ...options });
  h = harness;
  const client = createModelClient(harness.mock.endpoint);
  const connection: ModelConnection = { client, ...connect(client) };
  return { harness, engine: harness.newEngine({ models: { connect: async () => connection } }) };
}

interface Body {
  id_slot?: number;
  max_tokens?: number;
  messages: { role: string }[];
}
const bodies = (harness: Harness) => harness.mock.chatRequests.map((r) => r.body as Body);
const roles = (body: Body | undefined) => body?.messages.map((m) => m.role);
const messages = (harness: Harness, id: string) =>
  harness.ofType(id, "session.status").map((e) => e.payload.message);

describe("a session on a server with saved starts", () => {
  it("prepares conversation requests on their slot, never side requests, and says why it is slow", async () => {
    const { starts, asked } = firstTimeOnly();
    const { harness, engine } = await start(
      {
        engine: { generateTitles: true, compactor: fakeCompactor({ useModel: true }) },
        script: {
          replies: [
            text("x"),
            toolCall("Glob", { pattern: "*.md" }),
            text("One file."),
            text("The summary."),
          ],
          lanes: {
            side: { match: (r) => (r.body as Body).id_slot === 1, replies: [text("Files")] },
          },
        },
      },
      (client) => ({
        pool: { slots: [0] },
        utility: { client, pool: { slots: [1] } },
        starts,
      }),
    );
    const session = await engine.createSession({ cwd: harness.project });
    expect(await session.run(ask("Which files?"))).toMatchObject({ finalText: "One file." });
    await harness.waitFor(
      (e: LoggedEvent) =>
        e.event === "session.updated" && (e.payload.changed as string[]).includes("title"),
    );
    await session.compact();

    const main = bodies(harness).filter((b) => b.id_slot === 0);
    // The start alone, two requests of the turn, and the summary.
    expect(main).toHaveLength(4);
    expect(roles(main[0])).toEqual(["system"]);
    expect(main[0]?.max_tokens).toBe(1);
    expect(roles(main[1])?.slice(0, 2)).toEqual(["system", "user"]);
    expect(asked.map((r) => r.slot)).toEqual([0, 0, 0]);
    // One start for the whole session: its turns and its compaction.
    expect(new Set(asked.map((r) => r.start)).size).toBe(1);
    expect(bodies(harness).filter((b) => b.id_slot === 1)).toHaveLength(1);

    const said = messages(harness, session.id);
    expect(said.slice(0, 3)).toEqual(["Working", READING, "Working"]);
    expect(said.filter((m) => m === READING)).toHaveLength(1);
    expect(session.summary().status).toBe("idle");
  });

  it("a second session with the same start is not told anything", async () => {
    const { starts } = firstTimeOnly();
    const { harness, engine } = await start(
      { script: [text("x"), text("one"), text("two")] },
      () => ({ pool: { slots: [0] }, starts }),
    );
    const a = await engine.createSession({ cwd: harness.project });
    await a.run(ask("one"));
    const b = await engine.createSession({ cwd: harness.project });
    expect(await b.run(ask("two"))).toMatchObject({ finalText: "two" });
    expect(messages(harness, a.id)).toContain(READING);
    expect(messages(harness, b.id)).toEqual(["Working", null]);
    expect(harness.mock.chatRequests).toHaveLength(3);
  });

  it("a stop during the read ends the turn, and the next prompt reads the start", async () => {
    const { starts } = firstTimeOnly();
    const { harness, engine } = await start(
      { script: [stalled(), text("x"), text("Here.")] },
      () => ({ slot: 0, starts }),
    );
    const session = await engine.createSession({ cwd: harness.project });
    await session.prompt(ask("one"));
    await harness.waitFor((e) => e.event === "session.status" && e.payload.message === READING);
    await vi.waitFor(() => expect(harness.mock.chatRequests).toHaveLength(1), { timeout: 10_000 });
    session.interrupt();
    await harness.waitFor((e) => e.event === "turn.finished");
    expect(harness.ofType(session.id, "turn.finished")[0]?.payload).toMatchObject({
      stopReason: "interrupted",
    });
    expect(harness.mock.chatRequests).toHaveLength(1);
    expect(await session.run(ask("two"))).toMatchObject({ finalText: "Here." });
    expect(bodies(harness).map((b) => roles(b)?.length === 1)).toEqual([true, true, false]);
    expect(session.summary().status).toBe("idle");
  });
});

it("without saved starts every request is sent as it always was", async () => {
  const { harness, engine } = await start({ script: [text("one")] }, () => ({
    pool: { slots: [0] },
  }));
  const session = await engine.createSession({ cwd: harness.project });
  await session.run(ask("one"));
  expect(harness.mock.chatRequests).toHaveLength(1);
  expect(messages(harness, session.id)).toEqual(["Working", null]);
});
