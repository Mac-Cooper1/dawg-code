/**
 * Chats with dawgs in the mock engine (Phase 6, milestone 2). A chat is one of the mock's ordinary
 * sessions with its dawg in its settings, so talking in it, its cards, `/clear` and rewinding are
 * the sessions' own. What is kept here is what the engine adds:
 *
 * - the main chat, made the first time it is opened, and taken over by what `/clear` or a rewind
 *   of it opens;
 * - one mode for the dawg and every chat with it;
 * - the dawg's state on the roster, from its chats' events;
 * - no chat in `session.list`, and none left when its dawg is deleted.
 *
 * No Node APIs (the mock runs in a browser tab too).
 */
import {
  type Dawg,
  type EngineEvent,
  ErrorCodes,
  type ParsedParams,
  type PermissionMode,
  RpcError,
  type SessionSummary,
} from "@dawg/protocol";
import { MOCK_DEFAULT_MODEL_ID } from "../shared/mock-models.ts";
import type { MockDawgs } from "./dawgs.ts";
import type { MockSession, SessionSettings } from "./session.ts";

export interface MockChatHost {
  dawgs: MockDawgs;
  homeDir: string;
  sessions(): Iterable<MockSession>;
  make(settings: SessionSettings): MockSession;
  remove(session: MockSession): void;
}

type ChatMode = Dawg["mode"];

/** "Reading notes.md": what a call does, for the dawg's line while it works. */
function doing(toolName: string, input: unknown): string {
  const fields = (input ?? {}) as Record<string, unknown>;
  const file = String(fields.file_path ?? fields.path ?? "")
    .split("/")
    .pop();
  if (toolName === "Read" && file) return `Reading ${file}`;
  if (toolName === "Write" && file) return `Writing ${file}`;
  if (toolName === "Edit" && file) return `Editing ${file}`;
  if (toolName === "Bash") return "Running a command";
  if (toolName === "Grep" || toolName === "Glob") return "Searching its files";
  if (toolName === "WebSearch" || toolName === "WebFetch") return "Reading the web";
  return "Working";
}

/** What a request waits for, to follow "Needs you: ". */
function needs(event: EngineEvent): string | null {
  switch (event.event) {
    case "permission.requested": {
      const { toolName, input, dawg, dawgEdit, dawgJob } = event.payload.request;
      // Milestone 9: what a dawg suggests, as the engine words it.
      if (dawg !== undefined) return "a new dawg";
      if (dawgEdit !== undefined) return "a change to itself";
      // Milestone 15: a job it asks to make, or to change.
      if (dawgJob !== undefined)
        return dawgJob.replaces === null ? "a new job" : "a change to a job";
      if (toolName === "Bash") return "run a command";
      const file = String(input.file_path ?? "")
        .split("/")
        .pop();
      return file ? `change ${file}` : `use ${toolName}`;
    }
    case "question.asked":
      return "answer a question";
    case "plan.proposed":
      return "approve a plan";
    case "elicitation.requested":
      return "fill in a form";
    default:
      return null;
  }
}

export class MockDawgChats {
  readonly #host: MockChatHost;
  /** The chats at work or waiting, with their line. */
  readonly #busy = new Map<
    string,
    { dawgId: string; state: "working" | "needs-you"; line: string }
  >();
  /** Why the last request of a chat was raised. */
  readonly #needs = new Map<string, string>();

  constructor(host: MockChatHost) {
    this.#host = host;
  }

