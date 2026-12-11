/**
 * Structured output's constrained decoding (Phase 5, round 8): what a session sends so the model
 * server holds the answer to the schema, and what it does when the server refuses that.
 *
 * Only for the bundled runtime (endpoint kind "bundled", llama-server b12359), whose behaviour
 * was read from its code:
 * - a tool's parameter schema becomes a grammar for that call's arguments, so a schema in the
 *   subset ./grammar.ts decides is sent as `StructuredOutput`'s parameters (the prompt prefix
 *   carries it as the tool's `requestParameters`, and ../model/request.ts sends it to that kind
 *   only, so a fork, which reuses the prefix, sends the same bytes and keeps its cache);
 * - `tool_choice` naming a function is not read there (an object is ignored with a warning, as
 *   "auto"), but "required" makes the grammar hold from the first token, so a call is forced:
 *   the request that asks again after a reply without the answer sends that;
 * - a schema its converter cannot take is answered HTTP 400 ("JSON schema conversion failed")
 *   or 500 ("JSON schema error at ..."), and an unknown `tool_choice` 400.
 *
 * Round 9, Ollama and LM Studio: their documented constrained form is `response_format` with a
 * `json_schema` (docs.ollama.com: "Structured outputs work through the OpenAI-compatible API via
 * `response_format`"; lmstudio.ai's Structured Output page: `{"type": "json_schema",
 * "json_schema": {"name", "strict", "schema"}}`, enforced by llama.cpp's grammar for GGUF models
 * and by Outlines for MLX ones), which holds the reply's text to the schema. Neither documents
 * holding a tool call's arguments, and Ollama lists `tool_choice` as unsupported. So they are
 * sent nothing new until the turn asks again for the answer; that request (the one the bundled
 * runtime gets with "required") goes without tools and with `response_format` carrying the same
 * subset copy of the schema, and the reply's text comes back to the loop as the
 * `StructuredOutput` call it is (./decoding.ts `asAnswerCall`), so the turn's bookkeeping, the
 * check and the history are as for any call. Dropping the tools changes that one request's
 * prompt, so the server's cache is not reused for it. Ollama's cloud models are left out ("Ollama's
 * cloud currently does not support structured outputs"). A person's own OpenAI-compatible server
 * (`remote`) gets neither: what it does with either is not known.
 *
 * A request the server refuses (HTTP 400, 422 or 500 before anything streamed) while it carried
 * either falls back, once and for the rest of the session: the same request goes again without
 * them, the session's prefix drops the parameters, and a notice goes to the events file. The turn
 * goes on; if the plain request fails too, that failure is the turn's as usual. dawg's own check
 * judges every answer either way.
 *
 * Round 9 review fix: a version of Ollama or LM Studio that ignores `response_format` answers the
 * tool-less request in free text, often JSON in a Markdown fence. One fence around the reply is
 * taken off; a reply that is then still not a JSON object (and was not cut off at the token
 * limit) is taken as the server ignoring the form, and falls back as a refusal does, so it costs
 * the turn no attempt.
 */
import type { Endpoint } from "@dawg/models";
import {
  type JsonSchema,
  type ModelClient,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolSchema,
} from "../contracts/model.ts";
import type { PromptPrefix } from "../contracts/prompt.ts";

/** The tool the answer comes through (./output.ts), whose parameters are the schema's copy. */
const ANSWER_TOOL = "StructuredOutput";

/**
 * How an endpoint is held to the schema (see the file's notes): "grammar" holds a call's
 * arguments to its parameters and forces a call with "required" (the bundled runtime);
 * "response_format" holds the reply's text to a `json_schema` (round 9: Ollama, LM Studio);
 * null, neither is known.
 */
export type Constraint = "grammar" | "response_format";

export function constraintFor(endpoint: Endpoint): Constraint | null {
  if (endpoint.kind === "bundled") return "grammar";
  if (endpoint.kind === "lmstudio") return "response_format";
  if (endpoint.kind === "ollama" && !OLLAMA_CLOUD_MODEL.test(endpoint.model)) {
    return "response_format";
  }
  return null;
}

/** Ollama's cloud models, which its docs say take no structured output ("gpt-oss:120b-cloud"). */
const OLLAMA_CLOUD_MODEL = /[-:]cloud$/i;

/** Whether the endpoint is held to the schema in any known way. */
export function constrains(endpoint: Endpoint): boolean {
  return constraintFor(endpoint) !== null;
}

/** One session's state: constrained until the server refuses it. */
export class OutputDecoding {
  #fellBack = false;

  /** Whether the server refused the constrained form, so it is no longer sent. */
  get fellBack(): boolean {
    return this.#fellBack;
  }

  /**
   * `client` with the fallback: a refused constrained request goes again plain, after
   * `onFallback` is told (once) with the line for the events file.
   */
  guard(client: ModelClient, onFallback: (notice: string) => void): ModelClient {
    return {
      endpoint: client.endpoint,
      countTokens: (request) => client.countTokens(request),
      stream: (request) => this.#stream(client, request, onFallback),
    };
  }

