/**
 * Questions (AskUserQuestion) and MCP servers' requests for input as ACP's `elicitation/create`,
 * and the editor's answers back as dawg's. Pure functions, as in ./translate.ts: ./session.ts
 * decides who may be asked, and when.
 *
 * - A question set becomes one form: for each question a choice field (a select, or a
 *   multiselect when several may be picked) and a text field beside it for an answer of the
 *   person's own, as the app offers.
 * - An MCP server's form keeps its fields, in ACP's restricted schema. The message names the
 *   server that asks (and the agent whose call it was), so the editor can say who wants what.
 * - A URL request goes in ACP's URL mode, only for a web address. For a page the server refused
 *   a call until it is done (-32042), a one-field form follows, whose accept says the person is
 *   done there, as the app's card asks.
 *
 * Everything sent is bounded, and the model's and the server's text has its control characters
 * taken out. An answer is believed only when it is an object whose every value fits the form
 * (its types, choices and limits) and the bounds below; anything else is malformed, which the
 * session takes as a decline. An answer is data for the tool or server that asked, and nothing
 * else.
 */
import type {
  CreateElicitationRequest,
  ElicitationPropertySchema,
  EnumOption,
} from "@agentclientprotocol/sdk/unstable";
import {
  type ElicitationContent,
  type ElicitationField,
  type EventPayload,
  elicitationIssues,
  type Question,
  type QuestionAnswer,
} from "@dawg/protocol";
import { z } from "zod";
import { plain } from "../elicitation.ts";
import { bounded, label } from "./translate.ts";

/** Most fields a form may have, and most choices one field may offer. */
export const MAX_FORM_FIELDS = 64;
export const MAX_FORM_OPTIONS = 256;
/** Most characters of the message shown with a form, and of a field's description. */
const MAX_MESSAGE_CHARS = 8_000;
const MAX_DESCRIPTION_CHARS = 2_000;
/** Most characters of one string in an answer, and most values one multiselect answer holds. */
export const MAX_ANSWER_CHARS = 20_000;
const MAX_ANSWER_ITEMS = MAX_FORM_OPTIONS;
/** Most characters of one `elicitation/create` request, as JSON. A longer one is not sent. */
export const MAX_FORM_JSON = 1024 * 1024;
/** The longest web address offered, as the engine allows. */
const MAX_URL_CHARS = 8_192;

/**
 * What the editor answers to `elicitation/create`, checked before it is believed. Another action
 * (a future or custom one) does not parse, and is malformed.
 */
export const ElicitationAnswerSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.unknown().optional(),
});
export type ElicitationAnswer = z.infer<typeof ElicitationAnswerSchema>;

type Scope = { sessionId: string; toolCallId?: string };

function scope(sessionId: string, toolCallId: string | null): Scope {
  return toolCallId === null ? { sessionId } : { sessionId, toolCallId };
}

/** Untrusted text for a message or a description: no control characters, bounded. */
function text(value: string, max: number): string {
  return bounded(plain(value), max);
}

