/**
 * Group chats on disk (Phase 6, milestone 7; the spec's "Storage"):
 *
 *   <data root>/dawgs/groups/<id>/group.json   the record, v: 1: name, members, lead, limits
 *   <data root>/dawgs/groups/<id>/chat/        its conversation: a session's files (../session)
 *
 *   {
 *     "v": 1, "id": "g-4h8k2m0p", "name": "Release",
 *     "members": ["d-7k2m9x4q", "d-00000002"], "lead": "d-7k2m9x4q",
 *     "answers": "lead", "limits": { "rounds": 3, "turns": 8 },
 *     "sessionId": "...", "createdAt": 0, "updatedAt": 0
 *   }
 *
 * - Only the person's acts write it, through `dawg.group.*`; the record is a protected path in
 *   every session (../permissions/dawgs.ts), closed to every sandboxed command.
 * - Every write takes the dawgs' one lock (`DawgStore.locked`), so members are checked against the
 *   dawgs that are there while none can be made or deleted. A group chat is built in `.new-…`
 *   beside the others and renamed into place, and a deleted one is renamed to `.gone-…` first; the
 *   next write clears what a crash left.
 * - Read as a dawg's record is: bounded, no link followed, against a schema; a newer `v` or a
 *   broken file is listed as unreadable and only deleting it touches it; a field this version does
 *   not know is kept when it writes the record again.
 * - A member whose dawg is gone (deleted, here or by `dawg dawgs rm`) is no longer one, and the
 *   lead goes to the first member left. Its messages stay in the conversation under its name.
 */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, opendir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  checkDawgLine,
  DAWG_GROUP_ID_PATTERN,
  DAWG_GROUP_LIMITS,
  DAWG_ID_PATTERN,
  type DawgGroupAnswers,
  DawgGroupAnswersSchema,
  type DawgGroupLimits,
  type UnreadableDawgGroup,
  visibleLine,
} from "@dawg/protocol";
import { z } from "zod";
import type { SessionStore } from "../session/index.ts";
import { errorCode, readSmallFile, removeTemporaryFiles, replaceFile, utf8 } from "./files.ts";
import { isItself, lockChats } from "./folders.ts";
import { newGroupState, writeGroupState } from "./group-state.ts";
import { MAX_TIME } from "./record.ts";
import { DAWGS_DIR, DawgError, type DawgStore } from "./store.ts";
import { GROUPS } from "./words.ts";

export const GROUPS_DIR = "groups";
export const GROUP_FILE = "group.json";
/** Its conversation's folder: a session store of one folder. */
export const GROUP_CHAT_DIR = "chat";
export const GROUP_VERSION = 1;
const MAX_GROUP_BYTES = 64 * 1024;
/** No dawg-code makes more than 24; past this many, something else put them there. */
const MAX_FOLDERS = 100;
const MAX_ENTRIES = 10_000;
const LEFTOVER = /^\.(?:new|gone)-[0-9a-f]{12}$/;
const ID_CHARACTERS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** The fields a refusal can be about, as `data.field`. */
export type GroupField = "name" | "members" | "lead" | "limits";

const invalid = (message: string, field?: GroupField) =>
  new DawgError("InvalidParams", message, field === undefined ? {} : { data: { field } });
const refused = (message: string) => new DawgError("InvalidState", message);

const DawgIdField = z.string().regex(DAWG_ID_PATTERN);
const time = z.number().int().min(0).max(MAX_TIME);

const GroupRecordSchema = z.object({
  v: z.number().int().min(1).max(GROUP_VERSION),
  id: z.string().regex(DAWG_GROUP_ID_PATTERN),
  name: z.string().refine((text) => {
    const checked = checkDawgLine(text, DAWG_GROUP_LIMITS.nameCharacters);
    return checked.ok && checked.line === text;
  }),
  members: z
    .array(DawgIdField)
    .max(DAWG_GROUP_LIMITS.members)
    .refine((ids) => new Set(ids).size === ids.length),
  lead: DawgIdField.nullable(),
  answers: DawgGroupAnswersSchema,
  limits: z.object({
    rounds: z.number().int().min(1).max(DAWG_GROUP_LIMITS.maxRounds),
    turns: z.number().int().min(1).max(DAWG_GROUP_LIMITS.maxTurns),
  }),
  sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  createdAt: time,
  updatedAt: time,
});
export type GroupRecord = z.infer<typeof GroupRecordSchema>;

/** A record as parsed, and as it was read: a change is written over `raw`. */
export interface StoredGroup {
  record: GroupRecord;
  raw: Record<string, unknown>;
}

export type GroupRead =
  | { kind: "ok"; group: StoredGroup }
  | { kind: "unreadable"; group: UnreadableDawgGroup };

export interface NewGroup {
  name: string;
  members: readonly string[];
  lead?: string;
  answers?: DawgGroupAnswers;
  limits?: Partial<DawgGroupLimits>;
}

