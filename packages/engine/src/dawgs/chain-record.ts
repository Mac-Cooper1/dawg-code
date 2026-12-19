/**
 * A chain's record on disk (Phase 6, milestone 14, second look): `<data root>/dawgs/chains/`, one
 * small file for each chain that has work in an inbox, with the chain's dawgs and its count of
 * handoffs.
 *
 *   dawgs/chains/
 *     <chain id>.json   { v, id, hops, most, handoffs, dawgs, runs, updatedAt }
 *     <chain id>.lock   held while one process changes it
 *
 * A chain lives in the turn that began it, and in each run that shares it. Once work of it waits
 * in an inbox, its run may be run by another process, or after a restart, where the chain itself
 * is not: a copy taken when the message was left would miss what the chain did after. So from
 * the first handoff of a chain that does not wait, the chain has an id, carried by every message
 * and wake of it, and this record, which every handoff in it reads and changes under its lock:
 * no dawg is handed work twice in one chain, and its handoffs count once, wherever they are made.
 *
 * - `runs`: the runs of its messages that have not ended, each by its dawg and the session it was
 *   given. When its last one ends, the record goes: what is left of the chain is in the turn that a
 *   report woke, which makes it again with its next handoff that does not wait.
 * - Bounded: as many dawgs and handoffs as a chain may have. Third look: a record goes before a
 *   new one is made only when no run it lists still waits in an inbox or works (its message is
 *   gone), then past `KEPT_DAYS`, or the oldest past `MAX_RECORDS`; and only under its own lock,
 *   unchanged since it was looked at. A chain with a run still to come is never dropped.
 * - Read as the records are (./files.ts): bounded, no link followed, checked against a schema.
 *   Written whole and renamed into place, private to the person. The folder is a protected path
 *   (../permissions/dawgs.ts), closed to sandboxed commands (../sandbox/dawgs.ts).
 */
import { randomBytes } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { DAWG_CHAIN_LIMITS, DAWG_ID_PATTERN } from "@dawg/protocol";
import { z } from "zod";
import { SessionStoreError } from "../session/errors.ts";
import { acquireLock, type LockHandle } from "../session/lock.ts";
import { readSmallFile, replaceFile, utf8 } from "./files.ts";
import { madeFolder } from "./folders.ts";

export const CHAINS_DIR = "chains";
export const CHAIN_ID_PATTERN = /^c-[0-9a-f]{24}$/;
const VERSION = 1;
const RECORD_FILE = /^(c-[0-9a-f]{24})\.json$/;
/** Far more than a record holds: every dawg, and a session id for each handoff. */
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_RECORDS = 500;
const KEPT_DAYS = 30;
/** A record changed this lately is never dropped: its newest run's message may not be left yet. */
const SETTLING_MS = 60_000;
const LOCK_WAIT_MS = 10_000;

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const RunSchema = z
  .object({ dawg: z.string().regex(DAWG_ID_PATTERN), session: z.string().regex(SESSION_ID) })
  .strict();
/** One run of a chain's: the dawg whose inbox holds its message, and the session it was given. */
export type ChainRun = z.infer<typeof RunSchema>;

