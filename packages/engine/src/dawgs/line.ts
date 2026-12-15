/**
 * The line of handoffs to one teammate (Phase 6, milestone 6): they run one at a time, in the order
 * they came, in this engine. One still waiting at its limit leaves the line, and so does one that
 * is stopped; whoever is behind it waits only for those ahead of it.
 */

export type Place =
  /** Its turn: `leave` gives the teammate to the next in line, and is safe to call twice. */
  { kind: "turn"; leave(): void } | { kind: "late" } | { kind: "stopped" };

export class TeammateLines {
  /** By teammate: what the next to come waits for. */
  readonly #tails = new Map<string, Promise<void>>();
  /** By teammate: how many are in line or at work. */
  readonly #counts = new Map<string, number>();

  /** Whether anyone is at work for this teammate, or waits to be. */
  busy(teammateId: string): boolean {
    return (this.#counts.get(teammateId) ?? 0) > 0;
  }

  /**
   * Waits for this teammate's turn: resolves with it once everyone ahead has left, or says it was
   * late (`waitMs` passed first) or stopped (`signal` aborted first).
   */
  enter(teammateId: string, signal: AbortSignal, waitMs: number): Promise<Place> {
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
