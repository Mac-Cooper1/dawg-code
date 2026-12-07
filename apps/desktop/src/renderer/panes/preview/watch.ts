/**
 * Reads the start of each running background command's output, in every session this window has
 * open, for loopback addresses a dev server prints, and tells main (`preview.report`), which
 * confirms the port with lsof before offering it in the Preview pane. A command that ends takes
 * its offers with it (`preview.taskEnded`). Nothing here opens a page.
 *
 * Only the start of a command's output is read, the first `WATCH_MAX_BYTES` within
 * `WATCH_WINDOW_MS` of this window first seeing it: servers print their address as they start.
 * Reads happen once a second at most per command, and stop for good with the command.
 */
import { useEffect } from "react";
import type { DawgBridge } from "../../../shared/bridge.ts";
import { createUrlScanner, type UrlScanner } from "../../../shared/preview.ts";
import { getBridge } from "../../bridge/index.ts";
import { type AppStoreApi, useActions, useAppStoreApi } from "../../state/store.ts";
import type { AppActions } from "../../state/types.ts";

export const WATCH_POLL_MS = 1000;
export const WATCH_MAX_BYTES = 64 * 1024;
export const WATCH_WINDOW_MS = 120_000;

interface Watched {
  sessionId: string;
  taskId: string;
  command: string;
  offset: number;
  firstSeen: number;
  scanner: UrlScanner;
  reading: boolean;
  /** Read as far as it will be (the limit, or the command's end). */
  finished: boolean;
}

export interface BackgroundWatchOptions {
  store: AppStoreApi;
  read: AppActions["readBackgroundOutput"];
  preview: Pick<DawgBridge["preview"], "report" | "taskEnded">;
  pollMs?: number;
  maxBytes?: number;
  windowMs?: number;
  now?: () => number;
}

/** Starts watching; the answer stops it. */
export function startBackgroundWatch(options: BackgroundWatchOptions): () => void {
  const pollMs = options.pollMs ?? WATCH_POLL_MS;
  const maxBytes = options.maxBytes ?? WATCH_MAX_BYTES;
  const windowMs = options.windowMs ?? WATCH_WINDOW_MS;
  const now = options.now ?? Date.now;
  const watched = new Map<string, Watched>();
  let stopped = false;

  async function readSome(item: Watched): Promise<void> {
    if (item.reading || item.finished) return;
    item.reading = true;
    try {
      const result = await options.read(item.sessionId, item.taskId, item.offset);
      if (stopped || "error" in result) return;
      item.offset = result.nextOffset;
      for (const server of item.scanner.push(result.text)) {
        options.preview.report({
          sessionId: item.sessionId,
          taskId: item.taskId,
          label: item.command.slice(0, 4000),
          url: server.url,
        });
      }
      if (result.done || item.offset >= maxBytes || now() - item.firstSeen >= windowMs) {
        for (const server of item.scanner.flush()) {
          options.preview.report({
            sessionId: item.sessionId,
            taskId: item.taskId,
            label: item.command.slice(0, 4000),
            url: server.url,
          });
        }
        item.finished = true;
      }
    } finally {
      item.reading = false;
    }
  }

  function tick(): void {
    if (stopped) return;
    const sessions = options.store.getState().sessions;
    const running = new Set<string>();
    for (const [sessionId, session] of Object.entries(sessions)) {
      for (const task of session?.background ?? []) {
        if (task.status !== "running") continue;
        const key = `${sessionId}\u0000${task.taskId}`;
        running.add(key);
        let item = watched.get(key);
        if (!item) {
          item = {
            sessionId,
            taskId: task.taskId,
            command: task.command,
            offset: 0,
            firstSeen: now(),
            scanner: createUrlScanner(),
            reading: false,
            finished: false,
          };
          watched.set(key, item);
        }
        // `outputBytes` moves only with the command's status, so the output itself is asked.
        if (!item.finished) void readSome(item);
      }
    }
    for (const [key, item] of watched) {
      if (running.has(key)) continue;
      watched.delete(key);
      options.preview.taskEnded({ sessionId: item.sessionId, taskId: item.taskId });
    }
  }

  const timer = setInterval(tick, pollMs);
  tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Mounted once by the app (App.tsx). */
export function useBackgroundServerWatch(): void {
  const store = useAppStoreApi();
  const actions = useActions();
  useEffect(() => {
    const bridge = getBridge();
    return startBackgroundWatch({
      store,
      read: (sessionId, taskId, offset) => actions.readBackgroundOutput(sessionId, taskId, offset),
      preview: bridge.preview,
    });
  }, [store, actions]);
}
