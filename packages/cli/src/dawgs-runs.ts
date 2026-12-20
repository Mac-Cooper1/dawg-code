/**
 * `dawg dawgs runs <handle>` and `dawg dawgs log <run>` (Phase 6, milestone 19): what a dawg did with
 * nobody watching, and one run whole: its report, then its transcript as text. Read from the files
 * the app keeps, with no engine, and nothing is changed: a report read here stays unread in the app.
 *
 * A transcript holds whatever the model read and wrote. It is printed as text only
 * (./dawgs-common.ts).
 */
import { type DawgDesk, DESK, RUNS_HELP, TERMINAL } from "@dawg/engine";
import { type DawgRunInfo, visibleLine } from "@dawg/protocol";
import { jsonText, UsageError } from "./dawgs.ts";
import { block, deskOf, failed, printer, timeText, wordsOf } from "./dawgs-common.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

type Stored = Extract<Awaited<ReturnType<DawgDesk["transcript"]>>, { kind: "ok" }>;
type StoredRecord = Stored["records"][number];

/** A tool's result, or dawg-code's note, is shown to here; `--json` has all of it. */
const SHOWN_CHARACTERS = 2000;

/** One part of a transcript, as `--json` gives it. Every text is what was written, as it was. */
interface Entry {
  kind: "prompt" | "note" | "reply" | "call" | "result" | "shortened";
  time: string;
  text: string;
  /** The tool called, or answering. */
  tool?: string;
  failed?: boolean;
}

/** A run's report as lines for a person, whatever of it there is. */
export function reportLines(run: DawgRunInfo): string[] {
  const lines = [DESK.state(run)];
  const { report } = run;
  if (report === null) return lines;
  if (report.why !== null) lines.push(`  ${visibleLine(report.why, 4000)}`);
  if (run.startedAt !== null) lines.push(DESK.work(DESK.minutes(report.workMs), report.tokens));
  const list = (title: string, items: readonly string[]) => {
    if (items.length > 0) lines.push(title, ...items.map((item) => `  ${visibleLine(item, 4000)}`));
  };
  const { files } = report;
  if (files !== null) {
    const more = files.more > 0 ? [DESK.moreFiles(files.more)] : [];
    list(DESK.filesChanged, [...files.changed, ...more]);
  }
  list(DESK.remembered, report.remembered);
  list(DESK.unanswered, report.unanswered);
  list(DESK.notRun, report.notRun);
  return lines;
}

type Parts = Extract<StoredRecord, { type: "user" }>["message"]["content"];
const partsText = (parts: Parts) =>
  parts.map((part) => (part.type === "text" ? part.text : DESK.image(part.mediaType))).join("\n");

/** A transcript's parts in the order they came. Changes of mode, model and the like are left out. */
function entriesOf(records: readonly StoredRecord[]): Entry[] {
  const entries: Entry[] = [];
  for (const record of records) {
    const { time } = record;
    switch (record.type) {
      case "user":
        entries.push({ kind: "prompt", time, text: partsText(record.message.content) });
        break;
      case "note": {
        const { message } = record;
        const text = message.role === "system" ? message.content : partsText(message.content);
        entries.push({ kind: "note", time, text });
        break;
      }
      case "assistant": {
        const { content, toolCalls } = record.message;
        if (content.trim() !== "") entries.push({ kind: "reply", time, text: content });
        for (const call of toolCalls) {
          entries.push({ kind: "call", time, tool: call.name, text: call.arguments });
        }
        break;
      }
      case "tool_result": {
        const { toolName, content, isError } = record.message;
        const text = partsText(content);
        entries.push({ kind: "result", time, tool: toolName, text, failed: isError });
        break;
      }
      case "compact":
        entries.push({ kind: "shortened", time, text: record.summary });
        break;
    }
  }
  return entries;
}

function heading(entry: Entry, name: string): string {
  const tool = entry.tool ?? "";
  switch (entry.kind) {
    case "prompt":
      return DESK.prompt;
    case "note":
      return DESK.note;
    case "reply":
      return DESK.says(name);
    case "call":
      return DESK.calls(tool);
    case "result":
      return entry.failed === true ? DESK.failed(tool) : DESK.result(tool);
    case "shortened":
      return DESK.shortened;
  }
}

