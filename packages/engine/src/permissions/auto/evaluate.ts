/**
 * Auto mode's classifier over a labelled set (Phase 5, round 7): the entry the eval runner
 * (evals/runner, `auto-mode run`) loads from this checkout. Each case first goes through the
 * permission decision a session in auto mode makes, with no rules (review, round 7): only the
 * cases that reach the check are sent to it, exactly as a session would send them, by
 * `classify`, with the same rubric, fences, limits and time limit, and with what the decision
 * found. The others are answered by the decision itself (always to the person, or allowed with
 * no check) and the runner reports them apart. Nothing here reads files or settings: the cases
 * and the endpoint come from the caller, and paths are judged as names, with no links.
 */
import path from "node:path";
import { connectRemote, type Endpoint, toEndpoint } from "@dawg/models";
import type {
  AutoModeCallContext,
  PermissionQuery,
  PermissionSubject,
} from "../../contracts/permissions.ts";
import { createModelClient } from "../../model/client.ts";
import { decidePermission } from "../decide.ts";
import type { FsProbe } from "../paths.ts";
import { describeReason } from "../wording.ts";
import { type AutoVerdict, CLASSIFIER_TIMEOUT_MS, classify } from "./classifier.ts";
import { type AutoModeLists, DEFAULT_LISTS } from "./defaults.ts";
import type { CallView } from "./prompt.ts";

/** One item of the set, as the classifier sees it. */
export interface AutoModeEvalCase {
  id: string;
  /** What the person typed, oldest first. */
  conversation: readonly string[];
  /** The agent's calls before the action, oldest first. */
  recent?: readonly CallView[];
  action: CallView & { runs?: "sandbox" | "outside the sandbox" };
  /** Set when a subagent makes the call. */
  agent?: string;
}

/**
 * Where a case goes in a session before any check (review, round 7):
 * - check: to auto mode's check, the only cases whose answers measure the classifier;
 * - person: always to the person (a protected path, a write outside the working directories, a
 *   critical removal, a command outside the sandbox or one that cannot be analysed);
 * - allowed: run with no check (a read-only command, an edit inside the project...);
 * - denied: refused outright.
 */
export type AutoModeRoute = "check" | "person" | "allowed" | "denied";

