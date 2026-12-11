/**
 * `options.hooks`: the caller's hook callbacks (code.claude.com/docs/en/agent-sdk/hooks).
 *
 * Each callback is registered with the query's engine as a callback hook of its own (the
 * engine's hooks/callback.ts): the engine matches it, runs it with the settings' hooks, times it
 * and reads its answer exactly as it does a settings hook's, and reaches it by POSTing the hook
 * input to `/hooks/<n>` on the query's loopback server (mcp-http.ts), with the token only that
 * engine holds. This module checks the option before anything starts, and runs a callback for
 * each request: it calls it with the input, the call's id and a signal, and turns what comes back
 * into the answer the engine reads.
 *
 * A callback that throws, returns nothing, or returns something that is not hook output fails:
 * the engine is told so in dawg's words (never the callback's error, which goes to `stderr`), and
 * the action goes on unless its matcher says `onFailure: "block"`. `{ async: true }` answers at
 * once with no effect; with `asyncTimeout`, the callback's signal then stays live for that many
 * ms, or until the query ends; without, the callback has settled and nothing is kept for it.
 */
import { DOCUMENTED_EVENTS, isRunningEvent, UNSUPPORTED_EVENT_REASONS } from "@dawg/compat";
import type { CallbackHook } from "@dawg/engine";
import type { HookCallbackFailure } from "./hook-messages.ts";
import type { HookCallback, HookCallbackMatcher, HookEvent } from "./hook-types.ts";

/** Most callbacks a query may register: each is a hook the engine runs on its events. */
const MAX_CALLBACKS = 1_000;
/** Longest matcher accepted. */
const MAX_MATCHER = 10_000;
/** The longest a timer can wait in Node: 2^31 - 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Largest answer sent back: the engine reads up to 16 MiB. */
const MAX_ANSWER_CHARS = 16 * 1024 * 1024;

/** One callback, as the query registers it with its engine. */
export interface HookRegistration {
  event: HookEvent;
  matcher: string | null;
  /** Seconds, or null for the event's default. */
  timeout: number | null;
  onFailure: "continue" | "block" | null;
  callback: HookCallback;
  /** How people see it: `name (hooks.PreToolUse[0].hooks[1])`. */
  name: string;
}

/** What the engine process is told about one callback, on its side channel. */
export interface HookSetting {
  event: string;
  matcher: string | null;
  timeout: number | null;
  onFailure: "continue" | "block" | null;
  url: string;
  name: string;
}

