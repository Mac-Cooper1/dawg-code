/**
 * Where dawgs are kept (Phase 6, milestone 1):
 *
 *   <data root>/dawgs/
 *     dawgs.lock            present while a process changes anything here
 *     settings.json         what holds for every dawg: the roster's order (./shared-settings.ts)
 *     <id>/dawg.json        the record (./record.ts)
 *     <id>/INSTRUCTIONS.md  at most 32 KB of plain text
 *     <id>/picture.png      when the person chose an image (./png.ts)
 *     <id>/home/, memory/, chats/   made by its first chat (milestone 2, ./folders.ts)
 *
 * Several processes use it at once: the app's engine, and every `dawg dawgs` in a terminal.
 *
 * - One lock covers every write, since a handle must be free across all of them. It is a
 *   session's lock (../session/lock.ts), taken over when its holder is dead.
 * - A dawg is built in a folder beside the others (`.new-…`) and renamed into place; a deleted one
 *   is renamed out of the way (`.gone-…`) and then removed. So a crash leaves no half of a dawg on
 *   the list, and the next write removes what it did leave. Where the store was given somewhere to
 *   put a deleted dawg (the app's Trash), its folder goes there whole, under its own name, so
 *   putting it back brings the dawg back.
 * - A change to a dawg replaces one file in one step. Files are 0600 and folders 0700.
 * - Reading takes no lock and creates nothing. At most 24 small files need no index or cache.
 * - A link is never followed, read or removed through: the `dawgs` folder, a dawg's folder and its
 *   files must be what they seem, or the dawg is listed as broken.
 * - A record that is newer or broken (./record.ts) is listed as that, and only deleting the dawg
 *   touches its folder. Its handle, where one can be told, stays taken.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, opendir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  checkDawgLine,
  DAWG_ID_PATTERN,
  DAWG_IMAGE_MAX_BYTES,
  DAWG_LIMITS,
  type DawgField,
  type DawgList,
  type DawgPicture,
  type DawgSettings,
  dawgHandleFromName,
  dawgHandleProblem,
  EffortSchema,
  freeDawgColor,
  hiddenCharacter,
  type ParsedParams,
  type UnreadableDawg,
  visibleLine,
  writtenDawgHandle,
} from "@dawg/protocol";
import { RuntimeError } from "../runtime/errors.ts";
import { SessionStoreError } from "../session/errors.ts";
import { acquireLock, type LockHandle } from "../session/lock.ts";
import {
  errorCode,
  isNamedAsWritten,
  readSmallFile,
  removeTemporaryFiles,
  replaceFile,
  replaceFiles,
  utf8,
  writeNewFile,
} from "./files.ts";
import { lockChats } from "./folders.ts";
import { checkedPicture } from "./png.ts";
import {
  broken,
  type CreatedBy,
  changedRecord,
  type DawgChange,
  type DawgRecord,
  DawgRecordSchema,
  MAX_RECORD_BYTES,
  MAX_TIME,
  parseRecord,
  RECORD_VERSION,
  type RecordRead,
  recordText,
  type StoredDawg,
} from "./record.ts";
import {
  MAX_SETTINGS_BYTES,
  parseSettings,
  SETTINGS_FILE,
  type StoredSettings,
  settingsText,
} from "./shared-settings.ts";
import { CHAT, type DawgLineName, STARTING_ROLES, WORDS } from "./words.ts";

/** The folder under the data root. */
export const DAWGS_DIR = "dawgs";
export const RECORD_FILE = "dawg.json";
export const INSTRUCTIONS_FILE = "INSTRUCTIONS.md";
export const PICTURE_FILE = "picture.png";
const LOCK_FILE = "dawgs.lock";

/** How long a write waits for another process's before giving up. */
const LOCK_WAIT_MS = 10_000;
/** No dawg-code makes more than 24 folders; past this many, something else put them there. */
const MAX_FOLDERS = 100;
/** Entries of the `dawgs` folder looked at, whatever they are. */
const MAX_ENTRIES = 10_000;
/** A dawg not finished, or not wholly removed. Made only under the lock. */
const LEFTOVER = /^\.(?:new|gone)-[0-9a-f]{12}$/;

/** A refusal in words for the person. The host gives it to a client as it is. */
export class DawgError extends RuntimeError {
  override name = "DawgError";
}