  /** Opens the main chat, a new one, or one by its id. */
  open({ dawgId, chat }: ParsedParams<"dawg.openChat">): MockSession {
    const { dawg } = this.#host.dawgs.get(dawgId);
    const chats = this.#of(dawgId);
    if (chat?.kind === "saved") {
      const saved = chats.find((session) => session.id === chat.sessionId);
      if (saved !== undefined) return saved;
      throw new RpcError(ErrorCodes.SessionNotFound, `${dawg.name} has no chat ${chat.sessionId}.`);
    }
    const main = chat?.kind !== "new";
    const there = main ? chats.find((session) => session.settings.dawg?.main) : undefined;
    if (there !== undefined) return there;
    const home = `${this.#host.homeDir}/.dawg/dawgs/${dawgId}/home`;
    return this.adopt(
      this.#host.make({
        title: null,
        cwd: home,
        projectDir: home,
        mode: dawg.mode,
        model: dawg.model ?? MOCK_DEFAULT_MODEL_ID,
        effort: dawg.effort,
        archived: false,
        additionalDirectories: [],
        dawg: { id: dawgId, main },
      }),
    );
  }

  /** Newest activity first, as `session.list`. The main chat is there even when archived. */
  list({ dawgId, includeArchived }: ParsedParams<"dawg.chats">): SessionSummary[] {
    this.#host.dawgs.get(dawgId);
    return this.#of(dawgId)
      .map((session) => ({
        ...session.summary(),
        title: session.settings.title ?? session.pendingTitle,
      }))
      .filter((chat) => includeArchived === true || !chat.archived || chat.dawg?.main === true)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.createdAt - a.createdAt);
  }

  /** Follows a chat just made, whoever made it: opened, forked, or begun by `/clear`. */
  adopt(session: MockSession): MockSession {
    if (session.settings.dawg !== undefined) {
      session.subscribers.add({ send: (event) => this.#heard(session, event) });
    }
    return session;
  }

  /** A copy of a chat is another chat; `/clear` and a rewind of the main one carry it on. */
  succeed(from: MockSession, to: MockSession): void {
    const dawg = from.settings.dawg;
    if (dawg === undefined || !dawg.main) return;
    from.settings = { ...from.settings, dawg: { ...dawg, main: false } };
    to.settings = { ...to.settings, dawg: { ...dawg, main: true } };
  }

  /** The mode is the dawg's: the record and every chat with it have the same one. */
  setMode(dawgId: string, mode: PermissionMode): void {
    if (mode === "bypassPermissions") {
      throw new RpcError(ErrorCodes.InvalidState, "A dawg never works in bypassPermissions mode.");
    }
    if (this.#host.dawgs.get(dawgId).dawg.mode !== mode) {
      this.#host.dawgs.update({ dawgId, mode: mode as ChatMode });
    }
    for (const session of this.#of(dawgId)) {
      if (session.settings.mode !== mode) session.updateSettings({ mode }, ["mode"]);
    }
  }

  delete(dawgId: string): Record<string, never> {
    for (const session of this.#of(dawgId)) this.#host.remove(session);
    return this.#host.dawgs.delete(dawgId);
  }

  #of(dawgId: string): MockSession[] {
    return [...this.#host.sessions()].filter((session) => session.settings.dawg?.id === dawgId);
  }

  #heard(session: MockSession, event: EngineEvent): void {
    const dawgId = session.settings.dawg?.id;
    if (dawgId === undefined) return;
    const why = needs(event);
    if (why !== null) this.#needs.set(session.id, why);
    const before = this.#busy.get(session.id);
    if (event.event === "session.deleted") {
      this.#busy.delete(session.id);
    } else if (event.event === "session.status") {
      const { status } = event.payload;
      if (status === "working") {
        this.#busy.set(session.id, { dawgId, state: "working", line: "Working" });
      } else if (status === "waiting") {
        const line = this.#needs.get(session.id) ?? "answer it";
        this.#busy.set(session.id, { dawgId, state: "needs-you", line });
      } else {
        this.#busy.delete(session.id);
        // An approved plan may have gone on in another mode, which is the dawg's from then on.
        const { mode } = session.settings;
        if (mode !== "plan" && mode !== "bypassPermissions") this.setMode(dawgId, mode);
      }
    } else if (event.event === "tool.started" && before?.state === "working") {
      const line = doing(event.payload.toolName, event.payload.input);
      this.#busy.set(session.id, { ...before, line });
    } else {
      return;
    }
    const chats = [...this.#busy.values()].filter((chat) => chat.dawgId === dawgId);
    const shown = chats.find((chat) => chat.state === "needs-you") ?? chats[0];
    this.#host.dawgs.show(dawgId, shown === undefined ? null : [shown.state, shown.line]);
  }
}
