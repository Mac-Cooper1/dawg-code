/**
 * A watch command (Phase 6, milestone 18): a Monitor the runner keeps going. The person said yes to
 * this exact command on its card; it runs in the dawg's sandbox, as its commands do, in its home,
 * with no input and no terminal, in a process group of its own (../tools/exec), and every line it
 * prints is something that happened.
 *
 * - **Judged before each start** (./trigger-place.ts): a deny rule, or a sandbox that cannot run,
 *   and it does not start. The yes is for this command and is never asked for again.
 * - **Its lines** are what it prints on its standard output, cut as a monitor's are
 *   (../tools/monitor/hub.ts). What it says on its error stream starts nothing: a command that
 *   fails would otherwise start a run each time it is started again. The last of it is shown to the
 *   person when the command keeps ending.
 * - **A command that ends is started again** after a wait that grows (`WAITS_MS`); one that ran a
 *   while first starts over with the shortest. From the third time in a row it says that it keeps
 *   ending, with how, and when it is started next.
 * - **One that never stops printing** is read at most `BYTES_PER_LOOK` a look; then its output is
 *   left unread, so it waits too.
 * - Stopped with everything it started: SIGINT, then SIGKILL. First its sandbox reaches no host any
 *   more, as when a grant is taken back.
 * - **Nothing it started outlives it,** whatever group or session that made for itself: its sandbox
 *   has a mark (../sandbox/marks.ts), another at each start, and all that carries it is stopped when
 *   the command ends and when it is stopped. Until it is certain that nothing is left, it is not
 *   started again, and says so; nor is it ever where this Mac cannot be asked. The mark is written
 *   down before it starts (./trigger-running.ts), for a dawg-code that is killed.
 */

import { randomUUID } from "node:crypto";
import { holdMark, type Searched, sandboxMark } from "../sandbox/marks.ts";
import type { WrappedCommand } from "../sandbox/runtime.ts";
import type { Happened } from "../schedule/durable-trigger.ts";
import { KILL_GRACE_MS } from "../tools/bash/bash.ts";
import { buildShellEnv, findBash } from "../tools/bash/shell.ts";
import { type ProcessHandle, spawnInGroup } from "../tools/exec/process.ts";
import { EscapeStripper } from "../tools/exec/terminal.ts";
import { LineCutter } from "../tools/monitor/hub.ts";
import { Gathering, writtenLine } from "./trigger-happened.ts";
import type { TriggerPlace } from "./trigger-place.ts";
import type { RunningCommand, RunningCommands } from "./trigger-running.ts";
import { TRIGGERS } from "./words.ts";

/** How long a command that ended waits before it is started again, the longest for ever after. */
export const WAITS_MS = [5_000, 15_000, 60_000, 5 * 60_000, 15 * 60_000] as const;
/** A command that ran this long first starts over with the shortest wait. */
export const RAN_A_WHILE_MS = 10 * 60_000;
/** How long until what it may have left running is looked for again. */
const LEFT_MS = 60_000;
/** From this many ends in a row it is said to keep ending. */
const KEEPS_ENDING = 3;
/** What is read of its output between two looks. */
export const BYTES_PER_LOOK = 256 * 1024;
/** Quiet this long, its lines make a run; or this long after the first of them, quiet or not. */
export const COMMAND_QUIET_MS = 2_000;
export const COMMAND_MOST_MS = 30_000;

/** How what carries some marks is found and stopped: `stopMarked`, or a test's. */
export type Search = (
  marks: readonly string[],
  since: number | "now",
) => Promise<Pick<Searched, "clear" | "last">>;

export interface CommandWatchOptions {
  command: string;
  place: TriggerPlace;
  now(): number;
  /** What its sandbox is marked with beside its own mark, as every one of the data root's is. */
  rootMark: string;
  /** Where its mark is written down while anything of it may run. */
  running: Pick<RunningCommands, "add" | "remove">;
  /** Stops whatever carries these marks (../sandbox/marks.ts, `stopMarked`). */
  search: Search;
}

