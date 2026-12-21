/**
 * How many triggers look at once (Phase 6, milestone 18). Every trigger of every dawg begins when
 * dawg-code opens, or when "Pause all" ends: without this each would walk its folder, or start gh, in
 * the same second. The rest wait their turn, first come, first served.
 */
export class Gate {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(most: number) {
    this.#free = most;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next === undefined) this.#free += 1;
      else next();
    }
  }
}
