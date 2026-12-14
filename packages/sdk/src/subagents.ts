/**
 * Added (round 8): subagents' own messages, as the Agent SDK documents them. The engine sends a
 * subagent's events on its own session (the `subagentEvents` capability); here they become
 * assistant messages for its tool calls and user messages for their results, with
 * `parent_tool_use_id` the id of the call that gave it its task (an `Agent`, `SendMessage` or
 * `Skill` call, or the `Workflow` call whose run started it) and `agent_id` its id. Each prompt
 * of one that is not a fork is a user message. Its text and reasoning come out for a background
 * agent, or for every agent with `forwardSubagentText`.
 * There are no stream events for subagents, as documented: only the main session streams.
 */
import { randomUUID } from "node:crypto";
import type { EventPayload, SessionEvent, Usage } from "@dawg/protocol";
import type {
  AssistantContentBlock,
  MessageUsage,
  SDKAssistantMessage,
  SDKMessage,
  SDKUserMessage,
} from "./types.ts";

type Reply = EventPayload<"message.finished">;
type ToolFinished = EventPayload<"tool.finished">;

/** The engine's name for the tool that starts workflows. */
const WORKFLOW_TOOL = "Workflow";

interface Child {
  agentId: string;
  /** The call that gave it its current task; null while none is known. */
  parent: string | null;
  background: boolean;
  /** A fork starts from a copy of the conversation, so its prompt is not shown. */
  fork: boolean;
  model: string | null;
  calls: Map<string, { name: string; input: Record<string, unknown> }>;
  /** A finished reply, held for the usage the engine reports just after it. */
  reply: Reply | null;
  last: Usage["last"] | null;
}

export interface SubagentHost {
  /** The query's session: every message carries it as `session_id`. */
  sessionId(): string;
  /** The main session's model, for a subagent whose own is not known yet. */
  model(): string;
  /** `forwardSubagentText`: foreground agents' text and reasoning too. */
  readonly forwardText: boolean;
  push(message: SDKMessage): void;
}

export const ZERO_USAGE: MessageUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

