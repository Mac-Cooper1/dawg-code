/**
 * Which of a dawg's reports the person has read (Phase 6, milestone 13; the spec's "Reporting
 * back"): `<id>/activity-read.json`, beside the activity it is about.
 *
 *   {"v":1,"runs":["r-…","r-…"]}
 *
 * - A report is unread from the end of its run until the person opens it (`dawg.markRead`). Only
 *   the newest `DAWG_RUN_LIMITS.listed` runs are ever listed, so only those are kept: what a mark
 *   is about is pruned to them each time one is written, and the file stays small.
 * - The file is read bounded, checked against its schema and without following a link; one that
 *   cannot be used counts as nothing read, and the next mark writes it afresh. It is written in one
 *   step (a temporary file, then a rename), private to the person. It is a protected path, and
 *   closed to sandboxed commands, as the activity is: no dawg marks its own report read.
 * - Two processes marking at once may lose one of the marks: the report then shows unread again,
 *   which costs the person a click and hides nothing.
 * - For the roster, what is unread is looked at again only when either file's stamp changed.
 */
import { lstat } from "node:fs/promises";
import path from "node:path";
import { DAWG_RUN_LIMITS, type Dawg, DawgRunIdSchema } from "@dawg/protocol";
import { z } from "zod";
import { ACTIVITY_FILE, type ActivityLine, type DawgActivity } from "./activity.ts";
import { readSmallFile, replaceFile, utf8 } from "./files.ts";
import { REPORTS } from "./words.ts";

export const READ_FILE = "activity-read.json";
const VERSION = 1;
/** Far more than `listed` ids take. */
const MAX_BYTES = 64 * 1024;

const ReadSchema = z.object({
  v: z.literal(VERSION),
  runs: z.array(DawgRunIdSchema).max(DAWG_RUN_LIMITS.listed),
});

type Shown = Pick<Dawg, "state" | "stateDetail">;

/** What the roster knows of one dawg's reports, and the files' stamps it was read at. */
interface Known {
  stamp: string;
  shown: Shown | null;
}

export class DawgReads {
  readonly #folder: (dawgId: string) => string;
  readonly #activity: DawgActivity;
  /** One mark at a time per dawg in this process, so none is lost here. */
  readonly #writing = new Map<string, Promise<unknown>>();
  readonly #known = new Map<string, Known>();

  constructor(folder: (dawgId: string) => string, activity: DawgActivity) {
    this.#folder = folder;
    this.#activity = activity;
  }

  #file(dawgId: string): string {
    return path.join(this.#folder(dawgId), READ_FILE);
  }

  /** The runs whose report the person opened. Never throws. */
  async read(dawgId: string): Promise<Set<string>> {
    const found = await readSmallFile(this.#file(dawgId), MAX_BYTES);
    if (found.kind !== "ok") return new Set();
    try {
      const parsed = ReadSchema.safeParse(JSON.parse(utf8(found.bytes) ?? ""));
      return new Set(parsed.success ? parsed.data.runs : []);
    } catch {
      return new Set();
    }
  }

  /**
   * Marks runs' reports read. Kept are the marks of the newest runs the activity holds, those
   * given included. Throws when the file cannot be written.
   */
  mark(dawgId: string, runIds: readonly string[]): Promise<void> {
    const before = this.#writing.get(dawgId) ?? Promise.resolve();
    const done = before.catch(() => {}).then(() => this.#mark(dawgId, runIds));
    this.#writing.set(dawgId, done);
    void done
      .catch(() => {})
      .finally(() => {
        if (this.#writing.get(dawgId) === done) this.#writing.delete(dawgId);
      });
    return done;
  }

  async #mark(dawgId: string, runIds: readonly string[]): Promise<void> {
    const read = await this.read(dawgId);
    const newest = await this.#activity.back(dawgId, { limit: DAWG_RUN_LIMITS.listed });
    const listed = new Set(newest.map(({ runId }) => runId));
    // Only reports there are: a run with no line yet has nothing to read.
    const fresh = runIds.filter((id) => listed.has(id) && !read.has(id));
    if (fresh.length === 0) return;
    const kept = [...read].filter((id) => listed.has(id));
    const runs = [...kept, ...fresh].slice(-DAWG_RUN_LIMITS.listed);
    await replaceFile(this.#file(dawgId), `${JSON.stringify({ v: VERSION, runs })}\n`);
  }

  /** The newest runs that ended and whose report nobody opened, newest first. Never throws. */
  async unread(dawgId: string): Promise<ActivityLine[]> {
    const lines = await this.#activity.back(dawgId, { limit: DAWG_RUN_LIMITS.listed });
    if (lines.length === 0) return [];
    const read = await this.read(dawgId);
    return lines.filter(({ runId }) => !read.has(runId));
  }

  // For the roster ---------------------------------------------------------------------------------

  /** What a resting dawg shows for its unread reports; null for none. */
  shown(dawgId: string): Shown | null {
    return this.#known.get(dawgId)?.shown ?? null;
  }

  /**
   * Looks again at the dawgs whose activity or marks changed since the last look. Whether what
   * any of them shows is different. Never throws.
   */
  async look(dawgIds: readonly string[]): Promise<boolean> {
    let changed = false;
    for (const id of [...this.#known.keys()]) {
      if (dawgIds.includes(id)) continue;
      this.#known.delete(id);
    }
    for (const dawgId of dawgIds) {
      const stamp = await this.#stamp(dawgId);
      const known = this.#known.get(dawgId);
      if (known?.stamp === stamp) continue;
      const shown = shownFor(await this.unread(dawgId));
      this.#known.set(dawgId, { stamp, shown });
      if (JSON.stringify(known?.shown ?? null) !== JSON.stringify(shown)) changed = true;
    }
    return changed;
  }

  async #stamp(dawgId: string): Promise<string> {
    const of = async (name: string) => {
      const info = await lstat(path.join(this.#folder(dawgId), name)).catch(() => null);
      return info === null ? "-" : `${info.ino}:${info.size}:${info.mtimeMs}`;
    };
    return `${await of(ACTIVITY_FILE)}/${await of(READ_FILE)}`;
  }
}

/** The roster's line for a dawg with reports to read: the newest one's outcome decides. */
function shownFor(unread: readonly ActivityLine[]): Shown | null {
  const [newest] = unread;
  if (newest === undefined) return null;
  const { outcome } = newest.report;
  if (outcome === "failed") return { state: "failed", stateDetail: REPORTS.couldNotFinish };
  if (outcome === "limit") return { state: "finished", stateDetail: REPORTS.atALimit };
  return { state: "finished", stateDetail: REPORTS.toRead };
}