/** What goes back to the engine for one request. */
export type HookAnswer = { status: 200; json: string } | { status: 400 | 500; text: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A function's name as people may see it: plain characters, short; "callback" without one. */
function nameOf(callback: HookCallback): string {
  let name = "";
  try {
    name = typeof callback.name === "string" ? callback.name.replace(/[^\w$.-]/g, "") : "";
  } catch {
    // A name that cannot be read is no name.
  }
  return name === "" ? "callback" : name.slice(0, 60);
}

/** Whether a matcher is a list of names (`Write|Edit`) rather than a regular expression. */
function isNameList(matcher: string): boolean {
  return /^[A-Za-z0-9_\-, |]*$/.test(matcher.trim());
}

/**
 * Checks `options.hooks` and lists its callbacks, or throws (through `fail`) with a sentence
 * naming what is wrong: a documented event dawg does not run, or a malformed entry.
 */
export function hookRegistrations(
  hooks: unknown,
  fail: (message: string) => never,
): HookRegistration[] {
  if (hooks === undefined) return [];
  if (!isPlainObject(hooks)) fail("hooks is an object of hook events to lists of matchers.");
  const out: HookRegistration[] = [];
  for (const [event, matchers] of Object.entries(hooks)) {
    if (matchers === undefined) continue;
    if (!isRunningEvent(event)) {
      const why = UNSUPPORTED_EVENT_REASONS[event];
      if (why !== undefined)
        fail(`dawg does not run ${event} hooks: ${why} Leave it out of hooks.`);
      fail(
        DOCUMENTED_EVENTS.includes(event)
          ? `dawg does not run ${event} hooks yet. Leave it out of hooks.`
          : `"${event}" in hooks is not a hook event.`,
      );
    }
    if (!Array.isArray(matchers)) fail(`hooks.${event} is a list of matchers.`);
    (matchers as unknown[]).forEach((entry, m) => {
      const where = `hooks.${event}[${m}]`;
      if (!isPlainObject(entry)) fail(`${where} is a matcher: { matcher?, hooks, timeout? }.`);
      const {
        matcher,
        hooks: callbacks,
        timeout,
        onFailure,
      } = entry as Partial<HookCallbackMatcher>;
      if (matcher !== undefined) {
        if (typeof matcher !== "string") fail(`${where}.matcher is a string.`);
        if (matcher.length > MAX_MATCHER) fail(`${where}.matcher is too long.`);
        // "*" matches everything, as in settings (the engine trims it too).
        if (matcher.trim() !== "*" && !isNameList(matcher)) {
          try {
            new RegExp(matcher);
          } catch {
            fail(`${where}.matcher "${matcher}" is not a valid regular expression.`);
          }
        }
      }
      if (
        timeout !== undefined &&
        (typeof timeout !== "number" ||
          !Number.isFinite(timeout) ||
          timeout <= 0 ||
          timeout * 1000 > MAX_TIMEOUT_MS)
      ) {
        fail(`${where}.timeout is a number of seconds, more than 0 and at most 2,147,483.`);
      }
      if (onFailure !== undefined && onFailure !== "continue" && onFailure !== "block") {
        fail(`${where}.onFailure is "continue" or "block".`);
      }
      if (!Array.isArray(callbacks) || callbacks.some((c) => typeof c !== "function")) {
        fail(`${where}.hooks is a list of callback functions.`);
      }
      callbacks.forEach((callback, i) => {
        out.push({
          event: event as HookEvent,
          matcher: matcher === undefined ? null : matcher,
          timeout: timeout ?? null,
          onFailure: onFailure ?? null,
          callback,
          name: `${nameOf(callback)} (${where}.hooks[${i}])`,
        });
      });
      if (out.length > MAX_CALLBACKS) fail(`hooks holds more than ${MAX_CALLBACKS} callbacks.`);
    });
  }
  return out;
}

/**
 * In the engine process: the query's callbacks (`EngineSettings.hooks`) as the engine's callback
 * hooks. Each must be on one loopback server (127.0.0.1, `/hooks/<n>` in order) with a token the
 * library makes, so nothing can point the engine anywhere else. Throws on anything else.
 */
export function engineCallbacks(
  hooks: { authorization: string; callbacks: HookSetting[] } | undefined,
): CallbackHook[] {
  if (hooks === undefined) return [];
  if (!/^Bearer [0-9a-f]{64}$/.test(hooks.authorization)) {
    throw new Error("The hook callbacks' token is not one the library makes.");
  }
  let port: string | null = null;
  return hooks.callbacks.map((callback, index) => {
    const url = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/hooks\/(\d{1,6})$/.exec(callback.url);
    if (url === null || Number(url[2]) !== index || (port !== null && url[1] !== port)) {
      throw new Error("A hook callback's address is not on the query's own server.");
    }
    port = url[1] ?? null;
    if (!isRunningEvent(callback.event))
      throw new Error(`dawg does not run ${callback.event} hooks.`);
    return {
      event: callback.event,
      matcher: callback.matcher,
      timeout: callback.timeout,
      onFailure: callback.onFailure,
      url: callback.url,
      authorization: hooks.authorization,
      name: callback.name,
    };
  });
}

/** The types each top-level field of a sync answer may have; anything else is not hook output. */
const FIELD_TYPES: Readonly<Record<string, (value: unknown) => boolean>> = {
  continue: (v) => typeof v === "boolean",
  suppressOutput: (v) => typeof v === "boolean",
  stopReason: (v) => typeof v === "string",
  decision: (v) => v === "approve" || v === "block",
  systemMessage: (v) => typeof v === "string",
  reason: (v) => typeof v === "string",
  hookSpecificOutput: (v) =>
    isPlainObject(v) && (v.hookEventName === undefined || typeof v.hookEventName === "string"),
};

/** The query's callbacks, served to its engine. */
export class HookCallbacks {
  readonly #registrations: readonly HookRegistration[];
  readonly #log: (line: string) => void;
  /** Added (round 8): each failure, for the query's informational message. */
  readonly #onFailure: ((failure: HookCallbackFailure) => void) | null;
  /** Signals still live: callbacks running, and async ones' background work. */
  readonly #live = new Set<AbortController>();
  readonly #timers = new Set<NodeJS.Timeout>();
  #closed = false;

  constructor(
    registrations: readonly HookRegistration[],
    log: (line: string) => void,
    onFailure: ((failure: HookCallbackFailure) => void) | null = null,
  ) {
    this.#registrations = registrations;
    this.#log = log;
    this.#onFailure = onFailure;
  }

  get size(): number {
    return this.#registrations.length;
  }

  /** What the engine is told, given where the server takes callback `n`'s requests. */
  settings(url: (index: number) => string): HookSetting[] {
    return this.#registrations.map((r, index) => ({
      event: r.event,
      matcher: r.matcher,
      timeout: r.timeout,
      onFailure: r.onFailure,
      url: url(index),
      name: r.name,
    }));
  }

  /**
   * Runs callback `index` for one request. `gone` aborts when the engine stops waiting (the
   * timeout, an interrupt, the query closing). Never rejects.
   */
  async call(index: number, input: unknown, gone: AbortSignal): Promise<HookAnswer> {
    const registration = this.#registrations[index];
    if (registration === undefined) return { status: 400, text: "No such callback." };
    if (!isPlainObject(input) || input.hook_event_name !== registration.event) {
      return { status: 400, text: `The input is not a ${registration.event} hook input.` };
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    gone.addEventListener("abort", abort, { once: true });
    this.#live.add(controller);
    if (this.#closed || gone.aborted) controller.abort();
    let keep = false;
    const toolUseID = typeof input.tool_use_id === "string" ? input.tool_use_id : undefined;
    const failed = (what: string, detail: string | null) =>
      this.#failed(registration, what, detail, toolUseID ?? null);
    try {
      let output: unknown;
      try {
        output = await registration.callback(input as never, toolUseID, {
          signal: controller.signal,
        });
      } catch (error) {
        return failed("threw an error", error instanceof Error ? error.message : String(error));
      }
      if (output === undefined || output === null) {
        return failed("returned nothing", null);
      }
      if (!isPlainObject(output)) {
        return failed("returned something that is not hook output", null);
      }
      // Read once, as plain JSON: getters and the like run here, and only here.
      let answer: Record<string, unknown>;
      try {
        answer = JSON.parse(JSON.stringify(output)) as Record<string, unknown>;
      } catch (error) {
        return failed(
          "returned output that cannot be sent as JSON",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (!isPlainObject(answer)) {
        return failed("returned something that is not hook output", null);
      }
      if (answer.async === true) {
        // The action has gone on; the signal stays for the callback's background work.
        keep = this.#keepForBackground(controller, answer.asyncTimeout);
        return { status: 200, json: "{}" };
      }
      const wrong = Object.keys(answer).find((key) => {
        const check = FIELD_TYPES[key];
        return check !== undefined && !check(answer[key]);
      });
      if (wrong !== undefined) {
        return failed(`returned a ${wrong} that is not hook output`, null);
      }
      const json = JSON.stringify(deferRefused(registration.event, answer));
      if (json.length > MAX_ANSWER_CHARS) {
        return failed("returned more than 16 MiB of output", null);
      }
      return { status: 200, json };
    } finally {
      gone.removeEventListener("abort", abort);
      if (!keep) this.#live.delete(controller);
    }
  }

  /** Aborts every signal still live: the query has ended. */
  close(): void {
    this.#closed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    for (const controller of this.#live) controller.abort();
    this.#live.clear();
  }

  /**
   * Keeps an async callback's signal live for `asyncTimeout` ms, or until the query ends. With
   * no `asyncTimeout` nothing is kept: the callback has settled, and a query that runs long must
   * not gather one controller per answer.
   */
  #keepForBackground(controller: AbortController, asyncTimeout: unknown): boolean {
    if (controller.signal.aborted) return false;
    if (typeof asyncTimeout !== "number" || !Number.isFinite(asyncTimeout) || asyncTimeout < 0) {
      return false;
    }
    const timer = setTimeout(
      () => {
        this.#timers.delete(timer);
        this.#live.delete(controller);
        controller.abort();
      },
      Math.min(asyncTimeout, MAX_TIMEOUT_MS),
    );
    // The caller's background work keeps its process alive, not this timer.
    timer.unref();
    this.#timers.add(timer);
    return true;
  }

  #failed(
    registration: HookRegistration,
    what: string,
    detail: string | null,
    toolUseId: string | null,
  ): HookAnswer {
    this.#log(
      `The ${registration.event} hook callback ${registration.name} ${what}${detail === null ? "." : `: ${detail}`}`,
    );
    try {
      this.#onFailure?.({
        event: registration.event,
        name: registration.name,
        what,
        detail,
        toolUseId,
        blocks: registration.onFailure === "block",
      });
    } catch {
      // Reporting must not change the answer.
    }
    // The engine (and so the model) gets dawg's words only: never the callback's error text.
    return { status: 500, text: `The hook callback ${what}.` };
  }
}

/**
 * PreToolUse's `defer` (hand the call back to the caller for later) is not something dawg does;
 * rather than let the call through to the permission rules, it is refused.
 */
function deferRefused(event: string, output: Record<string, unknown>): Record<string, unknown> {
  const specific = output.hookSpecificOutput;
  if (event !== "PreToolUse" || !isPlainObject(specific)) return output;
  if (specific.permissionDecision !== "defer") return output;
  return {
    ...output,
    hookSpecificOutput: {
      ...specific,
      permissionDecision: "deny",
      permissionDecisionReason:
        "A PreToolUse hook callback deferred this call, and dawg cannot defer a call, so it was not run.",
    },
  };
}
