/**
 * Added (round 8): hooks as messages. With `includeHookEvents`, each hook that runs in the main
 * session comes out as a `hook_started` message and its `hook_response`; SessionStart and Setup
 * hooks always do, and Notification, SessionEnd, PreCompact and PostCompact hooks never do, as
 * documented. dawg reports a hook once it has run (`hook.ran`), so the two come together.
 *
 * A failed hook callback (`options.hooks`) comes out as an informational message tagged
 * `hook_callback_failed`, as documented.
 *
 * Neither ever carries what a hook runs: not a command line, not a callback's address, and
 * never the query's token. What a hook said is cut short, and the query's loopback address and
 * token are taken out of it should they appear.
 */
import { randomUUID } from "node:crypto";
import type { EventPayload } from "@dawg/protocol";
import type {
  SDKHookResponseMessage,
  SDKHookStartedMessage,
  SDKInformationalMessage,
} from "./types.ts";

/** Events whose hooks always come out, whatever `includeHookEvents` says. */
const ALWAYS = new Set(["SessionStart", "Setup"]);
/** Events whose hooks never come out. */
const NEVER = new Set(["Notification", "SessionEnd", "PreCompact", "PostCompact"]);
/** Events whose hook names carry the tool: "PostToolUse:Bash". */
const TOOL_EVENTS = new Set([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionDenied",
]);
/** What a hook said, at most. */
const OUTPUT_MAX_CHARS = 4_000;

/** Whether a hook of this event comes out as messages. */
export function hookShown(event: string, includeHookEvents: boolean): boolean {
  if (NEVER.has(event)) return false;
  return includeHookEvents || ALWAYS.has(event);
}

/** Takes secrets out of text a hook gave back: the query's loopback address and token. */
export type Scrub = (text: string) => string;

export function scrubber(secrets: readonly string[]): Scrub {
  const list = secrets.filter((secret) => secret.length >= 8);
  return (text) => {
    let out = text;
    for (const secret of list) out = out.split(secret).join("[hidden]");
    return out.length > OUTPUT_MAX_CHARS ? `${out.slice(0, OUTPUT_MAX_CHARS)}…` : out;
  };
}

/** One hook that ran, as its `hook_started` and `hook_response` messages. */
export function hookMessages(
  ran: EventPayload<"hook.ran">,
  toolName: string | null,
  sessionId: string,
  scrub: Scrub,
): [SDKHookStartedMessage, SDKHookResponseMessage] {
  const event = ran.hook.event;
  const name = TOOL_EVENTS.has(event) && toolName !== null ? `${event}:${toolName}` : event;
  const hookId = randomUUID();
  const said = ran.message === null ? "" : scrub(ran.message);
  const failed =
    ran.outcome === "error" ||
    (ran.exitCode !== null && ran.exitCode !== 0) ||
    ran.outcome === "blocked";
  return [
    {
      type: "system",
      subtype: "hook_started",
      hook_id: hookId,
      hook_name: name,
      hook_event: event,
      uuid: randomUUID(),
      session_id: sessionId,
    },
    {
      type: "system",
      subtype: "hook_response",
      hook_id: hookId,
      hook_name: name,
      hook_event: event,
      output: said,
      stdout: "",
      stderr: failed ? said : "",
      ...(ran.exitCode === null ? {} : { exit_code: ran.exitCode }),
      outcome:
        ran.outcome === "timeout"
          ? "cancelled"
          : ran.outcome === "error" || (ran.exitCode !== null && ran.exitCode !== 0)
            ? "error"
            : "success",
      uuid: randomUUID(),
      session_id: sessionId,
    },
  ];
}

/** A hook callback that failed, as hooks.ts reports it. */
export interface HookCallbackFailure {
  event: string;
  /** The callback's name (its function's, or "#n"). */
  name: string;
  /** What went wrong, in dawg's words: "threw an error". */
  what: string;
  /** The callback's own error message, if it threw: for `stderr` alone, never a message. */
  detail: string | null;
  toolUseId: string | null;
  /** Its matcher's `onFailure` is "block": the action was blocked rather than let through. */
  blocks: boolean;
}

export function callbackFailedMessage(
  failure: HookCallbackFailure,
  sessionId: string,
  scrub: Scrub,
): SDKInformationalMessage {
  // dawg's words only: a callback's own error text may hold what it was handling, so it goes to
  // `stderr` alone, as before.
  return {
    type: "system",
    subtype: "informational",
    content: `The ${failure.event} hook callback ${scrub(failure.name)} ${failure.what}. ${failure.blocks ? 'The action was blocked, since its onFailure is "block".' : "dawg went on without its answer."}${failure.detail === null ? "" : " What it said is on stderr."}`,
    level: "warning",
    tag: "hook_callback_failed",
    ...(failure.toolUseId === null ? {} : { tool_use_id: failure.toolUseId }),
    uuid: randomUUID(),
    session_id: sessionId,
  };
}
