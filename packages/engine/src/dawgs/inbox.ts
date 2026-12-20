/**
 * A dawg's inbox (Phase 6, milestone 12; the spec's "Runs, jobs and reports"): `<id>/inbox/`, one
 * small file per message waiting to become a run. Any process may leave one (`dawg dawgs send`, the
 * app's engine, `@dawg/sdk`); exactly one process runs it.
 *
 *   <id>/inbox/
 *     <sent, 15 digits>-<run id>.json   a message: { v, id, cause, message, sentAt, from }
 *     <run id>.started.json             the run's session, once it has one: { v, sessionId, ... }, and
 *                                       the token of the `run.lock` it is worked on under (`by`)
 *     run.lock                          held by the one process that runs this dawg's messages
 *
 * - **One process, one run at a time.** A process runs a dawg's messages only while it holds
 *   `run.lock`, the session store's lock (../session/lock.ts): taken over when its holder has died,
 *   never while it lives. So two processes never both run one message, and a dawg never has two
 *   runs from its inbox at once. The lock is held until the run's report is written and its message
 *   removed, through a wait on the person too.
 * - **Started.** Once a run has its session, `<run id>.started.json` says which. A process that
 *   takes the lock over from one that died finds the message still there with its session, and
 *   carries the run on (a turn that waited on the person) or ends it with a report.
 * - Read as the records are (./files.ts): bounded, no link followed, checked against a schema. A
 *   file that is not a message is left where it is and never run. Written whole and renamed into
 *   place, private to the person.
 */
import { randomInt } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import {
  askedText,
  DAWG_CHAIN_LIMITS,
  DAWG_ID_PATTERN,
  DAWG_RUN_ID_PATTERN,
  DAWG_RUN_LIMITS,
  DAWG_TRIGGER_LIMITS,
  type DawgRun,
  type DawgRunInfo,
  DawgRunSchema,
  type PermissionMode,
  PermissionModeSchema,
} from "@dawg/protocol";
import { z } from "zod";
import { type Happened, HappenedSchema } from "../schedule/durable-trigger.ts";
import { SessionStoreError } from "../session/errors.ts";
import { acquireLock, isHolderLive, type LockHandle, readLockFile } from "../session/lock.ts";
import { CHAIN_ID_PATTERN } from "./chain-record.ts";
import { readSmallFile, replaceFile, utf8 } from "./files.ts";
import { isItself, madeFolder } from "./folders.ts";
import { DawgError, type DawgStore } from "./store.ts";
import { RUNS } from "./words.ts";

export const INBOX_DIR = "inbox";
const RUN_LOCK = "run.lock";
const VERSION = 1;
/**
 * Milestone 14 (review): a teammate's handoff that did not wait is a message of this version, so a
 * dawg-code from before it, which reads version 1 alone, leaves it where it is: it would run it
 * as the first of a chain of its own, without the chain's limits or a look at the grant.
 */
const HANDOFF_VERSION = 2;
/** A message: its text at four bytes a character at most, escaped, and the rest. */
const MAX_MESSAGE_BYTES =
  DAWG_RUN_LIMITS.messageCharacters * 12 +
  // Milestone 18: what happened, beside a trigger's prompt.
  DAWG_TRIGGER_LIMITS.lines * DAWG_TRIGGER_LIMITS.lineCharacters * 12 +
  16 * 1024;
const MAX_STARTED_BYTES = 16 * 1024;
/** More files than the inbox ever holds are not all looked at. */
const MAX_NAMES = DAWG_RUN_LIMITS.inboxMessages * 4;
const MESSAGE_FILE = /^(\d{15})-(r-[0-9a-z]{12})\.json$/;
/** Milestone 19: how often a new holder of the inbox is looked at for the message it took. */
const TAKE_BACK_LOOKS = 100;
const STARTED_FILE = /^(r-[0-9a-z]{12})\.started\.json$/;
const ID_CHARACTERS = "0123456789abcdefghijklmnopqrstuvwxyz";

