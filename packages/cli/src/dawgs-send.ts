/**
 * `dawg dawgs send <handle> <message>` (Phase 6, milestone 12): leaves a message in a dawg's inbox.
 * No engine is started: the message is a file the engine package's inbox writes
 * (packages/engine/src/dawgs/inbox.ts), and dawg-code's runner, wherever it works, makes it a run.
 * `--wait` (milestone 19, ./dawgs-wait.ts) waits for the report and prints it, and runs the message
 * here when no dawg-code is there to run it.
 *
 * The message is someone's words to the dawg, never the person's word: the run's note says so, and
 * nothing it names is read. Every word printed here is in the engine's dawgs/words.ts.
 */
import { DawgDesk, DawgError, queuedRun, SEND_HELP, SENDING, TERMINAL } from "@dawg/engine";
import { DAWG_RUN_LIMITS, visibleLine } from "@dawg/protocol";
import { type CliOptions, type OutputFormat, parseArgs } from "./args.ts";
import { sendAndWait } from "./dawgs-wait.ts";
import { resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";
import { RunError } from "./session.ts";

class UsageError extends Error {}

/** Milestone 19: the model's options, for a run here, as `dawg` takes them. */
const MODEL_OPTIONS: ReadonlySet<string> = new Set([
  "--endpoint",
  "--model",
  "--model-file",
  "--context-size",
]);

/** The model's options checked as `dawg` checks them. */
function modelOptions(args: readonly string[]): CliOptions {
  const parsed = parseArgs(args);
  if (parsed.kind === "options") return parsed.options;
  throw new UsageError(parsed.kind === "error" ? parsed.message : SENDING.nameBoth);
}

function formatOf(text: string): OutputFormat {
  if (text === "text" || text === "json" || text === "stream-json") return text;
  throw new UsageError(SENDING.badFormat(visibleLine(text, 40)));
}

/** A message from standard input: at most what a message holds, in bytes a character may take. */
const MAX_INPUT_BYTES = DAWG_RUN_LIMITS.messageCharacters * 4;

async function readInput(io: Io): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of io.stdin) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) break;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runDawgsSend(argv: readonly string[], io: Io): Promise<number> {
  const say = (message: string) => void io.stderr.write(`dawg dawgs send: ${message}\n`);
  try {
    let json = false;
    let wait = false;
    let format: OutputFormat | null = null;
    const forModel: string[] = [];
    const words: string[] = [];
    for (let i = 0; i < argv.length; i += 1) {
      const word = argv[i] as string;
      if (word === "--") {
        words.push(...argv.slice(i + 1));
        break;
      }
      if (word === "--help" || word === "-h") {
        io.stdout.write(SEND_HELP);
        return EXIT.ok;
      }
      const equals = word.startsWith("--") ? word.indexOf("=") : -1;
      const option = equals === -1 ? word : word.slice(0, equals);
      const value = (): string => {
        const given = equals === -1 ? argv[++i] : word.slice(equals + 1);
        if (given === undefined) throw new UsageError(SENDING.needsValue(option));
        return given;
      };
      if (word === "--json") json = true;
      else if (word === "--wait") wait = true;
      else if (word === "--verbose") forModel.push(word);
      else if (option === "--output-format") format = formatOf(value());
      else if (MODEL_OPTIONS.has(option)) forModel.push(option, value());
      else if (word.startsWith("-") && word !== "-") {
        throw new UsageError(SENDING.unknownOption(visibleLine(word, 40)));
      } else words.push(word);
    }
    const [handle, ...rest] = words;
    if (handle === undefined || rest.length === 0) throw new UsageError(SENDING.nameBoth);
    const message = rest.length === 1 && rest[0] === "-" ? await readInput(io) : rest.join(" ");
    if (!wait && (format !== null || forModel.length > 0)) {
      throw new UsageError(
        SENDING.withWait(format !== null ? "--output-format" : `${forModel[0]}`),
      );
    }
    const options = modelOptions(forModel);
    const desk = new DawgDesk({ dataRoot: resolvePaths(io.env).dawgHome });
    const { store } = desk;
    const read = await store.find(handle);
    if (read.kind !== "ok") throw new DawgError("InvalidState", read.dawg.message);
    const { record } = read.dawg;
    if (wait) {
      const chosen = format ?? (json ? "json" : "text");
      return await sendAndWait({ desk, record, message, format: chosen, options }, io);
    }
    const left = await desk.inbox.leave(record.id, message, { cause: "send", from: null });
    const run = queuedRun(record.id, left);
    if (json) {
      io.stdout.write(`${JSON.stringify({ run }, null, 2)}\n`);
      return EXIT.ok;
    }
    io.stdout.write(`${SENDING.left(visibleLine(record.name, 80), record.handle, run.runId)}\n`);
    const { settings } = await store.settings();
    if (record.paused) io.stdout.write(`${SENDING.paused(visibleLine(record.name, 80))}\n`);
    else if (settings.pauseAll === true) io.stdout.write(`${SENDING.allPaused}\n`);
    return EXIT.ok;
  } catch (error) {
    if (error instanceof UsageError) {
      say(error.message);
      return EXIT.usage;
    }
    if (error instanceof RunError) {
      say(error.message);
      return error.exitCode;
    }
    if (error instanceof DawgError) {
      say(error.message);
      return error.code === "InvalidParams" ? EXIT.usage : EXIT.error;
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code !== "string") throw error;
    say(TERMINAL.notChanged(code));
    return EXIT.error;
  }
}
