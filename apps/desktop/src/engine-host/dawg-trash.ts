/**
 * The engine's way to the Trash (Phase 6, milestone 4): asks main to take a deleted dawg's folder
 * away, by its id, and waits for the answer (main/dawg-trash.ts).
 */
import type { HostToMain, MainToHost } from "../shared/engine-host-messages.ts";

/** Moving a folder to the Trash is one rename; a larger one to another disk takes longer. */
const TRASH_TIMEOUT_MS = 60_000;

export interface DawgTrash {
  /** Resolves once the folder is in the Trash. Rejects when main could not move it. */
  take(dawgId: string): Promise<void>;
  receive(message: Extract<MainToHost, { type: "dawg-trashed" }>): void;
}

export function createDawgTrash(
  send: (message: HostToMain) => void,
  timeoutMs = TRASH_TIMEOUT_MS,
): DawgTrash {
  const waiting = new Map<string, (ok: boolean) => void>();
  let asked = 0;
  return {
    take(dawgId) {
      asked += 1;
      const requestId = `trash-${asked}`;
      return new Promise((resolve, reject) => {
        const done = (ok: boolean) => {
          clearTimeout(timer);
          waiting.delete(requestId);
          if (ok) resolve();
          else reject(new Error("The dawg's folder could not be moved to the Trash."));
        };
        const timer = setTimeout(() => done(false), timeoutMs);
        waiting.set(requestId, done);
        send({ type: "dawg-trash", requestId, dawgId });
      });
    },
    receive: ({ requestId, ok }) => waiting.get(requestId)?.(ok),
  };
}
