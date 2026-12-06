/**
 * Runs a session's status line command (code.claude.com/docs/en/statusline, "How status lines
 * work") and hands each result to the session as `statusLine.updated`:
 *
 * - Updates are debounced at 300 ms, as documented, so a burst of changes runs it once. A new
 *   command (changed in the settings) runs at once.
 * - A run still going when the next one starts is stopped.
 * - Its output shows only when it exits with 0, as documented; anything else blanks it and says
 *   why. dawg also stops a run after 5 seconds (the docs give no limit) and keeps at most 8 KiB
 *   and 16 lines of output, so a runaway script cannot flood a client.
 * - `refreshInterval` runs it on a timer as well, from 1 second to an hour, and only once the
 *   command may run: a command waiting for consent sets no timer.
 * - A command from the project's files, or from Claude Code's own user settings, runs only with
 *   the person's consent, as hooks do; `~/.dawg`'s needs none. Until then the line says it waits.
 */
import { STATUS_LINE_MAX_REFRESH_SECONDS, type StatusLineConfig } from "@dawg/compat";
import type { StatusLine } from "@dawg/protocol";
import { type CommandRun, type CommandSpec, runCommand } from "../hooks/command.ts";

export const STATUS_LINE_DEBOUNCE_MS = 300;
export const STATUS_LINE_TIMEOUT_MS = 5000;
export const STATUS_LINE_MAX_CHARS = 8 * 1024;
export const STATUS_LINE_MAX_LINES = 16;

export interface StatusLineRunnerOptions {
  /** The setting in force and whether it may run, read before each run. */
  load(): Promise<{ config: StatusLineConfig | null; allowed: boolean }>;
  /** The session as JSON (./input.ts), at the moment of the run. */
  input(): Record<string, unknown>;
  cwd(): string;
  env(): NodeJS.ProcessEnv;
  /** Called when what the line shows changes. */
  emit(statusLine: StatusLine | null): void;
  now?(): number;
  /** For tests: runs the command. */
  run?(spec: CommandSpec): Promise<CommandRun>;
  timeoutMs?: number;
}

export class StatusLineRunner {
  readonly #o: StatusLineRunnerOptions;
  readonly #run: (spec: CommandSpec) => Promise<CommandRun>;
  #debounce: ReturnType<typeof setTimeout> | null = null;
  #interval: ReturnType<typeof setInterval> | null = null;
  #intervalSeconds: number | null = null;
  #inFlight: AbortController | null = null;
  #current: StatusLine | null = null;
  /** The command of the last run, to run a new one at once. */
  #command: string | null = null;
  #closed = false;
  /** Runs settle in order: a newer one's result is never overwritten by an older one's. */
  #generation = 0;

  constructor(options: StatusLineRunnerOptions) {
    this.#o = options;
    this.#run = options.run ?? runCommand;
  }

  /** What the line shows now; null without a status line. */
  current(): StatusLine | null {
    return this.#current;
  }

  /** Something the line may show changed: run it once things settle. */
  trigger(): void {
    if (this.#closed) return;
    if (this.#debounce !== null) clearTimeout(this.#debounce);
    this.#debounce = setTimeout(() => {
      this.#debounce = null;
      void this.runNow();
    }, STATUS_LINE_DEBOUNCE_MS);
  }