const time = z.number().int().nonnegative().max(8.64e15);

/**
 * Milestone 14: a teammate's handoff that does not wait. The chain it is part of comes with it, so
 * its run has exactly the limits a handoff that waits would have, and how the person let it be
 * handed over, which is looked at again before the run starts.
 */
const HandoffSchema = z.object({
  /** Handoffs from the chat that started the chain to this run: 1 for one a chat made. */
  depth: z
    .number()
    .int()
    .min(1)
    .max(DAWG_CHAIN_LIMITS.maxHops + 1),
  /** How far the chain may reach, and how many handoffs it may make, as when it began. */
  hops: z.number().int().min(1).max(DAWG_CHAIN_LIMITS.maxHops),
  most: z.number().int().nonnegative().max(DAWG_CHAIN_LIMITS.maxHandoffs),
  /** Handoffs made in the chain so far, this one included. */
  handoffs: z.number().int().min(1).max(DAWG_CHAIN_LIMITS.maxHandoffs),
  /** The dawgs in the chain so far, this run's own included. */
  dawgs: z.array(z.string().regex(DAWG_ID_PATTERN)).min(1).max(1001),
  /**
   * `grant`: the sender's record let it hand work to the teammate, which must still hold when the
   * run starts. `card`: the person said yes to this handoff on its card.
   */
  consent: z.enum(["grant", "card"]),
  /**
   * Review: the run's session, chosen when the message is left, so the sender's row names it from
   * the start. Absent: one is made when the run starts.
   */
  sessionId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
    .optional(),
  /**
   * Second look: the chain's id, whose record on disk (./chain-record.ts) holds what the chain did
   * after this message was left. Absent: the chain is what the message carries.
   */
  chain: z.string().regex(CHAIN_ID_PATTERN).optional(),
});
export type InboxHandoff = z.infer<typeof HandoffSchema>;

const MessageSchema = z
  .object({
    v: z.union([z.literal(VERSION), z.literal(HANDOFF_VERSION)]),
    id: z.string().regex(DAWG_RUN_ID_PATTERN),
    run: DawgRunSchema,
    message: z.string().min(1).max(DAWG_RUN_LIMITS.messageCharacters),
    sentAt: time,
    handoff: HandoffSchema.optional(),
    /**
     * Milestone 15: a job's run works in the mode the job was approved in, or the dawg's when that
     * is stricter. Absent for any other message.
     */
    mode: PermissionModeSchema.optional(),
    /**
     * Milestone 18: what started a trigger's run, as data beside its prompt; null when the person
     * started it by hand and nothing happened. Absent for any other message.
     */
    happened: HappenedSchema.nullable().optional(),
  })
  // Milestone 14: a teammate's handoff carries its chain, at its own version, and nothing else
  // does. One without it is no message, and never runs: it would have no limits of a chain.
  .refine((message) =>
    message.handoff === undefined
      ? message.run.cause !== "handoff" && message.v === VERSION
      : message.run.cause === "handoff" &&
        message.run.from !== null &&
        message.v === HANDOFF_VERSION,
  );

const StartedSchema = z.object({
  v: z.literal(VERSION),
  sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  startedAt: time,
  /** Its work so far, kept each time it waits on the person, so a restart loses none of it. */
  workMs: z.number().int().nonnegative().max(8.64e15),
  /**
   * Milestone 19 (second look): the token of the inbox's lock it is worked on under, so whoever
   * reads the inbox knows which of its runs the lock's holder is at: another may wait there since
   * its process went. Absent from an older dawg-code, which tells nothing.
   */
  by: z
    .string()
    .regex(/^[\w-]{1,64}$/)
    .optional()
    .catch(undefined),
});

/** A message waiting in an inbox: the run it becomes, and its words. */
export type InboxMessage = z.infer<typeof MessageSchema>;
export type StartedRun = z.infer<typeof StartedSchema>;

