/**
 * Reading a dawg's stored sessions with no engine (Phase 6, milestone 19): a run's transcript, a
 * group chat's conversation, and what a session that is not open here waits on. For `dawg dawgs`
 * (./desk.ts), whose reading commands change nothing in the data folder: the session store's own
 * listing writes an index, so it is not used here.
 *
 * The files are not trusted to be whole or honest. Each is read without following a link, at most
 * `MAX_TRANSCRIPT_BYTES` of it, and is a dawg's only when its first record says so: the folders of
 * runs and chats are no protected paths.
 */
import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { sidecarPath } from "../runtime/sidecar.ts";
import { SessionStoreError } from "../session/errors.ts";
import { parseSessionBuffer } from "../session/file.ts";
import { isLocked } from "../session/lock.ts";
import type { SessionRecord } from "../session/records.ts";
import { readSmallFile, utf8 } from "./files.ts";
import { isItself } from "./folders.ts";

/** A longer transcript is read to here, and said to go on. */
export const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_META_BYTES = 64 * 1024;
/** More chats than a dawg has are not all looked at. */
const MAX_SESSIONS = 500;
const SESSION_FILE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.jsonl$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Whose session it must be: its meta record's `dawg`. */
export interface StoredOwner {
  id: string;
  kind: string;
}

export type StoredTranscript =
  | { kind: "ok"; records: SessionRecord[]; cut: boolean }
  /** No such file: it was never made, or is no longer kept. */
  | { kind: "missing" }
  /** It cannot be read as a session of this owner's, or a newer dawg-code wrote it. */
  | { kind: "unreadable" }
  | { kind: "newer" };