/** `field`: the one it is about, for a form to say it there (`refusedDawgField`). */
const invalid = (message: string, field?: DawgField) =>
  new DawgError("InvalidParams", message, field === undefined ? {} : { data: { field } });
const refused = (message: string) => new DawgError("InvalidState", message);

export type NewDawg = ParsedParams<"dawg.create">;
/** Milestone 3: what confines a dawg, as `confine` changes it. */
export type Confining = Partial<Pick<DawgRecord, "grants" | "mcp" | "rules">>;
/** The fields to change, and the instructions with them where both change at once. */
export type DawgEdit = Omit<ParsedParams<"dawg.update">, "dawgId"> & { instructions?: string };

export interface DawgListing {
  /** In the order they were made. */
  dawgs: StoredDawg[];
  unreadable: UnreadableDawg[];
}

/** Changes when a file of the dawg does, without reading it. */
export interface DawgStamp {
  record: string;
  instructions: string;
  /**
   * Milestone 5: its memory. Every change a chat keeps adds a file to `memory-changes`, wherever
   * it was made; the index and the folder's own stamp catch the rest that a look can.
   */
  memory?: string;
}

export interface DawgInstructions {
  /** Empty when there are none, or when they cannot be used. */
  text: string;
  /** Why they cannot be used, for the person. */
  problem: string | null;
}

export interface DawgStoreOptions {
  /** `DAWG_HOME`, else `~/.dawg` (`resolveDawgHome`). */
  dataRoot: string;
  now?: () => number;
  /** For tests: the next id. */
  newId?: () => string;
  /**
   * Added (milestone 4): takes the folder of a deleted dawg away, whole, by its id: the app moves
   * it to the Trash. "refused" (or a rejection) when it could not; "late" when the answer did not
   * come in time, so the folder may still be on its way. Absent: the folder is removed for good,
   * as `dawg dawgs rm` says.
   */
  takeAway?: (id: string) => Promise<TakenAway>;
  /** After a "late" answer, how long to look for the folder to go. Default 10 seconds. */
  lateLookMs?: number;
  /** How long a write waits for another process's to end. Default 10 seconds. */
  lockWaitMs?: number;
}

/** What came of asking for a folder to be taken away. */
export type TakenAway = "taken" | "refused" | "late";

const LATE_LOOK_MS = 10_000;
const LOOK_EVERY_MS = 250;

const ID_CHARACTERS = "0123456789abcdefghijklmnopqrstuvwxyz";

function randomId(): string {
  let id = "d-";
  for (let i = 0; i < 8; i += 1) id += ID_CHARACTERS[randomInt(ID_CHARACTERS.length)];
  return id;
}

export class DawgStore {
  /** `<data root>/dawgs`. */
  readonly dir: string;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #takeAway: DawgStoreOptions["takeAway"];
  readonly #lateLookMs: number;
  readonly #lockWaitMs: number;

