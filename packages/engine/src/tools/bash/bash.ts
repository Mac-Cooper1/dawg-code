/**
 * The Bash tool: runs a command line with non-interactive bash.
 *
 * - Always bash (the first on the command's PATH, else /bin/bash), never the user's $SHELL: the
 *   permission engine judges command lines as bash, so they must run as bash.
 * - Standard input is /dev/null and there is no controlling terminal, so nothing can wait on a
 *   person. Each command gets its own process group, and stopping one (timeout, interrupt)
 *   sends SIGINT and then SIGKILL to that group and to every descendant.
 * - The working directory persists between calls; environment changes do not. As documented
 *   for Claude Code, a command that ends outside the working directories has the shell's
 *   directory reset to the project directory, and the result says so.
 * - Output is cleaned of terminal escapes, streamed live, and kept in bounded memory. Long
 *   output is cut to head and tail with the full text saved to a file.
 * - A foreground command that leaves processes behind still holding its output is followed by
 *   stopping them; detached leftovers are stopped with the session.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandDisplay } from "@dawg/protocol";
import type { PermissionSubject } from "../../contracts/permissions.ts";
import {
  DEFAULT_TOOL_LIMITS,
  type ToolContext,
  type ToolDefinition,
  type ToolOutput,
  type ToolProbeContext,
} from "../../contracts/tools.ts";
import { readInside } from "../../sandbox/inside.ts";
import { removeFolder } from "../../sandbox/remove-folder.ts";
import type { WrappedCommand } from "../../sandbox/runtime.ts";
import {
  confinedSandbox,
  displayForPlan,
  getSessionSandbox,
  type SandboxPlan,
  type SessionSandbox,
} from "../../sandbox/session.ts";
import { PERMISSION_ERROR } from "../../sandbox/violations.ts";
import { OutputCollector } from "../exec/output.ts";
import { delay, groupAlive, type OutputStream, spawnInGroup } from "../exec/process.ts";
import { EscapeStripper } from "../exec/terminal.ts";
import { getBackgroundTasks } from "./background.ts";
import {
  buildScript,
  buildShellEnv,
  envFilePrelude,
  findBash,
  getShellState,
  isDirectory,
  isInsideAny,
  nextCommandCwd,
  sessionEnvFiles,
  withPluginBins,
} from "./shell.ts";
import { addedEnvironment, type RunningCommand, startInTerminal } from "./terminal-run.ts";

export interface BashInput {
  command: string;
  timeout?: number;
  description?: string;
  run_in_background?: boolean;
  /** Added (Phase 4, sandbox): run outside the sandbox, after the person approves. */
  dangerouslyDisableSandbox?: boolean;
}

export interface BashToolOptions {
  /** The bash binary to run commands with. Defaults to the first bash on the command's PATH. */
  bashPath?: string;
  /** Time between SIGINT and SIGKILL when a command is stopped. */
  killGraceMs?: number;
  /** How long to wait for output pipes to close after the shell exits. */
  drainGraceMs?: number;
}

