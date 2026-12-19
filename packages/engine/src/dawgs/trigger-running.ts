/**
 * Which watch commands run now (Phase 6, milestone 18, second review), in a small file beside the
 * dawgs: `<data root>/dawgs/watching.json`, `{ "version": 1, "commands": [{ "mark", "since" }] }`.
 * A command's mark (../sandbox/marks.ts) is written here before it starts and goes once it is certain
 * that nothing of it is left. So a dawg-code that was killed leaves the marks of what it left
 * running, and the next one finds that whatever else is in the folder: the dawg, its jobs file, or
 * the trigger may be damaged or gone.
 *
 * Read as every file of the folder is: bounded, checked, no link followed. One that cannot be read is
 * not "none": `unreadable`, and what every watch command of this data root carries is looked for.
 * Closed to every session, as the dawgs' records are (../permissions/dawgs.ts, ../sandbox/dawgs.ts).
 * Changed under a lock: a host that lost its place takes its own out while the next writes its in.
 */
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { lockWithin } from "../schedule/durable-store.ts";
import { readSmallFile, replaceFile, utf8 } from "./files.ts";

export const WATCHING_FILE = "watching.json";
const MAX_BYTES = 64 * 1024;
/** Far more than run at once: those of a few dawg-codes that were killed. */
const MAX_COMMANDS = 200;

const FileSchema = z.strictObject({
  version: z.literal(1),
  commands: z
    .array(
      z.strictObject({
        mark: z.string().regex(/^dawg-code\.mark\.[0-9a-f]{32}$/),
        /** Its processes' numbers are above this (`Searched.last`). */
        since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      }),
    )
    .max(MAX_COMMANDS),
});
export type RunningCommand = z.infer<typeof FileSchema>["commands"][number];

export class RunningCommands {
  readonly #dir: string;
  readonly #file: string;
  /** One change at a time, each on what the one before it left. */
  #last: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.#dir = dir;
    this.#file = path.join(dir, WATCHING_FILE);
  }

  /** The commands the file names; null when there is one that cannot be read. */
  async read(): Promise<RunningCommand[] | null> {
    const read = await readSmallFile(this.#file, MAX_BYTES);
    if (read.kind === "missing") return [];
    const text = read.kind === "ok" ? utf8(read.bytes) : null;
    if (text === null) return null;
    try {
      return FileSchema.parse(JSON.parse(text)).commands;
    } catch {
      return null;
    }
  }

  /** Names a command before it starts. Throws when that cannot be written: then it must not start. */
  add(command: RunningCommand): Promise<void> {
    return this.#change((commands) => [...commands, command].slice(-MAX_COMMANDS));
  }

  /** Nothing of these is left. */
  remove(marks: readonly string[]): Promise<void> {
    return this.#change((commands) => commands.filter(({ mark }) => !marks.includes(mark)));
  }

  /** Nothing of any is left: the file goes, readable or not, and what a write cut short left. */
  clear(): Promise<void> {
    return this.#next(async () => {
      await rm(this.#file, { recursive: true, force: true });
      for (const name of await readdir(this.#dir).catch(() => [] as string[])) {
        if (/^\.watching\.json\.[0-9a-f]{12}\.tmp$/.test(name)) {
          await rm(path.join(this.#dir, name), { force: true });
        }
      }
    });
  }

  #change(change: (commands: RunningCommand[]) => RunningCommand[]): Promise<void> {
    return this.#next(async () => {
      const commands = await this.read();
      // Nothing is written over it: what it named is looked for first (./triggers.ts).
      if (commands === null) throw new Error(`${WATCHING_FILE} cannot be read`);
      const next = change(commands);
      if (next.length === 0) await rm(this.#file, { force: true });
      else await replaceFile(this.#file, `${JSON.stringify({ version: 1, commands: next })}\n`);
    });
  }

  #next(work: () => Promise<void>): Promise<void> {
    const locked = async () => {
      const lock = await lockWithin(`${this.#file}.lock`, "The list of watch commands");
      try {
        await work();
      } finally {
        await lock.release();
      }
    };
    const done = this.#last.then(locked, locked);
    this.#last = done.catch(() => {});
    return done;
  }
}
