/**
 * Added (Phase 5, round 8): auto mode's rules for the app's Settings → Permissions, for the host
 * (../../host/host.ts), as `dawg auto-mode` gives them in a terminal:
 *
 * - `autoMode.inspect`: the effective lists and where each rule comes from (./effective.ts), as
 *   `config` prints them, with dawg's defaults alone, as `defaults` prints them. Reads files;
 *   starts nothing.
 * - `autoMode.critique`: the review `critique` asks for (./critique.ts), with the same limits and
 *   words, on the engine's side model (the helper when there is one). Sent only when the person
 *   asks, one at a time, and nothing at all when they wrote no entries. Outside a session, so its
 *   usage is not counted in any session's. Round 9: the person can stop it (the client cancels
 *   the request): the side request ends, and a model still loading is no longer waited for.
 *   Round 9 review: its time limit counts from the request, a model still loading included, so
 *   the answer always comes within it (the app waits a little longer).
 */
import path from "node:path";
import type { AutoModeSettings } from "@dawg/compat";
import type { Handlers } from "@dawg/protocol";
import type { Engine } from "../../runtime/engine.ts";
import { RuntimeError } from "../../runtime/errors.ts";
import { CRITIQUE_TIMEOUT_MS, critiqueAutoMode } from "./critique.ts";
import { DEFAULT_LISTS } from "./defaults.ts";
import { inspectAutoMode, ownAutoModeSettings } from "./effective.ts";
import {
  AUTO_MODE_LIST_KEYS,
  autoModeListsWithoutDefaults,
  customAutoModeEntries,
} from "./inspect.ts";

type AutoModeHandlers = Pick<Handlers, "autoMode.inspect" | "autoMode.critique">;

/**
 * How long reading the settings files may take. A file that never ends (a named pipe a project
 * ships as its settings) would otherwise hold the request, and the page, for good.
 */
export const INSPECT_TIMEOUT_MS = 10_000;

function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/**
 * dawg's own notes on lists the person set without `"$defaults"`, which the docs warn lose the
 * built-in rules: the words `dawg auto-mode critique` adds.
 */
export function replacedListNotes(settings: AutoModeSettings): string[] {
  const fields = new Map(AUTO_MODE_LIST_KEYS.map(([key, field]) => [key, field]));
  return autoModeListsWithoutDefaults(settings).map((key) => {
    const field = fields.get(key) as keyof typeof DEFAULT_LISTS;
    const defaults = count(
      DEFAULT_LISTS[field].length,
      `default ${key} rule`,
      `default ${key} rules`,
    );
    const own = settings[field] ?? [];
    if (own.every((entry) => entry.trim() === "")) {
      return `Your ${key} list is empty, with no "$defaults", so auto mode has no ${key} rules at all: it replaces dawg's ${defaults} with nothing. Add "$defaults" to it to keep them.`;
    }
    return `Your ${key} list has no "$defaults", so it replaces dawg's ${defaults}. Add "$defaults" to it to keep them.`;
  });
}

async function within<T>(ms: number, work: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RuntimeError("InvalidState", message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface AutoModeHandlerOptions {
  /** Default `INSPECT_TIMEOUT_MS`. */
  inspectTimeoutMs?: number;
  /** The review's time limit; default the engine's `CRITIQUE_TIMEOUT_MS`. */
  critiqueTimeoutMs?: number;
  /** Round 9: the environment read for `CLAUDE_CODE_AUTO_MODE_MODEL`; default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

/** What the review answers once the person stopped it. */
const STOPPED = { kind: "failed", reason: "The review was stopped." } as const;

/** `work`; "stopped" as soon as `signal` aborts; "late" once `ms` have passed. */
async function unlessStopped<T>(
  work: Promise<T>,
  signal: AbortSignal,
  ms: number,
): Promise<T | "stopped" | "late"> {
  if (signal.aborted) return "stopped";
  let onAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<"stopped">((resolve) => {
        onAbort = () => resolve("stopped");
        signal.addEventListener("abort", onAbort, { once: true });
      }),
      new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/** "120 s", as the review's own time-out says it. */
function seconds(ms: number): string {
  return ms >= 1_000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`;
}

export function autoModeHandlers(
  engine: Pick<Engine, "sideTarget">,
  homeDir: string,
  options: AutoModeHandlerOptions = {},
): AutoModeHandlers {
  let reviewing = false;
  return {
    "autoMode.inspect": async (params) => {
      const projectDir = params.projectDir;
      if (projectDir !== null && !path.isAbsolute(projectDir)) {
        throw new RuntimeError("InvalidParams", "projectDir must be an absolute path.");
      }
      return within(
        options.inspectTimeoutMs ?? INSPECT_TIMEOUT_MS,
        inspectAutoMode({
          homeDir,
          projectDir,
          ...(options.env === undefined ? {} : { env: options.env }),
        }),
        "Reading the settings files took too long.",
      );
    },

    "autoMode.critique": async (_params, rpc) => {
      if (reviewing) throw new RuntimeError("InvalidState", "A review is already running.");
      reviewing = true;
      // Round 9 review: one limit for all of it, from now.
      const limitMs = options.critiqueTimeoutMs ?? CRITIQUE_TIMEOUT_MS;
      const started = Date.now();
      const left = () => limitMs - (Date.now() - started);
      try {
        const settings = await within(
          options.inspectTimeoutMs ?? INSPECT_TIMEOUT_MS,
          ownAutoModeSettings(homeDir),
          "Reading the settings files took too long.",
        );
        const notes = replacedListNotes(settings);
        // Nothing of the person's to review: no model is needed, and nothing is sent.
        if (customAutoModeEntries(settings).length === 0) return { kind: "nothing", notes };
        let target: Awaited<ReturnType<Engine["sideTarget"]>> | "stopped" | "late";
        try {
          // Round 9: a model that is still loading is not waited for once the person stops,
          // nor past the review's limit (round 9 review).
          const connecting = engine.sideTarget();
          connecting.catch(() => {});
          target = await unlessStopped(connecting, rpc.signal, left());
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          return { kind: "failed", reason: `No model could take the review: ${detail}` };
        }
        if (target === "stopped") return STOPPED;
        if (target === "late" || left() <= 0) {
          return {
            kind: "failed",
            reason: `No model was ready to review the entries within ${seconds(limitMs)}.`,
          };
        }
        const result = await critiqueAutoMode({
          target,
          settings,
          signal: rpc.signal,
          // What is left of the limit once the model was ready.
          timeoutMs: left(),
          limitMs,
        });
        if (result.kind === "nothing") return { kind: "nothing", notes };
        if (result.kind === "failed") return { kind: "failed", reason: result.reason };
        return {
          kind: "reviewed",
          text: result.text,
          model: target.client.endpoint.model,
          sent: result.sent,
          cut: result.cut,
          leftOut: result.leftOut,
          truncated: result.truncated,
          notes,
        };
      } finally {
        reviewing = false;
      }
    },
  };
}