export const KILL_GRACE_MS = 2000;
const DRAIN_GRACE_MS = 300;
/** The overflow file for one foreground command holds at most this much (as documented). */
export const OUTPUT_FILE_CAP_BYTES = 64 * 1024 * 1024;
/** A command that prints more than this is stopped. */
export const OUTPUT_KILL_BYTES = 1024 * 1024 * 1024;
/** Live output sent as progress per call; the rest is still collected, just not streamed. */
const PROGRESS_MAX_CHARS = 1024 * 1024;
/** The longest time limit a background command can ask for. */
export const BACKGROUND_MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const limits = DEFAULT_TOOL_LIMITS;
const DESCRIPTION = `Run a shell command with bash and get back its output and exit code.

- Commands run in non-interactive bash with no input and no terminal. Write bash syntax; the bash may be an old version (3.2 on macOS), so avoid features newer than that, such as associative arrays (declare -A), mapfile, or case changes with ,, and ^^. Anything that waits for input, a password or an editor fails or ends at once, so use flags that avoid prompts (for example -y, --no-edit, -m "message").
- The working directory carries over between calls: after "cd src" the next command starts in src. If a command leaves the project's working directories, the directory is reset to the project directory. Environment variables, aliases and other shell state do not carry over.
- Quote paths that contain spaces.
- Standard output and standard error come back together, in the order they were printed. Very long output is cut to its beginning and end, and the full text is saved to a file whose path is given.
- timeout is in milliseconds: ${limits.bashDefaultTimeoutMs} (${limits.bashDefaultTimeoutMs / 60_000} minutes) by default, at most ${limits.bashMaxTimeoutMs} (${limits.bashMaxTimeoutMs / 60_000} minutes); a larger value is lowered to that. A command still running at its timeout is stopped.
- Set run_in_background for servers, watchers and other commands that keep running. The call returns at once with a task id and the path of a file that collects the output: read that file to check on the task, and stop it with TaskStop when it is no longer needed. Do not add "&" yourself. With run_in_background, timeout (up to ${BACKGROUND_MAX_TIMEOUT_MS} ms, 2 hours) stops the task after that long; without it the task runs until it ends or is stopped.
- description: a few words on what the command does, for example "Run the unit tests".
- To read, edit, create or search files, use the Read, Edit, Write, Glob and Grep tools rather than cat, sed, echo, find or grep.
- When the sandbox is on, commands can write only in the working directories and $TMPDIR and reach only the allowed hosts; the result says when the sandbox blocked something. Only then, and only if the command really needs it, set dangerouslyDisableSandbox to run it again outside the sandbox: the person is asked first. Otherwise leave it out.`;

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    command: { type: "string", description: "The command line to run." },
    timeout: {
      type: "integer",
      minimum: 1,
      // The background ceiling; a foreground command is lowered to the session's own maximum.
      maximum: BACKGROUND_MAX_TIMEOUT_MS,
      description: "Time limit in milliseconds.",
    },
    description: {
      type: "string",
      description: "What the command does, in a few words.",
    },
    run_in_background: {
      type: "boolean",
      description: "Start the command in the background and return at once.",
    },
    dangerouslyDisableSandbox: {
      type: "boolean",
      description:
        "Run outside the sandbox. Only after the sandbox blocked this command; the person is asked.",
    },
  },
  required: ["command"],
  additionalProperties: false,
} as const;

export function createBashTool(options: BashToolOptions = {}): ToolDefinition<BashInput> {
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const drainGraceMs = options.drainGraceMs ?? DRAIN_GRACE_MS;
  return {
    name: "Bash",
    description: DESCRIPTION,
    inputSchema: INPUT_SCHEMA,
    readOnly: false,

    permission(input: BashInput, ctx: ToolProbeContext): PermissionSubject {
      const cwd = nextCommandCwd(ctx.state, ctx.cwd);
      const plan = planFor(input, ctx, cwd);
      // A command the sandbox refuses to run is judged as if it ran inside: it never runs.
      if (plan === null) return { kind: "command", command: input.command, cwd };
      return {
        kind: "command",
        command: input.command,
        cwd,
        sandbox: plan.run === "refused" ? { run: "inside", autoAllow: false } : plan,
      };
    },

    async execute(input: BashInput, ctx: ToolContext): Promise<ToolOutput> {
      if (!input.command.trim()) return errorOutput("The command is empty.");
      if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error("aborted");
      const state = getShellState(ctx.state, ctx.cwd);
      const notes: string[] = [];
      if (!(await isDirectory(state.cwd))) {
        notes.push(
          `The previous working directory ${state.cwd} no longer exists, so the command ran in ${ctx.cwd}.`,
        );
        state.cwd = ctx.cwd;
      }
      const env = buildShellEnv(process.env, ctx.env, state.cwd);
      // The shell is found on the person's own PATH, before any plugin folder joins it.
      const shell = options.bashPath ?? findBash(env.PATH);
      // Round 9: the folders of the plugins' commands, after the person's own.
      env.PATH = withPluginBins(ctx.state, env.PATH);
      const plan = planFor(input, ctx, state.cwd);
      if (plan?.run === "refused") return errorOutput(plan.why);
      const sandbox = plan === null ? null : { plan, session: getSessionSandbox(ctx.state) };
      if (input.run_in_background) {
        return startInBackground(input, ctx, {
          shell,
          env,
          cwd: state.cwd,
          killGraceMs,
          notes,
          sandbox,
        });
      }
      return runInForeground(input, ctx, { shell, env, killGraceMs, drainGraceMs, notes, sandbox });
    },
  };
}

export const bashTool: ToolDefinition<BashInput> = createBashTool();

