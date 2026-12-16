/**
 * `dawg dawgs send <handle> <message>` (Phase 6, milestone 12): leaves a message in a dawg's inbox.
 * No engine is started: the message is a file the engine package's inbox writes
 * (packages/engine/src/dawgs/inbox.ts), and dawg-code's runner, wherever it works, makes it a run.
 * `--wait`, which waits for the report, is milestone 19's.
 *
 * The message is someone's words to the dawg, never the person's word: the run's note says so, and
 * nothing it names is read. Every word printed here is in the engine's dawgs/words.ts.
 */
import {
  DawgError,
  DawgInbox,
  DawgStore,
  queuedRun,
  SEND_HELP,
  SENDING,
  TERMINAL,
} from "@dawg/engine";
import { DAWG_RUN_LIMITS, visibleLine } from "@dawg/protocol";
import { resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

class UsageError extends Error {}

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
      if (word === "--json") json = true;
      else if (word.startsWith("-") && word !== "-") {
        throw new UsageError(SENDING.unknownOption(visibleLine(word, 40)));
      } else words.push(word);
    }
    const [handle, ...rest] = words;
    if (handle === undefined || rest.length === 0) throw new UsageError(SENDING.nameBoth);
    const message = rest.length === 1 && rest[0] === "-" ? await readInput(io) : rest.join(" ");
    const { dawgHome } = resolvePaths(io.env);
    const store = new DawgStore({ dataRoot: dawgHome });
    const read = await store.find(handle);
    if (read.kind !== "ok") throw new DawgError("InvalidState", read.dawg.message);
    const { record } = read.dawg;
    const inbox = new DawgInbox({ store, dataRoot: dawgHome });
    const left = await inbox.leave(record.id, message, { cause: "send", from: null });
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
