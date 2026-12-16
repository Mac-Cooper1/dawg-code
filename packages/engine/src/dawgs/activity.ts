/**
 * A dawg's activity (Phase 6, milestone 12): `<id>/activity.jsonl`, one line per run that ended,
 * with its report. Lines are only ever added, never rewritten, and kept for good; the run's whole
 * transcript stays in `runs/` for a while longer than the report needs it (./retention.ts).
 *
 *   {"v":1,"runId":"r-…","sessionId":"…","run":{…},"asked":"…","sentAt":…,"startedAt":…,
 *    "endedAt":…,"report":{…}}
 *
 * - Every text in a line is data: the report's answer is a model's words, which may hold anything
 *   it read. Whoever shows it writes it out (`visibleText`) and never takes it as an instruction.
 * - A line is at most `MAX_LINE_BYTES`: what does not fit is cut (the answer first, then the names
 *   of files). Appended with one write to a file opened without following a link, private to the
 *   person.
 * - Read from the end, a chunk at a time, as far as the caller needs: the last runs for a list, or
 *   back to the start of a day for the day's budgets. A line that does not parse is skipped.
 */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import {
  DAWG_CHAIN_LIMITS,
  type DawgRunInfo,
  type DawgRunReport,
  DawgRunReportSchema,
  DawgRunSchema,
} from "@dawg/protocol";
import { z } from "zod";
import { errorCode } from "./files.ts";

export const ACTIVITY_FILE = "activity.jsonl";
const VERSION = 1;
/** One line at most. A report holds far less unless its answer or its files are long. */
export const MAX_LINE_BYTES = 64 * 1024;
/** Read from the end this much at a time. */
const CHUNK_BYTES = 256 * 1024;
/** And no more than this, however far back the caller would go. */
const MAX_READ_BYTES = 16 * 1024 * 1024;

const time = z.number().int().nonnegative().max(8.64e15);

const LineSchema = z.object({
  v: z.literal(VERSION),
  runId: z.string().regex(/^r-[0-9a-z]{12}$/),
  sessionId: z.string().min(1).max(128).nullable(),
  run: DawgRunSchema,
  asked: z.string().max(DAWG_CHAIN_LIMITS.askedCharacters + 1),
  sentAt: time,
  startedAt: time.nullable(),
  endedAt: time,
  report: DawgRunReportSchema,
});
export type ActivityLine = z.infer<typeof LineSchema>;

/** A run that ended, as `dawg.runs` gives it. */
export function runOfLine(dawgId: string, line: ActivityLine): DawgRunInfo {
  return {
    runId: line.runId,
    dawgId,
    sessionId: line.sessionId,
    run: line.run,
    asked: line.asked,
    status: "ended",
    sentAt: line.sentAt,
    startedAt: line.startedAt,
    endedAt: line.endedAt,
    report: line.report,
  };
}

/** A line's text, cut to fit: the answer first, then the names of files, then the lists. */
export function lineText(line: Omit<ActivityLine, "v">): string {
  const whole: ActivityLine = { v: VERSION, ...line };
  const text = (value: ActivityLine) => `${JSON.stringify(value)}\n`;
  const fits = (value: ActivityLine) => Buffer.byteLength(text(value), "utf8") <= MAX_LINE_BYTES;
  if (fits(whole)) return text(whole);
  const report: DawgRunReport = { ...whole.report };
  for (const cut of [
    (r: DawgRunReport) => ({
      ...r,
      answer: r.answer === null ? null : `${r.answer.slice(0, 2000)}…`,
    }),
    (r: DawgRunReport) =>
      r.files === null
        ? r
        : { ...r, files: { changed: [], more: r.files.more + r.files.changed.length } },
    (r: DawgRunReport) => ({ ...r, remembered: [], unanswered: [], notRun: [] }),
    (r: DawgRunReport) => ({ ...r, answer: null, why: r.why?.slice(0, 500) ?? null }),
  ]) {
    Object.assign(report, cut(report));
    const shorter = { ...whole, report: { ...report } };
    if (fits(shorter)) return text(shorter);
  }
  return text({ ...whole, asked: whole.asked.slice(0, 500), report });
}

export class DawgActivity {
  readonly #folder: (dawgId: string) => string;

  constructor(folder: (dawgId: string) => string) {
    this.#folder = folder;
  }

  #file(dawgId: string): string {
    return path.join(this.#folder(dawgId), ACTIVITY_FILE);
  }

  /** Adds one run's line. Throws when it cannot be written. */
  async append(dawgId: string, line: Omit<ActivityLine, "v">): Promise<void> {
    const flags =
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK;
    const handle = await open(this.#file(dawgId), flags, 0o600);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("activity.jsonl is not a file");
      await handle.write(lineText(line));
    } finally {
      await handle.close();
    }
  }

  /**
   * Lines from the newest back, while `more(line)` says to go on and at most `limit` of them. A
   * file that cannot be read gives none. Never throws.
   */
  async back(
    dawgId: string,
    options: { limit?: number; more?: (line: ActivityLine) => boolean } = {},
  ): Promise<ActivityLine[]> {
    const limit = options.limit ?? Number.POSITIVE_INFINITY;
    const more = options.more ?? (() => true);
    const lines: ActivityLine[] = [];
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        this.#file(dawgId),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const info = await handle.stat();
      if (!info.isFile()) return [];
      let end = info.size;
      // The end of a line that began in a chunk not read yet.
      let head = Buffer.alloc(0);
      let read = 0;
      while (end > 0 && read < MAX_READ_BYTES) {
        const size = Math.min(CHUNK_BYTES, end);
        const chunk = Buffer.alloc(size);
        const { bytesRead } = await handle.read(chunk, 0, size, end - size);
        end -= size;
        read += size;
        let data = Buffer.concat([chunk.subarray(0, bytesRead), head]);
        if (end > 0) {
          const first = data.indexOf(0x0a);
          if (first === -1) {
            head = data;
            continue;
          }
          head = data.subarray(0, first);
          data = data.subarray(first + 1);
        }
        for (const text of data.toString("utf8").split("\n").reverse()) {
          if (text.trim() === "") continue;
          const line = parse(text);
          if (line === null) continue;
          if (!more(line)) return lines;
          lines.push(line);
          if (lines.length >= limit) return lines;
        }
      }
      return lines;
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return [];
      return lines;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  /**
   * What a dawg's runs did since a time (the start of a day): how many started, and how long they
   * worked, by the runs that ended since. Never throws.
   */
  async since(dawgId: string, time: number): Promise<{ runs: number; workMs: number }> {
    const lines = await this.back(dawgId, { more: (line) => line.endedAt >= time });
    let runs = 0;
    let workMs = 0;
    for (const line of lines) {
      if (line.startedAt !== null && line.startedAt >= time) runs += 1;
      workMs += line.report.workMs;
    }
    return { runs, workMs };
  }
}

function parse(text: string): ActivityLine | null {
  try {
    const parsed = LineSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The start of the local day a time is in, as the day's budgets count. */
export function startOfDay(time: number): number {
  const at = new Date(time);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
}
