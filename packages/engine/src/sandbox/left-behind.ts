/**
 * What the sandbox leaves when dawg-code is killed (Phase 6, milestone 20): a crash or Force Quit
 * runs no exit handler, so three things stay.
 *
 *   - the sandbox runtime's `log stream` helper, which reads the system's sandbox log, until the Mac
 *     restarts;
 *   - the sandbox's temporary folder, `dawg-sandbox-*`;
 *   - the short folder of the proxy's socket, `/tmp/dawg-socket-*` (./socket-folder.ts).
 *
 * Each process writes a note in its own folders once its sandbox is ready: who it is, and which
 * helper is its own. The next process to start a sandbox reads the notes there are, and clears up
 * after those whose process is gone.
 *
 * **What may be ended.** Only a helper that is, in one reading of the system's processes and again
 * right before it is ended, all of this: the process id, the start time and the whole command line
 * that its note says; a command line that is the sandbox runtime's `log stream` and nothing else;
 * this user's; and with no parent left but the system's first process, which a helper has only once
 * the process that started it is gone. So a note that is wrong, or was made up, can at most end a
 * log helper nobody owns any more. A live dawg-code's is never one, nor another program's.
 *
 * **What may be removed.** Only a folder with one of dawg-code's names that is this user's, closed
 * to others, no link, and holds a note about itself, this version's, whose process is gone: no
 * process has its id, or the one that has it began at another time. Anything else is left alone: a
 * folder with no note yet (its process is starting, or an older dawg-code's), one a newer version
 * wrote, one that cannot be read, one whose helper is not as the note says.
 *
 * **How it is removed.** A command may have outlived the process that started it, and still writes in
 * the folder: the removal is held by a sandbox to that one folder (./remove-folder.ts), so nothing
 * swapped for a link in it leads outside. The note goes last, so a removal cut short is finished at
 * a later start.
 *
 * The note is closed to sandboxed commands (./runtime.ts), which have the folder it is in as their
 * TMPDIR. Times are read in UTC, so a Mac that changes its time zone does not make a live process
 * look like another. All of it is bounded, runs after the sandbox is ready, and says nothing when
 * it fails: the next start tries again.
 *
 * Only on a Mac. On Linux there is no helper, and `ps` works a start time out from the boot time,
 * which moves when the clock is set: a live process could look gone, and lose its folder.
 */
import { execFile } from "node:child_process";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { emptyFolder, removeFolder } from "./remove-folder.ts";

/** The note's name, in each folder. */
export const OWNER_NOTE = ".dawg-owner.json";
const VERSION = 1;
const MAX_NOTE_BYTES = 8 * 1024;
/** Folders with a note taken up in one start; the rest wait for another. */
const MAX_FOLDERS = 100;
/** Names of dawg-code's looked at in one start, for a note: an older one's have none. */
const MAX_NAMES = 5_000;
/** How long the system's list of processes may take. */
const PS_MS = 5_000;
/** How long an ended helper is waited for before its folder is left for the next start. */
const ENDS_MS = 2_000;

/** The sandbox runtime's log helper, as the system lists it, and nothing else. */
const HELPER =
  /^(?:\/usr\/bin\/)?log stream --predicate \(eventMessage ENDSWITH "_[A-Za-z0-9]+_SBX"\) --style compact$/;

const FOLDER = /^dawg-(?:sandbox|socket)-[A-Za-z0-9]{6}$/;

/** One process, as the system lists it. */
export interface Listed {
  pid: number;
  parent: number;
  uid: number;
  /** When it began, in UTC, to the second. */
  began: string;
  /** Its whole command line. */
  command: string;
}

const ProcessSchema = z.object({
  pid: z.number().int().min(2),
  began: z.string().min(1).max(64),
});
const NoteSchema = z.object({
  v: z.literal(VERSION),
  /** The folder it is in: a note copied elsewhere says nothing there. */
  folder: z.string().min(1).max(4096),
  owner: ProcessSchema,
  helpers: z.array(ProcessSchema.extend({ command: z.string().min(1).max(1024) })).max(4),
});
type Note = z.infer<typeof NoteSchema>;
type Helper = Note["helpers"][number];

