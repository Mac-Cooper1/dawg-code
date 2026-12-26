/**
 * `main` in this process with a pretend terminal, on the harness's temporary HOME: type into it,
 * read what it shows. A test file that uses it calls `closeTerminals()` after each test.
 */
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { vi } from "vitest";
import { main } from "../cli.ts";
import type { Io } from "../io.ts";
import { type Harness, until } from "./harness.ts";

/** Terminals whose `main` may still run. */
const open = new Set<{ end: () => void; exited: Promise<unknown> }>();

/**
 * Ends what each terminal still runs and undoes the environment stubs. A test that failed before
 * its end left `main` running, and with it the processes it started: a monitor's `tail -f` then
 * outlived the test run.
 */
export async function closeTerminals(): Promise<void> {
  for (const left of open) {
    left.end();
    // A turn still running keeps `main` going: the harness's close ends that.
    await Promise.race([left.exited.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
  }
  open.clear();
  vi.unstubAllEnvs();
}

/**
 * `args`: what comes before the endpoint, such as `dawgs chat rex`. `model`: where the model is,
 * the harness's scripted one by default.
 */
export function terminal(
  harness: Harness,
  args: readonly string[] = [],
  model: readonly string[] = ["--endpoint", harness.mock.baseUrl],
) {
  // Everything that reads the environment sees the harness's temporary folders.
  for (const [name, value] of Object.entries(harness.env)) vi.stubEnv(name, value);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
  let shown = "";
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    shown += chunk;
  });
  let errors = "";
  const stderr = new PassThrough();
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    errors += chunk;
  });
  const io: Io = {
    stdin,
    stdout,
    stderr,
    env: { ...harness.env },
    cwd: harness.project,
    onSignal: () => () => {},
    exitNow: (code: number): never => {
      throw new Error(`exitNow(${code})`);
    },
  };
  const exited = main([...args, ...model], io);
  const end = () => {
    if (!stdin.writableEnded) stdin.end();
  };
  open.add({ end, exited });
  const plain = () => stripVTControlCharacters(shown + errors);
  return {
    exited,
    /** What the terminal shows (and the error stream), escape sequences left out. */
    plain,
    type: (keys: string) => stdin.write(keys),
    end,
    waitFor: (pattern: string | RegExp, what = String(pattern)) =>
      until(
        () => (typeof pattern === "string" ? plain().includes(pattern) : pattern.test(plain())),
        what,
        20_000,
      ),
  };
}
