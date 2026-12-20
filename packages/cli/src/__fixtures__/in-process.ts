/** Runs one command of `dawg` in this process, with streams and signals of its own. */
import { PassThrough, Readable } from "node:stream";
import { main } from "../cli.ts";
import type { Io } from "../io.ts";
import type { Harness } from "./harness.ts";

export interface InProcess {
  stdout: () => string;
  stderr: () => string;
  /** As Ctrl-C (SIGINT) and `kill` (SIGTERM) reach it. */
  signal(signal: "SIGINT" | "SIGTERM"): void;
  /** Its exit code. */
  done: Promise<number>;
}

export function startInProcess(
  h: Harness,
  argv: string[],
  stdin = "",
  /** What to run in place of the whole command. */
  command: (io: Io) => Promise<number> = (io) => main(argv, io),
  /** The columns of a terminal standard output and error are. Default: they are none. */
  columns?: number,
): InProcess {
  const taken = () => {
    const stream = new PassThrough();
    let text = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      text += chunk;
    });
    return { stream, text: () => text };
  };
  const out = taken();
  const err = taken();
  const screen = columns === undefined ? {} : { isTTY: true, columns };
  const handlers = new Set<(signal: "SIGINT" | "SIGTERM") => void>();
  const io: Io = {
    stdin: Readable.from([Buffer.from(stdin)]),
    stdout: Object.assign(out.stream, screen),
    stderr: Object.assign(err.stream, screen),
    env: h.env,
    cwd: h.project,
    onSignal(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    exitNow(code): never {
      throw new Error(`exitNow(${code})`);
    },
  };
  return {
    stdout: out.text,
    stderr: err.text,
    signal: (signal) => {
      for (const handler of [...handlers]) handler(signal);
    },
    done: command(io).then(async (code) => {
      // What was written just before it ended is read too.
      await new Promise((resolve) => setImmediate(resolve));
      return code;
    }),
  };
}

export async function runInProcess(h: Harness, argv: string[], stdin = "") {
  const run = startInProcess(h, argv, stdin);
  const code = await run.done;
  return { code, stdout: run.stdout(), stderr: run.stderr() };
}
