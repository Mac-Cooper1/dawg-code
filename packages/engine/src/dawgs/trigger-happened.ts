/**
 * What happened, as a trigger gathers it for its next run (Phase 6, milestone 18): the newest lines,
 * with a count of the rest. Each line is text from outside (a file's name, a command's output, a
 * check's name): whatever hides or reorders text in it is written out, it is cut, and it reaches a
 * model only inside a fence (`happenedText`), after dawg-code's note that it is nobody's words.
 */
import { DAWG_TRIGGER_LIMITS, visibleDawgText } from "@dawg/protocol";
import type { Happened } from "../schedule/durable-trigger.ts";
import { fence } from "../tools/monitor/hub.ts";
import { TRIGGERS } from "./words.ts";

const { lines: MAX_LINES, lineCharacters: MAX_CHARACTERS } = DAWG_TRIGGER_LIMITS;

/** A line as it is kept and shown: one line, a break in a file's name written out too. */
export function writtenLine(text: string): string {
  const line = visibleDawgText(text.slice(0, MAX_CHARACTERS), { oneLine: true });
  if (line.length <= MAX_CHARACTERS && text.length <= MAX_CHARACTERS) return line;
  const cut = line.slice(0, MAX_CHARACTERS - 1);
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/** Two lots of what happened, the older first, as one. */
export function together(older: Happened | null, newer: Happened | null): Happened | null {
  if (older === null || newer === null) return older ?? newer;
  const lines = [...older.lines, ...newer.lines];
  const kept = lines.slice(-MAX_LINES);
  return {
    lines: kept,
    more: older.more + newer.more + (lines.length - kept.length),
    at: Math.max(older.at, newer.at),
  };
}

/** Gathers lines as they come. Bounded, whatever comes; written out only when taken. */
export class Gathering {
  #lines: string[] = [];
  #more = 0;
  #firstAt = 0;
  #lastAt = 0;

  get empty(): boolean {
    return this.#lines.length === 0 && this.#more === 0;
  }

  get firstAt(): number {
    return this.#firstAt;
  }

  get lastAt(): number {
    return this.#lastAt;
  }

  add(line: string, now: number): void {
    this.#came(now);
    this.#lines.push(line);
    if (this.#lines.length > MAX_LINES) {
      this.#lines.shift();
      this.#more += 1;
    }
  }

  /** Some more that are only counted. */
  count(more: number, now: number): void {
    if (more <= 0) return;
    this.#came(now);
    this.#more += more;
  }

  #came(now: number): void {
    if (this.empty) this.#firstAt = now;
    this.#lastAt = now;
  }

  /** What is gathered, which then starts afresh; null when nothing is. */
  take(): Happened | null {
    if (this.empty) return null;
    const taken = { lines: this.#lines.map(writtenLine), more: this.#more, at: this.#lastAt };
    this.clear();
    return taken;
  }

  clear(): void {
    this.#lines = [];
    this.#more = 0;
  }
}

/**
 * What happened, for the run's prompt: dawg-code's line, then the lines in a fence none of them can
 * close, with note markers quoted (as a monitor's are), and how many came before them.
 */
export function happenedText(happened: Happened): string {
  const parts: string[] = [TRIGGERS.happenedHead];
  if (happened.more > 0) parts.push(TRIGGERS.happenedMore(happened.more));
  if (happened.lines.length > 0) parts.push(fence(happened.lines.join("\n")));
  return parts.join("\n");
}