/** The inbox a process holds: its dawg's messages are this process's to run until `release`. */
export interface InboxHold {
  readonly dawgId: string;
  release(): Promise<void>;
}

/** A new run's id: in its inbox message, and in its report. */
export function newRunId(): string {
  let id = "r-";
  for (let i = 0; i < 12; i += 1) id += ID_CHARACTERS[randomInt(ID_CHARACTERS.length)];
  return id;
}

export class DawgInbox {
  readonly #store: DawgStore;
  readonly #dataRoot: string;
  readonly #now: () => number;

  constructor(input: { store: DawgStore; dataRoot: string; now?: () => number }) {
    this.#store = input.store;
    this.#dataRoot = input.dataRoot;
    this.#now = input.now ?? Date.now;
  }

  /** `<id>/inbox`. Throws for anything that is not a dawg's id. */
  folder(dawgId: string): string {
    return path.join(this.#store.folder(dawgId), INBOX_DIR);
  }

  /**
   * Leaves a message for a dawg that is there and can be used. Refused when its inbox is full, or
   * the folder is not its own. The message is checked as `dawg.send` checks it.
   */
  async leave(
    dawgId: string,
    message: string,
    run: DawgRun,
    /**
     * Milestone 14: a teammate's handoff that does not wait comes with its chain. Milestone 15: a
     * job's run has its id chosen before it is left, and the job's mode. Milestone 18: and a
     * trigger's, what happened.
     */
    options: {
      handoff?: InboxHandoff;
      id?: string;
      mode?: PermissionMode;
      happened?: Happened | null;
    } = {},
  ): Promise<InboxMessage> {
    const { record } = await this.#store.get(dawgId);
    const text = message.trim();
    if (text === "") throw new DawgError("InvalidParams", RUNS.emptyMessage);
    if (text.length > DAWG_RUN_LIMITS.messageCharacters) {
      throw new DawgError("InvalidParams", RUNS.tooLong(DAWG_RUN_LIMITS.messageCharacters));
    }
    const folder = this.folder(dawgId);
    if (!(await madeFolder(this.#dataRoot, folder))) {
      throw new DawgError("InvalidState", RUNS.inboxFolder(record.name));
    }
    if ((await this.waiting(dawgId)).length >= DAWG_RUN_LIMITS.inboxMessages) {
      throw new DawgError("InvalidState", RUNS.inboxFull(record.name));
    }
    const left: InboxMessage = {
      v: options.handoff === undefined ? VERSION : HANDOFF_VERSION,
      id: options.id ?? newRunId(),
      run: DawgRunSchema.parse(run),
      message: text,
      sentAt: this.#now(),
      ...(options.handoff === undefined ? {} : { handoff: HandoffSchema.parse(options.handoff) }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.happened === undefined ? {} : { happened: options.happened }),
    };
    if (!MessageSchema.safeParse(left).success) {
      throw new DawgError("InvalidParams", RUNS.notAMessage);
    }
    const name = `${String(left.sentAt).padStart(15, "0")}-${left.id}.json`;
    await replaceFile(path.join(folder, name), `${JSON.stringify(left)}\n`);
    return left;
  }

  /** The messages waiting, oldest first. What is not a message is left out. Never throws. */
  async waiting(dawgId: string): Promise<InboxMessage[]> {
    const folder = this.#own(dawgId);
    if (folder === null) return [];
    const names = await readdir(folder).catch(() => [] as string[]);
    const messages: InboxMessage[] = [];
    for (const name of names
      .filter((n) => MESSAGE_FILE.test(n))
      .sort()
      .slice(0, MAX_NAMES)) {
      const message = await this.#read(folder, name);
      if (message !== null && `${message.id}.json` === name.slice(16)) messages.push(message);
    }
    return messages;
  }

  /** Whether a dawg has any message waiting, by its folder alone. Never throws. */
  async any(dawgId: string): Promise<boolean> {
    const folder = this.#own(dawgId);
    if (folder === null) return false;
    const names = await readdir(folder).catch(() => [] as string[]);
    return names.some((name) => MESSAGE_FILE.test(name));
  }

  /**
   * Takes the inbox for this process, or null when another live process holds it, or it has none
   * of its own. Its holder runs its messages, one at a time, until it lets go.
   */
  async hold(dawgId: string): Promise<InboxHold | null> {
    const folder = this.#own(dawgId);
    if (folder === null) return null;
    let lock: LockHandle;
    try {
      lock = await acquireLock(path.join(folder, RUN_LOCK), RUNS.inboxOf(dawgId));
    } catch (error) {
      if (error instanceof SessionStoreError) return null;
      throw error;
    }
    return { dawgId, release: () => lock.release() };
  }

  /**
   * Review: who holds the inbox, when a live process other than this one does, and its lock's path,
   * for the person to remove when no such process runs (its process id reused, or the Mac renamed).
   * Null when nobody, or this process, holds it. `token`: what the run it is at names (`by`). Never
   * throws.
   */
  async holder(
    dawgId: string,
  ): Promise<{ pid: number; host: string; lock: string; token: string } | null> {
    const folder = this.#own(dawgId);
    if (folder === null) return null;
    const lock = path.join(folder, RUN_LOCK);
    const read = await readLockFile(lock).catch(() => null);
    if (read?.kind !== "held" || !isHolderLive(read.info)) return null;
    if (read.info.pid === process.pid && read.info.hostname === hostname()) return null;
    return { pid: read.info.pid, host: read.info.hostname, lock, token: read.info.token };
  }

  /** The session a message's run has, when it has started. Never throws. */
  async started(dawgId: string, runId: string): Promise<StartedRun | null> {
    const folder = this.#own(dawgId);
    if (folder === null || !DAWG_RUN_ID_PATTERN.test(runId)) return null;
    const read = await readSmallFile(path.join(folder, `${runId}.started.json`), MAX_STARTED_BYTES);
    if (read.kind !== "ok") return null;
    try {
      const parsed = StartedSchema.safeParse(JSON.parse(utf8(read.bytes) ?? ""));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /**
   * Says which session a message's run has, its work so far, and that whoever has the inbox's lock
   * is at work on it. Only its inbox's holder calls, when it starts a run and when it carries one on.
   */
  async markStarted(
    dawgId: string,
    runId: string,
    started: Omit<StartedRun, "v" | "by">,
  ): Promise<void> {
    const folder = this.#own(dawgId);
    if (folder === null) return;
    const by = await this.#token(folder);
    const body: StartedRun = { v: VERSION, ...started, ...(by === null ? {} : { by }) };
    await replaceFile(path.join(folder, `${runId}.started.json`), `${JSON.stringify(body)}\n`);
  }

  /**
   * Milestone 16 (review): a run that got its session and never began its turn: its message waits
   * again, as one never started. Never throws.
   */
  async notStarted(dawgId: string, runId: string): Promise<void> {
    const folder = this.#own(dawgId);
    if (folder === null || !DAWG_RUN_ID_PATTERN.test(runId)) return;
    await rm(path.join(folder, `${runId}.started.json`), { force: true }).catch(() => {});
  }

  /** A run is over: its message and what said it had started go. Never throws. */
  async done(dawgId: string, message: InboxMessage): Promise<void> {
    const folder = this.#own(dawgId);
    if (folder === null) return;
    const name = `${String(message.sentAt).padStart(15, "0")}-${message.id}.json`;
    await rm(path.join(folder, name), { force: true }).catch(() => {});
    await rm(path.join(folder, `${message.id}.started.json`), { force: true }).catch(() => {});
    // What says a run started, for a message no longer there.
    const names = await readdir(folder).catch(() => [] as string[]);
    const ids = new Set(names.flatMap((n) => MESSAGE_FILE.exec(n)?.[2] ?? []));
    for (const n of names) {
      const id = STARTED_FILE.exec(n)?.[1];
      if (id !== undefined && !ids.has(id)) {
        await rm(path.join(folder, n), { force: true }).catch(() => {});
      }
    }
  }

  /**
   * Milestone 19 (review): its sender takes a message back before anybody runs it.
   * - `taken`: it is out of the inbox, and nobody runs it.
   * - `started`: somebody has it, or it has gone already.
   * - `unsure`: whoever holds the inbox may be starting it; ask again in a moment.
   * Under the inbox's lock where that is free. While another process is at work there on a message
   * of its own, the file goes without it: the lock is looked at before and after, so nobody else
   * had the inbox in between, or it is waited for to show which message it took. Never throws.
   */
  async takeBack(dawgId: string, runId: string): Promise<"taken" | "started" | "unsure"> {
    const folder = this.#own(dawgId);
    if (folder === null) return "started";
    const message = async () => (await this.waiting(dawgId)).find(({ id }) => id === runId);
    const hold = await this.hold(dawgId).catch(() => null);
    if (hold !== null) {
      try {
        const found = await message();
        if (found === undefined || (await this.started(dawgId, runId)) !== null) return "started";
        await this.done(dawgId, found);
        return "taken";
      } finally {
        await hold.release();
      }
    }
    const before = await this.#token(folder);
    const found = await message();
    if (found === undefined || (await this.started(dawgId, runId)) !== null) return "started";
    // Not told yet which message the holder is at: it may be this one.
    if (before === null || !(await this.#atAnother(dawgId, runId, before))) return "unsure";
    const name = `${String(found.sentAt).padStart(15, "0")}-${found.id}.json`;
    await rm(path.join(folder, name), { force: true }).catch(() => {});
    for (let i = 0; i < TAKE_BACK_LOOKS; i += 1) {
      if ((await this.started(dawgId, runId)) !== null) return "started";
      const now = await this.#token(folder);
      if (now === before || now === null || (await this.#atAnother(dawgId, runId, now))) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return "taken";
  }

  /**
   * Whether the holder of the inbox's lock (`token`) is at work on another message than this one.
   * Second look: one that started under an earlier lock, and waits since, says nothing of it.
   */
  async #atAnother(dawgId: string, runId: string, token: string): Promise<boolean> {
    for (const { id } of await this.waiting(dawgId)) {
      if (id !== runId && (await this.started(dawgId, id))?.by === token) return true;
    }
    return false;
  }

  /** The token of the inbox's lock, whoever holds it; null when there is none. Never throws. */
  async #token(folder: string): Promise<string | null> {
    const read = await readLockFile(path.join(folder, RUN_LOCK)).catch(() => null);
    return read?.kind === "held" ? read.info.token : null;
  }

  /** The inbox folder, when the dawg's folder and it are their own; null otherwise. */
  #own(dawgId: string): string | null {
    let folder: string;
    try {
      folder = this.folder(dawgId);
    } catch {
      return null;
    }
    return isItself(this.#dataRoot, folder) ? folder : null;
  }

  async #read(folder: string, name: string): Promise<InboxMessage | null> {
    const read = await readSmallFile(path.join(folder, name), MAX_MESSAGE_BYTES);
    if (read.kind !== "ok") return null;
    try {
      const parsed = MessageSchema.safeParse(JSON.parse(utf8(read.bytes) ?? ""));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}

/** A message in the inbox as `dawg.runs` lists it, before it runs. */
export function queuedRun(dawgId: string, message: InboxMessage): DawgRunInfo {
  return {
    runId: message.id,
    dawgId,
    sessionId: null,
    run: message.run,
    asked: askedText(message.message),
    status: "queued",
    sentAt: message.sentAt,
    startedAt: null,
    endedAt: null,
    report: null,
  };
}
