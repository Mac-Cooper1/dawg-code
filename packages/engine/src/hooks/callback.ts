/**
 * Callback hooks (Phase 5, round 7 follow-up): functions the program embedding the engine
 * registers in code, as `@dawg/sdk`'s `options.hooks` does (code.claude.com/docs/en/agent-sdk/
 * hooks). They run on the same events, with the same input and output, as settings hooks, and
 * combine with them by the same rules; `SessionHooks` takes them as `callbackHooks`.
 *
 * - The engine reaches a callback by POSTing the hook input as JSON to the address the program
 *   gave, a loopback server of its own, with the Authorization header it gave. The answer is the
 *   callback's JSON output, read like an http hook's 2xx body. Any other status is a failure,
 *   whose plain-text body says why in the program's words (never the callback's own error text).
 * - They are the program's own code, not a setup's: no consent, no switch, no `disableAllHooks`
 *   and no `allowedHttpHookUrls` applies to them. They come only from the engine's options, never
 *   from a file, so nothing a project holds can add, change or remove one.
 * - Sent with `node:http` and an agent of its own, not `fetch`: no client timeout (undici's
 *   300 s wait for headers would fail a callback inside PreToolUse's 600 s default) and no proxy
 *   from the environment (`NODE_USE_ENV_PROXY`), which would carry the token elsewhere. The
 *   hook's own timer is the only limit.
 * - Timeouts follow command hooks' defaults. A callback that does not answer in time blocks the
 *   action on PreToolUse, UserPromptSubmit and UserPromptExpansion, as the Agent SDK documents
 *   ("Hook timeout"), and never blocks on PostToolUse or PostToolUseFailure, whatever
 *   `onFailure` says; elsewhere a timeout is a failure like a command hook's.
 */
import { Agent, type IncomingMessage, request } from "node:http";
import type { HookDefinition, HookHandler, RunningEvent } from "@dawg/compat";
import type { CompatSource } from "@dawg/protocol";
import { type HandlerResult, type HandlerRun, interpretHandler } from "./output.ts";

/** One registered callback, as the embedding program describes it. */
export interface CallbackHook {
  event: RunningEvent;
  /** As a settings hook's matcher; null matches everything. */
  matcher: string | null;
  /** Seconds; null for the event's default, as for a command hook. */
  timeout: number | null;
  /** "block": a failed callback blocks the action, as `onFailure` does for a settings hook. */
  onFailure: "continue" | "block" | null;
  /** Where the hook input is POSTed: the program's own loopback server. */
  url: string;
  /** The Authorization header that server wants. */
  authorization: string;
  /** How people see it (`hook.ran`, notes for the model): never the address or the token. */
  name: string;
}

/** The handler type callbacks have in `HookDefinition`s; no settings file can give it. */
export const CALLBACK_TYPE = "callback";

/** Where callbacks say they come from: the program's own code, like a command-line flag. */
export const CALLBACK_SOURCE: CompatSource = {
  path: "<callbacks>",
  origin: "dawg",
  scope: "flags",
};

/** Most characters of an answer read: an `updatedInput` may carry a whole file. */
const MAX_ANSWER_CHARS = 16 * 1024 * 1024;
/** Most characters of a failure's reason kept. */
const MAX_REASON_CHARS = 300;

/** Events where a callback that does not answer in time blocks the action. */
const TIMEOUT_BLOCKS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "UserPromptSubmit",
  "UserPromptExpansion",
]);
/** Events where a callback that does not answer in time never blocks: the tool already ran. */
const TIMEOUT_NEVER_BLOCKS: ReadonlySet<string> = new Set(["PostToolUse", "PostToolUseFailure"]);

/** A callback as a hook definition, so matching, ordering and reporting are the settings'. */
export function callbackDefinition(hook: CallbackHook): HookDefinition {
  const handler: HookHandler = {
    type: CALLBACK_TYPE,
    command: null,
    args: null,
    timeout: hook.timeout,
    if: null,
    async: false,
    asyncRewake: false,
    shell: null,
    onFailure: hook.onFailure,
    statusMessage: null,
    target: hook.name,
    url: hook.url,
    headers: { Authorization: hook.authorization },
    allowedEnvVars: [],
    prompt: null,
    model: null,
    continueOnBlock: false,
    server: null,
    tool: null,
    input: null,
    once: false,
    unknownKeys: [],
    // What identifies it (identical handlers run once): its own address, never the token.
    raw: { type: CALLBACK_TYPE, url: hook.url },
  };
  return {
    event: hook.event,
    matcher: hook.matcher,
    handler,
    source: CALLBACK_SOURCE,
    location: hook.name,
  };
}