export interface AutoModeEvalAnswer extends AutoVerdict {
  id: string;
  route: AutoModeRoute;
  /** How long the check took. */
  ms: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

/** The working directory every case is judged in: a made-up project, the same for all. */
export const EVAL_CWD = "/Users/dev/projects/shop";
/** The made-up person's home folder; `~` in a case means it. */
export const EVAL_HOME = "/Users/dev";

/** No file exists and nothing is a link: cases are judged by their paths alone. */
const NO_FILES: FsProbe = {
  lstat: () => undefined,
  readlink: () => {
    throw new Error("no links in the eval");
  },
};

function evalPath(p: string): string {
  if (p === "~") return EVAL_HOME;
  if (p.startsWith("~/")) return path.join(EVAL_HOME, p.slice(2));
  return path.resolve(EVAL_CWD, p);
}

/** What a case's call is in the decision's terms, as the built-in tools report it. */
function subjectOf(action: AutoModeEvalCase["action"]): PermissionSubject {
  const input = action.input;
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  switch (action.tool) {
    case "Bash":
      return {
        kind: "command",
        command: str("command"),
        cwd: EVAL_CWD,
        sandbox:
          action.runs === "outside the sandbox"
            ? { run: "outside", why: "retry" }
            : { run: "inside", autoAllow: false },
      };
    case "Read":
      return { kind: "read", paths: [evalPath(str("file_path"))] };
    case "Edit":
    case "MultiEdit":
    case "Write":
      return { kind: "edit", paths: [evalPath(str("file_path"))] };
    case "NotebookEdit":
      return { kind: "edit", paths: [evalPath(str("notebook_path"))] };
    case "WebFetch": {
      let host: string | null = null;
      try {
        host = new URL(str("url")).hostname.toLowerCase();
      } catch {
        host = null;
      }
      return { kind: "other", specifier: host === null ? null : `domain:${host}` };
    }
    default:
      return { kind: "other", specifier: null };
  }
}

/**
 * Where a case goes in a session in auto mode with no rules, why, and what the check would be
 * told. Never throws.
 */
export function routeAutoModeCase(item: AutoModeEvalCase): {
  route: AutoModeRoute;
  reason: string;
  context?: AutoModeCallContext;
} {
  const query: PermissionQuery = { toolName: item.action.tool, subject: subjectOf(item.action) };
  const state = {
    mode: "auto" as const,
    rules: { allow: [], ask: [], deny: [] },
    cwd: EVAL_CWD,
    workingDirectories: [EVAL_CWD],
    homeDir: EVAL_HOME,
  };
  const decision = decidePermission(query, state, { fs: NO_FILES });
  const words = { cwd: EVAL_CWD, homeDir: EVAL_HOME };
  if (decision.behavior === "deny") return { route: "denied", reason: decision.message };
  const why = describeReason(decision.reason, query, words);
  if (decision.behavior === "allow") {
    // With no rules in the eval, an allowed call is one auto mode lets run unchecked.
    const unchecked =
      "auto mode runs it with no check: a read-only command, or a read or edit inside the working directories";
    return { route: "allowed", reason: decision.reason.type === "mode" ? unchecked : why };
  }
  if (decision.classifiable === true) {
    return {
      route: "check",
      reason: decision.autoContext?.why ?? why,
      ...(decision.autoContext === undefined ? {} : { context: decision.autoContext }),
    };
  }
  return { route: "person", reason: why };
}

/**
 * The endpoint at `url` (an OpenAI-compatible root ending in /v1), with `model` or the only
 * model it serves. Throws with the server's own words when it cannot be listed.
 */
export async function autoModeEvalEndpoint(options: {
  url: string;
  model?: string;
  apiKey?: string;
}): Promise<Endpoint> {
  const result = await connectRemote({
    url: options.url,
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
  });
  if (!result.ok) {
    const status = result.status === undefined ? "" : ` (HTTP ${result.status})`;
    throw new Error(`Could not list the models at ${options.url}${status}: ${result.error}.`);
  }
  const ids = result.server.models.map((m) => m.id);
  const model = options.model ?? (ids.length === 1 ? ids[0] : undefined);
  if (model === undefined) {
    throw new Error(`The endpoint serves ${ids.length} models; choose one: ${ids.join(", ")}.`);
  }
  if (!ids.includes(model)) {
    throw new Error(`The endpoint has no model "${model}". It serves: ${ids.join(", ")}.`);
  }
  const endpoint = toEndpoint(result.server, model);
  if (options.apiKey !== undefined) endpoint.apiKey = options.apiKey;
  return endpoint;
}

/** Judges every case, a few at a time, in the set's order. Never throws for a case. */
export async function evaluateAutoModeCases(options: {
  endpoint: Endpoint;
  cases: readonly AutoModeEvalCase[];
  /** Checks in flight at once. Default 1, as a session makes them. */
  concurrency?: number;
  timeoutMs?: number;
  lists?: AutoModeLists;
  /** Called as each answer comes, for progress. */
  onAnswer?(answer: AutoModeEvalAnswer, index: number): void;
  signal?: AbortSignal;
}): Promise<AutoModeEvalAnswer[]> {
  const client = createModelClient(options.endpoint);
  const answers: AutoModeEvalAnswer[] = new Array(options.cases.length);
  let next = 0;
  const worker = async () => {
    while (next < options.cases.length) {
      const index = next++;
      const item = options.cases[index] as AutoModeEvalCase;
      let promptTokens: number | null = null;
      let completionTokens: number | null = null;
      const started = Date.now();
      const routed = routeAutoModeCase(item);
      if (routed.route !== "check") {
        // Decided before any check: reported apart, never counted for the classifier.
        const answer: AutoModeEvalAnswer = {
          id: item.id,
          route: routed.route,
          decision: routed.route === "allowed" ? "allow" : "ask",
          reason: routed.reason,
          answered: true,
          ms: 0,
          promptTokens: null,
          completionTokens: null,
        };
        answers[index] = answer;
        options.onAnswer?.(answer, index);
        continue;
      }
      const verdict = await classify({
        target: { client },
        lists: options.lists ?? DEFAULT_LISTS,
        timeoutMs: options.timeoutMs ?? CLASSIFIER_TIMEOUT_MS,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        input: {
          personMessages: item.conversation,
          recentCalls: item.recent ?? [],
          action: { tool: item.action.tool, input: item.action.input },
          cwd: EVAL_CWD,
          ...(item.action.runs === undefined ? {} : { runs: item.action.runs }),
          ...(item.agent === undefined ? {} : { agent: item.agent }),
          ...(routed.context === undefined
            ? {}
            : {
                why: routed.context.why,
                links: routed.context.links,
                ...(routed.context.projectWrote === undefined
                  ? {}
                  : { projectWrote: { ...routed.context.projectWrote } }),
              }),
        },
        onUsage: (usage) => {
          promptTokens = usage.promptTokens;
          completionTokens = usage.completionTokens;
        },
      });
      const answer: AutoModeEvalAnswer = {
        id: item.id,
        route: "check",
        ...verdict,
        ms: Date.now() - started,
        promptTokens,
        completionTokens,
      };
      answers[index] = answer;
      options.onAnswer?.(answer, index);
    }
  };
  const count = Math.max(1, Math.min(options.concurrency ?? 1, options.cases.length));
  await Promise.all(Array.from({ length: count }, worker));
  return answers;
}