/** Where a call runs with respect to the session's sandbox; null when the sandbox is off. */
function planFor(input: BashInput, ctx: ToolProbeContext, cwd: string): SandboxPlan | null {
  const sandbox = getSessionSandbox(ctx.state);
  if (sandbox === null) return null;
  return sandbox.plan(input.command, input.dangerouslyDisableSandbox === true, cwd);
}

/** The session's sandbox and where this call runs; null when the sandbox is off. */
type CallSandbox = { plan: SandboxPlan; session: SessionSandbox | null } | null;

/** The sandbox the call runs inside, or null when it runs without one. */
function insideSandbox(sandbox: CallSandbox): SessionSandbox | null {
  return sandbox !== null && sandbox.plan.run === "inside" ? sandbox.session : null;
}

/** How long to wait for the system's sandbox log to report a refusal a command printed. */
const VIOLATION_WAIT_MS = 600;

async function runInForeground(
  input: BashInput,
  ctx: ToolContext,
  run: {
    shell: string;
    env: NodeJS.ProcessEnv;
    killGraceMs: number;
    drainGraceMs: number;
    notes: string[];
    sandbox: CallSandbox;
  },
): Promise<ToolOutput> {
  const state = getShellState(ctx.state, ctx.cwd);
  const runCwd = state.cwd;
  const timeoutMs = clampTimeout(
    input.timeout,
    ctx.limits.bashDefaultTimeoutMs,
    ctx.limits.bashMaxTimeoutMs,
  );
  const inside = insideSandbox(run.sandbox);
  if (inside !== null) {
    try {
      await inside.host.start();
    } catch (error) {
      return errorOutput(sandboxStartFailure(error, inside));
    }
  }
  // A sandboxed shell can write only to the sandbox's temp folder, so its scratch lives there.
  // Phase 6, milestone 3: a dawg's, in its own.
  const scratchRoot = inside?.tempFolder() ?? tmpdir();
  const scratch = await mkdtemp(path.join(scratchRoot, "dawg-shell-"));
  const cwdFile = path.join(scratch, "cwd");
  const started = Date.now();
  let wrapped: WrappedCommand | null = null;

  let timedOut = false;
  let interrupted = false;
  let outputLimited = false;
  let leftoversStopped = false;
  let leftoversDetached = false;
  let progressChars = 0;
  let progressCapped = false;

  try {
    let stopNow: () => void = () => {};
    let pause: () => void = () => {};
    let resume: () => void = () => {};
    const collector = new OutputCollector({
      maxChars: ctx.limits.bashMaxOutputChars,
      fileCapBytes: OUTPUT_FILE_CAP_BYTES,
      createFile: (initial) => ctx.saveOutput("bash-output.txt", initial),
      limitBytes: OUTPUT_KILL_BYTES,
      onLimit: () => {
        outputLimited = true;
        stopNow();
      },
      pause: () => pause(),
      resume: () => resume(),
    });
    const strippers: Record<OutputStream, EscapeStripper> = {
      stdout: new EscapeStripper(),
      stderr: new EscapeStripper(),
    };
    // Round 5: the session's CLAUDE_ENV_FILE files run first (../../hooks).
    let script = envFilePrelude(sessionEnvFiles(ctx.state)) + buildScript(input.command, cwdFile);
    if (inside !== null) {
      try {
        wrapped = await inside.wrap({
          script,
          commandText: input.command,
          shell: run.shell,
          cwd: runCwd,
          workingDirectories: ctx.workingDirectories,
          signal: ctx.signal,
        });
      } catch (error) {
        if (ctx.signal.aborted) throw ctx.signal.reason ?? error;
        await collector.finish();
        return errorOutput(sandboxStartFailure(error, inside));
      }
      script = wrapped.command;
    }
    const onOutput = (stream: OutputStream, text: string) => {
      const clean = strippers[stream].push(text);
      if (!clean) return;
      collector.push(clean);
      if (progressChars < PROGRESS_MAX_CHARS) {
        progressChars += clean.length;
        ctx.progress({ kind: "output", stream, text: clean });
      } else if (!progressCapped) {
        progressCapped = true;
        ctx.progress({
          kind: "status",
          message: "Live output is no longer shown; it is still being collected.",
        });
      }
    };
    // Round 8: in the terminal a client lends (an ACP editor's), the same argv, else here.
    const handle: RunningCommand =
      ctx.terminal === undefined
        ? spawnInGroup(run.shell, ["-c", script], { cwd: runCwd, env: run.env, onOutput })
        : startInTerminal(
            ctx.terminal,
            {
              toolCallId: ctx.toolCallId,
              file: run.shell,
              args: ["-c", script],
              cwd: runCwd,
              env: addedEnvironment(run.env, process.env),
            },
            onOutput,
            ctx.signal,
          );
    stopNow = () => void handle.terminate(run.killGraceMs);
    pause = () => handle.pauseOutput();
    resume = () => handle.resumeOutput();

    const timer = setTimeout(() => {
      timedOut = true;
      stopNow();
    }, timeoutMs);
    const onAbort = () => {
      interrupted = true;
      stopNow();
    };
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    // An interrupt that arrived while the command was being set up fired before this listener
    // existed, and an abort event is never repeated.
    if (ctx.signal.aborted) onAbort();

    let exit: Awaited<typeof handle.exited>;
    try {
      exit = await handle.exited;
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
    }
    if (exit.error) {
      await collector.finish();
      // A client's terminal says in its own words what went wrong.
      return errorOutput(
        ctx.terminal === undefined
          ? `Could not start the shell (${run.shell}): ${exit.error.message}`
          : exit.error.message,
      );
    }

    const stopped = timedOut || interrupted || outputLimited;
    const drainedInTime = await Promise.race([
      handle.drained.then(() => true),
      delay(run.drainGraceMs).then(() => false),
    ]);
    if (!drainedInTime) {
      // Something the command started is still running and holding its output open.
      if (!stopped) leftoversStopped = true;
      await handle.terminate(run.killGraceMs);
      const drainedAfterKill = await Promise.race([
        handle.drained.then(() => true),
        delay(500).then(() => false),
      ]);
      if (!drainedAfterKill) {
        // A process that left the tree before it could be found still holds the output.
        handle.detachOutput();
        leftoversDetached = true;
      }
    }
    if (stopped) {
      await handle.terminate(run.killGraceMs);
    } else if (handle.pid !== undefined && groupAlive(handle.pid)) {
      // Detached from the output (nohup and the like): left running, stopped with the session.
      // Review fix (round 8): listed as a background command, so it can be seen and stopped.
      const left = getBackgroundTasks(ctx.state).adoptLeftoverGroup(handle.pid, run.killGraceMs, {
        command: input.command,
        cwd: runCwd,
      });
      if (left !== undefined) {
        run.notes.push(
          `The command left processes running. They are listed as background task ${left.id}, stopped with the session; stop them sooner with TaskStop.`,
        );
      }
    }
    strippers.stdout.flush();
    strippers.stderr.flush();
    const collected = await collector.finish();
    wrapped?.release();

    const cwdNote = await updateCwd(cwdFile, ctx);
    if (cwdNote) run.notes.push(cwdNote);

    const durationMs = Date.now() - started;
    // The sentences added for the model after the output. The display carries them too, apart
    // from the exit code line, which it has as a number.
    const notes: string[] = [];
    let exitLine: string | null = null;
    if (timedOut) {
      notes.push(`The command did not finish within ${formatDuration(timeoutMs)} and was stopped.`);
    } else if (interrupted) {
      notes.push("The command was interrupted.");
    } else if (outputLimited) {
      notes.push("The command printed more than 1 GiB of output and was stopped.");
    } else if (exit.signal) {
      notes.push(`The command was ended by ${exit.signal}.`);
    } else if (exit.code !== 0) {
      exitLine = `Exit code ${exit.code}`;
    }
    if (collected.truncated) {
      if (collected.outputPath) {
        const extent = collected.fileTruncated
          ? `The first ${OUTPUT_FILE_CAP_BYTES / (1024 * 1024)} MiB of it are saved in`
          : "The full output is saved in";
        notes.push(
          `The output was ${collected.totalChars.toLocaleString("en-US")} characters, so only its beginning and end are shown. ${extent} ${collected.outputPath}.`,
        );
      } else {
        notes.push(
          `The output was ${collected.totalChars.toLocaleString("en-US")} characters, so only its beginning and end are shown. It could not be saved (${collected.fileError ?? "unknown error"}).`,
        );
      }
    }
    if (leftoversStopped) {
      notes.push(
        leftoversDetached
          ? "The command left processes running that kept its output open. Those that could be found were stopped; output from any others is no longer collected. Use run_in_background for servers and other long-running commands."
          : "The command left processes running that kept its output open, so they were stopped. Use run_in_background for servers and other long-running commands.",
      );
    }
    notes.push(...run.notes);

    const body = collected.text.replace(/\n+$/, "");
    let sandboxDisplay = displayForPlan(run.sandbox?.plan ?? null);
    const modelNotes: string[] = [];
    if (inside !== null && wrapped !== null) {
      const failed = timedOut || interrupted || exit.signal !== null || exit.code !== 0;
      const commandId = wrapped.commandId;
      if (PERMISSION_ERROR.test(body)) {
        // The system's sandbox log can arrive just after the command ends: wait until it has
        // said something and then gone quiet, for a moment at most.
        const until = Date.now() + VIOLATION_WAIT_MS;
        let seen = inside.host.violations(commandId).length;
        let quiet = 0;
        while (Date.now() < until && (seen === 0 || quiet < 2)) {
          await delay(50);
          const now = inside.host.violations(commandId).length;
          quiet = now === seen ? quiet + 1 : 0;
          seen = now;
        }
      }
      const outcome = inside.outcome({
        commandId,
        commandText: input.command,
        failed,
        output: body,
      });
      sandboxDisplay = outcome.display;
      // For the model only: the card shows what was blocked from `display.sandbox`.
      modelNotes.push(...outcome.notes);
    } else if (run.sandbox?.plan.run === "outside" && run.sandbox.plan.why === "unavailable") {
      notes.push(unavailableNote(run.sandbox.session));
    }
    const footerText = [...(exitLine === null ? [] : [exitLine]), ...notes, ...modelNotes].join(
      "\n",
    );
    const text = body
      ? footerText
        ? `${body}\n\n${footerText}`
        : body
      : footerText || "(no output)";
    const exitCode = timedOut || interrupted || outputLimited || exit.signal ? null : exit.code;
    const display: CommandDisplay = {
      kind: "command",
      command: input.command,
      cwd: runCwd,
      exitCode,
      durationMs,
      timedOut,
      interrupted,
      backgroundTaskId: null,
      outputPath: collected.truncated ? collected.outputPath : null,
      output: body,
      notes,
      ...(sandboxDisplay === undefined ? {} : { sandbox: sandboxDisplay }),
    };
    return {
      content: [{ type: "text", text }],
      isError: exitCode !== 0,
      display,
    };
  } finally {
    wrapped?.release();
    await tidyScratch(scratch, inside !== null);
  }
}