  constructor(options: DawgStoreOptions) {
    this.dir = path.join(options.dataRoot, DAWGS_DIR);
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? randomId;
    this.#takeAway = options.takeAway;
    this.#lateLookMs = options.lateLookMs ?? LATE_LOOK_MS;
    this.#lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  }

  /** A dawg's folder. Throws for anything that is not an id, since ids come from outside. */
  folder(id: string): string {
    if (!DAWG_ID_PATTERN.test(id)) throw invalid(WORDS.noSuchId(visibleLine(id, 40)));
    return path.join(this.dir, id);
  }

  // Reading --------------------------------------------------------------------------------------

  /** Every dawg's id, those that cannot be used included. */
  ids(): Promise<string[]> {
    return this.#ids();
  }

  /** Every dawg. One that cannot be used is in `unreadable`, and the others are listed still. */
  async list(): Promise<DawgListing> {
    const reads = await Promise.all((await this.#ids()).map((id) => this.#read(id)));
    const dawgs: StoredDawg[] = [];
    const unreadable: UnreadableDawg[] = [];
    for (const read of reads) {
      if (read?.kind === "ok") dawgs.push(read.dawg);
      else if (read?.kind === "unreadable") unreadable.push(read.dawg);
    }
    dawgs.sort(
      ({ record: a }, { record: b }) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
    );
    return { dawgs, unreadable };
  }

  /** One dawg. Throws when there is none, or when its record cannot be used. */
  async get(id: string): Promise<StoredDawg> {
    const read = (await this.#ids()).includes(id) ? await this.#read(id) : null;
    if (read === null) throw invalid(WORDS.noSuchId(visibleLine(id, 40)));
    if (read.kind === "unreadable") throw refused(read.dawg.message);
    return read.dawg;
  }

  /**
   * The dawg a person means: an id, or a handle with or without its "@". One that cannot be used is
   * found too, since it can be deleted. Throws when there is none, and when two share a handle (a
   * record changed by hand), rather than choosing one.
   */
  async find(text: string): Promise<RecordRead> {
    const written = text.trim();
    // An id with an "@" too, as the help says: no handle can look like one.
    const bare = written.replace(/^@/, "");
    const { dawgs, unreadable } = await this.list();
    const all: { id: string; handle: string | null; read: RecordRead }[] = [
      ...dawgs.map((dawg) => ({
        id: dawg.record.id,
        handle: dawg.record.handle,
        read: { kind: "ok" as const, dawg },
      })),
      ...unreadable.map((dawg) => ({
        id: dawg.id,
        handle: dawg.handle,
        read: { kind: "unreadable" as const, dawg },
      })),
    ];
    const byId = all.find(({ id }) => id === bare);
    if (byId !== undefined) return byId.read;
    const handle = writtenDawgHandle(written);
    const found = all.filter((dawg) => dawg.handle === handle);
    if (found.length > 1) {
      throw refused(
        WORDS.handleOfTwo(
          handle,
          found.map(({ id }) => id),
        ),
      );
    }
    const [only] = found;
    if (only === undefined) {
      if (DAWG_ID_PATTERN.test(bare)) throw invalid(WORDS.noSuchId(bare));
      throw invalid(WORDS.noSuchHandle(visibleLine(handle, 40)));
    }
    return only.read;
  }

  /** A dawg's instructions, or why they cannot be used. */
  async instructions(id: string): Promise<DawgInstructions> {
    const file = path.join(this.folder(id), INSTRUCTIONS_FILE);
    const read = await readSmallFile(file, DAWG_LIMITS.instructionsBytes);
    if (read.kind === "missing") return { text: "", problem: null };
    if (read.kind !== "ok") return { text: "", problem: WORDS.instructionsFile(read) };
    const text = utf8(read.bytes);
    if (text === null || text.includes("\0")) {
      return { text: "", problem: WORDS.instructionsNotText };
    }
    return { text, problem: null };
  }

  /** What holds for every dawg, or the defaults and why the file cannot be used. */
  async settings(): Promise<StoredSettings> {
    if (!(await this.#exists())) return parseSettings({ kind: "missing" });
    return parseSettings(
      await readSmallFile(path.join(this.dir, SETTINGS_FILE), MAX_SETTINGS_BYTES),
    );
  }

  /** The image a dawg has, checked again; null when it has none that can be used. */
  async picture(id: string): Promise<Buffer | null> {
    const { record } = await this.get(id);
    if (record.picture.kind !== "image") return null;
    const read = await readSmallFile(
      path.join(this.folder(id), PICTURE_FILE),
      DAWG_IMAGE_MAX_BYTES,
    );
    return read.kind === "ok" ? checkedPicture(read.bytes) : null;
  }

  /**
   * Milestone 3 (review): what to compare to tell whether one dawg's record changed, for its open
   * chats (./chats.ts): another process may take a grant back.
   */
  recordStamp(id: string): Promise<string> {
    return stampOf(path.join(this.dir, id, RECORD_FILE));
  }

  /** What to compare to tell whether anything changed, for whoever watches (./roster.ts). */
  async stamps(): Promise<Map<string, DawgStamp>> {
    const ids = await this.#ids();
    const stamps = await Promise.all(
      ids.map(async (id): Promise<[string, DawgStamp]> => {
        const folder = path.join(this.dir, id);
        // Through a link nothing is looked at.
        const isFolder = await lstat(folder).then(
          (info) => info.isDirectory(),
          () => false,
        );
        if (!isFolder) return [id, { record: await stampOf(folder), instructions: "" }];
        return [
          id,
          {
            record: await stampOf(path.join(folder, RECORD_FILE)),
            instructions: await stampOf(path.join(folder, INSTRUCTIONS_FILE)),
            memory: (
              await Promise.all(
                ["memory-changes", "memory", path.join("memory", "MEMORY.md")].map((name) =>
                  stampOf(path.join(folder, name)),
                ),
              )
            ).join("|"),
          },
        ];
      }),
    );
    return new Map(stamps);
  }

  // Changing -------------------------------------------------------------------------------------

  /**
   * Makes a dawg. What is given wins over what `from` supplies. Milestone 9: `createdBy` names the
   * dawg that suggested it, where the person made it on that dawg's card.
   */
  async create(input: NewDawg, options: { createdBy?: CreatedBy } = {}): Promise<StoredDawg> {
    // Everything that needs no look at the others is refused before anything is written.
    const name = checkedLine("name", input.name);
    const given = {
      role: optional(input.role, (text) => checkedLine("role", text)),
      description: optional(input.description, (text) => checkedLine("description", text)),
      handle: optional(input.handle, checkedHandle),
      instructions: optional(input.instructions, checkedInstructions),
      tools: optional(input.tools, (list) => checkedList("tools", list)),
      skills: optional(input.skills, (list) => checkedList("skills", list)),
      model: checkedModel(input.model ?? null),
      effort: checkedEffort(input.effort ?? null),
    };
    const { from } = input;
    const startingRole =
      from?.kind === "startingRole" ? STARTING_ROLES.find((role) => role.id === from.id) : null;
    if (startingRole === undefined) {
      throw invalid(
        WORDS.noSuchStartingRole(visibleLine(from?.kind === "startingRole" ? from.id : "", 40)),
      );
    }
    if (from === undefined) {
      if (given.role === undefined) throw invalid(WORDS.needsRole(name), "role");
      if (given.description === undefined) {
        throw invalid(WORDS.needsDescription(name), "description");
      }
    }

    return this.#write(async () => {
      const ids = await this.#ids();
      if (ids.length >= DAWG_LIMITS.dawgs) throw refused(WORDS.full);
      const { dawgs, unreadable } = await this.list();

      const source: Partial<Record<"role" | "description" | "instructions", string>> & {
        tools?: DawgList;
        skills?: DawgList;
      } = {};
      if (startingRole !== null) Object.assign(source, startingRole);
      if (from?.kind === "dawg") {
        const { record } = await this.get(from.dawgId);
        const { role, description, tools, skills } = record;
        Object.assign(source, { role, description, tools, skills });
        if (given.instructions === undefined) {
          const { text, problem } = await this.instructions(record.id);
          if (problem !== null) throw refused(WORDS.copyInstructions(record.name, problem));
          source.instructions = text;
        }
      }

      const taken = handlesOf(dawgs, unreadable);
      if (given.handle !== undefined && taken.has(given.handle)) {
        throw invalid(WORDS.handleTaken(given.handle), "handle");
      }
      let id = this.#newId();
      while (ids.includes(id)) id = this.#newId();
      // Later than every other, so the order they were made in holds within a millisecond too.
      const latest = Math.max(-1, ...dawgs.map(({ record }) => record.createdAt));
      const createdAt = Math.min(Math.max(this.#now(), latest + 1), MAX_TIME);
      const record = DawgRecordSchema.parse({
        v: RECORD_VERSION,
        id,
        handle: given.handle ?? dawgHandleFromName(name, taken),
        name,
        role: given.role ?? source.role,
        description: given.description ?? source.description,
        picture: input.picture ?? newPicture(dawgs, startingRole?.picture),
        tools: given.tools ?? source.tools,
        skills: given.skills ?? source.skills,
        model: given.model,
        effort: given.effort,
        ...(options.createdBy === undefined ? {} : { createdBy: options.createdBy }),
        createdAt,
        updatedAt: createdAt,
      });
      const stored: StoredDawg = { record, raw: record };

      const building = path.join(this.dir, `.new-${randomBytes(6).toString("hex")}`);
      try {
        await mkdir(building, { mode: 0o700 });
        await writeNewFile(
          path.join(building, INSTRUCTIONS_FILE),
          given.instructions ?? source.instructions ?? "",
        );
        await writeNewFile(path.join(building, RECORD_FILE), textOf(stored));
        await rename(building, path.join(this.dir, id));
      } catch (error) {
        await rm(building, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      return stored;
    });
  }

  /**
   * Changes the fields given. A change that changes nothing writes nothing. Milestone 9 (review):
   * `change` gives more fields from the record and the instructions as they are under the lock, or
   * throws to change nothing, so a change checked against them is written over nothing newer.
   */
  async update(
    id: string,
    edit: DawgEdit,
    options: { change?: (record: DawgRecord, instructions: string) => DawgEdit } = {},
  ): Promise<StoredDawg> {
    if (options.change !== undefined) {
      const { change: more } = options;
      await this.get(id);
      return this.#write(async () => {
        const { record } = await this.get(id);
        const { text } = await this.instructions(id);
        return this.#update(id, { ...edit, ...more(record, text) });
      });
    }
    await this.get(id);
    return this.#write(() => this.#update(id, edit));
  }

  /** `update`, under the lock. */
  async #update(id: string, edit: DawgEdit): Promise<StoredDawg> {
    const change: DawgChange = {
      name: optional(edit.name, (text) => checkedLine("name", text)),
      role: optional(edit.role, (text) => checkedLine("role", text)),
      description: optional(edit.description, (text) => checkedLine("description", text)),
      handle: optional(edit.handle, checkedHandle),
      tools: optional(edit.tools, (list) => checkedList("tools", list)),
      skills: optional(edit.skills, (list) => checkedList("skills", list)),
      model: optional(edit.model, checkedModel),
      effort: optional(edit.effort, checkedEffort),
      picture: edit.picture,
      mode: edit.mode,
      paused: edit.paused,
    };
    const instructions = optional(edit.instructions, checkedInstructions);
    {
      const { dawgs, unreadable } = await this.list();
      const stored = await this.get(id);
      // Milestone 12: limits of its own on its runs, written over what the record keeps; null puts
      // one back to the default. A limit a newer version knows stays.
      if (edit.budgets !== undefined) {
        const kept = isPlain(stored.raw.budgets) ? { ...stored.raw.budgets } : {};
        for (const [name, value] of Object.entries(edit.budgets)) {
          if (value === null) delete kept[name];
          else if (value !== undefined) kept[name] = value;
        }
        change.budgets = kept as DawgRecord["budgets"];
      }
      const { handle } = change;
      if (handle !== undefined && handle !== stored.record.handle) {
        if (handlesOf(dawgs, unreadable).has(handle)) {
          throw invalid(WORDS.handleTaken(handle), "handle");
        }
      }
      let rewrite = false;
      if (instructions !== undefined) {
        const before = await this.instructions(id);
        rewrite = before.problem !== null || before.text !== instructions;
      }
      const next = changedRecord(stored, change, this.#now(), rewrite);
      if (next === null) return stored;
      const folder = this.folder(id);
      const files: [string, string][] = [[path.join(folder, RECORD_FILE), textOf(next)]];
      // The instructions first: a record that says it changed is never left without them.
      if (rewrite) files.unshift([path.join(folder, INSTRUCTIONS_FILE), instructions ?? ""]);
      await removeTemporaryFiles(folder);
      try {
        await replaceFiles(files);
      } catch (error) {
        if (errorCode(error) !== "EISDIR") throw error;
        throw refused(WORDS.instructionsFile({ kind: "not-a-file" }));
      }
      if (stored.record.picture.kind === "image" && next.record.picture.kind !== "image") {
        // A drawing took its place: the person's image is not kept.
        await rm(path.join(folder, PICTURE_FILE), { force: true }).catch(() => {});
      }
      return next;
    }
  }

  /** Replaces a dawg's instructions. */
  setInstructions(id: string, instructions: string): Promise<StoredDawg> {
    return this.update(id, { instructions });
  }

  /** Puts an image in place of a dawg's picture: the picture itself, never the file it came in. */
  async setPicture(id: string, bytes: Uint8Array): Promise<StoredDawg> {
    const png = checkedPicture(bytes);
    if (png === null) throw invalid(WORDS.pictureNotUsed, "picture");
    const picture: DawgPicture = {
      kind: "image",
      id: createHash("sha256").update(png).digest("hex").slice(0, 16),
    };
    await this.get(id);
    return this.#write(async () => {
      const stored = await this.get(id);
      const next = changedRecord(stored, { picture }, this.#now(), false);
      if (next === null) return stored;
      const record = textOf(next);
      // Both are written beside their files before either is renamed, as an edit's are (review),
      // and the image goes first: a record never names one that is not there.
      const folder = this.folder(id);
      await removeTemporaryFiles(folder);
      await replaceFiles([
        [path.join(folder, PICTURE_FILE), png],
        [path.join(folder, RECORD_FILE), record],
      ]);
      return next;
    });
  }

  /** Changes what holds for every dawg. Nothing is written over a file that cannot be read. */
  async setSettings(change: Partial<DawgSettings>): Promise<StoredSettings> {
    return this.#write(async () => {
      const { raw, problem } = await this.settings();
      if (raw === null) throw refused(problem ?? WORDS.settingsBroken);
      await removeTemporaryFiles(this.dir);
      await replaceFile(path.join(this.dir, SETTINGS_FILE), settingsText(raw, change));
      return this.settings();
    });
  }

  /**
   * Milestone 2: runs `work` while no process can change or delete the dawg, for what has to hold
   * of its record and its chats together: a chat is made only for a dawg that is there, and two
   * processes opening the main chat for the first time make one. `nameMain` writes which chat is
   * the main one. No person changed anything by it, so `updatedAt` stays.
   */
  async hold<T>(
    id: string,
    work: (dawg: StoredDawg, nameMain: (sessionId: string) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    await this.get(id);
    return this.#write(async () => {
      const { record, raw } = await this.get(id);
      return work({ record, raw }, async (mainChat) => {
        const next = { record: { ...record, mainChat }, raw: { ...raw, mainChat } };
        const folder = this.folder(id);
        await removeTemporaryFiles(folder);
        await replaceFiles([[path.join(folder, RECORD_FILE), textOf(next)]]);
      });
    });
  }

  /**
   * Milestone 7: runs `work` under the one lock every write of the dawgs takes, so a group chat is
   * made or changed only with members that are there (./group-store.ts).
   */
  locked<T>(work: () => Promise<T>): Promise<T> {
    return this.#write(work);
  }

  /**
   * Milestone 3: changes what confines a dawg (its grants, its MCP servers, its rules) as `change`
   * makes it from the record under the lock. Only the person's acts call it (./grants.ts, "always
   * allow"). Null from `change` writes nothing. What a newer version keeps in them stays.
   */
  async confine(
    id: string,
    change: (record: DawgRecord) => Promise<Confining | null> | Confining | null,
  ): Promise<StoredDawg> {
    await this.get(id);
    return this.#write(async () => {
      const stored = await this.get(id);
      const next = await change(stored.record);
      if (next === null) return stored;
      const { raw } = stored;
      const kept = (field: string) => (isPlain(raw[field]) ? (raw[field] as object) : {});
      const fields = {
        ...(next.grants === undefined ? {} : { grants: { ...kept("grants"), ...next.grants } }),
        ...(next.rules === undefined ? {} : { rules: { ...kept("rules"), ...next.rules } }),
        ...(next.mcp === undefined ? {} : { mcp: next.mcp }),
      };
      const changed = { ...raw, ...fields, updatedAt: this.#now() };
      const written: StoredDawg = { record: DawgRecordSchema.parse(changed), raw: changed };
      const folder = this.folder(id);
      await removeTemporaryFiles(folder);
      await replaceFiles([[path.join(folder, RECORD_FILE), textOf(written)]]);
      return written;
    });
  }

  /**
   * Deletes a dawg's whole folder, or whatever is in its place. Refused while a chat with it is
   * open (milestone 2): the engine closes its own first (./chats.ts). The app's engine moves it to
   * the Trash instead (`takeAway`, milestone 4), unless `forGood`. When the Trash cannot take it,
   * nothing is deleted and the refusal says so in its data (`dawgNotTrashed`).
   */
  async delete(id: string, options: { forGood?: boolean } = {}): Promise<void> {
    const missing = () => invalid(WORDS.noSuchId(visibleLine(id, 40)));
    if (!(await this.#ids()).includes(id)) throw missing();
    await this.#write(async () => {
      const read = await this.#read(id);
      if (read === null) throw missing();
      const folder = this.folder(id);
      const chats = await lockChats(folder);
      if (chats === null) throw refused(CHAT.stillOpen(nameOf(read)));
      const isFolder = (await lstat(folder)).isDirectory();
      // A link, or a file in the folder's place, holds nothing worth putting back.
      if (this.#takeAway !== undefined && isFolder && options.forGood !== true) {
        // The Trash keeps what it is given, and a folder put back with its chats' locks in it would
        // look open for good: they go first. The engine has closed its own chats; another process
        // opening one in this moment is the narrow window left.
        await chats.release();
        const answer = await this.#takeAway(id).catch((): TakenAway => "refused");
        const gone = () =>
          lstat(folder).then(
            () => false,
            (error) => errorCode(error) === "ENOENT",
          );
        // No answer in time: it may still be on its way, so look again before saying either.
        let isGone = await gone();
        for (let waited = 0; !isGone && answer === "late" && waited < this.#lateLookMs; ) {
          await delay(LOOK_EVERY_MS);
          waited += LOOK_EVERY_MS;
          isGone = await gone();
        }
        if (isGone) return;
        if (answer === "late") throw refused(WORDS.trashLate(nameOf(read)));
        throw new DawgError("InvalidState", WORDS.notTrashed(nameOf(read)), {
          data: { notTrashed: true },
        });
      }
      const aside = `.gone-${randomBytes(6).toString("hex")}`;
      try {
        await rename(folder, path.join(this.dir, aside));
      } catch (error) {
        await chats.release();
        throw error;
      }
      try {
        // A link is removed, never what it leads to.
        await rm(path.join(this.dir, aside), { recursive: true, force: true });
      } catch {
        throw refused(WORDS.deletedInPart(nameOf(read), `${DAWGS_DIR}/${aside}`));
      }
    });
  }

  // Internals ------------------------------------------------------------------------------------

  /** Whether the `dawgs` folder is there. Throws when something else is in its place. */
  async #exists(): Promise<boolean> {
    try {
      if ((await lstat(this.dir)).isDirectory() && (await isNamedAsWritten(this.dir))) return true;
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return false;
      throw error;
    }
    throw refused(WORDS.folderNotUsed);
  }