export type GroupChange = Partial<Omit<NewGroup, "limits">> & {
  limits?: Partial<DawgGroupLimits>;
};

export interface GroupStoreOptions {
  dawgs: DawgStore;
  dataRoot: string;
  now?: () => number;
  /** A session store of one folder, for the conversation. */
  newStore(folder: string): SessionStore;
  newId?: () => string;
}

function randomId(): string {
  const bytes = randomBytes(8);
  return `g-${[...bytes].map((byte) => ID_CHARACTERS[byte % ID_CHARACTERS.length]).join("")}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function broken(id: string, why: string, raw?: unknown): GroupRead {
  const name = isObject(raw) && typeof raw.name === "string" ? visibleLine(raw.name, 64) : null;
  return {
    kind: "unreadable",
    group: { id, problem: "broken", message: GROUPS.broken(name, id, why), name },
  };
}

/** A group chat's record from its file's bytes, or why it cannot be used. */
export function parseGroup(id: string, read: Awaited<ReturnType<typeof readSmallFile>>): GroupRead {
  if (read.kind !== "ok") return broken(id, GROUPS.recordFile(read));
  let raw: unknown;
  try {
    const text = utf8(read.bytes);
    if (text === null) return broken(id, GROUPS.recordNotJson);
    raw = JSON.parse(text);
  } catch {
    return broken(id, GROUPS.recordNotJson);
  }
  if (!isObject(raw)) return broken(id, GROUPS.recordShape(null), raw);
  if (Number.isInteger(raw.v) && (raw.v as number) > GROUP_VERSION) {
    const name = typeof raw.name === "string" ? visibleLine(raw.name, 64) : null;
    return {
      kind: "unreadable",
      group: { id, problem: "newer", message: GROUPS.newer(name, id), name },
    };
  }
  const parsed = GroupRecordSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    return broken(id, GROUPS.recordShape(field === undefined ? null : String(field)), raw);
  }
  if (parsed.data.id !== id) return broken(id, GROUPS.recordOfAnother, raw);
  return { kind: "ok", group: { record: parsed.data, raw } };
}

export class GroupStore {
  /** `<data root>/dawgs/groups`. */
  readonly dir: string;
  readonly #dawgs: DawgStore;
  readonly #dataRoot: string;
  readonly #now: () => number;
  readonly #newStore: (folder: string) => SessionStore;
  readonly #newId: () => string;

  constructor(options: GroupStoreOptions) {
    this.dir = path.join(options.dataRoot, DAWGS_DIR, GROUPS_DIR);
    this.#dawgs = options.dawgs;
    this.#dataRoot = options.dataRoot;
    this.#now = options.now ?? Date.now;
    this.#newStore = options.newStore;
    this.#newId = options.newId ?? randomId;
  }

  /** A group chat's folder. Throws for anything that is not an id, since ids come from outside. */
  folder(id: string): string {
    if (!DAWG_GROUP_ID_PATTERN.test(id)) throw invalid(GROUPS.noSuchGroup(visibleLine(id, 40)));
    return path.join(this.dir, id);
  }

  /** Where its conversation is kept, and whether that is where its name says (no link on the way). */
  chatFolder(id: string): string {
    return path.join(this.folder(id), GROUP_CHAT_DIR);
  }

  sound(id: string): boolean {
    return isItself(this.#dataRoot, this.chatFolder(id));
  }

  // Reading --------------------------------------------------------------------------------------

  async ids(): Promise<string[]> {
    const info = await lstat(this.dir).catch(() => null);
    if (info === null || !info.isDirectory()) return [];
    const ids: string[] = [];
    let seen = 0;
    for await (const { name } of await opendir(this.dir)) {
      if (DAWG_GROUP_ID_PATTERN.test(name)) ids.push(name);
      seen += 1;
      if (ids.length >= MAX_FOLDERS || seen >= MAX_ENTRIES) break;
    }
    return ids.sort();
  }

  async list(): Promise<{ groups: StoredGroup[]; unreadable: UnreadableDawgGroup[] }> {
    const reads = await Promise.all((await this.ids()).map((id) => this.#read(id)));
    const groups: StoredGroup[] = [];
    const unreadable: UnreadableDawgGroup[] = [];
    for (const read of reads) {
      if (read?.kind === "ok") groups.push(read.group);
      else if (read?.kind === "unreadable") unreadable.push(read.group);
    }
    groups.sort(
      ({ record: a }, { record: b }) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
    );
    return { groups, unreadable };
  }

  /** One group chat. Throws when there is none, or when its record cannot be used. */
  async get(id: string): Promise<StoredGroup> {
    const read = (await this.ids()).includes(id) ? await this.#read(id) : null;
    if (read === null) throw invalid(GROUPS.noSuchGroup(visibleLine(id, 40)));
    if (read.kind === "unreadable") throw refused(read.group.message);
    return read.group;
  }

  /** A stamp of each record, for the roster's once-a-second look: it changes with the file. */
  async stamps(): Promise<Map<string, string>> {
    const stamps = new Map<string, string>();
    for (const id of await this.ids()) {
      const info = await lstat(path.join(this.dir, id, GROUP_FILE)).catch(() => null);
      stamps.set(id, info === null ? "none" : `${info.ino}:${info.size}:${info.mtimeMs}`);
    }
    return stamps;
  }

  // Writing --------------------------------------------------------------------------------------

  /** Makes a group chat and its conversation, under the dawgs' lock. */
  async create(input: NewGroup): Promise<StoredGroup> {
    return this.#write(async () => {
      if ((await this.ids()).length >= DAWG_GROUP_LIMITS.groups) throw refused(GROUPS.full);
      const name = checkedName(input.name);
      const members = await this.#checkedMembers(input.members);
      const lead = checkedLead(input.lead ?? members[0] ?? null, members);
      const limits = checkedLimits({ rounds: undefined, turns: undefined }, input.limits);
      const id = await this.#freeId();
      const folder = path.join(this.dir, id);
      const aside = path.join(this.dir, `.new-${randomBytes(6).toString("hex")}`);
      await mkdir(path.join(aside, GROUP_CHAT_DIR), { recursive: true, mode: 0o700 });
      try {
        // Its conversation is made first, filed under the place it will have.
        const chats = this.#newStore(path.join(aside, GROUP_CHAT_DIR));
        const writer = await chats.create({
          cwd: folder,
          title: name,
          dawg: { id, kind: "group" },
        });
        await writer.close();
        // Its first members have seen everything said in it: nothing.
        const { dir } = await chats.paths(folder, writer.sessionId);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeGroupState(dir, newGroupState(members));
        const now = this.#now();
        const raw: Record<string, unknown> = {
          v: GROUP_VERSION,
          id,
          name,
          members,
          lead,
          answers: input.answers ?? "lead",
          limits,
          sessionId: writer.sessionId,
          createdAt: now,
          updatedAt: now,
        };
        const record = GroupRecordSchema.parse(raw);
        await replaceFile(path.join(aside, GROUP_FILE), `${JSON.stringify(raw, null, 2)}\n`);
        await rename(aside, folder);
        return { record, raw };
      } catch (error) {
        await rm(aside, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    });
  }

  /**
   * Changes what is given. `check` runs under the lock with the record as it is (a group chat at
   * work refuses a change of members). The members are those named, each checked.
   */
  async update(
    id: string,
    change: GroupChange,
    check: (record: GroupRecord) => void = () => {},
  ): Promise<StoredGroup> {
    await this.get(id);
    return this.#write(async () => {
      const { record, raw } = await this.get(id);
      check(record);
      const members =
        change.members === undefined
          ? await this.#present(record.members)
          : await this.#checkedMembers(change.members);
      const wantedLead = change.lead ?? record.lead;
      const lead =
        change.lead === undefined && (wantedLead === null || !members.includes(wantedLead))
          ? (members[0] ?? null)
          : checkedLead(wantedLead, members);
      const fields: Record<string, unknown> = {
        ...(change.name === undefined ? {} : { name: checkedName(change.name) }),
        ...(change.answers === undefined ? {} : { answers: change.answers }),
        members,
        lead,
        limits: checkedLimits(record.limits, change.limits),
      };
      const changed = { ...raw, ...fields, updatedAt: this.#now() };
      const written: StoredGroup = { record: GroupRecordSchema.parse(changed), raw: changed };
      const folder = this.folder(id);
      await removeTemporaryFiles(folder);
      await replaceFile(path.join(folder, GROUP_FILE), `${JSON.stringify(changed, null, 2)}\n`);
      return written;
    });
  }

  /**
   * Takes a deleted dawg out of every group chat it was in; its messages stay. Never throws: the
   * view leaves out a member that is gone anyway.
   */
  async forget(dawgId: string): Promise<string[]> {
    const changed: string[] = [];
    const { groups } = await this.list().catch(() => ({ groups: [] as StoredGroup[] }));
    for (const { record } of groups) {
      if (!record.members.includes(dawgId)) continue;
      await this.update(record.id, {}).then(
        () => changed.push(record.id),
        () => {},
      );
    }
    return changed;
  }

  /** Deletes a group chat's folder. Refused while another process has its conversation open. */
  async delete(id: string): Promise<void> {
    const missing = () => invalid(GROUPS.noSuchGroup(visibleLine(id, 40)));
    if (!(await this.ids()).includes(id)) throw missing();
    await this.#write(async () => {
      const read = await this.#read(id);
      if (read === null) throw missing();
      const name = read.kind === "ok" ? read.group.record.name : (read.group.name ?? id);
      const folder = this.folder(id);
      const chat = await lockGroupChat(folder);
      if (chat === null) throw refused(GROUPS.openElsewhere(name));
      const aside = `.gone-${randomBytes(6).toString("hex")}`;
      try {
        await rename(folder, path.join(this.dir, aside));
      } catch (error) {
        await chat.release();
        throw error;
      }
      try {
        await rm(path.join(this.dir, aside), { recursive: true, force: true });
      } catch {
        throw refused(GROUPS.deletedInPart(name, `${DAWGS_DIR}/${GROUPS_DIR}/${aside}`));
      }
    });
  }

  // Internals ------------------------------------------------------------------------------------

  async #read(id: string): Promise<GroupRead | null> {
    const folder = path.join(this.dir, id);
    const info = await lstat(folder).catch(() => null);
    if (info === null) return null;
    if (info.isSymbolicLink()) return broken(id, GROUPS.folderIsLink);
    if (!info.isDirectory()) return broken(id, GROUPS.folderIsNoFolder);
    const read = await readSmallFile(path.join(folder, GROUP_FILE), MAX_GROUP_BYTES);
    if (read.kind === "missing" && (await lstat(folder).catch(() => null)) === null) return null;
    return parseGroup(id, read);
  }

  async #freeId(): Promise<string> {
    const taken = new Set(await this.ids());
    for (;;) {
      const id = this.#newId();
      if (!taken.has(id) && DAWG_GROUP_ID_PATTERN.test(id)) return id;
    }
  }

  /** Members as the person named them, each a dawg that is there and can be used. */
  async #checkedMembers(ids: readonly string[]): Promise<string[]> {
    const { dawgs, unreadable } = await this.#dawgs.list();
    const seen = new Set<string>();
    for (const id of ids) {
      const dawg = dawgs.find(({ record }) => record.id === id);
      const shown = dawg?.record.name ?? visibleLine(id, 40);
      if (seen.has(id)) throw invalid(GROUPS.twice(shown), "members");
      seen.add(id);
      if (dawg !== undefined) continue;
      const other = unreadable.find((u) => u.id === id);
      if (other !== undefined) {
        throw invalid(GROUPS.unreadableMember(other.name ?? other.id), "members");
      }
      throw invalid(GROUPS.noSuchMember(shown), "members");
    }
    if (ids.length < DAWG_GROUP_LIMITS.minMembers) throw invalid(GROUPS.tooFew, "members");
    if (ids.length > DAWG_GROUP_LIMITS.members) throw invalid(GROUPS.tooMany, "members");
    return [...ids];
  }

  /** The members still there: a dawg deleted since is no longer one. */
  async #present(ids: readonly string[]): Promise<string[]> {
    const there = new Set(await this.#dawgs.ids());
    return ids.filter((id) => there.has(id));
  }

  async #write<T>(change: () => Promise<T>): Promise<T> {
    return this.#dawgs.locked(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      if (!isItself(this.#dataRoot, this.dir)) throw refused(GROUPS.folderIsLink);
      for (const name of await readdir(this.dir).catch(() => [] as string[])) {
        if (!LEFTOVER.test(name)) continue;
        await rm(path.join(this.dir, name), { recursive: true, force: true }).catch(() => {});
      }
      return change();
    });
  }
}

function checkedName(text: string): string {
  const checked = checkDawgLine(text, DAWG_GROUP_LIMITS.nameCharacters);
  if (!checked.ok) throw invalid(GROUPS.name(checked.problem), "name");
  return checked.line;
}

function checkedLead(lead: string | null, members: readonly string[]): string | null {
  if (lead === null) return members[0] ?? null;
  if (!members.includes(lead)) throw invalid(GROUPS.leadNotMember, "lead");
  return lead;
}

function checkedLimits(
  now: { rounds: number | undefined; turns: number | undefined },
  change: Partial<DawgGroupLimits> | undefined,
): DawgGroupLimits {
  return {
    rounds: change?.rounds ?? now.rounds ?? DAWG_GROUP_LIMITS.rounds,
    turns: change?.turns ?? now.turns ?? DAWG_GROUP_LIMITS.turns,
  };
}

/**
 * Takes the lock of the group chat's conversation, so none can open it while it is deleted. Null
 * when it is open somewhere: in this process its own close comes first (./groups.ts).
 */
async function lockGroupChat(folder: string): Promise<{ release(): Promise<void> } | null> {
  const info = await lstat(path.join(folder, GROUP_CHAT_DIR)).catch((error: unknown) => {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return null;
    throw error;
  });
  if (info === null || !info.isDirectory()) return { release: async () => {} };
  // The chats' own locking, on the conversation's folder as a dawg's chats.
  return lockChats(folder, GROUP_CHAT_DIR);
}