/** A reply's tokens, from the usage the engine reported after it (or none). */
export function usageOf(last: Usage["last"] | null): MessageUsage {
  const cached = last?.cachedTokens ?? 0;
  return {
    input_tokens: Math.max(0, (last?.promptTokens ?? 0) - cached),
    output_tokens: last?.completionTokens ?? 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

/** A tool call's result as the user message's `tool_result` block. */
export function toolResultBlock(
  payload: ToolFinished,
): Extract<NonNullable<SDKUserMessage["message"]["content"]>[number], { type: "tool_result" }> {
  return {
    type: "tool_result",
    tool_use_id: payload.toolCallId,
    content: payload.content.map((part) =>
      part.type === "text"
        ? { type: "text" as const, text: part.text }
        : {
            type: "image" as const,
            source: { type: "base64" as const, media_type: part.mediaType, data: part.data },
          },
    ),
    is_error: payload.outcome !== "success",
  };
}

export class SubagentMessages {
  readonly #host: SubagentHost;
  /** By the subagent's own session id. */
  readonly #children = new Map<string, Child>();
  /** Workflow runs, by run id: the `Workflow` call that started each. */
  readonly #runs = new Map<string, string>();
  /** `Workflow` calls whose run has not been seen yet, oldest first. */
  #launching: { toolCallId: string; turnId: string }[] = [];

  constructor(host: SubagentHost) {
    this.#host = host;
  }

  /** Whether `sessionId` is one of the query's subagents' sessions. */
  has(sessionId: string): boolean {
    return this.#children.has(sessionId);
  }

  /**
   * Notes who works for whom, from the main session's events and its subagents' (a subagent's
   * own `subagent.updated`, for one it started).
   */
  observe(event: SessionEvent): void {
    switch (event.event) {
      case "subagent.updated": {
        const info = event.payload.agent;
        let child = this.#children.get(info.sessionId);
        if (child === undefined) {
          child = {
            agentId: info.agentId,
            parent: null,
            background: info.background,
            fork: info.fork,
            model: null,
            calls: new Map(),
            reply: null,
            last: null,
          };
          this.#children.set(info.sessionId, child);
        }
        child.agentId = info.agentId;
        child.background = info.background;
        child.fork = info.fork;
        const parent =
          info.toolCallId ??
          (info.workflowRunId === undefined ? null : (this.#runs.get(info.workflowRunId) ?? null));
        if (parent !== null) child.parent = parent;
        break;
      }
      case "tool.started":
        if (event.payload.toolName === WORKFLOW_TOOL) {
          this.#launching.push({
            toolCallId: event.payload.toolCallId,
            turnId: event.payload.turnId,
          });
        }
        break;
      case "workflow.updated": {
        const run = event.payload.run;
        if (this.#runs.has(run.runId) || run.turnId === null) break;
        // A run starts while its `Workflow` call runs: the oldest of that turn still waiting.
        const at = this.#launching.findIndex((call) => call.turnId === run.turnId);
        if (at === -1) break;
        this.#runs.set(run.runId, this.#launching[at]?.toolCallId as string);
        this.#launching.splice(at, 1);
        break;
      }
      case "tool.finished":
        if (event.payload.toolName === WORKFLOW_TOOL) {
          const id = event.payload.toolCallId;
          this.#launching = this.#launching.filter((call) => call.toolCallId !== id);
        }
        break;
    }
  }

  /** An event of a subagent's session, as messages. */
  handle(event: SessionEvent): void {
    const child = this.#children.get(event.payload.sessionId);
    if (child === undefined) return;
    if (event.event === "usage.updated") {
      child.last = event.payload.usage.last;
      this.#flush(child, true);
      return;
    }
    this.#flush(child, false);
    switch (event.event) {
      case "session.updated":
        if (event.payload.model !== null) child.model = event.payload.model;
        break;
      case "turn.started":
        // As documented, a subagent that is not a fork opens with its prompt as a user
        // message, whether or not its text and reasoning are forwarded.
        if (!child.fork) {
          const text = event.payload.prompt.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          if (text !== "") {
            this.#pushUser(child, { role: "user", content: [{ type: "text", text }] });
          }
        }
        break;
      case "message.finished":
        child.reply = event.payload;
        break;
      case "tool.started":
        child.calls.set(event.payload.toolCallId, {
          name: event.payload.toolName,
          input: event.payload.input,
        });
        this.#pushToolUse(child, event.payload.messageId, event.payload.toolCallId);
        break;
      case "tool.finished": {
        const payload = event.payload;
        if (!child.calls.has(payload.toolCallId)) {
          child.calls.set(payload.toolCallId, { name: payload.toolName, input: {} });
          this.#pushToolUse(child, `msg_${payload.toolCallId}`, payload.toolCallId);
        }
        this.#pushUser(
          child,
          { role: "user", content: [toolResultBlock(payload)] },
          payload.display,
        );
        break;
      }
      case "turn.finished":
        child.calls.clear();
        break;
    }
  }

  #forwardsText(child: Child): boolean {
    return this.#host.forwardText || child.background;
  }

  /** A held reply, with its usage when the engine has just reported it. */
  #flush(child: Child, withUsage: boolean): void {
    const reply = child.reply;
    if (reply === null) return;
    child.reply = null;
    if (!this.#forwardsText(child)) return;
    const content: AssistantContentBlock[] = [];
    if (reply.reasoning !== null && reply.reasoning !== "") {
      content.push({ type: "thinking", thinking: reply.reasoning, signature: "" });
    }
    if (reply.text !== "") content.push({ type: "text", text: reply.text });
    if (content.length === 0) return;
    this.#pushAssistant(
      child,
      reply.messageId,
      content,
      reply.toolCalls.length > 0 ? "tool_use" : "end_turn",
      usageOf(withUsage ? child.last : null),
    );
  }

  #pushToolUse(child: Child, messageId: string, toolCallId: string): void {
    const call = child.calls.get(toolCallId);
    if (call === undefined) return;
    this.#pushAssistant(
      child,
      messageId,
      [{ type: "tool_use", id: toolCallId, name: call.name, input: call.input }],
      "tool_use",
      ZERO_USAGE,
    );
  }

  #pushAssistant(
    child: Child,
    messageId: string,
    content: AssistantContentBlock[],
    stopReason: "end_turn" | "tool_use",
    usage: MessageUsage,
  ): void {
    // A message no call can be named for is left out: null is the main conversation's.
    if (child.parent === null) return;
    const message: SDKAssistantMessage = {
      type: "assistant",
      uuid: randomUUID(),
      session_id: this.#host.sessionId(),
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model: child.model ?? this.#host.model(),
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage,
      },
      parent_tool_use_id: child.parent,
      agent_id: child.agentId,
    };
    this.#host.push(message);
  }

  #pushUser(child: Child, body: SDKUserMessage["message"], display?: unknown): void {
    if (child.parent === null) return;
    const message: SDKUserMessage = {
      type: "user",
      uuid: randomUUID(),
      session_id: this.#host.sessionId(),
      message: body,
      parent_tool_use_id: child.parent,
      agent_id: child.agentId,
    };
    if (display !== undefined) message.tool_use_result = display;
    this.#host.push(message);
  }
}
