/**
 * Added (Phase 5, round 9): routes a session's preview tool calls to the one window that acts on
 * its page, and its answers back. One router per engine, shared by every connection (one per
 * window in the app).
 *
 * A connection that says it has a preview (`initialize`'s `capabilities.preview`) gets a channel
 * name. When it opens a session it attaches that channel to the session; the latest channel still
 * holding the session is the one asked. The request goes out as the session's `preview.requested`
 * event, which every holder receives and only the named channel acts on; only that channel's
 * `preview.respond` is taken. A request whose window goes, or that is not answered in time,
 * fails the call with a sentence for the model.
 *
 * A session's calls reach its own page only: the access object is bound to the session id, and a
 * subagent is handed its parent's (../runtime/session.ts), so its calls name the parent's session.
 */
import type {
  EventPayloadInput,
  PreviewAction,
  PreviewActionKind,
  PreviewActionResult,
  SubagentLabel,
} from "@dawg/protocol";
import { type PreviewAccess, PreviewUnavailableError } from "../contracts/preview.ts";
import { RuntimeError } from "../runtime/errors.ts";

/** What a `preview.requested` event carries beyond the common fields. */
export type PreviewRequestFields = Omit<
  EventPayloadInput<"preview.requested">,
  "sessionId" | "seq" | "time"
>;

/**
 * How long the window may take per kind of action. Starting a server waits for it to listen.
 * Review (round 9): the app answers well within each (`PAGE_WAIT_MS` in its main/preview/views.ts,
 * checked by a test there), so a slow page is reported by the app and not as a silent window.
 */
export const PREVIEW_TIMEOUTS_MS: Readonly<Record<PreviewActionKind, number>> = {
  start: 180_000,
  stop: 15_000,
  servers: 15_000,
  navigate: 30_000,
  history: 30_000,
  snapshot: 30_000,
  screenshot: 30_000,
  click: 30_000,
  type: 30_000,
  fill: 30_000,
  press: 30_000,
  console: 15_000,
  resize: 15_000,
  status: 5_000,
};

/** How many elements are remembered per session, and how much of each one's line. */
const MAX_ELEMENTS = 4000;
const ELEMENT_CHARS = 200;
/** A snapshot's line for an element: `- button "Save draft" [e3]`. Its names are quoted. */
const ELEMENT_LINE = /^- (.*) \[(e[1-9]\d{0,5})\]$/;

interface Channel {
  name: string;
  /** Whether the connection still holds the session. */
  holds(): boolean;
}

interface Pending {
  sessionId: string;
  channel: string;
  resolve(result: PreviewActionResult): void;
  reject(error: Error): void;
}

export interface PreviewRouterOptions {
  newId?: () => string;
  /** Scales the timeouts, for tests. */
  timeoutsMs?: Partial<Record<PreviewActionKind, number>>;
}

let counter = 0;

export class PreviewRouter {
  readonly #channels = new Map<string, Channel[]>();
  readonly #pending = new Map<string, Pending>();
  /**
   * Review (round 9): per session, what each reference named in the last snapshot that listed it
   * (its subagents' snapshots too: they read the same page). A reference is never given to another
   * element, so an entry stays true of its element; only its name may have changed since.
   */
  readonly #elements = new Map<string, Map<string, string>>();
  readonly #newId: () => string;
  readonly #timeouts: Record<PreviewActionKind, number>;

  constructor(options: PreviewRouterOptions = {}) {
    this.#newId = options.newId ?? (() => `preview-${Date.now().toString(36)}-${++counter}`);
    this.#timeouts = { ...PREVIEW_TIMEOUTS_MS, ...options.timeoutsMs };
  }

