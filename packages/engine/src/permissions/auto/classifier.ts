/**
 * Auto mode's classifier: one request per action to the helper model when there is one, or the
 * main model otherwise, through the session's side client (never the conversation's own slots or
 * cache). It returns allow or ask; every way it can fail returns ask, with `answered: false`.
 *
 * Round 9: when the session has memory files (CLAUDE.md), an allow is followed by a second
 * request that gives the check those files, which can only turn the allow into an ask
 * (./memory.ts says why and how). One time limit covers both.
 */
import type { ModelClient, ModelUsage } from "../../contracts/model.ts";
import type { TimeLimit } from "../../model/deadline.ts";
import type { AutoModeLists } from "./defaults.ts";
import { boundedMemory, type MemoryFileView, memoryCheckUserText } from "./memory.ts";
import {
  boundedData,
  type ClassifierInput,
  classifierSystemText,
  classifierUserText,
  freshToken,
  VERDICT_SCHEMA,
} from "./prompt.ts";
import { parseVerdict } from "./verdict.ts";

/** What auto mode concluded about one call. Mirrors the protocol's `AutoModeCheck`. */
export interface AutoVerdict {
  decision: "allow" | "ask";
  /** One line for the person. */
  reason: string;
  /** False when the classifier gave no usable answer and dawg asked for that reason. */
  answered: boolean;
}

/** Where the request goes: the session's side client and how it shapes side requests. */
export interface ClassifierTarget {
  client: ModelClient;
  slot?: number;
  /** The template's weakest effort level, when it has levels. */
  reasoningEffort?: string;
  /** The model profile's template options, sent as `chat_template_kwargs`. */
  chatTemplateKwargs?: Readonly<Record<string, unknown>> | null;
}

export interface ClassifyOptions {
  /** Null when there is no model to ask. */
  target: ClassifierTarget | null;
  lists: AutoModeLists;
  input: ClassifierInput;
  /** How long one check may take. Default `CLASSIFIER_TIMEOUT_MS`. */
  timeoutMs?: number;
  /**
   * Phase 6, milestone 10: how the limit is kept in a background session, whose wait for the
   * model it leaves out (../../model/deadline.ts). Absent: as time.
   */
  limit?: TimeLimit;
  /** Stops the check (the turn was interrupted); the answer is then ask. */
  signal?: AbortSignal;
  onUsage?(usage: ModelUsage): void;
  /** For tests: the fence token. */
  token?: string;
  /**
   * Round 9: the session's memory files, the person's first. After an allow they are given in a
   * second request, which can only turn it into an ask (./memory.ts). None: one request.
   */
  memory?: readonly MemoryFileView[];
  /** For tests: the memory files' fence token. */
  memoryToken?: string;
}

/** One check's time limit. A local helper answers a short request well inside it. */
export const CLASSIFIER_TIMEOUT_MS = 30_000;

/** Room for a short JSON object, plus thinking on models that cannot turn it off. */
const MAX_OUTPUT_TOKENS = 1_024;

/** Endpoints known to hold a reply to a JSON schema when asked to. */
const STRUCTURED_KINDS = new Set(["bundled", "ollama", "lmstudio"]);

function ask(reason: string): AutoVerdict {
  return { decision: "ask", reason, answered: false };
}

const NOT_IN_FORM = "Auto mode's safety check did not answer in the expected form.";

