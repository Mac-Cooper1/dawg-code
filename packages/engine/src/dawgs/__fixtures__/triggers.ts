/** What the tests of triggers share (Phase 6, milestone 18). */
import { mkdir, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { DawgJob } from "@dawg/protocol";
import type { WatchFolder } from "../../hooks/file-watch.ts";
import type { StoredTriggerEvent, TriggerRecord } from "../../schedule/durable-trigger.ts";
import type { InboxMessage } from "../inbox.ts";
import type { NewTrigger } from "../triggers.ts";
import type { ChatHarness } from "./chats.ts";
import { type GateClock, realGateClock } from "../../model/gate.ts";

export const PROMPT = "Read what is new, and say what matters.";

export interface FakeWatch extends WatchFolder {
  /** The system names what changed, in every folder watched. */
  touch(...names: (string | null)[]): void;
  /** The system gives up every folder watched. */
  fail(): void;
  /** How many folders are watched. */
  open: number;
}

/** A folder's watcher the test speaks for. */
export function fakeWatch(): FakeWatch {
  const listeners = new Map<(name: string | null) => void, (() => void) | undefined>();
  const watch: WatchFolder = (_folder, listener, onFailed) => {
    listeners.set(listener, onFailed);
    fake.open += 1;
    return {
      close: () => {
        if (listeners.delete(listener)) fake.open -= 1;
      },
    };
  };
  const fake: FakeWatch = Object.assign(watch, {
    open: 0,
    touch: (...names: (string | null)[]) => {
      for (const name of names) for (const listener of listeners.keys()) listener(name);
    },
    fail: () => {
      for (const onFailed of listeners.values()) onFailed?.();
    },
  });
  return fake;
}

/**
 * The clock of the hold-off after foreground work, moved on with the engine's, so a run after a
 * chat's turn does not wait half a minute of real time.
 */
export function movedGate(): { gateClock: GateClock; move(h: ChatHarness, ms: number): void } {
  let moved = 0;
  return {
    gateClock: {
      now: () => performance.now() + moved,
      after: (ms, fn) => realGateClock.after(ms, fn),
    },
    move: (h, ms) => {
      moved += ms;
      h.advanceClock(ms);
    },
  };
}

/** A folder of the person's, by its real path, which the dawg may read (or change). */
export async function granted(
  h: ChatHarness,
  dawgId: string,
  name = "notes",
  access: "read" | "write" = "read",
): Promise<string> {
  const folder = path.join(h.home, name);
  await mkdir(folder, { recursive: true });
  await h.engine.chats.grant(dawgId, {
    kind: "folder",
    path: folder,
    write: access === "write",
  });
  return realpath(folder);
}

/** A dawg's home, which its first chat makes. */
export async function homeOf(h: ChatHarness, dawgId: string): Promise<string> {
  const home = h.of(dawgId, "home");
  await mkdir(home, { recursive: true, mode: 0o700 });
  return home;
}

/** A trigger as the person's yes on a card makes it. */
export const trigger = (
  event: StoredTriggerEvent,
  input: Partial<NewTrigger> = {},
): NewTrigger => ({
  name: "New notes",
  event,
  prompt: PROMPT,
  mode: "default",
  sessionId: "s-chat",
  replaces: null,
  ...input,
});

export const inFolder = (folder: string): StoredTriggerEvent => ({
  kind: "folder",
  own: false,
  path: folder,
});

/** The messages waiting in a dawg's inbox, as they are on disk. */
export async function waitingIn(h: ChatHarness, dawgId: string): Promise<InboxMessage[]> {
  const folder = h.of(dawgId, "inbox");
  const names = await readdir(folder).catch(() => [] as string[]);
  const messages: InboxMessage[] = [];
  for (const name of names.filter((one) => /^\d{15}-r-/.test(one)).sort()) {
    const raw = await readFile(path.join(folder, name), "utf8").catch(() => null);
    if (raw !== null) messages.push(JSON.parse(raw) as InboxMessage);
  }
  return messages;
}

/** A dawg's triggers as its file holds them now. */
export async function keptTriggers(h: ChatHarness, dawgId: string): Promise<TriggerRecord[]> {
  const raw = await readFile(h.of(dawgId, "jobs.json"), "utf8").catch(() => null);
  return raw === null
    ? []
    : ((JSON.parse(raw) as { triggers?: TriggerRecord[] }).triggers ?? []);
}

/** A dawg's triggers as `dawg.jobs` gives them. */
export function shownTriggers(
  h: ChatHarness,
  dawgId: string,
  engine = h.engine,
): Promise<DawgJob[]> {
  return engine.runner.triggers.list(dawgId, {
    runs: (id) => engine.runner.runs(id),
    chatTitle: async () => null,
  });
}

/** Waits until `look` gives something, and gives that. */
export async function until<T>(
  look: () => Promise<T | undefined> | T | undefined,
  what = "it",
  timeoutMs = 20_000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const found = await look();
    if (found !== undefined) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Waits until a trigger is watched (or not), as `dawg.jobs` says it. */
export function watched(
  h: ChatHarness,
  dawgId: string,
  match: (job: DawgJob) => boolean = (job) => job.trigger?.watching === true,
  engine = h.engine,
): Promise<DawgJob> {
  return until(async () => {
    const [job] = await shownTriggers(h, dawgId, engine);
    return job !== undefined && match(job) ? job : undefined;
  }, "a trigger to be so");
}
