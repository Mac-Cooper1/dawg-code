/**
 * An engine's group chats (Phase 6, milestone 7): `dawg.group.*`, the group chats open here, and
 * what the roster shows of each. One per engine (`engine.groups`).
 *
 * - Only the person's client reaches these methods. No tool of a dawg's calls them, and the record
 *   they write is a protected path, so no dawg makes, joins, grows or continues a group chat.
 * - A group chat is open in one engine at a time (its conversation's lock), on as many of its
 *   connections as open it; their capabilities together say whether its members' asks are raised.
 *   When the last lets go it closes, or, while its rounds run, it goes on for the host's grace
 *   time first, as a session does.
 * - Its members, its lead and its limits change only between rounds: a change of members or of
 *   the lead while they run is refused in words.
 */
import path from "node:path";
import type {
  ClientCapabilities,
  DawgGroup,
  DawgGroupListResult,
  MethodParams,
} from "@dawg/protocol";
import type { EngineContext } from "../runtime/context.ts";
import { EventLog, type ReplayPage } from "../runtime/event-log.ts";
import type { SessionStore } from "../session/index.ts";
import type { DawgChats } from "./chats.ts";
import {
  dropMembers,
  GroupChat,
  type GroupChatView,
  type MemberSession,
  sessionsOf,
  stateView,
} from "./group-chat.ts";
import {
  type GroupState,
  groupStateStamp,
  readGroupState,
  writeGroupState,
} from "./group-state.ts";
import { type GroupRecord, GroupStore, type StoredGroup } from "./group-store.ts";
import type { DawgRoster } from "./roster.ts";
import { DawgError, type DawgStore } from "./store.ts";
import { GROUPS } from "./words.ts";

const EVENTS_FILE = "events.jsonl";

export interface DawgGroupsOptions {
  ctx: EngineContext;
  dawgs: DawgStore;
  chats: DawgChats;
  roster: DawgRoster;
  /** A session store of one folder, for a group chat's conversation. */
  newStore(folder: string): SessionStore;
}

const refused = (message: string) => new DawgError("InvalidState", message);

/**
 * A group chat as the protocol gives it: its record, less the members whose dawgs are gone, and
 * what it is doing. Milestone 19: with no engine too (./desk.ts).
 */