const ChainRecordSchema = z
  .object({
    v: z.literal(VERSION),
    id: z.string().regex(CHAIN_ID_PATTERN),
    hops: z.number().int().min(1).max(DAWG_CHAIN_LIMITS.maxHops),
    most: z.number().int().nonnegative().max(DAWG_CHAIN_LIMITS.maxHandoffs),
    handoffs: z.number().int().nonnegative().max(DAWG_CHAIN_LIMITS.maxHandoffs),
    dawgs: z.array(z.string().regex(DAWG_ID_PATTERN)).max(DAWG_CHAIN_LIMITS.maxHandoffs + 1),
    runs: z.array(RunSchema).max(DAWG_CHAIN_LIMITS.maxHandoffs),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type ChainRecord = z.infer<typeof ChainRecordSchema>;

/** What a chain holds, kept or carried. */
export interface ChainState {
  readonly hops: number;
  readonly most: number;
  readonly handoffs: number;
  readonly dawgs: readonly string[];
}

/** A new chain's id. */
export function newChainId(): string {
  return `c-${randomBytes(12).toString("hex")}`;
}

/** Two states of one chain as one: every dawg either has, and the larger count. */
export function merged<T extends ChainState>(state: T, other: ChainState | null): T {
  if (other === null) return state;
  return {
    ...state,
    handoffs: Math.max(state.handoffs, other.handoffs),
    dawgs: [...new Set([...state.dawgs, ...other.dawgs])],
  };
}

export interface ChainRecordsOptions {
  dataRoot: string;
  /** `<data root>/dawgs`. */
  dawgsDir: string;
  now(): number;
  /**
   * Third look: the sessions of the messages in a dawg's inbox, waiting or at work; null when it
   * cannot be read just now (its chains are kept then).
   */
  waiting(dawgId: string): Promise<ReadonlySet<string> | null>;
  lockWaitMs?: number;
}

/** What a change leaves: a record, none (null), or the one there as it is. */
export type ChainNext = (ChainState & { runs: readonly ChainRun[] }) | null | "unchanged";

export class DawgChainRecords {
  readonly dir: string;
  readonly #dataRoot: string;
  readonly #now: () => number;
  readonly #waiting: (dawgId: string) => Promise<ReadonlySet<string> | null>;
  readonly #lockWaitMs: number;
  /** One change of a chain at a time in this process; the lock keeps other processes out. */
  readonly #changing = new Map<string, Promise<unknown>>();

  constructor(options: ChainRecordsOptions) {
    this.dir = path.join(options.dawgsDir, CHAINS_DIR);
    this.#dataRoot = options.dataRoot;
    this.#now = options.now;
    this.#waiting = options.waiting;
    this.#lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  }

  /** The chain's record, or null where there is none to read. Never throws. */
  async read(id: string): Promise<ChainRecord | null> {
    if (!CHAIN_ID_PATTERN.test(id)) return null;
    const read = await readSmallFile(this.#file(id), MAX_RECORD_BYTES);
    if (read.kind !== "ok") return null;
    try {
      const parsed = ChainRecordSchema.safeParse(JSON.parse(utf8(read.bytes) ?? ""));
      return parsed.success && parsed.data.id === id ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /**
   * Changes a chain's record under its lock: `change` is given the record kept (null: none) and
   * returns the next (null: none is kept) and what this resolves with.
   */
  change<T>(
    id: string,
    change: (kept: ChainRecord | null) => { next: ChainNext; result: T },
  ): Promise<T> {
    const before = this.#changing.get(id) ?? Promise.resolve();
    const now = before.catch(() => {}).then(() => this.#locked(id, change));
    this.#changing.set(id, now);
    void now
      .catch(() => {})
      .finally(() => {
        if (this.#changing.get(id) === now) this.#changing.delete(id);
      });
    return now;
  }

  async #locked<T>(
    id: string,
    change: (kept: ChainRecord | null) => { next: ChainNext; result: T },
  ): Promise<T> {
    if (!CHAIN_ID_PATTERN.test(id)) throw new Error("That is not a chain's id.");
    if (!(await madeFolder(this.#dataRoot, this.dir))) {
      throw new Error(
        "The dawgs' chains cannot be kept: something else is in their folder's place.",
      );
    }
    let made = false;
    const lock = await this.#lock(id);
    try {
      const kept = await this.read(id);
      const { next, result } = change(kept);
      if (next === "unchanged") return result;
      if (next === null) {
        await rm(this.#file(id), { force: true });
      } else {
        const written: ChainRecord = ChainRecordSchema.parse({
          v: VERSION,
          id,
          hops: next.hops,
          most: next.most,
          handoffs: Math.min(next.handoffs, DAWG_CHAIN_LIMITS.maxHandoffs),
          dawgs: [...new Set(next.dawgs)].slice(0, DAWG_CHAIN_LIMITS.maxHandoffs + 1),
          runs: uniqueRuns(next.runs).slice(-DAWG_CHAIN_LIMITS.maxHandoffs),
          updatedAt: this.#now(),
        });
        await replaceFile(this.#file(id), `${JSON.stringify(written)}\n`);
        made = kept === null;
      }
      return result;
    } finally {
      await lock.release();
      // Third look: with its lock given back, so no two records' locks are ever held at once.
      if (made) await this.#prune(id).catch(() => {});
    }
  }

  #file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  async #lock(id: string): Promise<LockHandle> {
    const deadline = Date.now() + this.#lockWaitMs;
    for (;;) {
      try {
        return await acquireLock(path.join(this.dir, `${id}.lock`), "A chain of handoffs");
      } catch (error) {
        if (!(error instanceof SessionStoreError) || error.code !== "locked") throw error;
        if (Date.now() > deadline)
          throw new Error("A chain of handoffs is busy in another process.");
        await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 30));
      }
    }
  }

  /**
   * After a new record (`made`): one whose runs are all gone goes, past `KEPT_DAYS`, or the oldest
   * past `MAX_RECORDS`. Third look: never one with a run still to come, and only under its lock.
   */
  async #prune(made: string): Promise<void> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const records: { id: string; kept: ChainRecord | null; time: number }[] = [];
    for (const name of names.slice(0, MAX_RECORDS * 4)) {
      const id = RECORD_FILE.exec(name)?.[1];
      if (id === undefined || id === made) continue;
      const info = await lstat(path.join(this.dir, name)).catch(() => null);
      if (info === null) continue;
      const kept = await this.read(id);
      records.push({ id, kept, time: kept?.updatedAt ?? info.mtimeMs });
    }
    const now = this.#now();
    const oldest = now - KEPT_DAYS * 24 * 60 * 60_000;
    records.sort((a, b) => a.time - b.time);
    const over = records.length - (MAX_RECORDS - 1);
    const inboxes = new Map<string, Promise<ReadonlySet<string> | null>>();
    const waiting = (dawgId: string) => {
      let read = inboxes.get(dawgId);
      if (read === undefined) {
        read = this.#waiting(dawgId).catch(() => null);
        inboxes.set(dawgId, read);
      }
      return read;
    };
    for (const [index, { id, kept, time }] of records.entries()) {
      if (index >= over && time >= oldest) continue;
      if (now - time < SETTLING_MS) continue;
      if (kept !== null && (await this.#toCome(kept, waiting))) continue;
      await this.#drop(id, kept);
    }
  }

  /** Whether a run a record lists still waits in its dawg's inbox, or works. */
  async #toCome(
    kept: ChainRecord,
    waiting: (dawgId: string) => Promise<ReadonlySet<string> | null>,
  ): Promise<boolean> {
    for (const run of kept.runs) {
      const sessions = await waiting(run.dawg);
      if (sessions === null || sessions.has(run.session)) return true;
    }
    return false;
  }

  /**
   * A record goes, under its lock, when it is as it was looked at. Never waits for the lock: one
   * that is busy is at work, and stays.
   */
  async #drop(id: string, seen: ChainRecord | null): Promise<void> {
    let lock: LockHandle;
    try {
      lock = await acquireLock(path.join(this.dir, `${id}.lock`), "A chain of handoffs");
    } catch {
      return;
    }
    try {
      const now = await this.read(id);
      const same = seen === null ? now === null : now !== null && now.updatedAt === seen.updatedAt;
      if (same) await rm(this.#file(id), { force: true });
    } finally {
      await lock.release();
    }
  }
}

function uniqueRuns(runs: readonly ChainRun[]): ChainRun[] {
  const seen = new Set<string>();
  return runs.filter((run) => {
    const key = `${run.dawg}/${run.session}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