/** A folder a process that is gone left, with the helpers of its that still run. */
export interface LeftBehind {
  folder: string;
  helpers: Helper[];
}

/** Every process, or only these; null when the system could not be asked. */
export function listProcesses(pids?: readonly number[]): Promise<Listed[] | null> {
  const which = pids === undefined ? ["-A"] : ["-p", pids.join(",")];
  return new Promise((resolve) => {
    const child = execFile(
      "/bin/ps",
      [...which, "-ww", "-o", "pid=,ppid=,uid=,lstart=,command="],
      {
        timeout: PS_MS,
        maxBuffer: 32 * 1024 * 1024,
        env: { LC_ALL: "C", TZ: "UTC", PATH: "/usr/bin:/bin" },
      },
      (error, stdout) => {
        // With none of the ids there, ps lists nothing and fails: that is an answer.
        if (error !== null && (pids === undefined || error.code !== 1)) return resolve(null);
        resolve(String(stdout).split("\n").flatMap(readLine));
      },
    );
    child.unref();
  });
}

function readLine(line: string): Listed[] {
  const match =
    /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.*?)\s*$/.exec(line);
  if (match === null) return [];
  return [
    {
      pid: Number(match[1]),
      parent: Number(match[2]),
      uid: Number(match[3]),
      began: (match[4] as string).replace(/\s+/g, " "),
      command: match[5] as string,
    },
  ];
}

/**
 * Says in each folder whose it is. `open` is asked right before each is written: false once the
 * sandbox stops, so no note comes back into a folder that was just emptied.
 */
export async function writeNotes(
  folders: readonly string[],
  isOpen: () => boolean,
  list: typeof listProcesses = listProcesses,
): Promise<void> {
  const all = await list();
  const me = all?.find(({ pid }) => pid === process.pid);
  if (all === null || me === undefined) return;
  const helpers = all
    .filter(({ parent, command }) => parent === process.pid && HELPER.test(command))
    .slice(0, 4)
    .map(({ pid, began, command }) => ({ pid, began, command }));
  for (const folder of folders) {
    if (!isOpen()) return;
    const note: Note = {
      v: VERSION,
      folder,
      owner: { pid: me.pid, began: me.began },
      // The socket's folder goes with the same process; its helper is named once, in the other.
      helpers: path.basename(folder).startsWith("dawg-sandbox-") ? helpers : [],
    };
    try {
      // In one step with the question above: nothing else of this process runs between them.
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
      const file = openSync(path.join(folder, OWNER_NOTE), flags | constants.O_NOFOLLOW, 0o600);
      try {
        writeSync(file, JSON.stringify(note));
      } finally {
        closeSync(file);
      }
    } catch {
      // Without a note the folder is left alone by every later start, as before.
    }
  }
}

