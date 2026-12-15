/**
 * Scheduling agents on one model (Phase 4 spec, "Scheduling on one model"; PLAN.md section 7,
 * "Many subagents, one GPU").
 *
 * Each running agent needs a cache slot of its own, or agents evict each other's prompt caches
 * request by request. So a subagent starts only when a seat is free, and a model has as many
 * seats as its pool has conversation slots (whatever the grant offers: one, two, or more).
 *
 * - A main conversation holds a seat while its turn runs. It is never refused one: sessions
 *   already share slots request by request (../model/slots.ts), and a person's own turn does not
 *   wait for agents.
 * - While a main conversation waits on its foreground agents, it lends its seat: it makes no
 *   requests meanwhile, so one of its agents runs on that slot (a fork there reuses its cache).
 * - A subagent waits for a free seat, first come first served, and is told its place in line;
 *   it holds the seat until its task ends.
 *
 * With one slot: an idle session's background agent runs at once; while its turn runs, the agent
 * queues; a foreground agent runs in the parent's place. With two: the main conversation and one
 * agent run side by side, or two agents while the parent waits. With three: two agents beside it.
 *
 * A server whose slots are not ours (no pool) has no seats to count: every agent starts at once
 * and the server queues requests itself.
 *
 * Phase 6, milestone 10: a background conversation and its agents never keep a foreground agent
 * from its seat: their requests give way to it (../model/gate.ts), so it is admitted as if they
 * were not there, ahead of background agents in line. A background agent waits for a seat nobody
 * holds.
 */
import type { RequestPriority } from "../contracts/model.ts";
import type { SlotScheduler } from "../model/slots.ts";

export interface SeatRequest {
  /** Who waits: the agent's session id. */
  owner: string;
  /** Aborting stops the wait at once; `admit` then rejects. */
  signal?: AbortSignal;
  /** Told the place in line (1 = next) when it starts to wait and each time it moves. */
  onQueue?: (position: number) => void;
  /** Phase 6, milestone 10: the priority of the session it works for. Default "foreground". */
  priority?: RequestPriority;
}

export interface Seat {
  /** Gives the seat back. Safe to call more than once. */
  release(): void;
}

interface Waiter {
  request: SeatRequest;
  position: number;
  grant(): void;
}

interface Main {
  /** A turn runs. */
  active: boolean;
  /** Foreground agents it waits on: while above 0 its seat is lent. */
  lent: number;
  priority: RequestPriority;
}

export class AgentSeats {
  readonly capacity: number;
  /** Seats held by agents. */
  readonly #agents: Record<RequestPriority, number> = { foreground: 0, background: 0 };
  readonly #mains = new Map<string, Main>();
  /** Foreground agents, then background ones, each in order of arrival. */
  readonly #queue: Waiter[] = [];

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  /** Seats in use: running agents, and main conversations that run and lend nothing. */
  get taken(): number {
    return this.#held("foreground") + this.#held("background");
  }

  #held(priority: RequestPriority): number {
    let mains = 0;
    for (const main of this.#mains.values()) {
      if (main.priority === priority && main.active && main.lent === 0) mains += 1;
    }
    return this.#agents[priority] + mains;
  }

  /** Whether an agent may have a seat: a foreground one does not see what background work holds. */
  #seatFor(priority: RequestPriority): boolean {
    const taken = priority === "foreground" ? this.#held("foreground") : this.taken;
    return taken < this.capacity;
  }

  /** Agents waiting for a seat. */
  get waiting(): number {
    return this.#queue.length;
  }

  /** A main conversation's turn started or ended. */
  setActive(owner: string, active: boolean, priority: RequestPriority = "foreground"): void {
    const main = this.#main(owner);
    main.active = active;
    main.priority = priority;
    if (!active && main.lent === 0) this.#mains.delete(owner);
    this.#dispatch();
  }

  /**
   * A main conversation waits on a foreground agent: its seat is lent until the returned function
   * is called. Nested calls count.
   */
  lend(owner: string): () => void {
    const main = this.#main(owner);
    main.lent += 1;
    this.#dispatch();
    let returned = false;
    return () => {
      if (returned) return;
      returned = true;
      main.lent = Math.max(0, main.lent - 1);
      if (!main.active && main.lent === 0) this.#mains.delete(owner);
    };
  }

  /** Resolves with a seat once one is free and every agent that asked earlier has one. */
  admit(request: SeatRequest): Promise<Seat> {
    if (request.signal?.aborted) return Promise.reject(stoppedWhileQueued());
    const priority = request.priority ?? "foreground";
    const behind = this.#behind(priority);
    if (behind === 0 && this.#seatFor(priority)) return Promise.resolve(this.#seat(priority));
    return new Promise<Seat>((resolve, reject) => {
      const onAbort = () => {
        const index = this.#queue.indexOf(waiter);
        if (index < 0) return;
        this.#queue.splice(index, 1);
        reject(stoppedWhileQueued());
        this.#announce();
      };
      const waiter: Waiter = {
        request,
        position: 0,
        grant: () => {
          request.signal?.removeEventListener("abort", onAbort);
          resolve(this.#seat(priority));
        },
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      this.#queue.splice(behind, 0, waiter);
      this.#announce();
    });
  }

  /** How many in line an agent of this priority goes behind: its own place, less one. */
  #behind(priority: RequestPriority): number {
    if (priority === "background") return this.#queue.length;
    const first = this.#queue.findIndex((w) => w.request.priority === "background");
    return first < 0 ? this.#queue.length : first;
  }

  #main(owner: string): Main {
    let main = this.#mains.get(owner);
    if (main === undefined) {
      main = { active: false, lent: 0, priority: "foreground" };
      this.#mains.set(owner, main);
    }
    return main;
  }

  #seat(priority: RequestPriority): Seat {
    this.#agents[priority] += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.#agents[priority] -= 1;
        this.#dispatch();
      },
    };
  }

  #dispatch(): void {
    let granted = false;
    while (true) {
      const next = this.#queue[0];
      if (next === undefined || !this.#seatFor(next.request.priority ?? "foreground")) break;
      this.#queue.shift();
      next.grant();
      granted = true;
    }
    if (granted) this.#announce();
  }

  #announce(): void {
    for (const waiter of [...this.#queue]) {
      const position = this.#queue.indexOf(waiter) + 1;
      if (position === 0 || waiter.position === position) continue;
      waiter.position = position;
      try {
        waiter.request.onQueue?.(position);
      } catch {
        // One listener's failure must not stop the others.
      }
    }
  }
}

export class StoppedWhileQueuedError extends Error {
  constructor() {
    super("The agent was stopped while it waited for the model.");
    this.name = "AbortError";
  }
}

function stoppedWhileQueued(): Error {
  return new StoppedWhileQueuedError();
}

/** One set of seats per slot scheduler: every session on one server shares them. */
const SEATS = new WeakMap<SlotScheduler, AgentSeats>();

/** The seats of a server's slots, or null for a server whose slots are not ours. */
export function seatsFor(scheduler: SlotScheduler | null): AgentSeats | null {
  if (scheduler === null) return null;
  let seats = SEATS.get(scheduler);
  if (seats === undefined) {
    seats = new AgentSeats(scheduler.slots.length);
    SEATS.set(scheduler, seats);
  }
  return seats;
}