export function groupOf(
  record: GroupRecord,
  there: ReadonlySet<string>,
  view: GroupChatView,
): DawgGroup {
  const members = record.members.filter((id) => there.has(id));
  const lead =
    record.lead !== null && members.includes(record.lead) ? record.lead : (members[0] ?? null);
  return {
    id: record.id,
    name: record.name,
    members,
    lead,
    answers: record.answers,
    limits: record.limits,
    sessionId: record.sessionId,
    ...view,
    readOnly: members.length < 2,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export class DawgGroups {
  readonly store: GroupStore;
  readonly #ctx: EngineContext;
  readonly #dawgs: DawgStore;
  readonly #chats: DawgChats;
  readonly #roster: DawgRoster;
  readonly #newStore: (folder: string) => SessionStore;
  readonly #sessions = new Map<string, SessionStore>();
  /** Open here, by the session's id. */
  readonly #open = new Map<string, GroupChat>();
  readonly #opening = new Map<string, Promise<GroupChat>>();
  /** Who holds each open one, with their capabilities. */
  readonly #holders = new Map<string, Map<symbol, Partial<ClientCapabilities>>>();
  readonly #orphans = new Map<string, ReturnType<typeof setTimeout>>();
  /** What the roster was shown of each group chat not open here, by its files' stamps. */
  readonly #seen = new Map<string, { stamp: string; view: GroupChatView }>();

  constructor(options: DawgGroupsOptions) {
    this.#ctx = options.ctx;
    this.#dawgs = options.dawgs;
    this.#chats = options.chats;
    this.#roster = options.roster;
    this.#newStore = options.newStore;
    this.store = new GroupStore({
      dawgs: options.dawgs,
      dataRoot: options.ctx.storeRoot,
      now: options.ctx.clock,
      newStore: (folder) => options.newStore(folder),
    });
  }

  #sessionStore(groupId: string): SessionStore {
    let store = this.#sessions.get(groupId);
    if (store === undefined) {
      store = this.#newStore(this.store.chatFolder(groupId));
      this.#sessions.set(groupId, store);
    }
    return store;
  }

  // The roster ------------------------------------------------------------------------------------

  /** Every group chat, as `dawg.group.list` and the roster give them. */
  async list(): Promise<DawgGroupListResult> {
    const { groups, unreadable } = await this.store.list();
    const there = new Set(await this.#dawgs.ids());
    const shown: DawgGroup[] = [];
    for (const group of groups) shown.push(await this.#view(group, there));
    for (const id of [...this.#seen.keys()]) {
      if (!groups.some(({ record }) => record.id === id)) this.#seen.delete(id);
    }
    return { groups: shown, unreadable };
  }

  async get(groupId: string): Promise<DawgGroup> {
    return this.#view(await this.store.get(groupId), new Set(await this.#dawgs.ids()));
  }

  async #view(stored: StoredGroup, there: ReadonlySet<string>): Promise<DawgGroup> {
    const live = this.#byGroup(stored.record.id);
    return groupOf(
      stored.record,
      there,
      live !== undefined ? live.view() : await this.#kept(stored),
    );
  }

  /** What a group chat not open here kept of where its rounds stopped. Read when it changed. */
  async #kept({ record }: StoredGroup): Promise<GroupChatView> {
    try {
      const store = this.#sessionStore(record.id);
      const { dir } = await store.paths(this.store.folder(record.id), record.sessionId);
      const stamp = await groupStateStamp(dir);
      const seen = this.#seen.get(record.id);
      if (seen?.stamp === stamp) return seen.view;
      const view = stateView(await readGroupState(dir), null);
      this.#seen.set(record.id, { stamp, view });
      return view;
    } catch {
      return stateView(null, null);
    }
  }

  // The person's acts ------------------------------------------------------------------------------

  async create(params: MethodParams<"dawg.group.create">): Promise<DawgGroup> {
    const stored = await this.store.create({
      name: params.name,
      members: params.members,
      ...(params.lead === undefined ? {} : { lead: params.lead }),
      ...(params.answers === undefined ? {} : { answers: params.answers }),
      ...(params.limits === undefined ? {} : { limits: params.limits }),
    });
    await this.#roster.changed();
    return this.#view(stored, new Set(await this.#dawgs.ids()));
  }

  async update(params: MethodParams<"dawg.group.update">): Promise<DawgGroup> {
    const { groupId, ...change } = params;
    const live = this.#byGroup(groupId);
    const stored = await this.store.update(groupId, change, (record) => {
      // Members and the lead change between rounds, never under a member's feet.
      const membersChange =
        change.members !== undefined &&
        JSON.stringify(change.members) !== JSON.stringify(record.members);
      const leadChange = change.lead !== undefined && change.lead !== record.lead;
      if (live?.busy === true && (membersChange || leadChange)) {
        throw refused(GROUPS.talking(record.name));
      }
    });
    // Review: a member taken out keeps nothing of the group chat: its session there goes.
    const gone =
      live !== undefined
        ? live.takeRecord(stored.record)
        : await this.#dropKept(stored.record, (state) => dropMembers(state, stored.record.members));
    await this.#deleteSessions(gone);
    await this.#roster.changed();
    return this.#view(stored, new Set(await this.#dawgs.ids()));
  }

  /** Deletes a group chat: closed here first, on every connection (`session.deleted`). */
  async delete(groupId: string): Promise<void> {
    await this.store.get(groupId).catch(async (error: unknown) => {
      // One that cannot be read can still be deleted.
      if (!(await this.store.ids()).includes(groupId)) throw error;
    });
    const live = this.#byGroup(groupId);
    // Review: its members' sessions hold what each saw of it, and go with it.
    let sessions: MemberSession[] = [];
    if (live !== undefined) {
      sessions = live.memberSessions();
      await live.closeDeleted();
    } else {
      const stored = await this.store.get(groupId).catch(() => null);
      if (stored !== null)
        sessions = await this.#dropKept(stored.record, (state) => sessionsOf(state));
    }
    await this.store.delete(groupId);
    this.#sessions.delete(groupId);
    this.#seen.delete(groupId);
    await this.#deleteSessions(sessions);
    await this.#roster.changed();
  }

  /** Opens a group chat for a connection, as `session.resume` opens a session. */
  async open(
    groupId: string,
    holder: symbol,
    capabilities: Partial<ClientCapabilities>,
  ): Promise<GroupChat> {
    const { record } = await this.store.get(groupId);
    let chat = this.#byGroup(groupId);
    if (chat === undefined) {
      let opening = this.#opening.get(groupId);
      if (opening === undefined) {
        opening = GroupChat.open(this.#chatHost(), record, {
          ...this.#ctx.capabilities,
          ...capabilities,
        }).finally(() => this.#opening.delete(groupId));
        this.#opening.set(groupId, opening);
      }
      chat = await opening;
      this.#open.set(chat.id, chat);
    }
    const holders = this.#holders.get(chat.id) ?? new Map<symbol, Partial<ClientCapabilities>>();
    holders.set(holder, capabilities);
    this.#holders.set(chat.id, holders);
    const orphan = this.#orphans.get(chat.id);
    if (orphan !== undefined) clearTimeout(orphan);
    this.#orphans.delete(chat.id);
    chat.setCapabilities(this.#together(holders));
    return chat;
  }

  /** An open group chat, by its session's id. */
  chat(sessionId: string): GroupChat | undefined {
    const chat = this.#open.get(sessionId);
    return chat === undefined || chat.closed ? undefined : chat;
  }

  /** `dawg.group.continue`, on a group chat open on the connection. */
  async continue(groupId: string, holder: symbol): Promise<{ turnId: string }> {
    const chat = this.#byGroup(groupId);
    if (chat === undefined || this.#holders.get(chat.id)?.has(holder) !== true) {
      const { record } = await this.store.get(groupId);
      throw refused(GROUPS.notOpen(record.name));
    }
    return chat.continue();
  }

  /**
   * A connection lets go. Another still holding it answers alone; with none left it closes, or
   * goes on for `graceMs` while its rounds run.
   */
  async release(sessionId: string, holder: symbol, graceMs: number): Promise<void> {
    const chat = this.#open.get(sessionId);
    const holders = this.#holders.get(sessionId);
    holders?.delete(holder);
    if (chat === undefined || chat.closed) return;
    if (holders !== undefined && holders.size > 0) {
      chat.setCapabilities(this.#together(holders));
      return;
    }
    this.#holders.delete(sessionId);
    if (chat.busy && graceMs > 0) {
      const timer = setTimeout(() => {
        this.#orphans.delete(sessionId);
        if ((this.#holders.get(sessionId)?.size ?? 0) === 0) void chat.close();
      }, graceMs);
      timer.unref?.();
      this.#orphans.set(sessionId, timer);
      return;
    }
    await chat.close();
  }

  /** A group chat's events, open here or not. Null when the id is no group chat's. */
  async replay(sessionId: string, afterSeq: number, limit?: number): Promise<ReplayPage | null> {
    const live = this.chat(sessionId);
    if (live !== undefined) return live.eventsAfter(afterSeq, limit);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) return null;
    const { groups } = await this.store.list().catch(() => ({ groups: [] as StoredGroup[] }));
    const found = groups.find(({ record }) => record.sessionId === sessionId);
    if (found === undefined || !this.store.sound(found.record.id)) return null;
    const store = this.#sessionStore(found.record.id);
    const { dir } = await store.paths(this.store.folder(found.record.id), sessionId);
    const file = path.join(dir, EVENTS_FILE);
    if (EventLog.hasEvents(file)) return EventLog.read(file, afterSeq, limit);
    return { events: [], lastSeq: 0, hasMore: false };
  }

  /** A dawg was deleted: it is no longer a member anywhere; its messages stay. */
  async forget(dawgId: string): Promise<void> {
    const changed = await this.store.forget(dawgId);
    for (const id of changed) {
      const stored = await this.store.get(id).catch(() => null);
      if (stored !== null) this.#byGroup(id)?.takeRecord(stored.record);
    }
    if (changed.length > 0) await this.#roster.changed();
  }

  async close(): Promise<void> {
    for (const timer of this.#orphans.values()) clearTimeout(timer);
    this.#orphans.clear();
    await Promise.all([...this.#open.values()].map((chat) => chat.close()));
  }

  // Internals ------------------------------------------------------------------------------------

  /**
   * What a group chat not open here kept, changed by `edit` under its conversation's lock, so no
   * other process writes it meanwhile. Open in another process: nothing is changed, and nothing
   * named.
   */
  async #dropKept(
    record: GroupRecord,
    edit: (state: GroupState) => MemberSession[],
  ): Promise<MemberSession[]> {
    const store = this.#sessionStore(record.id);
    const cwd = this.store.folder(record.id);
    const writer = await store.open(cwd, record.sessionId).catch(() => null);
    if (writer === null) return [];
    try {
      const { dir } = await store.paths(cwd, record.sessionId);
      const state = await readGroupState(dir);
      if (state === null) return [];
      const named = edit(state);
      await writeGroupState(dir, state);
      return named;
    } catch {
      return [];
    } finally {
      await writer.close().catch(() => {});
    }
  }

  /** Deletes members' sessions in their own folders. Never throws: what cannot go stays. */
  async #deleteSessions(sessions: readonly MemberSession[]): Promise<void> {
    for (const { dawgId, sessionId } of sessions) {
      await this.#chats.deleteMember(dawgId, sessionId).catch(() => {});
    }
  }

  #byGroup(groupId: string): GroupChat | undefined {
    for (const chat of this.#open.values()) {
      if (chat.groupId === groupId && !chat.closed) return chat;
    }
    return undefined;
  }

  /** Capabilities together: a member's asks are raised if any connection can answer them. */
  #together(holders: ReadonlyMap<symbol, Partial<ClientCapabilities>>): ClientCapabilities {
    const all = [...holders.values()].map((one) => ({ ...this.#ctx.capabilities, ...one }));
    return {
      permissionPrompts: all.some((one) => one.permissionPrompts),
      questions: all.some((one) => one.questions),
      planApproval: all.some((one) => one.planApproval),
      elicitation: all.some((one) => one.elicitation),
    };
  }

  #chatHost() {
    return {
      ctx: this.#ctx,
      groups: this.store,
      dawgs: this.#dawgs,
      chats: this.#chats,
      sessions: (groupId: string) => this.#sessionStore(groupId),
      changed: () => {
        this.#roster.workChanged();
        // A turn that ended with nobody there closes it.
        for (const chat of this.#open.values()) {
          const held = (this.#holders.get(chat.id)?.size ?? 0) > 0;
          if (!held && !chat.busy && !chat.closed) void chat.close();
        }
      },
      closed: (chat: GroupChat) => {
        if (this.#open.get(chat.id) === chat) this.#open.delete(chat.id);
        this.#holders.delete(chat.id);
        const timer = this.#orphans.get(chat.id);
        if (timer !== undefined) clearTimeout(timer);
        this.#orphans.delete(chat.id);
        void this.#roster.changed();
      },
    };
  }
}
