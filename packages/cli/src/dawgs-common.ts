/**
 * What the later commands of `dawg dawgs` share (Phase 6, milestone 19: `runs`, `log`, `jobs`,
 * `groups`, `send --wait`): their options, how text from the data folder is shown, and how a refusal
 * ends. Each works on the engine package's `DawgDesk`, with no engine.
 *
 * What a model, a program or another process wrote is written out wherever it is printed
 * (`visibleText`), and a text of several lines stands indented under dawg-code's own line that
 * says whose it is. A terminal would put the rest of a long line at its left edge, where
 * dawg-code's lines stand, so there each line is wrapped here, under its indent (`printer`). So no
 * text can move the cursor, change a colour, or pass for another's.
 */
import { DawgDesk, DawgError, TERMINAL } from "@dawg/engine";
import { visibleLine, visibleText } from "@dawg/protocol";
import { Interrupted, UsageError } from "./dawgs.ts";
import { resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

export interface Words {
  words: string[];
  values: Partial<Record<string, string>>;
  flags: ReadonlySet<string>;
}

/** `-y` and `-h`, as every command of `dawg dawgs` takes them. */
const SHORT: Readonly<Record<string, string>> = { "-y": "--yes", "-h": "--help" };

/** A command's words and its options, refusing any it does not take. */
export function wordsOf(
  argv: readonly string[],
  takes: { values?: readonly string[]; flags?: readonly string[] },
): Words {
  const words: string[] = [];
  const values: Partial<Record<string, string>> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      words.push(arg);
      continue;
    }
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const written = equals === -1 ? arg : arg.slice(0, equals);
    const option = SHORT[written] ?? written;
    if (takes.values?.includes(option) === true) {
      const value = equals === -1 ? argv[++i] : arg.slice(equals + 1);
      if (value === undefined) throw new UsageError(TERMINAL.needsValue(option));
      values[option] = value;
      continue;
    }
    if (option !== "--help" && option !== "--json" && takes.flags?.includes(option) !== true) {
      throw new UsageError(TERMINAL.unknownOption(visibleLine(written, 40)));
    }
    if (equals !== -1) throw new UsageError(TERMINAL.takesNoValue(option));
    flags.add(option);
  }
  return { words, values, flags };
}

export function deskOf(io: Io): DawgDesk {
  const { dawgHome, homeDir } = resolvePaths(io.env);
  return new DawgDesk({ dataRoot: dawgHome, homeDir });
}

/** Says what went wrong and gives the exit code, as `dawg dawgs` does. Throws what is a bug. */
export function failed(command: string, io: Io, error: unknown): number {
  const say = (message: string) => void io.stderr.write(`dawg dawgs ${command}: ${message}\n`);
  if (error instanceof UsageError) {
    say(error.message);
    return EXIT.usage;
  }
  if (error instanceof Interrupted) {
    io.stdout.write("\n");
    return EXIT.interrupted;
  }
  if (error instanceof DawgError) {
    say(error.message);
    return error.code === "InvalidParams" ? EXIT.usage : EXIT.error;
  }
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code !== "string") throw error;
  say(TERMINAL.notChanged(visibleLine(code, 40)));
  return EXIT.error;
}

/** A moment as this Mac's clock has it: "2026-12-19 14:05". */
export function timeText(time: number | string): string {
  const at = new Date(time);
  if (Number.isNaN(at.getTime())) return "-";
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** A text as a block under the line that says whose it is: written out, each line indented. */
export function block(text: string): string {
  return visibleText(text.replace(/\s+$/, ""))
    .split("\n")
    .map((line) => (line === "" ? "" : `  ${line}`))
    .join("\n");
}

/**
 * Prints text for a person. At a terminal a line longer than it is wide goes on under its own
 * indent, never at the left edge; anywhere else (a pipe, a file) it is written as it is. Not for
 * JSON, which must stay whole.
 */
export function printer(stream: Io["stdout"]): (text: string) => void {
  return (text) => {
    const { columns } = stream;
    const fitted = stream.isTTY === true && columns !== undefined ? fit(text, columns) : text;
    stream.write(`${fitted}\n`);
  };
}

/** A terminal narrower than this is taken to be this wide. */
const NARROWEST = 20;
/** Where a line with no indent of its own goes on, and the deepest any line does. */
const GOES_ON = 4;
const DEEPEST = 8;
/** What stands for a tab at a terminal, so no tab stop moves what is counted here. */
const TAB = "    ";

const PLAIN = /^[\x20-\x7e]*$/;
/** What a terminal draws two cells wide. An emoji that may be either counts as two. */
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
/** A letter of more parts than this is counted part by part: no terminal is trusted to stack them. */
const PARTS = 4;
const letters = new Intl.Segmenter("en", { granularity: "grapheme" });

/** A letter as a person sees it, and the cells it takes. */
interface Letter {
  text: string;
  cells: number;
}

function lettersOf(line: string): Letter[] {
  if (PLAIN.test(line)) return [...line].map((text) => ({ text, cells: 1 }));
  return [...letters.segment(line)].flatMap(({ segment }) => {
    const parts = [...segment];
    return (parts.length > PARTS ? parts : [segment]).map((text) => ({
      text,
      cells: WIDE.test(text) ? 2 : 1,
    }));
  });
}

/** Wraps each line to `columns`, at a space where it can, the rest under the line's own indent. */
export function fit(text: string, columns: number): string {
  // The last cell stays free: some terminals wrap as it fills.
  const width = Math.max(NARROWEST, columns) - 1;
  return text
    .split("\n")
    .flatMap((line) => wrapped(line.replaceAll("\t", TAB), width))
    .join("\n");
}

function wrapped(line: string, width: number): string[] {
  const all = lettersOf(line);
  const indent = /^ */.exec(line)?.[0].length ?? 0;
  const under = " ".repeat(indent === 0 ? GOES_ON : Math.min(indent, DEEPEST));
  const rows: string[] = [];
  let at = 0;
  while (at < all.length) {
    const before = rows.length === 0 ? "" : under;
    let room = width - before.length;
    let end = at;
    let space = -1;
    while (end < all.length) {
      const letter = all[end] as Letter;
      if (letter.cells > room && end > at) break;
      room -= letter.cells;
      if (letter.text === " " && end > at) space = end;
      end += 1;
    }
    // At the last space of the row, when there is one past the indent; else in the word.
    const cut = end < all.length && space > at + (rows.length === 0 ? indent : 0) ? space : end;
    const row = all.slice(at, cut).map((letter) => letter.text);
    rows.push(before + row.join(""));
    at = cut;
    // The space it was cut at stands for the break.
    if (cut === space && cut < all.length) at += 1;
  }
  return rows.length === 0 ? [""] : rows;
}