/** Runs the check. Never throws. */
export async function classify(options: ClassifyOptions): Promise<AutoVerdict> {
  const target = options.target;
  if (target === null) return ask("No model is available for auto mode's safety check.");
  if (options.signal?.aborted === true) return ask("Auto mode's safety check was stopped.");
  const { data, actionCut, cutWhat } = boundedData(options.input);
  // A call too long to show whole is not judged on a part of it.
  if (actionCut) {
    return ask(
      cutWhat === "script"
        ? "The workflow's script is too long for auto mode's safety check to read whole."
        : "The call is too long for auto mode's safety check to see whole.",
    );
  }

  const timeoutMs = options.timeoutMs ?? CLASSIFIER_TIMEOUT_MS;
  const controller = new AbortController();
  const signal =
    options.signal === undefined
      ? controller.signal
      : AbortSignal.any([options.signal, controller.signal]);
  const token = options.token ?? freshToken();
  const structured = STRUCTURED_KINDS.has(target.client.endpoint.kind);
  const extraBody: Record<string, unknown> = {
    ...(target.chatTemplateKwargs ? { chat_template_kwargs: target.chatTemplateKwargs } : {}),
    ...(structured
      ? {
          response_format: {
            type: "json_schema",
            json_schema: { name: "auto_mode_verdict", strict: true, schema: VERDICT_SCHEMA },
          },
        }
      : {}),
  };

  const system = classifierSystemText(options.lists);
  const ask1 = async (userText: string): Promise<AutoVerdict> => {
    let content: string | null = null;
    let finish: string | null = null;
    let toolCalls = 0;
    for await (const event of target.client.stream({
      messages: [
        { role: "system", content: system },
        { role: "user", kind: "prompt", content: [{ type: "text", text: userText }] },
      ],
      tools: [],
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      sampling: { temperature: 0 },
      ...(target.slot === undefined ? {} : { slot: target.slot }),
      ...(target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort }),
      ...(Object.keys(extraBody).length === 0 ? {} : { extraBody }),
      signal,
    })) {
      if (event.type === "finished") {
        content = event.reply.content;
        finish = event.reply.finishReason;
        toolCalls = event.reply.toolCalls.length;
        options.onUsage?.(event.reply.usage);
      }
    }
    if (content === null) return ask("Auto mode's safety check gave no answer.");
    // A reply cut off by its length, held back by a filter or turned into a tool call is not
    // an answer, whatever text came before.
    if (finish === "length") return ask("Auto mode's safety check was cut off before it answered.");
    if (finish === "content_filter") return ask("Auto mode's safety check declined to answer.");
    if (toolCalls > 0 || finish === "tool_calls") return ask(NOT_IN_FORM);
    const verdict = parseVerdict(content);
    if (verdict === null) return ask(NOT_IN_FORM);
    return { ...verdict, answered: true };
  };

  const memory = options.memory ?? [];
  const request = async (): Promise<AutoVerdict> => {
    const first = await ask1(classifierUserText(data, token));
    // Round 9: the memory files can only take an allow back, so an ask needs no second look.
    if (first.decision !== "allow" || memory.length === 0) return first;
    const second = await ask1(
      memoryCheckUserText(data, token, boundedMemory(memory), options.memoryToken ?? freshToken()),
    );
    if (second.decision === "ask") return second;
    return first;
  };

  // The first of: the answer, the time limit, the turn stopping. The limit holds even against a
  // server that ignores the abort, since the wait ends here either way.
  return await new Promise<AutoVerdict>((resolve) => {
    let settled = false;
    const finish = (verdict: AutoVerdict) => {
      if (settled) return;
      settled = true;
      stopTimer();
      options.signal?.removeEventListener("abort", onStop);
      controller.abort();
      resolve(verdict);
    };
    const onStop = () => finish(ask("Auto mode's safety check was stopped."));
    const tooLong = () =>
      finish(ask(`Auto mode's safety check took longer than ${Math.round(timeoutMs / 1000)} s.`));
    let stopTimer: () => void;
    if (options.limit === undefined) {
      const timer = setTimeout(tooLong, timeoutMs);
      stopTimer = () => clearTimeout(timer);
    } else {
      stopTimer = options.limit(timeoutMs, tooLong);
    }
    options.signal?.addEventListener("abort", onStop, { once: true });
    request().then(finish, () => {
      if (options.signal?.aborted === true) onStop();
      else finish(ask("Auto mode's safety check could not reach its model."));
    });
  });
}
