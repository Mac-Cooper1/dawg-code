/**
 * The engine's way to the Trash (Phase 6, milestone 4): asks main to take a deleted dawg's folder
 * away, by its id, and waits for the answer (main/dawg-trash.ts).
 */
import type { HostToMain, MainToHost } from "../shared/engine-host-messages.ts";

/** Moving a folder to the Trash is one rename; a larger one to another disk takes longer. */
const TRASH_TIMEOUT_MS = 60_000;

export interface DawgTrash {
  /**
   * "taken" once the folder is in the Trash, "refused" when main could not move it, "late" when
   * main did not answer in time: the engine then looks for itself (engine dawgs/store.ts).
   */
  take(dawgId: string): Promise<"taken" | "refused" | "late">;
  receive(message: Extract<MainToHost, { type: "dawg-trashed" }>): void;
}

export function createDawgTrash(
  send: (message: HostToMain) => void,
  timeoutMs = TRASH_TIMEOUT_MS,
): DawgTrash {
  const waiting = new Map<string, (answer: "taken" | "refused" | "late") => void>();
  let asked = 0;
  return {
    take(dawgId) {
      asked += 1;
      const requestId = `trash-${asked}`;
      return new Promise((resolve) => {
        const done = (answer: "taken" | "refused" | "late") => {
          clearTimeout(timer);
          waiting.delete(requestId);
          resolve(answer);
        };
        const timer = setTimeout(() => done("late"), timeoutMs);
        waiting.set(requestId, done);
        send({ type: "dawg-trash", requestId, dawgId });
      });
    },
    receive: ({ requestId, ok }) => waiting.get(requestId)?.(ok ? "taken" : "refused"),
  };
}