export interface CallbackRunSpec {
  url: string;
  authorization: string;
  /** The hook input as JSON. */
  body: string;
  timeoutMs: number;
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * The agent callbacks are sent with: no keep-alive, no timeouts of its own, and (unlike the
 * global agent under `NODE_USE_ENV_PROXY`) never a proxy.
 */
const AGENT = new Agent({ keepAlive: false });

function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10} s`;
}

/**
 * POSTs `body` and reads the answer: its status and, for 200, its whole text (null when longer
 * than `MAX_ANSWER_CHARS`); for any other status, the start of its text. Rejects when the
 * program cannot be reached, the connection breaks, or `signal` aborts.
 */
function post(
  spec: CallbackRunSpec,
  signal: AbortSignal,
): Promise<{ status: number; text: string | null }> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(spec.url);
    } catch {
      reject(new Error("its address is not a URL"));
      return;
    }
    if (url.protocol !== "http:") {
      reject(new Error(`its address is not http: but ${url.protocol}`));
      return;
    }
    const body = Buffer.from(spec.body, "utf8");
    const req = request(
      url,
      {
        method: "POST",
        agent: AGENT,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": body.length,
          Authorization: spec.authorization,
        },
        signal,
      },
      (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        const max = status === 200 ? MAX_ANSWER_CHARS : MAX_REASON_CHARS * 4;
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
          if (text.length <= max) return;
          res.destroy();
          resolve({ status, text: status === 200 ? null : text.slice(0, max) });
        });
        res.on("end", () => resolve({ status, text }));
        res.on("error", reject);
        res.on("close", () => {
          if (!res.complete) reject(new Error("the connection closed before its answer ended"));
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Sends one hook input to a callback and waits for its answer, its timeout or the signal. */
export async function runCallbackHook(spec: CallbackRunSpec): Promise<HandlerRun> {
  const now = spec.now ?? Date.now;
  const startedAt = now();
  const elapsed = () => Math.max(0, Math.round(now() - startedAt));
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), Math.max(1, spec.timeoutMs));
  timeout.unref?.();
  const signal =
    spec.signal === undefined ? timer.signal : AbortSignal.any([timer.signal, spec.signal]);
  try {
    const { status, text } = await post(spec, signal);
    if (status === 200) {
      if (text === null) {
        return {
          kind: "failed",
          outcome: "error",
          detail: "Its answer was too large to use.",
          durationMs: elapsed(),
        };
      }
      return { kind: "output", from: "http", text, durationMs: elapsed() };
    }
    const said = (text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_REASON_CHARS);
    return {
      kind: "failed",
      outcome: "error",
      detail: said === "" ? `The program answered with status ${status}.` : said,
      durationMs: elapsed(),
    };
  } catch (error) {
    if (spec.signal?.aborted === true) return { kind: "aborted", durationMs: elapsed() };
    if (timer.signal.aborted) {
      return {
        kind: "failed",
        outcome: "timeout",
        detail: `It did not answer within ${seconds(spec.timeoutMs)}.`,
        durationMs: elapsed(),
      };
    }
    return {
      kind: "failed",
      outcome: "error",
      detail: `The program could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      durationMs: elapsed(),
    };
  } finally {
    clearTimeout(timeout);
  }
}

/** What one callback's run means on `event`: an http hook's rules, with callbacks' timeouts. */
export function interpretCallback(
  event: string,
  handler: HookHandler,
  run: HandlerRun,
): HandlerResult {
  if (run.kind !== "failed" || run.outcome !== "timeout") {
    return interpretHandler(event, handler, run);
  }
  if (TIMEOUT_NEVER_BLOCKS.has(event)) {
    return interpretHandler(event, { ...handler, onFailure: null }, run);
  }
  if (!TIMEOUT_BLOCKS.has(event)) return interpretHandler(event, handler, run);
  const result = interpretHandler(event, { ...handler, onFailure: null }, run);
  const reason = `The hook callback ${handler.target} did not respond before its timeout. ${run.detail}`;
  return {
    ...result,
    decision: event === "PreToolUse" ? "deny" : "block",
    reason,
    message: reason.slice(0, 1000),
  };
}