/** A folder's note, when the folder and it are this user's own and say what they must. */
async function readNote(folder: string): Promise<Note | null> {
  const uid = process.getuid?.();
  try {
    const dir = await lstat(folder);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) return null;
    const file = await open(
      path.join(folder, OWNER_NOTE),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== uid || info.nlink !== 1) return null;
      if (info.size === 0 || info.size > MAX_NOTE_BYTES) return null;
      const buffer = Buffer.alloc(MAX_NOTE_BYTES);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const parsed = NoteSchema.safeParse(
        JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")),
      );
      return parsed.success && parsed.data.folder === folder ? parsed.data : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** What a process is to a helper's note: that helper, with nobody left; another; or unclear. */
function judge(helper: Helper, now: Listed | undefined): "ours" | "gone" | "unclear" {
  if (now === undefined) return "gone";
  // Its id was given to another process since.
  if (now.began !== helper.began) return "gone";
  const same = now.command === helper.command && HELPER.test(now.command);
  return same && now.uid === process.getuid?.() && now.parent === 1 ? "ours" : "unclear";
}

/**
 * What processes that are gone left in these folders' folders (the temporary folder, `/tmp`). It
 * only looks: nothing is ended or removed here.
 */
export async function findLeftBehind(
  places: readonly string[],
  list: typeof listProcesses = listProcesses,
): Promise<LeftBehind[]> {
  const notes: { folder: string; note: Note }[] = [];
  let looked = 0;
  for (const place of new Set(places)) {
    const real = await realpath(place).catch(() => null);
    const names = real === null ? [] : await readdir(real).catch(() => [] as string[]);
    for (const name of names) {
      if (!FOLDER.test(name) || real === null) continue;
      if (++looked > MAX_NAMES || notes.length === MAX_FOLDERS) break;
      const folder = path.join(real, name);
      const note = await readNote(folder);
      if (note !== null && note.owner.pid !== process.pid) notes.push({ folder, note });
    }
  }
  if (notes.length === 0) return [];
  // After the notes: a process that wrote one was there before this list of processes was made.
  const all = await list();
  if (all === null) return [];
  const now = new Map(all.map((one) => [one.pid, one]));
  return notes.flatMap(({ folder, note }) => {
    if (now.get(note.owner.pid)?.began === note.owner.began) return [];
    const judged = note.helpers.map((helper) => ({
      helper,
      is: judge(helper, now.get(helper.pid)),
    }));
    if (judged.some(({ is }) => is === "unclear")) return [];
    return [{ folder, helpers: judged.flatMap(({ helper, is }) => (is === "ours" ? helper : [])) }];
  });
}

/** Ends one helper, looked at again right before; false when it is still there after. */
async function endHelper(helper: Helper, list: typeof listProcesses): Promise<boolean> {
  const look = async () => {
    const found = await list([helper.pid]);
    return found === null ? "unclear" : judge(helper, found[0]);
  };
  const before = await look();
  if (before !== "ours") return before === "gone";
  try {
    process.kill(helper.pid, "SIGTERM");
  } catch {
    // It ended by itself meanwhile, which the look below says.
  }
  const until = Date.now() + ENDS_MS;
  for (;;) {
    if ((await look()) === "gone") return true;
    if (Date.now() > until) return false;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50).unref();
    });
  }
}

/**
 * Ends the helpers found and removes their folders. A folder whose helper did not end stays, with
 * its note, for the next start.
 */
export async function clearLeftBehind(
  found: readonly LeftBehind[],
  isOpen: () => boolean = () => true,
  list: typeof listProcesses = listProcesses,
): Promise<void> {
  for (const { folder, helpers } of found) {
    let ended = true;
    for (const helper of helpers) {
      if (!isOpen()) return;
      if (!(await endHelper(helper, list))) ended = false;
    }
    if (!isOpen()) return;
    // The note is looked at once more: the folder is still that one.
    if (!ended || (await readNote(folder)) === null) continue;
    const [place, name] = [path.dirname(folder), path.basename(folder)];
    if (await emptyFolder(place, name, OWNER_NOTE, { background: true })) {
      await removeFolder(place, name, { background: true });
    }
  }
}

/**
 * What a start does once its sandbox is ready: says whose its folders are, then clears up in
 * `places` after processes that are gone. Nothing anywhere but on a Mac (see above).
 */
export async function settleFolders(input: {
  folders: readonly string[];
  places: readonly string[];
  isOpen: () => boolean;
  platform?: NodeJS.Platform;
  list?: typeof listProcesses;
}): Promise<void> {
  const { folders, places, isOpen, platform = process.platform, list = listProcesses } = input;
  if (platform !== "darwin") return;
  await writeNotes(folders, isOpen, list);
  if (!isOpen()) return;
  await clearLeftBehind(await findLeftBehind(places, list), isOpen, list);
}
