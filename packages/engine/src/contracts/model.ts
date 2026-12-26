/**
 * The seam between the turn loop and whatever serves the model.
 * See docs/specs/phase-2-engine-core.md, "Model client".
 */
import type { Endpoint } from "@dawg/models";
import type { Message } from "./messages.ts";

/** A JSON Schema document. Tool schemas use an object schema at the top level. */
export type JsonSchema = { readonly [key: string]: unknown };

/** A tool as the model sees it. */
export interface ToolSchema {
  name: string;
  description: string;
  parameters: JsonSchema;
  /**
   * Added (round 8): the parameters sent in their place to an endpoint whose grammar holds a
   * call's arguments to them (the bundled runtime): structured output's schema, when the
   * runtime can take it (../structured-output/decoding.ts). Absent for every other tool.
   */
  requestParameters?: JsonSchema;
}

/** Sampler settings, normally taken from the model's profile. Unset fields use server defaults. */
export interface SamplingParams {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  repeatPenalty?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
}

/**
 * Phase 6, milestone 10: whose work a request is. Background requests wait for foreground ones on
 * the same model and give way to them (../model/gate.ts).
 */
export type RequestPriority = "foreground" | "background";

/**
 * Phase 6, milestone 10: told of the time a background request did not get, by whoever makes it
 * wait or stops it, for a time limit on what asked (../model/deadline.ts).
 */
export interface RequestWaits {
  /** The request waits for its turn, until the returned function is called. */
  waiting(): () => void;
  /** The request was sent. Returns what says its reply was thrown away and is asked for again. */
  sent(): () => void;
}

export interface ModelRequest {
  messages: readonly Message[];
  tools: readonly ToolSchema[];
  toolChoice?: "auto" | "none" | "required";
  maxOutputTokens?: number;
  sampling?: SamplingParams;
  /** Sent only when the endpoint's template supports effort levels. */
  reasoningEffort?: string;
  /** Sent only when the endpoint's template supports parallel calls. */
  parallelToolCalls?: boolean;
  /** Bundled runtime only: the slot this agent is pinned to. */
  slot?: number;
  /**
   * Added (round 9): the reply's text held to this JSON Schema, sent as `response_format` with a
   * `json_schema` (structured output's answer, for Ollama and LM Studio:
   * ../structured-output/decoding.ts). `name` is the schema's name there.
   */
  responseFormat?: { name: string; schema: JsonSchema };
  /** Extra top-level body fields, merged last. For grammars and template options. */
  extraBody?: Readonly<Record<string, unknown>>;
  signal?: AbortSignal;
  /** Phase 6, milestone 10: never sent to the server. Absent: "foreground". */
  priority?: RequestPriority;
  /**
   * Never sent: which conversation the request goes on with, the same for all that share its
   * history (../model/starts.ts). Absent: whoever keeps starts cannot tell.
   */
  conversation?: string;
  /** Phase 6, milestone 10: never sent: told of a background request's waits. Absent: nobody. */
  waits?: RequestWaits;
  /**
   * Phase 6, milestone 10: never sent: for a client that picks a server for each request
   * (`ModelClient.picksServer`). It sends the request through what this makes of the client of
   * the server it picked, so each server knows of the requests that really go to it.
   */
  through?: (client: ModelClient) => ModelClient;
}

/** A tool call exactly as the model streamed it. `arguments` may not be valid JSON. */
export interface RawToolCall {
  /** Empty when the endpoint gave none. */
  id: string;
  name: string;
  arguments: string;
}

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "unknown";

/** Numbers the endpoint reported for one request. Null where it reported nothing. */
export interface ModelUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  /** Prompt tokens reused from the cache rather than processed again. */
  cachedTokens: number | null;
  promptTokensPerSecond: number | null;
  completionTokensPerSecond: number | null;
  promptMs: number | null;
  completionMs: number | null;
}

export interface ModelReply {
  content: string;
  /** Empty when the model produced no reasoning. */
  reasoning: string;
  toolCalls: RawToolCall[];
  finishReason: FinishReason;
  usage: ModelUsage;
  /** The model name the endpoint reported, when it reported one. */
  model: string | null;
}

export type ModelStreamEvent =
  /** How much of the prompt has been read. Bundled runtime only. */
  | { type: "prompt_progress"; processed: number; total: number; cached: number }
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call_started"; index: number; id: string; name: string }
  | { type: "tool_call_delta"; index: number; arguments: string }
  /** Always the last event of a successful stream. */
  | { type: "finished"; reply: ModelReply };

export interface ModelClient {
  readonly endpoint: Endpoint;
  /**
   * Phase 6, milestone 10: set by a client that picks a server for each request, and may turn to
   * another when one fails (../model/side.ts). It honours `ModelRequest.through`.
   */
  readonly picksServer?: true;
  /**
   * Sends one request and streams the reply. The iterator ends after a "finished" event, or
   * throws a `ModelError`. Aborting `request.signal` makes it throw a `ModelError` of kind
   * "aborted" promptly.
   */
  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
  /** An exact prompt token count where the endpoint offers one, otherwise null. */
  countTokens(request: Pick<ModelRequest, "messages" | "tools">): Promise<number | null>;
}

export type ModelErrorKind =
  /** The caller aborted. */
  | "aborted"
  /** Could not connect, or the connection failed before any reply arrived. */
  | "connection"
  /** The stream ended or broke part-way through a reply. */
  | "stream_interrupted"
  /** The endpoint answered with an HTTP error status. */
  | "http"
  /** The prompt does not fit the model's context window. */
  | "context_overflow"
  /** The endpoint answered with something that is not a chat completion. */
  | "invalid_response"
  | "timeout"
  /**
   * Whatever provides the model could not make it available (none installed, the runtime
   * restarting). The message is written for the person and is shown as it is.
   */
  | "unavailable"
  /**
   * Phase 6, milestone 10: a background reply was stopped for a foreground request. Not a
   * failure: whoever asked sends the same request again, as often as it happens.
   */
  | "preempted";

export interface ModelErrorOptions {
  status?: number;
  /** Whether sending the same request again could succeed. */
  retryable?: boolean;
  /** Whatever had been received before the failure. */
  partial?: Pick<ModelReply, "content" | "reasoning" | "toolCalls">;
  /** For "context_overflow", when the endpoint reported them: the prompt's size and the window. */
  promptTokens?: number;
  contextWindow?: number;
  cause?: unknown;
}

export class ModelError extends Error {
  readonly kind: ModelErrorKind;
  readonly status: number | null;
  readonly retryable: boolean;
  readonly partial: Pick<ModelReply, "content" | "reasoning" | "toolCalls"> | null;
  readonly promptTokens: number | null;
  readonly contextWindow: number | null;

  constructor(kind: ModelErrorKind, message: string, options: ModelErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ModelError";
    this.kind = kind;
    this.status = options.status ?? null;
    this.retryable = options.retryable ?? false;
    this.partial = options.partial ?? null;
    this.promptTokens = options.promptTokens ?? null;
    this.contextWindow = options.contextWindow ?? null;
  }
}