/** How long a command's result waits for its scratch folder to go. */
const TIDY_MS = 5_000;

/**
 * The scratch folder goes with its command. A sandboxed one may write in it, and so may what it left
 * running: it is removed as ../../sandbox/remove-folder.ts says, and whatever cannot be removed goes
 * with the sandbox's temp folder it is in. It never costs the command its result.
 */
async function tidyScratch(scratch: string, sandboxed: boolean): Promise<void> {
  if (!sandboxed) {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    removeFolder(path.dirname(scratch), path.basename(scratch)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TIDY_MS);
    }),
  ]);
  clearTimeout(timer);
}

/** Why a sandboxed command could not start, for the model. */
function sandboxStartFailure(error: unknown, sandbox: SessionSandbox): string {
  const detail = error instanceof Error ? error.message : String(error);
  const retry = sandbox.settings().allowUnsandboxedCommands
    ? " To run it anyway, run it again with dangerouslyDisableSandbox set to true; the person is asked first."
    : "";
  return `The sandbox could not start, so the command did not run (${detail}).${retry}`;
}

/** Said when the sandbox is on but cannot run here, and commands run without it. */
function unavailableNote(sandbox: SessionSandbox | null): string {
  const reason = sandbox?.host.availability().reason ?? "The sandbox cannot run here.";
  return `${reason} The sandbox is on in the settings, so this command ran without it.`;
}