function fits(request: CreateElicitationRequest): boolean {
  return JSON.stringify(request).length <= MAX_FORM_JSON;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An accepted form's content: an object, or nothing at all (no field filled in). */
function contentOf(content: unknown): Record<string, unknown> | null {
  if (content === undefined || content === null) return {};
  return isObject(content) ? content : null;
}

// ---------------------------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------------------------

/** The field names of question `index` (from 0): its choice, and the person's own answer. */
export const choiceField = (index: number) => `q${index + 1}`;
export const ownField = (index: number) => `q${index + 1}_own`;

function choices(question: Question): EnumOption[] {
  return question.options.slice(0, MAX_FORM_OPTIONS).map((option) => ({
    const: option.label,
    title: label(option.label),
    ...(option.description === undefined || option.description.trim() === ""
      ? {}
      : { description: label(option.description, 500) }),
  }));
}

/**
 * The model's questions as one form, or null when it would be too large to send. No field is
 * required: the person may pick, type an answer of their own, or both.
 */
export function questionForm(
  sessionId: string,
  payload: EventPayload<"question.asked">,
  toolCallId: string | null,
): CreateElicitationRequest | null {
  const questions = payload.questions;
  if (questions.length > MAX_FORM_FIELDS / 2) return null;
  const properties: [string, ElicitationPropertySchema][] = [];
  questions.forEach((question, index) => {
    const title = label(question.header ?? `Question ${index + 1}`, 100);
    const description = text(question.question, MAX_DESCRIPTION_CHARS);
    const offered = choices(question);
    if (offered.length > 0) {
      properties.push([
        choiceField(index),
        question.multiSelect
          ? { type: "array", title, description, items: { anyOf: offered } }
          : { type: "string", title, description, oneOf: offered },
      ]);
    }
    properties.push([
      ownField(index),
      {
        type: "string",
        title: offered.length > 0 ? `${title}: your own answer` : title,
        description:
          offered.length > 0
            ? "Optional. Type an answer instead of a choice, or a note beside it."
            : description,
        maxLength: MAX_ANSWER_CHARS,
      },
    ]);
  });
  const asked = questions.map((q, i) => `${i + 1}. ${plain(q.question)}`).join("\n");
  const request: CreateElicitationRequest = {
    mode: "form",
    ...scope(sessionId, toolCallId),
    message: bounded(
      `The model asks ${questions.length === 1 ? "a question" : `${questions.length} questions`}:\n${asked}`,
      MAX_MESSAGE_CHARS,
    ),
    requestedSchema: {
      type: "object",
      title: questions.length === 1 ? "A question from the model" : "Questions from the model",
      properties: Object.fromEntries(properties),
    },
  };
  return fits(request) ? request : null;
}

/**
 * The person's answers to the questions, from an accepted form's content, or null when it does
 * not fit the form: a field it does not have, a choice it did not offer, a value too long.
 */
export function questionAnswers(
  questions: readonly Question[],
  content: unknown,
): QuestionAnswer[] | null {
  const values = contentOf(content);
  if (values === null) return null;
  const known = new Set(questions.flatMap((_, i) => [choiceField(i), ownField(i)]));
  if (Object.keys(values).some((key) => !known.has(key))) return null;
  const answers: QuestionAnswer[] = [];
  for (const [index, question] of questions.entries()) {
    const labels = new Set(choices(question).map((option) => option.const));
    const picked = Object.hasOwn(values, choiceField(index))
      ? values[choiceField(index)]
      : undefined;
    const own = Object.hasOwn(values, ownField(index)) ? values[ownField(index)] : undefined;
    let selected: string[] = [];
    if (picked !== undefined && picked !== null) {
      if (question.multiSelect) {
        if (!Array.isArray(picked) || picked.length > labels.size) return null;
        if (!picked.every((value) => typeof value === "string" && labels.has(value))) return null;
        if (new Set(picked).size !== picked.length) return null;
        selected = picked as string[];
      } else {
        if (typeof picked !== "string" || !labels.has(picked)) return null;
        selected = [picked];
      }
    }
    const answer: QuestionAnswer = { question: question.question, selected };
    if (own !== undefined && own !== null) {
      if (typeof own !== "string" || own.length > MAX_ANSWER_CHARS) return null;
      if (own.trim() !== "") answer.text = own;
    }
    answers.push(answer);
  }
  return answers;
}

// ---------------------------------------------------------------------------------------------
// An MCP server's request for input
// ---------------------------------------------------------------------------------------------

/** Who asks: the server, and the agent whose call it was. */
function asker(payload: EventPayload<"elicitation.requested">): string {
  const agent = payload.agent;
  const forAgent =
    agent === undefined
      ? ""
      : ` during a call of the ${label(agent.agentType, 100)} agent (${label(agent.description, 200)})`;
  return `The MCP server "${label(payload.server, 100)}"${forAgent}`;
}

function fieldSchema(field: ElicitationField): ElicitationPropertySchema {
  const base = {
    title: label(field.title ?? field.name),
    ...(field.description === null
      ? {}
      : { description: text(field.description, MAX_DESCRIPTION_CHARS) }),
  };
  const some = <K extends string, V>(key: K, value: V | null) =>
    (value === null ? {} : { [key]: value }) as { [P in K]?: V };
  const options = (list: { value: string; title: string | null }[]): EnumOption[] =>
    list.map((option) => ({ const: option.value, title: label(option.title ?? option.value) }));
  switch (field.type) {
    case "string":
      return {
        type: "string",
        ...base,
        ...some("format", field.format),
        ...some("minLength", field.minLength),
        ...some("maxLength", field.maxLength),
        ...some("default", field.default),
      };
    case "number":
    case "integer":
      return {
        type: field.type,
        ...base,
        ...some("minimum", field.minimum),
        ...some("maximum", field.maximum),
        ...some("default", field.default),
      };
    case "boolean":
      return { type: "boolean", ...base, ...some("default", field.default) };
    case "select":
      return {
        type: "string",
        ...base,
        oneOf: options(field.options),
        ...some("default", field.default),
      };
    case "multiselect":
      return {
        type: "array",
        ...base,
        items: { anyOf: options(field.options) },
        ...some("minItems", field.minItems),
        ...some("maxItems", field.maxItems),
        ...some("default", field.default),
      };
  }
}

/** A server's form in ACP's form mode, or null when it is too large to send. */
export function serverForm(
  sessionId: string,
  payload: EventPayload<"elicitation.requested">,
  toolCallId: string | null,
): CreateElicitationRequest | null {
  const fields = payload.fields;
  if (fields.length > MAX_FORM_FIELDS) return null;
  if (
    fields.some(
      (f) =>
        (f.type === "select" || f.type === "multiselect") && f.options.length > MAX_FORM_OPTIONS,
    )
  ) {
    return null;
  }
  const required = fields.filter((f) => f.required).map((f) => f.name);
  const request: CreateElicitationRequest = {
    mode: "form",
    ...scope(sessionId, toolCallId),
    message: `${asker(payload)} asks: ${text(payload.message, MAX_MESSAGE_CHARS)}`,
    requestedSchema: {
      type: "object",
      title: label(`Input for the MCP server ${payload.server}`),
      // Object.fromEntries makes every name a property of its own, "__proto__" included.
      properties: Object.fromEntries(fields.map((field) => [field.name, fieldSchema(field)])),
      ...(required.length === 0 ? {} : { required }),
    },
  };
  return fits(request) ? request : null;
}

/** One value of an answer, within the bounds; false when it is not one a form can hold. */
function boundedValue(value: unknown): boolean {
  if (typeof value === "string") return value.length <= MAX_ANSWER_CHARS;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  return (
    Array.isArray(value) &&
    value.length <= MAX_ANSWER_ITEMS &&
    value.every((item) => typeof item === "string" && item.length <= MAX_ANSWER_CHARS)
  );
}

/**
 * The server's answer from an accepted form's content, or null when it does not fit the form
 * (as the engine checks it: required fields, types, choices, limits, unknown names).
 */
export function serverAnswer(
  fields: readonly ElicitationField[],
  content: unknown,
): ElicitationContent | null {
  const values = contentOf(content);
  if (values === null) return null;
  const entries = Object.entries(values);
  if (entries.length > fields.length) return null;
  if (!entries.every(([, value]) => boundedValue(value))) return null;
  if (elicitationIssues(fields, values).length > 0) return null;
  return Object.fromEntries(entries) as ElicitationContent;
}

/**
 * A server's page to open, in ACP's URL mode, or null when it is not a web address within the
 * engine's bounds. The engine's request id is the `elicitationId`: unique on the connection.
 */
export function serverUrl(
  sessionId: string,
  payload: EventPayload<"elicitation.requested">,
  toolCallId: string | null,
): CreateElicitationRequest | null {
  const url = payload.url;
  if (url === null || url.length > MAX_URL_CHARS) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  } catch {
    return null;
  }
  const request: CreateElicitationRequest = {
    mode: "url",
    ...scope(sessionId, toolCallId),
    elicitationId: payload.requestId,
    url,
    message: `${asker(payload)} asks you to open a page: ${text(payload.message, MAX_MESSAGE_CHARS)}`,
  };
  return fits(request) ? request : null;
}