  /** The names in the `dawgs` folder that are ids, whatever is there under them. */
  async #ids(): Promise<string[]> {
    if (!(await this.#exists())) return [];
    const ids: string[] = [];
    let seen = 0;
    for await (const { name } of await opendir(this.dir)) {
      if (DAWG_ID_PATTERN.test(name)) ids.push(name);
      seen += 1;
      if (ids.length >= MAX_FOLDERS || seen >= MAX_ENTRIES) break;
    }
    return ids.sort();
  }

  /** The record in a dawg's folder; null when the folder went away meanwhile. */
  async #read(id: string): Promise<RecordRead | null> {
    const folder = path.join(this.dir, id);
    const info = await lstat(folder).catch(() => null);
    if (info === null) return null;
    if (info.isSymbolicLink()) return broken(id, WORDS.folderIsLink);
    if (!info.isDirectory()) return broken(id, WORDS.folderIsNoFolder);
    const read = await readSmallFile(path.join(folder, RECORD_FILE), MAX_RECORD_BYTES);
    // Review: a dawg being deleted loses its folder between the two looks. That is no broken
    // record, only one that is gone.
    if (read.kind === "missing" && (await lstat(folder).catch(() => null)) === null) return null;
    return parseRecord(id, read);
  }

  async #replace(id: string, file: string, content: string | Uint8Array): Promise<void> {
    const folder = this.folder(id);
    await removeTemporaryFiles(folder);
    await replaceFile(path.join(folder, file), content);
  }

  async #write<T>(change: () => Promise<T>): Promise<T> {
    if (!(await this.#exists())) await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const lock = await this.#lock();
    try {
      for (const name of await readdir(this.dir)) {
        if (!LEFTOVER.test(name)) continue;
        await rm(path.join(this.dir, name), { recursive: true, force: true }).catch(() => {});
      }
      return await change();
    } finally {
      await lock.release();
    }
  }

  async #lock(): Promise<LockHandle> {
    const deadline = Date.now() + this.#lockWaitMs;
    for (;;) {
      try {
        return await acquireLock(path.join(this.dir, LOCK_FILE), "The dawgs folder");
      } catch (error) {
        if (!(error instanceof SessionStoreError)) throw error;
        if (error.code !== "locked") throw refused(WORDS.lockNotUsed);
        if (Date.now() > deadline) throw refused(WORDS.busy);
        await delay(10 + Math.random() * 30);
      }
    }
  }
}

