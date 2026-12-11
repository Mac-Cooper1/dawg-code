/**
 * Round 8: the messages a query yields beyond replies and results: subagents' own messages,
 * tool input as the model streams it, hooks, a failed hook callback, and replayed prompts.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { collect, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { query } from "./index.ts";
import type {
  SDKAssistantMessage,
  SDKHookResponseMessage,
  SDKHookStartedMessage,
  SDKInformationalMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKUserMessage,
  StreamEvent,
} from "./types.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const READER = {
  reader: { description: "Reads files.", prompt: "You read files.", background: false },
};

function assistants(messages: SDKMessage[]): SDKAssistantMessage[] {
  return messages.filter((m): m is SDKAssistantMessage => m.type === "assistant");
}

function users(messages: SDKMessage[]): SDKUserMessage[] {
  return messages.filter((m): m is SDKUserMessage => m.type === "user");
}

function toolUses(messages: SDKMessage[]) {
  return assistants(messages).flatMap((m) =>
    m.message.content
      .filter((block) => block.type === "tool_use")
      .map((block) => ({ ...block, parent: m.parent_tool_use_id, agent: m.agent_id })),
  );
}

describe("subagents' own messages", () => {
  const script = () => [
    toolCall(
      "Agent",
      { description: "Read the notes", prompt: "Read notes.txt", subagent_type: "reader" },
      { id: "call_agent" },
    ),
    toolCall("Read", { file_path: "notes.txt" }, { text: "Reading the notes." }),
    text("The notes say hi."),
    text("The agent says the notes say hi."),
  ];

  it("yields a subagent's tool calls and results with the Agent call's id", async () => {
    h = await startHarness({ script: script() });
    await writeFile(path.join(h.project, "notes.txt"), "hi\n");
    const { messages, result } = await collect(
      query({ prompt: "Ask an agent", options: h.options({ agents: READER }) }),
    );
    expect(result?.subtype).toBe("success");
    const uses = toolUses(messages);
    const agentCall = uses.find((u) => u.name === "Agent");
    expect(agentCall?.parent).toBeNull();
    expect(agentCall?.agent).toBeUndefined();
    const read = uses.find((u) => u.name === "Read");
    expect(read?.parent).toBe(agentCall?.id);
    expect(read?.agent).toMatch(/^agent-/);
    const readResult = users(messages).find((m) => {
      const block = Array.isArray(m.message.content) ? m.message.content[0] : undefined;
      return block?.type === "tool_result" && block.tool_use_id === read?.id;
    });
    expect(readResult?.parent_tool_use_id).toBe(agentCall?.id);
    expect(readResult?.agent_id).toBe(read?.agent);
    // A foreground agent's text stays out without forwardSubagentText.
    const texts = assistants(messages).filter((m) => m.parent_tool_use_id !== null);
    expect(texts.every((m) => m.message.content.every((b) => b.type === "tool_use"))).toBe(true);
    // Its prompt opens its messages all the same, as documented (review fix).
    const fromAgent = messages.filter(
      (m) =>
        (m.type === "user" || m.type === "assistant") && m.parent_tool_use_id === agentCall?.id,
    );
    expect(fromAgent[0]).toMatchObject({
      type: "user",
      agent_id: read?.agent,
      message: { role: "user", content: [{ type: "text", text: "Read notes.txt" }] },
    });
    // The main conversation's messages keep null.
    const agentResult = users(messages).find((m) => {
      const block = Array.isArray(m.message.content) ? m.message.content[0] : undefined;
      return block?.type === "tool_result" && block.tool_use_id === agentCall?.id;
    });
    expect(agentResult?.parent_tool_use_id).toBeNull();
    // In order: the Agent call, then the subagent's call and result, then the Agent's result.
    const at = (m: SDKMessage | undefined) => messages.indexOf(m as SDKMessage);
    const readUse = assistants(messages).find((m) =>
      m.message.content.some((b) => b.type === "tool_use" && b.name === "Read"),
    );
    expect(at(readUse)).toBeLessThan(at(readResult));
    expect(at(readResult)).toBeLessThan(at(agentResult));
  });

  it("forwards a subagent's text and its task with forwardSubagentText", async () => {
    h = await startHarness({ script: script() });
    await writeFile(path.join(h.project, "notes.txt"), "hi\n");
    const { messages } = await collect(
      query({
        prompt: "Ask an agent",
        options: h.options({ agents: READER, forwardSubagentText: true }),
      }),
    );
    const agentId = toolUses(messages).find((u) => u.name === "Agent")?.id;
    const fromAgent = assistants(messages).filter((m) => m.parent_tool_use_id === agentId);
    const said = fromAgent.flatMap((m) =>
      m.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])),
    );
    expect(said).toEqual(["Reading the notes.", "The notes say hi."]);
    const task = users(messages).find(
      (m) =>
        m.parent_tool_use_id === agentId &&
        Array.isArray(m.message.content) &&
        m.message.content[0]?.type === "text",
    );
    expect(task?.message.content).toEqual([{ type: "text", text: "Read notes.txt" }]);
    // Subagents never stream.
    expect(messages.some((m) => m.type === "stream_event" && m.parent_tool_use_id !== null)).toBe(
      false,
    );
  });
});

describe("a fork's messages", () => {
  it("has no prompt message, since a fork starts from a copy of the conversation", async () => {
    h = await startHarness({
      script: [
        toolCall(
          "Agent",
          { description: "Look around", prompt: "Read notes.txt", subagent_type: "fork" },
          { id: "call_fork" },
        ),
        toolCall("Read", { file_path: "notes.txt" }),
        text("The notes say hi."),
        text("Done."),
      ],
    });
    await writeFile(path.join(h.project, "notes.txt"), "hi\n");
    const { messages, result } = await collect(
      query({ prompt: "Fork", options: h.options({ forwardSubagentText: true }) }),
    );
    expect(result?.subtype).toBe("success");
    const fromFork = messages.filter(
      (m) => (m.type === "user" || m.type === "assistant") && m.parent_tool_use_id === "call_fork",
    );
    expect(toolUses(fromFork).map((u) => u.name)).toEqual(["Read"]);
    expect(
      users(fromFork).some(
        (m) => Array.isArray(m.message.content) && m.message.content[0]?.type === "text",
      ),
    ).toBe(false);
  });
});

describe("tool input as the model writes it", () => {
  it("streams a tool call's input as input_json_delta between its block's start and stop", async () => {
    h = await startHarness({
      script: [toolCall("Read", { file_path: "notes.txt" }, { text: "Reading." }), text("Done.")],
    });
    await writeFile(path.join(h.project, "notes.txt"), "hi\n");
    const { messages } = await collect(
      query({ prompt: "Read it", options: h.options({ includePartialMessages: true }) }),
    );
    const events: StreamEvent[] = [];
    for (const m of messages) {
      if (m.type === "stream_event") events.push((m as SDKPartialAssistantMessage).event);
      if (m.type === "result") break;
      // The first reply's events only.
      if (m.type === "assistant" && m.message.content.some((b) => b.type === "tool_use")) break;
    }
    const kinds = events.map((e) =>
      e.type === "content_block_start"
        ? `start:${e.content_block.type}`
        : e.type === "content_block_delta"
          ? `delta:${e.delta.type}`
          : e.type,
    );
    const squeezed = kinds.filter((k, i) => k !== kinds[i - 1]);
    expect(squeezed).toEqual([
      "message_start",
      "start:text",
      "delta:text_delta",
      "content_block_stop",
      "start:tool_use",
      "delta:input_json_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    const start = events.find(
      (e): e is Extract<StreamEvent, { type: "content_block_start" }> =>
        e.type === "content_block_start" && e.content_block.type === "tool_use",
    );
    expect(start?.index).toBe(1);
    expect(start?.content_block).toMatchObject({ type: "tool_use", name: "Read", input: {} });
    const json = events
      .flatMap((e) =>
        e.type === "content_block_delta" && e.delta.type === "input_json_delta"
          ? [e.delta.partial_json]
          : [],
      )
      .join("");
    expect(JSON.parse(json)).toEqual({ file_path: "notes.txt" });
    const deltas = events.filter(
      (e) => e.type === "content_block_delta" && e.delta.type === "input_json_delta",
    );
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.every((e) => e.type === "content_block_delta" && e.index === 1)).toBe(true);
    // The call's whole input still comes as its own assistant message.
    const use = toolUses(messages)[0];
    expect(use).toMatchObject({ name: "Read", input: { file_path: "notes.txt" } });
  });

  it("sends no tool input without includePartialMessages", async () => {
    h = await startHarness({ script: [toolCall("Read", { file_path: "x" }), text("Done.")] });
    const { messages } = await collect(query({ prompt: "Read it", options: h.options() }));
    expect(messages.some((m) => m.type === "stream_event")).toBe(false);
  });
});

describe("hooks as messages", () => {
  it("yields hook_started and hook_response with includeHookEvents, naming the tool", async () => {
    h = await startHarness({
      script: [toolCall("Read", { file_path: "notes.txt" }), text("Done.")],
    });
    await writeFile(path.join(h.project, "notes.txt"), "hi\n");
    const { messages } = await collect(
      query({
        prompt: "Read it",
        options: h.options({
          includeHookEvents: true,
          hooks: {
            PostToolUse: [
              {
                matcher: "Read",
                hooks: [async () => ({ systemMessage: "Checked the read." })],
              },
            ],
          },
        }),
      }),
    );
    const started = messages.find(
      (m): m is SDKHookStartedMessage => m.type === "system" && m.subtype === "hook_started",
    );
    const response = messages.find(
      (m): m is SDKHookResponseMessage => m.type === "system" && m.subtype === "hook_response",
    );
    expect(started).toMatchObject({ hook_name: "PostToolUse:Read", hook_event: "PostToolUse" });
    expect(response).toMatchObject({
      hook_id: started?.hook_id,
      hook_name: "PostToolUse:Read",
      outcome: "success",
      stdout: "",
      stderr: "",
    });
    expect(messages.indexOf(started as SDKMessage)).toBe(
      messages.indexOf(response as SDKMessage) - 1,
    );
    // Never what a hook runs: not the callback's address, not the query's token.
    const all = JSON.stringify(messages);
    expect(all).not.toContain("127.0.0.1");
    expect(all).not.toContain("/hooks/");
    expect(all).not.toContain("Bearer");
  });

  it("yields SessionStart hooks always, after the first message, and others only when asked", async () => {
    h = await startHarness({ script: [toolCall("Read", { file_path: "x" }), text("Done.")] });
    const { messages } = await collect(
      query({
        prompt: "Go",
        options: h.options({
          hooks: {
            SessionStart: [{ hooks: [async () => ({})] }],
            PostToolUse: [{ hooks: [async () => ({})] }],
          },
        }),
      }),
    );
    const hookEvents = messages.flatMap((m) =>
      m.type === "system" && (m.subtype === "hook_started" || m.subtype === "hook_response")
        ? [m.hook_event]
        : [],
    );
    expect(hookEvents).toEqual(["SessionStart", "SessionStart"]);
    expect(messages[0]).toMatchObject({ type: "system", subtype: "init" });
  });

  it("reports a failed hook callback as an informational message, and on stderr", async () => {
    h = await startHarness({ script: [toolCall("Read", { file_path: "x" }), text("Done.")] });
    const { messages, result } = await collect(
      query({
        prompt: "Go",
        options: h.options({
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  async function checker() {
                    throw new Error("the checker is down");
                  },
                ],
              },
            ],
          },
        }),
      }),
    );
    expect(result?.subtype).toBe("success");
    const notice = messages.find(
      (m): m is SDKInformationalMessage => m.type === "system" && m.subtype === "informational",
    );
    const call = toolUses(messages)[0];
    expect(notice).toMatchObject({
      level: "warning",
      tag: "hook_callback_failed",
      tool_use_id: call?.id,
    });
    expect(notice?.content).toMatch(/PreToolUse hook callback checker \(.*\) threw an error/);
    // The callback's own words stay on stderr: they may hold what it was handling.
    expect(JSON.stringify(messages)).not.toContain("the checker is down");
    expect(h.stderr()).toMatch(/hook callback checker \(.*\) threw an error: the checker is down/);
  });
});

describe("replayed prompts", () => {
  it("gives each prompt back with its checkpoint's id with replay-user-messages", async () => {
    h = await startHarness({ script: [text("Hi.")] });
    const { messages } = await collect(
      query({
        prompt: "Say hi",
        options: h.options({ extraArgs: { "replay-user-messages": null } }),
      }),
    );
    const replay = users(messages).find((m) => m.isReplay === true);
    expect(replay).toMatchObject({
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text: "Say hi" }] },
    });
    expect(replay?.uuid).toMatch(/.+/);
    expect(messages.indexOf(replay as SDKMessage)).toBe(1);
  });

  it("refuses other extraArgs, which are flags for Claude Code's executable", () => {
    expect(() =>
      query({ prompt: "Hi", options: { extraArgs: { "debug-to-stderr": null } } }),
    ).toThrow(/extraArgs takes only "replay-user-messages"/);
  });
});