/** The field of the form that asks whether the person is done on a page. */
export const PAGE_DONE_FIELD = "done";

/**
 * After the editor opened a page for a call the server refused until it is done (-32042): a
 * one-field form whose accept says the person is done there, so dawg calls again, as the app's
 * card asks. Its decline gives the call up. Null when it would be too large to send.
 */
export function pageDoneForm(
  sessionId: string,
  payload: EventPayload<"elicitation.requested">,
  toolCallId: string | null,
): CreateElicitationRequest | null {
  const page = payload.url === null ? "the page" : `the page ${text(payload.url, MAX_URL_CHARS)}`;
  const request: CreateElicitationRequest = {
    mode: "form",
    ...scope(sessionId, toolCallId),
    message: `${asker(payload)} waits until you are done on ${page}. Accept once you are done there, so dawg calls it again; decline to give the call up.`,
    requestedSchema: {
      type: "object",
      title: label(`Done on the page of ${payload.server}?`),
      properties: {
        [PAGE_DONE_FIELD]: { type: "boolean", title: "I am done on the page", default: true },
      },
    },
  };
  return fits(request) ? request : null;
}

/** Whether an accepted page form says the person is done: no other field, and not `done: false`. */
export function pageDone(content: unknown): boolean {
  const values = contentOf(content);
  if (values === null || Object.keys(values).some((key) => key !== PAGE_DONE_FIELD)) return false;
  const done = values[PAGE_DONE_FIELD];
  return done === undefined || done === true;
}
