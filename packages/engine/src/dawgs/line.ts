/**
 * The line of handoffs to one teammate (Phase 6, milestone 6): they run one at a time, in the order
 * they came, in this engine. One still waiting at its limit leaves the line, and so does one that
 * is stopped; whoever is behind it waits only for those ahead of it.
 *
 * Review: chains that cross would wait for each other until the limit. A run at work for one
 * teammate holds that teammate's line; when it waits in another's, that is kept, and one that
 * would wait for a line whose holder waits, at any remove, for the line it holds itself is told so
 * at once instead.
 */

export type Place =
  /** Its turn: `leave` gives the teammate to the next in line, and is safe to call twice. */
  | { kind: "turn"; leave(): void }
  | { kind: "late" }
  | { kind: "stopped" }
  /** Waiting would close a circle of lines each waiting for the next. */
  | { kind: "crossing" };

export class TeammateLines {
  /** By teammate: what the next to come waits for. */
  readonly #tails = new Map<string, Promise<void>>();
  /** By teammate: how many are in line or at work. */
  readonly #counts = new Map<string, number>();
  /**
   * By teammate whose line is held: the teammates whose lines its holder waits in, each with how
   * many of its waits are there. Second look: a run may wait in several lines at once (two
   * handoffs of one reply), and each is an edge of the graph the circle is looked for in.
   */
  readonly #waits = new Map<string, Map<string, number>>();

  /** Whether anyone is at work for this teammate, or waits to be. */
  busy(teammateId: string): boolean {
    return (this.#counts.get(teammateId) ?? 0) > 0;
  }

  /** Whether the holder of `teammateId`'s line waits, at any remove, for the line `held`. */
  #circles(teammateId: string, held: string): boolean {
    const seen = new Set<string>();
    const next = [teammateId];
    for (let line = next.pop(); line !== undefined; line = next.pop()) {
      if (line === held) return true;
      if (seen.has(line)) continue;
      seen.add(line);
      next.push(...(this.#waits.get(line)?.keys() ?? []));
    }
    return false;
  }

  #wait(held: string, line: string, by: 1 | -1): void {
    const waits = this.#waits.get(held) ?? new Map<string, number>();
    const count = (waits.get(line) ?? 0) + by;
    if (count > 0) waits.set(line, count);
    else waits.delete(line);
    if (waits.size > 0) this.#waits.set(held, waits);
    else this.#waits.delete(held);
  }

  /**
   * Waits for this teammate's turn: resolves with it once everyone ahead has left, or says it was
   * late (`waitMs` passed first) or stopped (`signal` aborted first). `holding`: the teammate whose
   * line the caller holds itself (a run at work for it), or null.
   */
  enter(
    teammateId: string,
    signal: AbortSignal,
    waitMs: number,
    holding: string | null = null,
  ): Promise<Place> {
    const waiting = this.busy(teammateId) && holding !== null && holding !== teammateId;
    if (waiting && this.#circles(teammateId, holding)) {
      return Promise.resolve({ kind: "crossing" });
    }
    if (waiting) this.#wait(holding, teammateId, 1);
    let waited = waiting;
    const unwait = () => {
      if (!waited || holding === null) return;
      waited = false;
      this.#wait(holding, teammateId, -1);
    };
    const ahead = this.#tails.get(teammateId) ?? Promise.resolve();
    let release = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = ahead.then(() => mine);
    this.#tails.set(teammateId, tail);
    this.#counts.set(teammateId, (this.#counts.get(teammateId) ?? 0) + 1);
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      release();
      const count = (this.#counts.get(teammateId) ?? 1) - 1;
      if (count <= 0) this.#counts.delete(teammateId);
      else this.#counts.set(teammateId, count);
      void tail.then(() => {
        if (this.#tails.get(teammateId) === tail) this.#tails.delete(teammateId);
      });
    };
    return new Promise<Place>((resolve) => {
      let settled = false;
      const settle = (place: Place) => {
        if (settled) return;
        settled = true;
        unwait();
        clearTimeout(timer);
        signal.removeEventListener("abort", stopped);
        // Out of the line before its turn: those behind wait only for those ahead of it.
        if (place.kind !== "turn") leave();
        resolve(place);
      };
      const stopped = () => settle({ kind: "stopped" });
      const timer = setTimeout(() => settle({ kind: "late" }), waitMs);
      timer.unref?.();
      if (signal.aborted) {
        stopped();
        return;
      }
      signal.addEventListener("abort", stopped, { once: true });
      void ahead.then(() => settle({ kind: "turn", leave }));
    });
  }
}
