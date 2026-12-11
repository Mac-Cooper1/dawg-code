/**
 * Added (round 8): `onElicitation`. An MCP server's request for input (MCP elicitation) goes to
 * the caller's callback rather than being declined. What the server sent is bounded before the
 * callback sees it (message, labels, number of fields and choices), and the callback's answer is
 * checked against the form the way the engine checks a person's: an answer that does not fit is
 * declined rather than sent.
 */
import {
  type ElicitationContent,
  type ElicitationField,
  type EventPayload,
  elicitationIssues,
} from "@dawg/protocol";
import type { ElicitationRequest, ElicitationResult } from "./types.ts";

type Ask = EventPayload<"elicitation.requested">;

/** Limits on what a server's request may put before the callback. */
const MESSAGE_MAX_CHARS = 4_000;
const LABEL_MAX_CHARS = 500;
const FIELDS_MAX = 64;
const OPTIONS_MAX = 256;
const URL_MAX_CHARS = 8_192;

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The server's request as the callback gets it, or null when it is too big to pass on. */
export function elicitationRequest(ask: Ask): ElicitationRequest | null {
  if (ask.fields.length > FIELDS_MAX) return null;
  if (ask.fields.some((f) => "options" in f && f.options.length > OPTIONS_MAX)) return null;
  if (ask.url !== null && ask.url.length > URL_MAX_CHARS) return null;
  const request: ElicitationRequest = {
    serverName: cut(ask.server, LABEL_MAX_CHARS),
    message: cut(ask.message, MESSAGE_MAX_CHARS),
    mode: ask.mode,
  };
  if (ask.mode === "url") {
    if (ask.url !== null) request.url = ask.url;
    return request;
  }
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const field of ask.fields) {
    properties[field.name] = propertyOf(field);
    if (field.required) required.push(field.name);
  }
  request.requestedSchema = {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
  return request;
}

/** One field as MCP's restricted JSON Schema writes it. */
function propertyOf(field: ElicitationField): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (field.title !== null) out.title = cut(field.title, LABEL_MAX_CHARS);
  if (field.description !== null) out.description = cut(field.description, LABEL_MAX_CHARS);
  const set = (key: string, value: unknown) => {
    if (value !== null && value !== undefined) out[key] = value;
  };
  switch (field.type) {
    case "string":
      out.type = "string";
      set("format", field.format);
      set("minLength", field.minLength);
      set("maxLength", field.maxLength);
      set("default", field.default);
      break;
    case "number":
    case "integer":
      out.type = field.type;
      set("minimum", field.minimum);
      set("maximum", field.maximum);
      set("default", field.default);
      break;
    case "boolean":
      out.type = "boolean";
      set("default", field.default);
      break;
    case "select":
      out.type = "string";
      out.oneOf = field.options.map((o) => ({
        const: o.value,
        title: cut(o.title ?? o.value, LABEL_MAX_CHARS),
      }));
      set("default", field.default);
      break;
    case "multiselect":
      out.type = "array";
      out.items = {
        anyOf: field.options.map((o) => ({
          const: o.value,
          title: cut(o.title ?? o.value, LABEL_MAX_CHARS),
        })),
      };
      set("minItems", field.minItems);
      set("maxItems", field.maxItems);
      set("default", field.default);
      break;
  }
  return out;
}

/** The answer the engine is sent: the callback's, when it fits the form; else a decline. */
export function elicitationAnswer(
  ask: Ask,
  result: unknown,
): { action: "accept" | "decline" | "cancel"; content?: ElicitationContent; problem?: string } {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return { action: "decline", problem: "the callback gave no answer dawg can use" };
  }
  const { action, content } = result as ElicitationResult;
  if (action === "decline" || action === "cancel") return { action };
  if (action !== "accept") {
    return {
      action: "decline",
      problem: 'the callback\'s action is not "accept", "decline" or "cancel"',
    };
  }
  if (ask.mode === "url") return { action: "accept" };
  const given = content ?? {};
  if (given === null || typeof given !== "object" || Array.isArray(given)) {
    return { action: "decline", problem: "the callback's content is not an object" };
  }
  // Read once, as plain JSON: getters and the like run here, and only here.
  let plain: Record<string, unknown>;
  try {
    plain = JSON.parse(JSON.stringify(given)) as Record<string, unknown>;
  } catch {
    return { action: "decline", problem: "the callback's content cannot be sent as JSON" };
  }
  const issues = elicitationIssues(ask.fields, plain);
  if (issues.length > 0) {
    const first = issues[0];
    return {
      action: "decline",
      problem: `the callback's answer does not fit the form (${first?.field === null || first === undefined ? "" : `${first.field}: `}${first?.message ?? ""})`,
    };
  }
  return { action: "accept", content: plain as ElicitationContent };
}
