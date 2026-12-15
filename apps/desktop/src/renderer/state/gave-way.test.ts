/**
 * Phase 6, milestone 10: a background session's reply that gave way to the person's own request,
 * as a window watching it sees it. The events are those the engine sends (its tests hold it to
 * them: packages/engine/src/runtime/background-sessions.test.ts). What the window showed of the
 * reply goes, and the reply written in its place is shown once, whole.
 */
import { describe, expect, it } from "vitest";
import { checkConformance } from "../../mock-engine/conformance.ts";
import {
  applyLive,
  applyReplay,
  createStream,
  makeSummary,
  makeUsage,
  openSession,
  type Stream,
  withoutStreaming,
} from "./__fixtures__/streams.ts";
import type { EngineSlice } from "./types.ts";

const shown = (state: EngineSlice) =>
  (state.transcripts.s1 ?? [])
    .filter((item) => item.kind === "assistant" || item.kind === "reasoning")
    .map((item) => [item.kind, item.text]);

const opened = () => openSession(makeSummary("s1"));

function waiting(stream: Stream): void {
  stream.emit("session.status", {
    status: "working",
    waitingOn: null,
    message: "Waiting for the model",
    queuePosition: 1,
  });
}

function working(stream: Stream): void {
  stream.emit("session.status", {
    status: "working",
    waitingOn: null,
    message: "Working",
    queuePosition: null,
  });
}

/** A turn whose reply is stopped as it writes, then as it reads its prompt again. */
function start(stream: Stream): void {
  working(stream);
  stream.emit("turn.started", {
    turnId: "t1",
    prompt: { content: [{ type: "text", text: "Work." }], mentions: [] },
    command: null,
  });
  stream.emit("message.started", { turnId: "t1", messageId: "m1" });
  stream.emit("reasoning.delta", { turnId: "t1", messageId: "m1", text: "I should look" });
  stream.emit("message.delta", { turnId: "t1", messageId: "m1", text: "Half a re" });
}

function stopWriting(stream: Stream): void {
  stream.emit("message.finished", {
    turnId: "t1",
    messageId: "m1",
    text: "",
    reasoning: null,
    toolCalls: [],
  });
  waiting(stream);
}

function readAgain(stream: Stream): void {
  working(stream);
  stream.emit("prompt.progress", { turnId: "t1", total: 20_000, cached: 0, processed: 9_000 });
}

function stopReading(stream: Stream): void {
  stream.emit("prompt.progress", { turnId: "t1", total: 0, cached: 0, processed: 0 });
  waiting(stream);
}

function finish(stream: Stream): void {
  working(stream);
  stream.emit("message.started", { turnId: "t1", messageId: "m2" });
  stream.emit("message.delta", { turnId: "t1", messageId: "m2", text: "Half a reply, whole." });
  stream.emit("message.finished", {
    turnId: "t1",
    messageId: "m2",
    text: "Half a reply, whole.",
    reasoning: null,
    toolCalls: [],
  });
  stream.emit("usage.updated", {
    usage: makeUsage({ requests: 1, promptTokens: 20_000, cachedTokens: 0 }),
  });
  stream.emit("turn.finished", {
    turnId: "t1",
    stopReason: "completed",
    finalText: "Half a reply, whole.",
    error: null,
    durationMs: 60_000,
  });
  stream.emit("session.status", { status: "idle", waitingOn: null, message: null });
}

describe("a reply that gave way", () => {
  it("leaves the window as it is stopped, and is shown once when it is written again", () => {
    const stream = createStream();
    start(stream);
    let state = applyLive(opened(), stream.events);
    expect(shown(state)).toEqual([
      ["reasoning", "I should look"],
      ["assistant", "Half a re"],
    ]);
    const then = (step: (stream: Stream) => void) => {
      const from = stream.events.length;
      step(stream);
      state = applyLive(state, stream.events.slice(from));
    };
    then(stopWriting);
    expect(shown(state)).toEqual([]);
    expect(state.sessions.s1).toMatchObject({ status: "working", queuePosition: 1 });
    then(readAgain);
    expect(state.sessions.s1?.promptProgress).toMatchObject({ processed: 9_000 });
    then(stopReading);
    expect(state.sessions.s1?.promptProgress).toBeNull();
    expect(state.sessions.s1?.queuePosition).toBe(1);
    then(finish);
    expect(shown(state)).toEqual([["assistant", "Half a reply, whole."]]);
    expect(checkConformance(stream.events)).toEqual([]);
  });

  it("is gone too for a window that missed its stop, or opens the session later", () => {
    const stream = createStream();
    start(stream);
    const before = applyLive(opened(), stream.events);
    const missed = stream.events.length;
    stopWriting(stream);
    // It comes back and asks for what it missed.
    expect(shown(applyReplay(before, "s1", stream.events.slice(missed)))).toEqual([]);
    readAgain(stream);
    stopReading(stream);
    finish(stream);
    const later = applyReplay(opened(), "s1", withoutStreaming(stream.events));
    expect(shown(later)).toEqual([["assistant", "Half a reply, whole."]]);
  });
});