/** Reads where the shell ended up and decides where the next command starts. */
async function updateCwd(cwdFile: string, ctx: ToolContext): Promise<string | null> {
  const state = getShellState(ctx.state, ctx.cwd);
  // Phase 6, milestone 3 (review): a dawg's commands could put a link in its place; it is read in
  // the sandbox, as they would read it.
  const inside = confinedSandbox(ctx);
  const read =
    inside === null
      ? readFile(cwdFile, "utf8")
      : readInside(inside, cwdFile).then((bytes) => bytes.toString("utf8"));
  const reported = (await read.catch(() => "")).replace(/\n$/, "");
  // No report (the shell was killed, or replaced itself with exec): the directory is unchanged.
  if (!reported || !path.isAbsolute(reported)) return null;
  if (!(await isDirectory(reported))) {
    state.cwd = ctx.cwd;
    return `The working directory ${reported} no longer exists, so the shell is back in ${ctx.cwd}.`;
  }
  if (!(await isInsideAny(reported, ctx.workingDirectories))) {
    state.cwd = ctx.cwd;
    return `The command ended in ${reported}, outside the working directories, so the shell's working directory was reset to ${ctx.cwd}.`;
  }
  state.cwd = reported;
  return null;
}

async function startInBackground(
  input: BashInput,
  ctx: ToolContext,
  run: {
    shell: string;
    env: NodeJS.ProcessEnv;
    cwd: string;
    killGraceMs: number;
    notes: string[];
    sandbox: CallSandbox;
  },
): Promise<ToolOutput> {
  const { shell, env, cwd, killGraceMs, notes } = run;
  const tasks = getBackgroundTasks(ctx.state);
  const inside = insideSandbox(run.sandbox);
  // Round 5: the session's CLAUDE_ENV_FILE files run first (../../hooks).
  const prelude = envFilePrelude(sessionEnvFiles(ctx.state));
  let wrapped: WrappedCommand | null = null;
  if (inside !== null) {
    try {
      wrapped = await inside.wrap({
        script: prelude + input.command,
        commandText: input.command,
        shell,
        cwd,
        workingDirectories: ctx.workingDirectories,
        signal: ctx.signal,
      });
    } catch (error) {
      if (ctx.signal.aborted) throw ctx.signal.reason ?? error;
      return errorOutput(sandboxStartFailure(error, inside));
    }
  } else if (run.sandbox?.plan.run === "outside" && run.sandbox.plan.why === "unavailable") {
    notes.push(unavailableNote(run.sandbox.session));
  }
  const outputPath = await ctx.saveOutput("bash-background.txt", "").catch((error: unknown) => {
    wrapped?.release();
    throw error;
  });
  const timeLimitMs =
    input.timeout !== undefined && input.timeout > 0
      ? Math.min(Math.floor(input.timeout), BACKGROUND_MAX_TIMEOUT_MS)
      : undefined;
  const release = wrapped?.release;
  const info = tasks.start({
    ...(wrapped === null
      ? prelude === ""
        ? {}
        : { script: prelude + input.command }
      : { script: wrapped.command }),
    ...(release === undefined ? {} : { onEnded: release }),
    command: input.command,
    description: input.description?.trim() || null,
    cwd,
    shell,
    env,
    outputPath,
    timeLimitMs,
    killGraceMs,
    outputLimitBytes: OUTPUT_KILL_BYTES,
  });
  const lines = [
    `Started in the background as task ${info.id}.`,
    `Its output is being written to ${outputPath}. Read that file to check on it.`,
    `Stop it with TaskStop (task_id "${info.id}") when it is no longer needed.`,
  ];
  if (timeLimitMs !== undefined) {
    lines.push(`It will be stopped if it is still running after ${formatDuration(timeLimitMs)}.`);
  }
  lines.push(...notes);
  const display: CommandDisplay = {
    kind: "command",
    command: input.command,
    cwd,
    exitCode: null,
    durationMs: null,
    timedOut: false,
    interrupted: false,
    backgroundTaskId: info.id,
    outputPath,
    // Nothing printed yet; the client follows the task through its output file.
    output: null,
    notes: [],
    ...(run.sandbox === null ? {} : { sandbox: displayForPlan(run.sandbox.plan) }),
  };
  return { content: [{ type: "text", text: lines.join("\n") }], display };
}

function clampTimeout(requested: number | undefined, fallback: number, max: number): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return Math.min(fallback, max);
  }
  return Math.min(Math.floor(requested), Math.max(max, 1));
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 120) return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} seconds`;
  const minutes = seconds / 60;
  return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} minutes`;
}

function errorOutput(message: string): ToolOutput {
  return { content: [{ type: "text", text: message }], isError: true };
}
