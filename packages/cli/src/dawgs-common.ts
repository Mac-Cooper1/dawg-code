/**
 * What the later commands of `dawg dawgs` share (Phase 6, milestone 19: `runs`, `log`, `jobs`,
 * `groups`, `send --wait`): their options, how text from the data folder is shown, and how a refusal
 * ends. Each works on the engine package's `DawgDesk`, with no engine.
 *
 * What a model, a program or another process wrote is written out wherever it is printed
 * (`visibleText`), and a text of several lines stands indented under dawg-code's own line that
 * says whose it is. So no text can move the cursor, change a colour, or pass for another's.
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
  return new DawgDesk({ dataRoot: resolvePaths(io.env).dawgHome });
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
