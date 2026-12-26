/**
 * Early reads (docs/specs/phase-2-engine-core.md, "Prompt assembly and cache stability"): a new
 * session's start is put on a slot as soon as the session is open, while the person still types.
 * What is done with it is the server's store's rule, as before any request (./starts.ts):
 * restored, or read alone and saved. The first turn then finds it ready, or waits only for what
 * is left. On a slot that has carried a request since the model was loaded the store does nothing:
 * the person may never use the new session, and the slot's conversation would be lost for it.
 *
 * - It holds a slot from the scheduler as one of its session's requests would, and the gate knows
 *   of it as foreground work. It sends no conversation request.
 * - Nobody waits for it yet, so it gives way: when another session's request has to wait for a
 *   slot, the read is stopped, nothing is saved, and it is not tried again.
 * - Once its session has a turn it gives way no more (`turnStarted`). The turn's first request
 *   waits for the read and goes on with its slot (`join`), so nobody comes between them. A
 *   request with another start (the effort was changed, a server's tools came) ends it instead.
 * - It fails quietly. The store logs its own problems, and the first turn does what it does
 *   without an early read.
 */
import {
  type ModelClient,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
} from "../contracts/model.ts";
import type { BackgroundGate } from "./gate.ts";
import type { SlotLease, SlotScheduler } from "./slots.ts";
import { prepareStart, type SavedStarts, startReader } from "./starts.ts";

/** `0` turns early reads off, for diagnosis. In the environment or the settings' `env`. */
export const EARLY_START_VARIABLE = "DAWG_EARLY_START";

/** The first environment that sets `DAWG_EARLY_START` decides; without one, early reads are on. */
export function earlyStartEnabled(
  environments: readonly Readonly<Record<string, string | undefined>>[],
): boolean {
  for (const environment of environments) {
    const given = environment[EARLY_START_VARIABLE]?.trim() ?? "";
    if (given !== "") return given !== "0";
  }
  return true;
}

export interface EarlyReadOptions {
  /** Sends the read: the client under the scheduler, where a request's time is counted. */
  client: ModelClient;
  starts: SavedStarts;
  scheduler: SlotScheduler;
  gate: BackgroundGate;
  /** The session, as its requests name it to the scheduler. */
  owner: string;
  /** The session's first request, as far as it is known: its settings, system message and tools. */
  request(): Promise<ModelRequest>;
  /** Told while the start is read for the first time, which can take minutes. */
  onReading(reading: boolean): void;
}

export class EarlyRead {
  /** Resolves when it is over, however it ended. Its slot is free then, or a turn's request has it. */
  readonly ended: Promise<void>;
  readonly #options: EarlyReadOptions;
  readonly #startOf: ReturnType<typeof startReader>;
  readonly #controller = new AbortController();
  /** The start it reads, once that is known. */
  #start: string | null = null;
  #lease: SlotLease | null = null;
  /** How far the read is, as last told. */
  #progress: ModelStreamEvent | null = null;
  #over = false;
  /** Its session has a turn, which needs it. */
  #needed = false;
  /** What wakes the session's requests that wait for it. */
  readonly #joined = new Set<() => void>();

  constructor(options: EarlyReadOptions) {
    this.#options = options;
    this.#startOf = startReader(options.client);
    this.ended = this.#run();
  }

  /** Stops it at once. Resolves when its slot is free; safe to call at any time. */
  stop(): Promise<void> {
    this.#controller.abort();
    return this.ended;
  }

  /** Its session has a turn: stopped now, the read would only start over in that turn. */
  turnStarted(): void {
    this.#needed = true;
  }

  /** The turn is over, perhaps stopped by the person before the read was done. */
  turnEnded(): void {
    this.#needed = false;
    this.#giveWay();
  }

  /**
   * For a request of its session, before that takes a slot. When it begins with the start being
   * read, waits for the read, tells how far it is, and hands over its slot. Otherwise ends the
   * read, and the request takes a slot as usual (null).
   */
  async *join(request: ModelRequest): AsyncGenerator<ModelStreamEvent, SlotLease | null> {
    if (this.#lease === null || this.#startOf(request, 0).start !== this.#start) {
      await this.stop();
      return null;
    }
    const { signal } = request;
    let wake = () => {};
    const look = () => wake();
    this.#joined.add(look);
    signal?.addEventListener("abort", look, { once: true });
    let told: ModelStreamEvent | null = null;
    try {
      while (!this.#over && signal?.aborted !== true) {
        if (this.#progress !== null && this.#progress !== told) {
          told = this.#progress;
          yield told;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      if (signal?.aborted === true) throw new ModelError("aborted", "The request was stopped.");
      const lease = this.#lease;
      this.#lease = null;
      return lease;
    } finally {
      signal?.removeEventListener("abort", look);
      this.#joined.delete(look);
      if (this.#over) this.#giveBack();
      else this.#giveWay();
    }
  }

  async #run(): Promise<void> {
    const { client, starts, scheduler, gate, owner } = this.#options;
    const { signal } = this.#controller;
    try {
      const stopped = new Promise<null>((resolve) => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      });
      const request = await Promise.race([this.#options.request(), stopped]);
      if (request === null) return;
      const { start } = this.#startOf(request, 0);
      // Too short to be worth a file, so it is not worth a slot either.
      if (start === null) return;
      this.#start = start;
      this.#lease = await scheduler.acquire({ owner, signal, gate, giveWay: this.#giveWay });
      // Requests that came while this one waited in line go first too.
      this.#giveWay();
      if (signal.aborted) return;
      await prepareStart(client, starts, request, {
        slot: this.#lease.slot,
        start,
        early: true,
        signal,
        onReading: (reading) => this.#options.onReading(reading),
        onProgress: (event) => {
          this.#progress = event;
          this.#wake();
        },
      });
    } catch {
      // Stopped, or no model to be had: the first turn does without, and says what is wrong.
    } finally {
      this.#over = true;
      if (this.#joined.size === 0) this.#giveBack();
      this.#wake();
    }
  }

  /** Stops the read when a request of another session waits for its slot and no turn needs it. */
  readonly #giveWay = (): void => {
    if (this.#lease === null || this.#needed || this.#joined.size > 0) return;
    if (this.#options.scheduler.wanted) this.#controller.abort();
  };

  #giveBack(): void {
    this.#lease?.release();
    this.#lease = null;
  }

  #wake(): void {
    for (const look of this.#joined) look();
  }
}