  /**
   * The settings may have changed: a new command runs at once (the docs skip the debounce for
   * it), anything else waits for the debounce.
   */
  async refresh(): Promise<void> {
    if (this.#closed) return;
    const { config } = await this.#o.load().catch(() => ({ config: null, allowed: false }));
    if ((config?.command ?? null) !== this.#command) await this.runNow();
    else this.trigger();
  }

  /** Runs the command now, stopping one still running. Resolves when this run is settled. */
  async runNow(): Promise<void> {
    if (this.#closed) return;
    this.#inFlight?.abort();
    const generation = ++this.#generation;
    const { config, allowed } = await this.#o
      .load()
      .catch(() => ({ config: null, allowed: false }));
    if (this.#closed || generation !== this.#generation) return;
    this.#command = config?.command ?? null;
    this.#schedule(allowed ? config : null);
    if (config === null) {
      this.#show(null);
      return;
    }
    const base = {
      command: config.command,
      source: config.source,
      padding: config.padding,
    };
    if (!allowed) {
      this.#show({
        ...base,
        lines: [],
        problem: "The status line command waits for your approval in Settings → Project setup.",
        needsApproval: true,
        updatedAt: null,
      });
      return;
    }
    const controller = new AbortController();
    this.#inFlight = controller;
    const env = this.#o.env();
    let result: CommandRun;
    try {
      result = await this.#run({
        command: config.command,
        args: null,
        cwd: this.#o.cwd(),
        env: {
          ...env,
          // The docs pass the terminal's size; without one, a common width.
          COLUMNS: env.COLUMNS ?? "100",
          LINES: env.LINES ?? "24",
        },
        stdin: `${JSON.stringify(this.#o.input())}\n`,
        timeoutMs: this.#o.timeoutMs ?? STATUS_LINE_TIMEOUT_MS,
        signal: controller.signal,
        maxOutputChars: STATUS_LINE_MAX_CHARS,
      });
    } catch (error) {
      result = {
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        startError: error instanceof Error ? error.message : String(error),
        aborted: false,
        durationMs: 0,
      };
    } finally {
      if (this.#inFlight === controller) this.#inFlight = null;
    }
    // Stopped for a newer run, or the session closed: the newer run speaks.
    if (result.aborted || this.#closed || generation !== this.#generation) return;
    const now = (this.#o.now ?? Date.now)();
    const lines = result.exitCode === 0 ? outputLines(result.stdout) : [];
    this.#show({
      ...base,
      lines,
      problem: problemOf(result, this.#o.timeoutMs ?? STATUS_LINE_TIMEOUT_MS),
      needsApproval: false,
      updatedAt: lines.length > 0 ? now : null,
    });
  }

  close(): void {
    this.#closed = true;
    if (this.#debounce !== null) clearTimeout(this.#debounce);
    if (this.#interval !== null) clearInterval(this.#interval);
    this.#debounce = null;
    this.#interval = null;
    this.#inFlight?.abort();
  }

  /** Keeps the `refreshInterval` timer in step with the setting. */
  #schedule(config: StatusLineConfig | null): void {
    const asked = config?.refreshInterval ?? null;
    // Kept in range here too: past a timer's limit, Node fires it about every millisecond.
    const seconds =
      asked === null || !Number.isFinite(asked)
        ? null
        : Math.min(Math.max(asked, 1), STATUS_LINE_MAX_REFRESH_SECONDS);
    if (seconds === this.#intervalSeconds) return;
    if (this.#interval !== null) clearInterval(this.#interval);
    this.#interval = null;
    this.#intervalSeconds = seconds;
    if (seconds !== null) {
      this.#interval = setInterval(() => void this.runNow(), seconds * 1000);
      // A timer alone never keeps the engine's process alive.
      this.#interval.unref?.();
    }
  }

  /**
   * Shows a result when what the line shows changed. When it is the same, the line is left as it
   * was, `updatedAt` included: a clock alone changing is not news, and every client would redraw.
   */
  #show(next: StatusLine | null): void {
    if (JSON.stringify(shown(next)) === JSON.stringify(shown(this.#current))) return;
    this.#current = next;
    this.#o.emit(next);
  }
}

/** What a client shows of a status line: all of it but when it was printed. */
function shown(line: StatusLine | null): Omit<StatusLine, "updatedAt"> | null {
  if (line === null) return null;
  const { updatedAt: _, ...rest } = line;
  return rest;
}

/** The lines to show: trailing blank lines dropped, at most `STATUS_LINE_MAX_LINES`. */
export function outputLines(stdout: string): string[] {
  const lines = stdout.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && (lines.at(-1) ?? "").trim() === "") lines.pop();
  return lines.slice(0, STATUS_LINE_MAX_LINES);
}

function problemOf(result: CommandRun, timeoutMs: number): string | null {
  if (result.startError !== null) {
    return `The status line command could not start: ${result.startError}`;
  }
  if (result.timedOut) {
    return `The status line command took longer than ${Math.round(timeoutMs / 1000)} seconds, so it was stopped.`;
  }
  if (result.exitCode !== 0) {
    return result.exitCode === null
      ? "The status line command was stopped."
      : `The status line command exited with code ${result.exitCode}.`;
  }
  return null;
}