// What a person gives, checked --------------------------------------------------------------------

function optional<T, R>(value: T | undefined, check: (value: T) => R): R | undefined {
  return value === undefined ? undefined : check(value);
}

const LINE_LIMITS: Readonly<Record<DawgLineName, number>> = {
  name: DAWG_LIMITS.nameCharacters,
  role: DAWG_LIMITS.roleCharacters,
  description: DAWG_LIMITS.descriptionCharacters,
};

/** Milestone 9: these checks are a proposal's too (./proposals.ts). Each throws a refusal. */
export function checkedLine(line: DawgLineName, text: string): string {
  const checked = checkDawgLine(text, LINE_LIMITS[line]);
  if (!checked.ok) throw invalid(WORDS.line(line, checked.problem), line);
  return checked.line;
}

export function checkedHandle(text: string): string {
  const handle = writtenDawgHandle(text);
  const problem = dawgHandleProblem(handle);
  if (problem === "form") throw invalid(WORDS.handleForm(visibleLine(text, 40)), "handle");
  if (problem === "reserved") throw invalid(WORDS.handleReserved(handle), "handle");
  return handle;
}

export function checkedInstructions(text: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > DAWG_LIMITS.instructionsBytes) {
    throw invalid(WORDS.instructionsTooLong(bytes), "instructions");
  }
  // Half a character would be written as something else.
  if (/\0|\p{Cs}/u.test(text)) throw invalid(WORDS.instructionsNotText, "instructions");
  return text;
}