  /** A connection with a preview opened the session: it is now the one asked. */
  attach(sessionId: string, channel: string, holds: () => boolean): void {
    const list = (this.#channels.get(sessionId) ?? []).filter((c) => c.name !== channel);
    list.push({ name: channel, holds });
    this.#channels.set(sessionId, list);
  }

  /** The connection let the session go: what it was asked fails now, and it is asked no more. */
  detach(sessionId: string, channel: string): void {
    const list = (this.#channels.get(sessionId) ?? []).filter((c) => c.name !== channel);
    if (list.length === 0) {
      this.#channels.delete(sessionId);
      this.#elements.delete(sessionId);
    } else this.#channels.set(sessionId, list);
    for (const [id, pending] of this.#pending) {
      if (pending.sessionId !== sessionId || pending.channel !== channel) continue;
      this.#pending.delete(id);
      pending.reject(
        new PreviewUnavailableError(
          "The window showing this session closed before its preview answered.",
        ),
      );
    }
  }

  /** The channel asked for the session now, or null. */
  target(sessionId: string): string | null {
    const list = this.#channels.get(sessionId) ?? [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const channel = list[index];
      if (channel?.holds()) return channel.name;
    }
    return null;
  }

  /**
   * The window's answer. `RequestNotFound` unless the request is waiting, is the session's, and was
   * sent to this channel: one window can never answer for another.
   */
  respond(
    sessionId: string,
    channel: string,
    requestId: string,
    result: PreviewActionResult,
  ): void {
    const pending = this.#pending.get(requestId);
    if (pending === undefined || pending.sessionId !== sessionId || pending.channel !== channel) {
      throw new RuntimeError(
        "RequestNotFound",
        `No preview request ${requestId} waits for this window's answer.`,
      );
    }
    this.#pending.delete(requestId);
    pending.resolve(result);
  }

  /**
   * The session's access to its page. `emit` sends `preview.requested` on the session (it numbers
   * the event and hands it to every holder); `agent` labels a subagent's calls.
   */
  access(
    sessionId: string,
    emit: (fields: PreviewRequestFields) => void,
    agent: SubagentLabel | null = null,
  ): PreviewAccess {
    return {
      act: async (action, call, signal) => {
        const result = await this.#ask(sessionId, emit, agent, action, call, signal);
        if (action.kind === "snapshot" && result.ok && result.content !== null) {
          this.#remember(sessionId, result.content);
        }
        return result;
      },
      element: (ref) => this.#elements.get(sessionId)?.get(ref) ?? null,
    };
  }

  #remember(sessionId: string, snapshot: string): void {
    if (!this.#channels.has(sessionId)) return;
    const known = this.#elements.get(sessionId) ?? new Map<string, string>();
    for (const line of snapshot.split("\n")) {
      const [, element, ref] = ELEMENT_LINE.exec(line) ?? [];
      if (element === undefined || ref === undefined) continue;
      // Newest last, so the oldest go first past the bound.
      known.delete(ref);
      known.set(
        ref,
        element.length > ELEMENT_CHARS ? `${element.slice(0, ELEMENT_CHARS - 1)}…` : element,
      );
    }
    for (const ref of known.keys()) {
      if (known.size <= MAX_ELEMENTS) break;
      known.delete(ref);
    }
    this.#elements.set(sessionId, known);
  }

  #ask(
    sessionId: string,
    emit: (fields: PreviewRequestFields) => void,
    agent: SubagentLabel | null,
    action: PreviewAction,
    call: { toolCallId: string },
    signal: AbortSignal,
  ): Promise<PreviewActionResult> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Interrupted"));
    const channel = this.target(sessionId);
    if (channel === null) {
      return Promise.reject(
        new PreviewUnavailableError(
          "No dawg-code window is showing this session now, so its preview cannot be reached.",
        ),
      );
    }
    const requestId = this.#newId();
    const timeoutMs = this.#timeouts[action.kind];
    return new Promise<PreviewActionResult>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.#pending.delete(requestId);
      };
      const onAbort = () => {
        done();
        reject(signal.reason ?? new Error("Interrupted"));
      };
      const timer = setTimeout(() => {
        done();
        reject(
          new PreviewUnavailableError(
            `The preview did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(requestId, {
        sessionId,
        channel,
        resolve: (result) => {
          done();
          resolve(result);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      });
      try {
        emit({ requestId, toolCallId: call.toolCallId, channel, agent, action });
      } catch (error) {
        done();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
