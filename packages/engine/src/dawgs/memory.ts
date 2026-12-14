/**
 * A dawg's memory on disk (Phase 6, milestone 2): reading its index, telling when it changed, and
 * the log of what its long chats were about.
 *
 *   <id>/memory/MEMORY.md          the index: its first 200 lines or 25 KB are in a chat's prompt
 *   <id>/memory/<topic>.md         read on demand
 *   <id>/memory/log/<date>.md      one file per local day, written here and never in the prompt
 *
 * The dawg keeps the first two with the file tools, which work there without asking. Commands, the
 * person and the dawg's other chats change them too, so nothing here trusts what it finds: a read
 * follows no link and stops at a limit, and only an index of this folder's own is loaded.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { visibleLine } from "@dawg/protocol";
import { MEMORY_INDEX, type MemoryIndex, memoryIndexOf } from "../memory/index.ts";
import { localDate } from "../runtime/known.ts";
import { readStart } from "./files.ts";
import { LOG_DIR, madeFolder } from "./folders.ts";
import { CHAT } from "./words.ts";

/** Read of an index, far past what is loaded, so its length can be told. */
const MAX_INDEX_BYTES = 1024 * 1024;
/** One chat's summary in the log. A model's reply is far shorter. */
const MAX_ENTRY_CHARACTERS = 64 * 1024;

export interface DawgIndex {
  index: MemoryIndex;
  /** Tells one state of the file from another; the same for a missing file and an empty one. */
  digest: string;
}

/** The index of a memory folder. One that is missing, or no file of its own, is empty. */
export async function readIndex(directory: string): Promise<DawgIndex> {
  const read = await readStart(path.join(directory, MEMORY_INDEX), MAX_INDEX_BYTES);
  return {
    index: memoryIndexOf(directory, read?.text ?? null),
    digest: digestOf(read?.text ?? ""),
  };
}

export function digestOf(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Adds a chat's summary to the day's log, under a heading with the time and the chat's title.
 * Appended in one write, so chats that end at once in two processes both keep their entry. Throws
 * when it cannot: the caller goes on without it.
 */
export async function logSummary(
  dataRoot: string,
  directory: string,
  entry: { title: string | null; summary: string; time: number },
): Promise<void> {
  const folder = path.join(directory, LOG_DIR);
  if (!(await madeFolder(dataRoot, directory)) || !(await madeFolder(dataRoot, folder))) {
    throw new Error("The log's folder is not a folder of its own.");
  }
  const at = new Date(entry.time);
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${two(at.getHours())}:${two(at.getMinutes())}`;
  const title = entry.title === null ? CHAT.untitled : visibleLine(entry.title, 200);
  const summary = entry.summary.trim().slice(0, MAX_ENTRY_CHARACTERS);
  const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = constants;
  const handle = await open(
    path.join(folder, `${localDate(entry.time)}.md`),
    O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK,
    0o600,
  );
  try {
    if (!(await handle.stat()).isFile()) throw new Error("The day's log is not a file.");
    await handle.appendFile(`# ${time} ${title}\n\n${summary}\n\n`, "utf8");
  } finally {
    await handle.close();
  }
}
