/**
 * What each dawg is doing, for the roster (Phase 6, milestone 2): "working" with one line while a
 * chat with it is at work, and "needs-you" with why while one waits on the person.
 *
 * Chats open in this engine say so themselves, as their events go out. A chat that waited when it
 * was last closed waits still (../runtime/waiting-turn.ts), and after a relaunch that is what the
 * person most needs to see; nothing runs to say it, so it is read from the chat's `runtime.json`.
 * A chat open in another process is that process's to show: here its dawg rests.
 *
 * The line changes with each tool call and each change of the chat's status, never with a token.
 *
 * Milestone 6: a run a teammate's handoff started is followed as a chat is, and says whom it works
 * for ("Working for Rex"); a chat waiting on a teammate says so ("Waiting for Scout").
 */
import type { Dawg, PendingRequest } from "@dawg/protocol";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { type Sidecar, sidecarPath } from "../runtime/sidecar.ts";
import { readSmallFile, utf8 } from "./files.ts";
import { CHAT, HANDOFFS, TASK } from "./words.ts";

type ToolStarted = { toolName: string; input: unknown };
/** Milestone 12: the place of a dawg's inbox among its sessions; no session id looks like it. */
const INBOX = "\u0000inbox";
export type Shown = Pick<Dawg, "state" | "stateDetail">;

/** The tools that give part of the work to a subagent. */
const HELPERS: ReadonlySet<string> = new Set(["Agent", "SendMessage", "Workflow"]);

const toolFor = (name: string) => (HELPERS.has(name) ? TASK : name);

/**
 * Milestone 7 (review): what a call does, in the roster's words, for a group chat's line too: no
 * command or path, and what hides text written out.
 */
export function doingOf(toolName: string, input: unknown): string {
  return CHAT.doing(toolFor(toolName), input);
}

function needs(ask: PendingRequest | undefined): string {
  switch (ask?.kind) {
    case "question":
      return CHAT.question;
    case "plan":
      return CHAT.plan;
    case "elicitation":
      return CHAT.form;
    case "permission": {
      const { request } = ask;
      // Milestone 6: a teammate's own ask is its, by name, before anything else (last check): never
      // credited to the chat's dawg. Then the first handoff to a teammate.
      const asking = CHAT.asking(toolFor(request.toolName), request.input);
      if (request.askedBy !== undefined) return HANDOFFS.asks(request.askedBy.name, asking);
      if (request.dawgGrant !== undefined) return HANDOFFS.handTo(request.dawgGrant.to.name);
      // Milestone 9: what a dawg suggests, whatever the tool that raised it is called.
      if (request.dawg !== undefined) return CHAT.newDawg;
      if (request.dawgEdit !== undefined) return CHAT.dawgChange;
      // Milestone 15: a job it asks for, or a change to one.
      if (request.dawgJob !== undefined) {
        return request.dawgJob.replaces === null ? CHAT.newJob : CHAT.jobChange;
      }
      return asking;
    }
    default:
      return CHAT.permission;
  }
}

const STORED: Readonly<Record<NonNullable<Sidecar["waitingOn"]>, string>> = {
  permission: CHAT.permission,
  question: CHAT.question,
  plan: CHAT.plan,
  elicitation: CHAT.form,
};

/** A chat that is stored, and not open here. */
export interface StoredChat {
  sessionId: string;
  /** Its side folder. */
  dir: string;
  /** Another process has it open. */
  open: boolean;
}

export interface DawgWorkHost {
  /** The stored chats of a dawg. Never throws. */
  stored(dawgId: string): Promise<StoredChat[]>;
  /** A dawg's state may have changed. */
  changed(): void;
}

export class DawgWork {
  readonly #host: DawgWorkHost;
  /** By dawg, then by chat: those open here that are at work or wait. */
  readonly #open = new Map<string, Map<string, Shown>>();
  /** By dawg, then by chat: those closed while they waited; absent for a dawg not looked at yet. */
  readonly #waiting = new Map<string, Map<string, string>>();
  /** The call a chat runs now, in words. */
  readonly #calls = new WeakMap<SessionRuntime, string>();
  /** Milestone 6: whom a session works for or waits on, which says more than its call. */
  readonly #says = new WeakMap<SessionRuntime, string[]>();

  constructor(host: DawgWorkHost) {
    this.#host = host;
  }

  /** Follows a chat just opened here, until it closes. */
  follow(chat: SessionRuntime, dawgId: string): void {
    this.#waiting.get(dawgId)?.delete(chat.id);
    if (chat.status === "waiting") this.#set(dawgId, chat.id, needsYou(chat));
    chat.subscribe((event) => this.#heard(chat, dawgId, event));
  }

  /**
   * Milestone 6: a line that says more than the session's call while it works, until the function
   * returned is called. The latest such line shows.
   */
  say(chat: SessionRuntime, dawgId: string, line: string): () => void {
    const lines = [...(this.#says.get(chat) ?? []), line];
    this.#says.set(chat, lines);
    this.#working(chat, dawgId);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = [...(this.#says.get(chat) ?? [])];
      left.splice(left.lastIndexOf(line), 1);
      if (left.length === 0) this.#says.delete(chat);
      else this.#says.set(chat, left);
      this.#working(chat, dawgId);
    };
  }

  /** What a session at work is shown doing. */
  #line(chat: SessionRuntime): string {
    return this.#says.get(chat)?.at(-1) ?? this.#calls.get(chat) ?? CHAT.working;
  }

  #working(chat: SessionRuntime, dawgId: string): void {
    if (chat.closed || chat.status !== "working") return;
    if (chat.summary().queuePosition !== null) return;
    this.#set(dawgId, chat.id, { state: "working", stateDetail: this.#line(chat) });
  }

