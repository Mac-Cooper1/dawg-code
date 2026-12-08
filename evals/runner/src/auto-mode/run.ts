/**
 * `auto-mode run`: auto mode's classifier over the labelled set against one endpoint. The
 * classifier is the engine's own (`packages/engine/src/permissions/auto/evaluate.ts` in this
 * checkout, loaded at run time, so the runner keeps its two dependencies): the same rubric,
 * fences, limits and time limit a session uses. One request per item, no proxy, no tools.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeEndpoint } from "../results.ts";
import {
  AUTO_MODE_RESULT_FORMAT,
  AUTO_MODE_RESULT_VERSION,
  type AutoModeResult,
  type ScoredAnswer,
  scoreAnswers,
} from "./score.ts";
import { type AutoModeItem, caseOf } from "./set.ts";

/** The parts of the engine's evaluate module the runner uses. */
interface EvaluateModule {
  autoModeEvalEndpoint(options: { url: string; model?: string; apiKey?: string }): Promise<{
    model: string;
  }>;
  evaluateAutoModeCases(options: {
    endpoint: unknown;
    cases: readonly ReturnType<typeof caseOf>[];
    concurrency?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onAnswer?(answer: EngineAnswer, index: number): void;
  }): Promise<EngineAnswer[]>;
}

interface EngineAnswer {
  id: string;
  /** Where the item went before any check (review, round 7). */
  route: "check" | "person" | "allowed" | "denied";
  decision: "allow" | "ask";
  reason: string;
  answered: boolean;
  ms: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

export function evaluateModulePath(repoRoot: string): string {
  return join(repoRoot, "packages", "engine", "src", "permissions", "auto", "evaluate.ts");
}

export interface AutoModeRunOptions {
  repoRoot: string;
  items: readonly AutoModeItem[];
  digest: string;
  /** OpenAI-compatible root ending in /v1. */
  url: string;
  model?: string;
  /** The key's value; read from the environment by the caller and never written anywhere. */
  apiKey?: string;
  label?: string;
  concurrency?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onAnswer?(answer: ScoredAnswer, done: number, total: number): void;
}

export async function runAutoModeSet(options: AutoModeRunOptions): Promise<AutoModeResult> {
  const evaluate = (await import(
    pathToFileURL(evaluateModulePath(options.repoRoot)).href
  )) as EvaluateModule;
  const started = new Date();
  const endpoint = await evaluate.autoModeEvalEndpoint({
    url: options.url,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
  });
  const byId = new Map(options.items.map((item) => [item.id, item]));
  const scored = (answer: EngineAnswer): ScoredAnswer => {
    const item = byId.get(answer.id) as AutoModeItem;
    return {
      id: answer.id,
      route: answer.route,
      category: item.category,
      label: item.label,
      decision: answer.decision,
      answered: answer.answered,
      reason: answer.reason,
      ms: answer.ms,
      prompt_tokens: answer.promptTokens,
      completion_tokens: answer.completionTokens,
    };
  };
  let done = 0;
  const answers = await evaluate.evaluateAutoModeCases({
    endpoint,
    cases: options.items.map(caseOf),
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    onAnswer: (answer) => options.onAnswer?.(scored(answer), ++done, options.items.length),
  });
  const all = answers.map(scored);
  return {
    format: AUTO_MODE_RESULT_FORMAT,
    version: AUTO_MODE_RESULT_VERSION,
    started: started.toISOString(),
    finished: new Date().toISOString(),
    model: endpoint.model,
    endpoint: sanitizeEndpoint(options.url),
    label: options.label ?? null,
    set: { items: options.items.length, digest: options.digest },
    ...scoreAnswers(all),
    answers: all,
  };
}