function usableEntry(text: string): boolean {
  return (
    text !== "" &&
    text.length <= DAWG_LIMITS.listEntryCharacters &&
    hiddenCharacter(text, { oneLine: true }) === null
  );
}

export function checkedList(kind: "tools" | "skills", list: DawgList): DawgList {
  if (list === "all") return list;
  if (list.length > DAWG_LIMITS.listEntries) throw invalid(WORDS.listTooLong(kind), kind);
  const names = [...new Set(list.map((name) => name.trim()))];
  if (!names.every(usableEntry)) throw invalid(WORDS.listEntry(kind), kind);
  return names;
}

function checkedModel(model: string | null): string | null {
  if (model !== null && !usableEntry(model)) throw invalid(WORDS.modelName);
  return model;
}

function checkedEffort(effort: string | null): string | null {
  if (effort === null) return null;
  if (!usableEntry(effort) || !EffortSchema.safeParse(effort).success) {
    throw invalid(WORDS.effortName);
  }
  return effort;
}

// Small parts -------------------------------------------------------------------------------------

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function handlesOf(dawgs: readonly StoredDawg[], unreadable: readonly UnreadableDawg[]) {
  const handles = [
    ...dawgs.map(({ record }) => record.handle),
    ...unreadable.map(({ handle }) => handle),
  ];
  return new Set(handles.filter((handle) => handle !== null));
}

/** A dawg as a person knows it, one that cannot be used too. */
function nameOf(read: RecordRead): string {
  return read.kind === "ok" ? read.dawg.record.name : (read.dawg.name ?? read.dawg.id);
}

/** The picture of a dawg made with none: its starting role's, or the app's own mark. */
function newPicture(
  dawgs: readonly StoredDawg[],
  role?: Extract<DawgPicture, { kind: "drawing" }>,
): DawgPicture {
  const used = dawgs.flatMap(({ record: { picture } }) =>
    picture.kind === "drawing" ? [picture.color] : [],
  );
  return {
    kind: "drawing",
    drawing: role?.drawing ?? "mark",
    color: freeDawgColor(used, role?.color),
  };
}

function textOf({ record, raw }: StoredDawg): string {
  const text = recordText(raw);
  if (text === null) throw refused(WORDS.recordTooBig(record.name));
  return text;
}

async function stampOf(file: string): Promise<string> {
  try {
    const info = await lstat(file, { bigint: true });
    const kind = Number(info.mode) & constants.S_IFMT;
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${kind}`;
  } catch (error) {
    return errorCode(error);
  }
}