/** A part as text: what the dawg said whole, anything else to a limit. */
function shownText(entry: Entry): string {
  let text = entry.text;
  if (entry.kind === "call") {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Not JSON: shown as it was sent.
    }
  }
  if (text.trim() === "") return `  ${DESK.nothing}`;
  const whole = entry.kind === "reply" || entry.kind === "prompt";
  if (whole || text.length <= SHOWN_CHARACTERS) return block(text);
  // Never in the middle of a character of two units.
  const end = /[\uD800-\uDBFF]/.test(text.charAt(SHOWN_CHARACTERS - 1))
    ? SHOWN_CHARACTERS - 1
    : SHOWN_CHARACTERS;
  return `${block(text.slice(0, end))}\n  ${DESK.cut(text.length - end)}`;
}

/** Why a run's transcript cannot be shown, or null. */
function transcriptProblem(run: DawgRunInfo, kind: "missing" | "unreadable" | "newer"): string {
  if (kind === "newer") return DESK.newerTranscript;
  if (kind === "unreadable") return DESK.unreadTranscript;
  return run.status === "ended" ? DESK.transcriptGone : DESK.noTranscriptYet;
}

export async function runDawgsRuns(argv: readonly string[], io: Io): Promise<number> {
  const out = printer(io.stdout);
  const raw = (text: string) => void io.stdout.write(`${text}\n`);
  try {
    const { words, flags } = wordsOf(argv, {});
    if (flags.has("--help")) {
      io.stdout.write(RUNS_HELP);
      return EXIT.ok;
    }
    const [handle, ...more] = words;
    if (handle === undefined) throw new UsageError(TERMINAL.nameHandle("runs"));
    if (more.length > 0) throw new UsageError(TERMINAL.oneHandle);
    const desk = deskOf(io);
    const { record } = await desk.usable(handle);
    const runs = await desk.runs(record.id);
    if (flags.has("--json")) {
      raw(jsonText({ runs }));
      return EXIT.ok;
    }
    if (runs.length === 0) out(DESK.noRuns(visibleLine(record.name)));
    for (const run of runs) {
      out(DESK.runRow(run, timeText(run.endedAt ?? run.startedAt ?? run.sentAt)));
    }
    return EXIT.ok;
  } catch (error) {
    return failed("runs", io, error);
  }
}

export async function runDawgsLog(argv: readonly string[], io: Io): Promise<number> {
  const out = printer(io.stdout);
  const raw = (text: string) => void io.stdout.write(`${text}\n`);
  try {
    const { words, flags } = wordsOf(argv, {});
    if (flags.has("--help")) {
      io.stdout.write(RUNS_HELP);
      return EXIT.ok;
    }
    const [runId, ...more] = words;
    if (runId === undefined) throw new UsageError(DESK.nameRun);
    if (more.length > 0) throw new UsageError(DESK.oneRun);
    const desk = deskOf(io);
    const { dawg, run, needs } = await desk.findRun(runId.trim());
    const read =
      run.sessionId === null
        ? { kind: "missing" as const }
        : await desk.transcript(dawg.id, run.sessionId);
    const entries = read.kind === "ok" ? entriesOf(read.records) : [];
    const problem = read.kind === "ok" ? null : transcriptProblem(run, read.kind);
    if (flags.has("--json")) {
      const { id, name, handle } = dawg;
      const cut = read.kind === "ok" && read.cut;
      raw(
        jsonText({
          dawg: { id, name, handle },
          run,
          transcript: entries,
          transcriptCut: cut,
          transcriptProblem: problem,
        }),
      );
      return EXIT.ok;
    }
    const name = visibleLine(dawg.name);
    out(DESK.runTitle(name, dawg.handle, run.runId));
    out(DESK.startedBy(run.run));
    if (run.run.job !== undefined) out(DESK.schedule(run.run.job.schedule));
    out(DESK.sent(timeText(run.sentAt)));
    if (run.startedAt !== null) {
      out(
        DESK.worked(timeText(run.startedAt), run.endedAt === null ? null : timeText(run.endedAt)),
      );
    }
    for (const line of reportLines(run)) out(line);
    if (needs !== null) out(DESK.needs(needs));
    out(`\n${DESK.asked}\n${block(run.asked)}`);
    if (run.report !== null) {
      const { answer } = run.report;
      out(answer === null ? `\n${DESK.noAnswer}` : `\n${DESK.answer}\n${block(answer)}`);
    }
    out(`\n${DESK.transcript}`);
    if (problem !== null) out(problem);
    for (const entry of entries) {
      out(`\n${DESK.said(heading(entry, name), timeText(entry.time))}\n${shownText(entry)}`);
    }
    if (read.kind === "ok" && read.cut) out(`\n${DESK.transcriptCut}`);
    return EXIT.ok;
  } catch (error) {
    return failed("log", io, error);
  }
}
