/**
 * The folders inside a dawg's, beside its record (Phase 6, milestone 2; the spec's Storage):
 *
 *   <id>/home/      its working directory: what it makes and fetches
 *   <id>/memory/    its notes, and log/ with what its long chats were about
 *   <id>/chats/     its chats: sessions, in the files of ../session
 *   <id>/runs/      milestone 6: work it did for a teammate, sessions in the same files
 *   <id>/memory-changes/   what changed in its memory, to show and undo (milestone 5,
 *                   ./memory-changes.ts): beside the memory, where the dawg's tools do not reach
 *
 * Each is made when the first chat needs it, private to the person. A command a model ran may have
 * put a link in the place of one, and a chat that followed it would work, remember or be kept
 * somewhere else. So a folder counts only while it is what it claims to be: its real path is the
 * data root's, followed by the names above. Links above the data root are the person's own.
 */
import { lstat, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { DAWG_ID_PATTERN } from "@dawg/protocol";
import { realPathOf } from "../agents/memory.ts";
import { SessionStoreError } from "../session/errors.ts";
import { acquireLock, type LockHandle } from "../session/lock.ts";
import { errorCode } from "./files.ts";
import { DAWGS_DIR } from "./store.ts";

export const HOME_DIR = "home";
export const MEMORY_DIR = "memory";
/** In the memory folder. */
export const LOG_DIR = "log";
export const CHATS_DIR = "chats";
export const RUNS_DIR = "runs";
/** Milestone 5: the changes to its memory, outside the memory folder. */
export const CHANGES_DIR = "memory-changes";

/** Whether a folder is some dawg's home, by its name: no project, whatever is in it. */
export function isHome(dataRoot: string, folder: string): boolean {
  const [dawgs, id = "", home, ...more] = path.relative(dataRoot, folder).split(path.sep);
  return dawgs === DAWGS_DIR && DAWG_ID_PATTERN.test(id) && home === HOME_DIR && more.length === 0;
}

/** Whether `folder`, under the data root, is where its name says: no link on the way to it. */
export function isItself(dataRoot: string, folder: string): boolean {
  const root = realPathOf(dataRoot);
  return root !== null && realPathOf(folder) === path.join(root, path.relative(dataRoot, folder));
}

/**
 * Makes one folder when it is missing. False when something else is in its place, or a link is on
 * the way to it. The folder it is made in has to be there: a dawg being deleted is not brought
 * back as an empty folder.
 */
export async function madeFolder(dataRoot: string, folder: string): Promise<boolean> {
  try {
    await mkdir(folder, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  return (await isFolder(folder)) && isItself(dataRoot, folder);
}

async function isFolder(folder: string): Promise<boolean> {
  return lstat(folder).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

const CHAT_FILE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.jsonl$/;

/**
 * Takes the lock of every chat in a dawg's folder, so none can be opened while it is deleted.
 * Null, with none taken, when one is open somewhere. Milestone 7: a group chat's conversation is
 * locked the same way, in its own folder (`sessions`).
 */
export async function lockChats(
  folder: string,
  sessions: string = CHATS_DIR,
): Promise<{ release(): Promise<void> } | null> {
  const chats = path.join(folder, sessions);
  const taken: LockHandle[] = [];
  const release = async () => {
    for (const lock of taken) await lock.release().catch(() => {});
  };
  // What is not a folder of its own holds no chat, and goes as it is.
  if (!(await isFolder(folder)) || !(await isFolder(chats))) return { release };
  for (const name of await readdir(chats)) {
    const id = CHAT_FILE.exec(name)?.[1];
    if (id === undefined) continue;
    try {
      taken.push(await acquireLock(path.join(chats, `${id}.lock`), `Chat ${id}`));
    } catch (error) {
      // Something that is no lock is in its place: nobody holds the chat with it.
      if (error instanceof SessionStoreError && error.code !== "locked") continue;
      await release();
      if (error instanceof SessionStoreError) return null;
      throw error;
    }
  }
  return { release };
}