  /**
   * Milestone 12: what a dawg whose messages wait in its inbox shows until its run starts, under a
   * place of its own beside its sessions'; null when none waits.
   */
  queued(dawgId: string, shown: Shown | null): void {
    const before = this.#open.get(dawgId)?.get(INBOX);
    if (JSON.stringify(before ?? null) === JSON.stringify(shown)) return;
    this.#set(dawgId, INBOX, shown);
  }

  /** A chat closed here: it may have been let go while it waited. */
  closed(chat: SessionRuntime, dawgId: string): void {
    this.#waiting.delete(dawgId);
    this.#set(dawgId, chat.id, null);
  }

  forget(dawgId: string): void {
    this.#open.delete(dawgId);
    this.#waiting.delete(dawgId);
  }

  /** What to show for a dawg, or null when no chat with it is at work or waits. */
  shown(dawgId: string): Shown | null {
    const open = [...(this.#open.get(dawgId)?.values() ?? [])];
    const waits = open.find(({ state }) => state === "needs-you");
    if (waits !== undefined) return waits;
    const [stored] = this.#waiting.get(dawgId)?.values() ?? [];
    if (stored !== undefined) return { state: "needs-you", stateDetail: stored };
    // Milestone 12: work under way says more than a message waiting in the inbox.
    return open.find(({ state }) => state === "working") ?? open[0] ?? null;
  }

  /**
   * Looks for chats that wait though nothing runs them: each dawg's once, and from then on only
   * those found, which another process may open and answer. Whether anything was different.
   */
  async look(dawgIds: readonly string[]): Promise<boolean> {
    let changed = false;
    for (const dawgId of dawgIds) {
      const known = this.#waiting.get(dawgId);
      if (known !== undefined && known.size === 0) continue;
      const waiting = new Map<string, string>();
      for (const { sessionId, dir, open } of await this.#host.stored(dawgId)) {
        if (open || (known !== undefined && !known.has(sessionId))) continue;
        const on = await waitingOn(dir);
        const words = on === null ? undefined : (STORED as Readonly<Record<string, string>>)[on];
        if (on !== null && Object.hasOwn(STORED, on) && words !== undefined) {
          waiting.set(sessionId, words);
        }
      }
      this.#waiting.set(dawgId, waiting);
      const before = [...(known?.values() ?? [])].join("\n");
      if ([...waiting.values()].join("\n") !== before) changed = true;
    }
    return changed;
  }

  #heard(chat: SessionRuntime, dawgId: string, event: LoggedEvent): void {
    const set = (shown: Shown | null) => this.#set(dawgId, chat.id, shown);
    const working = (stateDetail: string) => set({ state: "working", stateDetail });
    switch (event.event) {
      case "session.status": {
        if (chat.status === "waiting") set(needsYou(chat));
        else if (chat.status !== "working") set(null);
        else if (chat.summary().queuePosition !== null) working(CHAT.inLine);
        // After a yes, the call that asked for it goes on.
        else working(this.#line(chat));
        break;
      }
      case "tool.started": {
        const { toolName, input } = event.payload as unknown as ToolStarted;
        const line = CHAT.doing(toolFor(toolName), input);
        this.#calls.set(chat, line);
        if (chat.status === "working") working(this.#line(chat));
        break;
      }
      case "tool.finished":
        this.#calls.delete(chat);
        break;
      case "compaction.started":
        working(CHAT.shortening);
        break;
      case "compaction.finished":
        // Between turns, the status that follows says that it rests.
        working(CHAT.working);
        break;
    }
  }

  #set(dawgId: string, sessionId: string, shown: Shown | null): void {
    const chats = this.#open.get(dawgId) ?? new Map<string, Shown>();
    if (shown === null) chats.delete(sessionId);
    else chats.set(sessionId, shown);
    this.#open.set(dawgId, chats);
    this.#host.changed();
  }
}

/**
 * What a chat that is not open waits on, from its `runtime.json`. Read as the roster reads a
 * record, since it does so by itself: no link followed, nothing waited on, a few KB at most.
 */
async function waitingOn(dir: string): Promise<string | null> {
  const read = await readSmallFile(sidecarPath(dir), 64 * 1024);
  if (read.kind !== "ok") return null;
  try {
    const { waitingOn } = JSON.parse(utf8(read.bytes) ?? "") as { waitingOn?: unknown };
    return typeof waitingOn === "string" ? waitingOn : null;
  } catch {
    return null;
  }
}

function needsYou(chat: SessionRuntime): Shown {
  return { state: "needs-you", stateDetail: needs(chat.pending()[0]) };
}