/** The first bytes of a regular file, at most `max`; null when there is none to read. */
async function start(file: string, max: number): Promise<{ bytes: Buffer; cut: boolean } | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const size = Math.min(info.size, max);
    const bytes = Buffer.alloc(size);
    let length = 0;
    while (length < size) {
      const { bytesRead } = await handle.read(bytes, length, size - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return { bytes: bytes.subarray(0, length), cut: info.size > max };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isOf(record: unknown, owner: StoredOwner, sessionId: string): boolean {
  const meta = record as {
    type?: unknown;
    sessionId?: unknown;
    dawg?: { id?: unknown; kind?: unknown };
  } | null;
  return (
    meta?.type === "meta" &&
    meta.sessionId === sessionId &&
    meta.dawg?.id === owner.id &&
    meta.dawg.kind === owner.kind
  );
}

/** Reads a stored session in `folder`, when it is `owner`'s. Never throws. */
export async function readStored(
  dataRoot: string,
  folder: string,
  sessionId: string,
  owner: StoredOwner,
): Promise<StoredTranscript> {
  if (!SESSION_ID.test(sessionId)) return { kind: "missing" };
  const file = path.join(folder, `${sessionId}.jsonl`);
  try {
    const read = await start(file, MAX_TRANSCRIPT_BYTES);
    if (read === null || !isItself(dataRoot, folder)) return { kind: "unreadable" };
    const { records } = parseSessionBuffer(read.bytes, file, { onCorrupt: "skip" });
    if (!isOf(records[0], owner, sessionId)) return { kind: "unreadable" };
    return { kind: "ok", records, cut: read.cut };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (error instanceof SessionStoreError && error.code === "unsupported-version") {
      return { kind: "newer" };
    }
    return { kind: "unreadable" };
  }
}

/** An event as a session's log holds it, and as the protocol sends it. */
export interface StoredEvent {
  event: string;
  payload: Record<string, unknown>;
}

const EVENTS_FILE = "events.jsonl";
/** Read of a log in one look; the next look goes on from there. */
const MAX_LOOK_BYTES = 4 * 1024 * 1024;

/**
 * A session's event log, read as another process writes it: each look gives the events added since
 * the last. Streamed pieces (a message's deltas) are not in it; what they came to is.
 */
export class StoredEvents {
  readonly #dataRoot: string;
  readonly #file: string | null;
  #at = 0;
  /** A line not written to its end yet, or longer than one look. */
  #rest = Buffer.alloc(0);

  constructor(dataRoot: string, folder: string, sessionId: string) {
    this.#dataRoot = dataRoot;
    this.#file = SESSION_ID.test(sessionId) ? path.join(folder, sessionId, EVENTS_FILE) : null;
  }

  /** The events since the last look, oldest first; none when there is nothing to read. */
  async look(): Promise<StoredEvent[]> {
    if (this.#file === null) return [];
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        this.#file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const info = await handle.stat();
      const side = path.dirname(this.#file);
      if (!info.isFile() || !isItself(this.#dataRoot, side)) return [];
      const size = Math.min(info.size - this.#at, MAX_LOOK_BYTES);
      if (size <= 0) return [];
      const bytes = Buffer.alloc(size);
      const { bytesRead } = await handle.read(bytes, 0, size, this.#at);
      this.#at += bytesRead;
      return this.#events(Buffer.concat([this.#rest, bytes.subarray(0, bytesRead)]));
    } catch {
      return [];
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  #events(data: Buffer): StoredEvent[] {
    const end = data.lastIndexOf(0x0a) + 1;
    this.#rest = Buffer.from(data.subarray(end));
    // A line no session writes: given up rather than kept whole.
    if (this.#rest.length > MAX_TRANSCRIPT_BYTES) this.#rest = Buffer.alloc(0);
    const events: StoredEvent[] = [];
    for (const line of data.subarray(0, end).toString("utf8").split("\n")) {
      try {
        const { event, payload } = JSON.parse(line) as Partial<StoredEvent>;
        if (typeof event === "string" && typeof payload === "object" && payload !== null) {
          events.push({ event, payload });
        }
      } catch {
        // The log's own lines (numbers reserved, a blank one) are no events.
      }
    }
    return events;
  }
}

export type WaitingOn = "permission" | "question" | "plan" | "elicitation";
const WAITS: ReadonlySet<unknown> = new Set(["permission", "question", "plan", "elicitation"]);

/** What a session waits on the person for, as its `runtime.json` says; null for nothing. */
export async function storedWait(folder: string, sessionId: string): Promise<WaitingOn | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  const read = await readSmallFile(sidecarPath(path.join(folder, sessionId)), 64 * 1024);
  if (read.kind !== "ok") return null;
  try {
    const { waitingOn } = JSON.parse(utf8(read.bytes) ?? "") as { waitingOn?: unknown };
    return WAITS.has(waitingOn) ? (waitingOn as WaitingOn) : null;
  } catch {
    return null;
  }
}

/** The first thing a dawg's chats wait on the person for, or null. Never throws. */
export async function waitingChat(
  dataRoot: string,
  folder: string,
  owner: StoredOwner,
): Promise<WaitingOn | null> {
  const names = await readdir(folder).catch(() => [] as string[]);
  let looked = 0;
  for (const name of names.sort().reverse()) {
    const id = SESSION_FILE.exec(name)?.[1];
    if (id === undefined) continue;
    looked += 1;
    if (looked > MAX_SESSIONS) break;
    const on = await storedWait(folder, id);
    if (on === null || !isItself(dataRoot, folder)) continue;
    const read = await start(path.join(folder, name), MAX_META_BYTES).catch(() => null);
    const [line = ""] = (read?.bytes.toString("utf8") ?? "").split("\n", 1);
    try {
      if (isOf(JSON.parse(line), owner, id)) return on;
    } catch {
      // Not a session: nothing waits in it.
    }
  }
  return null;
}

/** Whether another process has a stored session open. Never throws. */
export function isOpenElsewhere(folder: string, sessionId: string): Promise<boolean> {
  if (!SESSION_ID.test(sessionId)) return Promise.resolve(false);
  return isLocked(path.join(folder, `${sessionId}.lock`)).catch(() => false);
}