export class CommandWatch {
  readonly #o: CommandWatchOptions;
  readonly #gathered = new Gathering();
  #process: ProcessHandle | null = null;
  /** What its sandbox lent it: the hosts it reaches, let go when it ends. */
  #wrapped: WrappedCommand | null = null;
  /** It is being started, or stopped. */
  #starting: Promise<void> | null = null;
  #startedAt = 0;
  #ends = 0;
  /** When it is started next; null while it runs. */
  #nextAt: number | null = 0;
  /** Why it does not run, when that is no end of its own. */
  #refused: string | null = null;
  #how = "";
  #said = "";
  #read = 0;
  #closed = false;
  /** The last start's mark, until it is certain that nothing of it is left. */
  #left: RunningCommand | null = null;
  #going: Promise<void> | null = null;

  constructor(options: CommandWatchOptions) {
    this.#o = options;
  }

  get running(): boolean {
    return this.#process !== null;
  }

  /** What it started that may still run; null when nothing does. To be asked once it is closed. */
  get left(): RunningCommand | null {
    return this.#left;
  }

  /** Why it does not run now, or that it keeps ending, for the person; null when there is nothing. */
  problem(): string | null {
    if (this.#refused !== null) return this.#refused;
    if (this.#ends === 0) return null;
    const next = this.#nextAt;
    if (this.#ends >= KEEPS_ENDING) {
      return TRIGGERS.commandKeepsEnding(this.#ends, this.#how, next, this.said);
    }
    return next === null ? null : TRIGGERS.commandEnded(this.#how, next);
  }

  /** One look: started when its time has come, and read on when it waited. */
  look(now: number): void {
    if (this.#closed) return;
    if (this.#read > BYTES_PER_LOOK) this.#process?.resumeOutput();
    this.#read = 0;
    if (this.#process !== null || this.#starting !== null) return;
    if (this.#nextAt === null || now < this.#nextAt) return;
    this.#starting = this.#start()
      .catch((error: unknown) => {
        this.#ended(TRIGGERS.couldNotStart(error instanceof Error ? error.message : String(error)));
      })
      .finally(() => {
        this.#starting = null;
      });
  }

  async #start(): Promise<void> {
    const { place, command, now } = this.#o;
    const home = place.confinement.home;
    const refused = place.commandProblem(command) ?? place.sandboxProblem();
    const plan = refused === null ? place.sandbox.plan(command, false, home) : null;
    if (refused !== null || plan === null || plan.run !== "inside") {
      // Looked at again with the shortest wait: the sandbox, or a rule, may be back.
      this.#refused = refused ?? (plan?.run === "refused" ? plan.why : TRIGGERS.noSandbox(""));
      this.#nextAt = now() + WAITS_MS[0];
      return;
    }
    const mark = sandboxMark("command", randomUUID());
    const gone = await this.#stopLeft();
    // Nothing has this mark yet: this says whether what it will start can be found again, and the
    // number that all of it will be above.
    const { clear, last } = gone ? await this.#o.search([mark], "now") : { clear: false, last: 0 };
    if (this.#closed) return;
    if (!clear) {
      this.#refused = gone ? TRIGGERS.cannotFind : TRIGGERS.leftRunning;
      this.#nextAt = now() + LEFT_MS;
      return;
    }
    this.#refused = null;
    const env = buildShellEnv(process.env, {}, home);
    const shell = findBash(env.PATH);
    const wrapped = await place.sandbox.wrap({
      script: command,
      commandText: command,
      shell,
      cwd: home,
      workingDirectories: [home],
      env,
      marks: [mark, this.#o.rootMark],
    });
    // Where the sandbox ends with all in it (Linux), there is nothing to write down.
    const left = last > 0 ? { mark, since: last } : null;
    try {
      if (left !== null && !this.#closed) await this.#o.running.add(left);
    } catch (error) {
      wrapped.release();
      throw error;
    }
    if (this.#closed) {
      wrapped.release();
      if (left !== null) await this.#o.running.remove([mark]).catch(() => {});
      return;
    }
    this.#said = "";
    this.#nextAt = null;
    this.#startedAt = now();
    const lines = new LineCutter((line) => {
      // A tab is room between words here, not something hidden.
      const text = line.replace(/\t/g, "  ").trimEnd();
      if (text !== "") this.#gathered.add(text, now());
    });
    const strippers = { stdout: new EscapeStripper(), stderr: new EscapeStripper() };
    const started = spawnInGroup(shell, ["-c", wrapped.command], {
      cwd: home,
      env,
      onOutput: (stream, text) => {
        if (this.#process !== started || this.#closed) return;
        this.#read += Buffer.byteLength(text);
        if (this.#read > BYTES_PER_LOOK) started.pauseOutput();
        const clean = strippers[stream].push(text);
        if (stream === "stderr") this.#said = (this.#said + clean).slice(-2_000);
        else lines.push(clean);
      },
    });
    this.#left = left;
    if (left !== null) holdMark(left.mark, left.since);
    this.#process = started;
    this.#wrapped = wrapped;
    void started.exited.then(async (exit) => {
      // What it printed last is read before its end is told, unless something holds its output.
      started.resumeOutput();
      await Promise.race([started.drained, wait(500)]);
      if (this.#process !== started) return;
      lines.end();
      await this.#letGo(started);
      if (this.#closed) return;
      this.#ended(
        exit.error !== undefined
          ? TRIGGERS.couldNotStart(exit.error.message)
          : exit.code === null
            ? TRIGGERS.endedBy(exit.signal ?? "a signal")
            : TRIGGERS.exitCode(exit.code),
      );
    });
  }

  #ended(how: string): void {
    const now = this.#o.now();
    if (this.#startedAt > 0 && now - this.#startedAt >= RAN_A_WHILE_MS) this.#ends = 0;
    this.#ends += 1;
    this.#how = how;
    const wait = WAITS_MS[Math.min(this.#ends, WAITS_MS.length) - 1] as number;
    this.#nextAt = now + (this.#left === null ? wait : Math.max(wait, LEFT_MS));
  }

  /** Whatever the command left running goes with it. */
  #letGo(started: ProcessHandle, graceMs = KILL_GRACE_MS): Promise<void> {
    this.#going ??= this.#goes(started, graceMs).finally(() => {
      this.#going = null;
    });
    return this.#going;
  }

  async #goes(started: ProcessHandle, graceMs: number): Promise<void> {
    await started.terminate(graceMs).catch(() => {});
    // What made a session of its own is no one's child any more: found by its sandbox.
    if (!(await this.#stopLeft())) this.#refused = TRIGGERS.leftRunning;
    // It runs until then, so whoever asks never sees it neither running nor ended.
    if (this.#process !== started) return;
    this.#process = null;
    started.detachOutput();
    this.#wrapped?.release();
    this.#wrapped = null;
  }

  /** Stops what the last start left running; false while it is not certain that nothing is. */
  async #stopLeft(): Promise<boolean> {
    const left = this.#left;
    if (left === null) return true;
    const { clear } = await this.#o.search([left.mark], left.since);
    if (!clear) return false;
    this.#left = null;
    // Still written down, it is looked for once more at the next launch, and not found.
    await this.#o.running.remove([left.mark]).catch(() => {});
    return true;
  }

  /**
   * Stops the command for good. What it printed and no run was given stays to be taken. `graceMs`:
   * how long it may take to end by itself.
   */
  async close(graceMs = KILL_GRACE_MS): Promise<void> {
    this.#closed = true;
    await this.#starting?.catch(() => {});
    const running = this.#process;
    if (running === null) return;
    if (this.#wrapped !== null) {
      this.#o.place.sandbox.host.dropHosts(this.#wrapped.commandId);
    }
    await this.#letGo(running, graceMs);
  }

  settled(now: number): boolean {
    const gathered = this.#gathered;
    if (gathered.empty) return false;
    return now - gathered.lastAt >= COMMAND_QUIET_MS || now - gathered.firstAt >= COMMAND_MOST_MS;
  }

  take(): Happened | null {
    return this.#gathered.take();
  }

  /** The last line of what it said on its error stream, written out; "" when it said nothing. */
  get said(): string {
    return writtenLine((this.#said.trim().split("\n").at(-1) ?? "").slice(0, 300));
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}