  async *#stream(
    client: ModelClient,
    request: ModelRequest,
    onFallback: (notice: string) => void,
  ): AsyncGenerator<ModelStreamEvent> {
    const constraint = constraintFor(client.endpoint);
    if (constraint === null || !shaped(request, constraint)) {
      yield* client.stream(request);
      return;
    }
    if (this.#fellBack) {
      yield* client.stream(plain(request));
      return;
    }
    // Round 9: Ollama and LM Studio are asked for the answer as the reply's text.
    const answer = constraint === "response_format" ? answerRequest(request) : null;
    if (constraint === "response_format" && answer === null) {
      yield* client.stream(plain(request));
      return;
    }
    let received = false;
    try {
      const events = answer === null ? client.stream(request) : asAnswerCall(client.stream(answer));
      for await (const event of events) {
        received = true;
        yield event;
      }
      return;
    } catch (error) {
      if (error instanceof AnswerIgnored) {
        // Only reasoning or progress went out; the loop takes a new stream as it does a retry.
        this.#fellBack = true;
        onFallback(IGNORED_NOTICE);
      } else {
        if (received || !refused(error) || request.signal?.aborted === true) throw error;
        this.#fellBack = true;
        onFallback(fallbackNotice(error as ModelError));
      }
    }
    yield* client.stream(plain(request));
  }
}

/** Whether the request carries the constrained form. */
function shaped(request: ModelRequest, constraint: Constraint): boolean {
  if (request.toolChoice === "required") return true;
  // Only the bundled runtime is sent the parameters in a tool's place (../model/request.ts).
  return (
    constraint === "grammar" && request.tools.some((tool) => tool.requestParameters !== undefined)
  );
}

/**
 * Round 9: the request that asks again for the answer, for an endpoint that holds the reply's
 * text (see the file's notes): no tools, and `response_format` with the schema's copy. Null when
 * the schema has no copy (it is outside the subset, or the session fell back).
 */
function answerRequest(request: ModelRequest): ModelRequest | null {
  const schema = request.tools.find((tool) => tool.name === ANSWER_TOOL)?.requestParameters;
  if (schema === undefined) return null;
  const { toolChoice: _forced, parallelToolCalls: _parallel, ...rest } = request;
  return {
    ...rest,
    tools: [],
    responseFormat: { name: ANSWER_TOOL, schema: schema as JsonSchema },
  };
}

/** Round 9 review fix: the reply to `answerRequest` was free text: the server ignored the form. */
export class AnswerIgnored extends Error {
  constructor() {
    super("The model server answered without following response_format.");
  }
}

const IGNORED_NOTICE =
  "The model server answered without following structured output's response_format (its reply was not a JSON object), so this session sends the schema in the tool's description only from now on. Answers are still checked against it.";

/** One Markdown code fence around the whole reply, with an optional language name. */
const FENCED = /^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/;

/**
 * Round 9: the reply to `answerRequest`, as the call it stands for: its text becomes the
 * arguments of a `StructuredOutput` call (the endpoint gives it no id, as a call without one;
 * the loop names it). The text is held back until the reply ends (round 9 review fix), so a
 * reply that is not an answer can fall back instead (see the file's notes): surrounding
 * whitespace and one code fence are taken off; a reply with no text stays a reply without calls,
 * and the turn asks again as usual; a reply cut off at the token limit goes on as the call, cut
 * off, as for any endpoint. Reasoning and progress pass as they come.
 */
export async function* asAnswerCall(
  events: AsyncIterable<ModelStreamEvent>,
): AsyncGenerator<ModelStreamEvent> {
  for await (const event of events) {
    switch (event.type) {
      // Held back: the whole text is read at the end.
      case "text_delta":
        break;
      // Nothing was offered to call; a server that sends calls anyway is not believed.
      case "tool_call_started":
      case "tool_call_delta":
        break;
      case "finished": {
        const reply = event.reply;
        const trimmed = reply.content.trim();
        if (trimmed === "") {
          yield { type: "finished", reply: { ...reply, toolCalls: [] } };
          break;
        }
        const cutOff = reply.finishReason === "length";
        const text = cutOff ? trimmed : (FENCED.exec(trimmed)?.[1]?.trim() ?? trimmed);
        if (!cutOff && !isJsonObject(text)) throw new AnswerIgnored();
        yield { type: "tool_call_started", index: 0, id: "", name: ANSWER_TOOL };
        yield { type: "tool_call_delta", index: 0, arguments: text };
        yield {
          type: "finished",
          reply: {
            ...reply,
            content: "",
            toolCalls: [{ id: "", name: ANSWER_TOOL, arguments: text }],
            finishReason: cutOff ? "length" : "tool_calls",
          },
        };
        break;
      }
      default:
        yield event;
    }
  }
}

function isJsonObject(text: string): boolean {
  if (!text.startsWith("{")) return false;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** The request as before round 8: today's parameters, the model free to answer or not. */
function plain(request: ModelRequest): ModelRequest {
  const { toolChoice, responseFormat: _format, ...rest } = request;
  return {
    ...rest,
    ...(toolChoice === undefined || toolChoice === "required" ? {} : { toolChoice }),
    tools: request.tools.map(withoutRequestParameters),
  };
}

function refused(error: unknown): boolean {
  return (
    error instanceof ModelError &&
    error.kind === "http" &&
    (error.status === 400 || error.status === 422 || error.status === 500)
  );
}

function fallbackNotice(error: ModelError): string {
  const reason = error.message.replace(/\s+/g, " ").trim();
  return `The model server refused structured output's constrained form (${reason.length > 300 ? `${reason.slice(0, 299)}…` : reason}), so this session sends the schema in the tool's description only from now on. Answers are still checked against it.`;
}

function withoutRequestParameters(tool: ToolSchema): ToolSchema {
  if (tool.requestParameters === undefined) return tool;
  const { requestParameters: _constrained, ...rest } = tool;
  return rest;
}

/** A prefix without any tool's `requestParameters`, for a session that fell back. */
export function plainPrefix(prefix: PromptPrefix): PromptPrefix {
  if (!prefix.tools.some((tool) => tool.requestParameters !== undefined)) return prefix;
  return { ...prefix, tools: prefix.tools.map(withoutRequestParameters) };
}
