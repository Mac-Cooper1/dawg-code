/**
 * Who watches the dawgs, and what they are told (Phase 6, milestone 1). One per engine.
 *
 * Records change on disk, and other processes change them: `dawg dawgs` in a terminal while the
 * app is open. So while somebody watches, the files' stamps (inode, size, time) are compared once
 * a second, as the durable scheduled tasks' file is (../schedule/durable.ts), and the records are
 * read only when one differs. A change made through this engine is looked for at once. While nobody
 * watches there is no timer and nothing is read.
 *
 * Stamps rather than the file watcher the FileChanged hooks use (../hooks/file-watch.ts): dawgs
 * come and go as folders, the `dawgs` folder itself may not be there yet, and a comparison of the
 * whole state cannot miss a change between two looks.
 *
 * Looks run one after another, and a new watcher joins in the same step that its list is taken,
 * so what changes after that list reaches it as an event, and nothing before it does.
 */
import type {
  Dawg,
  DawgGroupListResult,
  DawgListResult,
  EventPayload,
  MethodResult,
  RosterEvent,
  RosterEventName,
} from "@dawg/protocol";
import { type StoredDawg, toDawg } from "./record.ts";
import type { DawgListing, DawgStamp, DawgStore } from "./store.ts";
import type { Shown } from "./work.ts";

/** How often the files are looked at while somebody watches. */
export const ROSTER_LOOK_MS = 1000;

export interface DawgRosterOptions {
  store: DawgStore;
  now?: () => number;
  lookMs?: number;
}

/** What was last told about one dawg, and what its files looked like then. */
interface Seen {
  now: Omit<EventPayload<"dawg.updated">, "dawgId" | "seq" | "time">;
  instructions: string;
}

export type RosterListener = (event: RosterEvent) => void;

/** Milestone 2: what the dawgs' chats say they are doing (./work.ts). */
export interface RosterWork {
  shown(dawgId: string): Shown | null;
  look(dawgIds: readonly string[]): Promise<boolean>;
}

/**
 * Milestone 7: the group chats, told to the same watchers (./groups.ts). Looked at with the dawgs,
 * each time: what a group chat is doing changes with no file.
 */
export interface RosterGroups {
  list(): Promise<DawgGroupListResult>;
}

/**
 * Milestone 13: what a resting dawg shows while a report of its waits to be read (./reads.ts).
 * Looked at with the dawgs, each time; it reads again only what changed.
 */
export interface RosterReports {
  shown(dawgId: string): Shown | null;
  look(dawgIds: readonly string[]): Promise<boolean>;
}

/**
 * Milestone 15: the dawgs' jobs (./jobs.ts), looked at with the dawgs, each time: `look` gives the
 * dawgs whose jobs changed since it was last asked, whichever process changed them; `read` only
 * reads; `next` is when a dawg's next job is due, as last read.
 */
export interface RosterJobs {
  look(dawgIds: readonly string[]): Promise<string[]>;
  read(dawgId: string): Promise<unknown>;
  next(dawgId: string): number | undefined;
}

/** The list as the protocol gives it. */
export function listResult({ dawgs, unreadable }: DawgListing): DawgListResult {
  return { dawgs: dawgs.map(toDawg), unreadable };
}

function sameStamps(a: ReadonlyMap<string, DawgStamp>, b: ReadonlyMap<string, DawgStamp>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, stamp] of a) {
    const other = b.get(id);
    if (other?.record !== stamp.record || other.instructions !== stamp.instructions) return false;
    if (other.memory !== stamp.memory) return false;
  }
  return true;
}

