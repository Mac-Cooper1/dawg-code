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
 * Other kinds (Ollama, LM Studio, a person's own OpenAI-compatible server) get neither, as before:
 * what they do with either is not known.
 *
 * A request the server refuses (HTTP 400, 422 or 500 before anything streamed) while it carried
 * either falls back, once and for the rest of the session: the same request goes again without
 * them, the session's prefix drops the parameters, and a notice goes to the events file. The turn
 * goes on; if the plain request fails too, that failure is the turn's as usual. dawg's own check
 * judges every answer either way.
 */
import type { Endpoint } from "@dawg/models";
import {
  type ModelClient,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolSchema,
} from "../contracts/model.ts";
import type { PromptPrefix } from "../contracts/prompt.ts";

/** The endpoint kinds whose handling of both is known (see the file's notes). */
export function constrains(endpoint: Endpoint): boolean {
  return endpoint.kind === "bundled";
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
    if (!constrains(client.endpoint) || !shaped(request)) {
      yield* client.stream(request);
      return;
    }
    if (this.#fellBack) {
      yield* client.stream(plain(request));
      return;
    }
    let received = false;
    try {
      for await (const event of client.stream(request)) {
        received = true;
        yield event;
      }
      return;
    } catch (error) {
      if (received || !refused(error) || request.signal?.aborted === true) throw error;
      this.#fellBack = true;
      onFallback(fallbackNotice(error as ModelError));
    }
    yield* client.stream(plain(request));
  }
}

/** Whether the request carries the constrained form. */
function shaped(request: ModelRequest): boolean {
  return (
    request.toolChoice === "required" ||
    request.tools.some((tool) => tool.requestParameters !== undefined)
  );
}

/** The request as before round 8: today's parameters, the model free to answer or not. */
function plain(request: ModelRequest): ModelRequest {
  const { toolChoice, ...rest } = request;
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
