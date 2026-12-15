/**
 * Phase 6, milestone 6: handoffs in the state. A `DawgSend` call carries its teammate's state and
 * the steps it said it took; a run's first turn is the sender's words, not the person's; the Tasks
 * pane and the run's panel name the teammate.
 */
import type { SubagentInfo } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import {
  applyLive,
  applyReplay,
  createStream,
  makeSubagent,
  makeSummary,
  openSession,
} from "./__fixtures__/streams.ts";
import type { ToolCallItem, UserMessageItem } from "./types.ts";

const from = { id: "d-rex00001", name: "Rex" };
const dawg = { id: "d-scout001", name: "Scout", handle: "scout", from, asked: "Find it." };

function handoff(overrides: Partial<SubagentInfo>): SubagentInfo {
  return makeSubagent("handoff-1", { agentType: "dawg", dawg, toolCallId: "c1", ...overrides });
}

describe("handoffs in the state", () => {
  it("keeps the last steps a teammate took on its call, and its answer", () => {
    const s = createStream("s1");
    s.emit("turn.started", {
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "Go." }], mentions: [] },
      command: null,
    });
    s.emit("message.started", { turnId: "t1", messageId: "m1" });
    s.emit("message.finished", {
      turnId: "t1",
      messageId: "m1",
      text: "",
      reasoning: null,
      toolCalls: [{ toolCallId: "c1", toolName: "DawgSend" }],
    });
    s.emit("tool.started", {
      turnId: "t1",
      messageId: "m1",
      toolCallId: "c1",
      toolName: "DawgSend",
      input: { to: "scout", message: "Find it." },
    });
    s.emit("subagent.updated", { agent: handoff({ status: "queued", activity: "Waiting" }) });
    for (const activity of [
      "Read a.md",
      "Read a.md",
      "Grep x",
      "Read b.md",
      "Write c.md",
      "Read d.md",
    ]) {
      s.emit("subagent.updated", { agent: handoff({ activity }) });
    }
    s.emit("subagent.updated", {
      agent: handoff({ status: "completed", activity: null, result: "Found." }),
    });
    const live = applyLive(openSession(makeSummary("s1")), s.events);
    const call = live.transcripts.s1?.find((item) => item.kind === "tool") as ToolCallItem;
    // Only what it did at work, each once in a row, the latest four.
    expect(call.steps).toEqual(["Grep x", "Read b.md", "Write c.md", "Read d.md"]);
    expect(call.agent?.result).toBe("Found.");
    expect(live.sessions.s1?.subagents.map((agent) => agent.agentId)).toEqual(["handoff-1"]);
    // A replay rebuilds the same.
    const replayed = applyReplay(openSession(makeSummary("s1")), "s1", s.events);
    const again = replayed.transcripts.s1?.find((item) => item.kind === "tool") as ToolCallItem;
    expect(again.steps).toEqual(call.steps);
  });

  it("draws a run's first turn as the sender's words", () => {
    const s = createStream("run-1");
    s.emit("turn.started", {
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "Find it." }], mentions: [] },
      command: null,
      dawgRun: { cause: "handoff", from: { ...from, sessionId: "s1" } },
    });
    const live = applyLive(openSession(makeSummary("run-1")), s.events);
    const user = live.transcripts["run-1"]?.[0] as UserMessageItem;
    expect(user.fromDawg).toEqual({ ...from, sessionId: "s1" });
  });
});