export class DawgRoster {
  readonly store: DawgStore;
  readonly #now: () => number;
  readonly #lookMs: number;
  readonly #listeners = new Set<RosterListener>();
  /** The events of each dawg so far, kept for as long as the engine runs. */
  readonly #seqs = new Map<string, number>();
  /** The state the watchers know; null while nobody watches. */
  #known: {
    stamps: ReadonlyMap<string, DawgStamp>;
    list: DawgListResult;
    seen: Map<string, Seen>;
  } | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #work: RosterWork | null = null;
  /** A dawg's work changed since the last look, which no file shows. */
  #stale = false;
  /** Milestone 7: the group chats, and what the watchers were last told of each. */
  #groups: RosterGroups | null = null;
  #groupList: DawgGroupListResult | null = null;
  readonly #groupSeen = new Map<string, string>();
  /** Milestone 13: the reports waiting to be read. */
  #reports: RosterReports | null = null;
  /** Milestone 15: the dawgs' jobs. */
  #jobs: RosterJobs | null = null;

  constructor(options: DawgRosterOptions) {
    this.store = options.store;
    this.#now = options.now ?? Date.now;
    this.#lookMs = options.lookMs ?? ROSTER_LOOK_MS;
  }

  /** Milestone 7: from now on the group chats are told to the watchers too. */
  followGroups(groups: RosterGroups): void {
    this.#groups = groups;
  }

  /** Milestone 13: from now on a resting dawg says when a report of its waits to be read. */
  followReports(reports: RosterReports): void {
    this.#reports = reports;
  }

  /** Milestone 15: from now on a dawg says when its next job is due, and its jobs are told. */
  followJobs(jobs: RosterJobs): void {
    this.#jobs = jobs;
  }

  /** Milestone 2: from now on a dawg's state comes from its chats too. */
  follow(work: RosterWork): void {
    this.#work = work;
  }

  /** What a dawg does changed. Called at each step of its work, so one look serves many. */
  workChanged(): void {
    if (this.#stale) return;
    this.#stale = true;
    if (this.watching) void this.changed();
  }

  /** A dawg as the protocol gives it, with what it is doing now. */
  show(stored: StoredDawg): Dawg {
    const { id, paused } = stored.record;
    // Milestone 13: work, a wait or a pause says more than a report waiting to be read.
    const shown = this.#work?.shown(id) ?? (paused ? null : this.#reports?.shown(id));
    // Milestone 15: when its next job is due, while it has one that is not paused.
    const nextJobAt = this.#jobs?.next(id);
    return { ...toDawg(stored), ...shown, ...(nextJobAt === undefined ? {} : { nextJobAt }) };
  }

  /** Every dawg, as `dawg.list` answers. */
  async list(): Promise<DawgListResult> {
    const { dawgs, unreadable } = await this.store.list();
    await this.#work?.look(dawgs.map(({ record }) => record.id));
    await this.#reports?.look(dawgs.map(({ record }) => record.id));
    for (const { record } of dawgs) await this.#jobs?.read(record.id).catch(() => {});
    return { dawgs: dawgs.map((dawg) => this.show(dawg)), unreadable };
  }

  /** Whether anybody watches, and so whether anything is being looked at. */
  get watching(): boolean {
    return this.#listeners.size > 0;
  }

  /**
   * The list, and every change to it from then on. `joined` is called in the step the list is
   * taken in: no event comes between the two. Calling again with the same listener gives a fresh
   * list and no second subscription.
   */
  watch(
    listener: RosterListener,
    joined: () => void = () => {},
  ): Promise<{ answer: MethodResult<"dawg.watch">; stop: () => void }> {
    return this.#inTurn(async () => {
      const { list } = await this.#look();
      const listed = [...list.dawgs, ...list.unreadable].map(({ id }) => id);
      const lastSeqs = Object.fromEntries(
        listed.flatMap((id) => {
          const seq = this.#seqs.get(id);
          return seq === undefined ? [] : [[id, seq]];
        }),
      );
      // Milestone 7: the group chats, and the last event of each the list holds.
      const groups = this.#groupList;
      const groupLastSeqs = Object.fromEntries(
        [...(groups?.groups ?? []), ...(groups?.unreadable ?? [])].flatMap(({ id }) => {
          const seq = this.#seqs.get(id);
          return seq === undefined ? [] : [[id, seq]];
        }),
      );
      this.#listeners.add(listener);
      joined();
      this.#lookAgain();
      const stop = () => {
        this.#listeners.delete(listener);
        if (this.watching) return;
        if (this.#timer !== null) clearTimeout(this.#timer);
        this.#timer = null;
        this.#known = null;
        this.#groupList = null;
        this.#groupSeen.clear();
      };
      const answer = {
        ...list,
        lastSeqs,
        ...(groups === null ? {} : { groups, groupLastSeqs }),
      };
      return { answer, stop };
    });
  }

  /**
   * Milestone 5: after a change to a dawg's memory made here, whoever watches hears
   * `dawg.memoryChanged` before this resolves, once. Never throws.
   */
  memoryChanged(): Promise<void> {
    return this.changed();
  }

  /** Milestone 12: a run of a dawg's was sent, started, waits, went on or ended. */
  runUpdated(dawgId: string, run: EventPayload<"dawg.run.updated">["run"]): void {
    if (this.watching) this.#tell("dawg.run.updated", dawgId, { run });
  }

  /** After a change made here: whoever watches is told before this resolves. Never throws. */
  async changed(): Promise<void> {
    if (!this.watching) return;
    await this.#inTurn(() => this.#look()).catch(() => {});
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#queue.then(work);
    this.#queue = done.catch(() => {});
    return done;
  }

  #lookAgain(): void {
    if (this.#timer !== null || !this.watching) return;
    const timer = setTimeout(() => {
      // A look that fails (a folder that cannot be read just now) leaves what is known as it is.
      void this.changed().finally(() => {
        // Everybody left meanwhile, and somebody else may have come: not this timer's to go on.
        if (this.#timer !== timer) return;
        this.#timer = null;
        this.#lookAgain();
      });
    }, this.#lookMs);
    timer.unref?.();
    this.#timer = timer;
  }

  /** Compares the files with what is known, and tells the watchers what differs. */
  async #look() {
    // Taken first: what changes while the records are read differs again at the next look.
    const stamps = await this.store.stamps();
    const known = this.#known;
    // Milestone 7: the group chats, told on their own; the first look tells nothing.
    await this.#lookAtGroups(known === null);
    const worked = this.#stale;
    this.#stale = false;
    const found = (await this.#work?.look([...stamps.keys()])) === true;
    const reported = (await this.#reports?.look([...stamps.keys()])) === true;
    // Milestone 15: whose jobs changed, here or in another process.
    const jobbed = (await this.#jobs?.look([...stamps.keys()]).catch(() => [])) ?? [];
    if (
      known !== null &&
      !worked &&
      !found &&
      !reported &&
      jobbed.length === 0 &&
      sameStamps(known.stamps, stamps)
    ) {
      return known;
    }
    const list = await this.list().catch((error: unknown) => {
      this.#stale = worked;
      throw error;
    });
    const seen = new Map<string, Seen>();
    const see = (id: string, now: Seen["now"]) =>
      seen.set(id, { now, instructions: stamps.get(id)?.instructions ?? "" });
    for (const dawg of list.dawgs) see(dawg.id, { dawg, unreadable: null });
    for (const dawg of list.unreadable) see(dawg.id, { dawg: null, unreadable: dawg });

    const next = { stamps, list, seen };
    // The first look, or everybody left while the records were read: nobody to tell.
    this.#known = next;
    if (known === null || !this.watching) return next;
    for (const id of known.seen.keys()) if (!seen.has(id)) this.#tell("dawg.removed", id, {});
    for (const [id, { now, instructions }] of seen) {
      const before = known.seen.get(id);
      const same =
        before !== undefined &&
        before.instructions === instructions &&
        JSON.stringify(before.now) === JSON.stringify(now);
      if (!same) this.#tell("dawg.updated", id, now);
      // Milestone 5: its notes or its changes, whoever changed them.
      const memory = stamps.get(id)?.memory;
      if (before !== undefined && memory !== known.stamps.get(id)?.memory) {
        this.#tell("dawg.memoryChanged", id, {});
      }
      // Milestone 15: its jobs, whoever changed them.
      if (before !== undefined && jobbed.includes(id)) this.#tell("dawg.jobsChanged", id, {});
    }
    return next;
  }

  async #lookAtGroups(first: boolean): Promise<void> {
    if (this.#groups === null) return;
    const list = await this.#groups.list().catch(() => null);
    if (list === null) return;
    this.#groupList = list;
    const now = new Map<string, string>();
    for (const group of list.groups) now.set(group.id, JSON.stringify({ group, unreadable: null }));
    for (const group of list.unreadable) {
      now.set(group.id, JSON.stringify({ group: null, unreadable: group }));
    }
    const tell = !first && this.watching;
    for (const id of [...this.#groupSeen.keys()]) {
      if (now.has(id)) continue;
      this.#groupSeen.delete(id);
      if (tell) this.#tellGroup("dawg.group.removed", id, {});
    }
    for (const [id, json] of now) {
      if (this.#groupSeen.get(id) === json) continue;
      this.#groupSeen.set(id, json);
      if (tell) this.#tellGroup("dawg.group.updated", id, JSON.parse(json));
    }
  }

  #tellGroup<E extends "dawg.group.updated" | "dawg.group.removed">(
    event: E,
    groupId: string,
    fields: Omit<EventPayload<E>, "groupId" | "seq" | "time">,
  ): void {
    const seq = (this.#seqs.get(groupId) ?? 0) + 1;
    this.#seqs.set(groupId, seq);
    const payload = { groupId, seq, time: this.#now(), ...fields };
    for (const listener of [...this.#listeners]) {
      try {
        listener({ event, payload } as unknown as RosterEvent);
      } catch {
        // One failing listener must not affect the others.
      }
    }
  }

  #tell<E extends RosterEventName>(
    event: E,
    dawgId: string,
    fields: Omit<Extract<EventPayload<E>, { dawgId: string }>, "dawgId" | "seq" | "time">,
  ): void {
    const seq = (this.#seqs.get(dawgId) ?? 0) + 1;
    this.#seqs.set(dawgId, seq);
    const payload = { dawgId, seq, time: this.#now(), ...fields };
    for (const listener of [...this.#listeners]) {
      try {
        listener({ event, payload } as unknown as RosterEvent);
      } catch {
        // One failing listener must not affect the others.
      }
    }
  }
}
