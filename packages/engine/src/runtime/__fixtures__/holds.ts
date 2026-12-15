/** Phase 6, milestone 10: a model client whose requests a test lets go one by one. */
import type { ModelClient } from "../../contracts/model.ts";

/** Holds requests back, by the text their last message carries, until the test lets them go. */
export class Holds {
  readonly #held = new Map<string, { reached: () => void; release: Promise<void> }>();

  /** The next request that carries `mark` waits before it is sent, in flight to the engine. */
  hold(mark: string): { reached: Promise<void>; release(): void } {
    let reached = () => {};
    let release = () => {};
    const atGate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    this.#held.set(mark, {
      reached,
      release: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    return { reached: atGate, release: () => release() };
  }

  wrap(client: ModelClient): ModelClient {
    const held = this.#held;
    return {
      endpoint: client.endpoint,
      countTokens: (request) => client.countTokens(request),
      async *stream(request) {
        const last = JSON.stringify(request.messages.at(-1));
        for (const [mark, gate] of held) {
          if (!last.includes(mark)) continue;
          held.delete(mark);
          gate.reached();
          await gate.release;
        }
        yield* client.stream(request);
      },
    };
  }
}
