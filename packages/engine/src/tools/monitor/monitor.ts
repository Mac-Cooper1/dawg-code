/**
 * The Monitor tool (tools reference, "Monitor tool"): runs a command in the background and hands
 * each line it prints to the model as it arrives (`hub.ts`), until a deadline.
 *
 * - Documented inputs: `description`, `timeout_ms` and `command`. The deadline is 5 minutes by
 *   default and at most 30, or 10 in a `dawg -p` run; at the deadline the command is stopped and
 *   the model gets one notice. A WebSocket watch (`ws`) is not supported here yet.
 * - It is a shell command as Bash runs one, judged before it starts by the same permission rules
 *   (Bash's command patterns, and rules naming Monitor), protected paths and sandbox: its
 *   permission subject is the same `command` subject. It runs in the shell's current directory,
 *   with no input and no terminal, in its own process group, inside the sandbox when that is on.
 *   Unlike Bash it cannot ask to run outside the sandbox.
 * - It is a background task like Bash's (`../bash/background.ts`): TaskStop, the app's Tasks pane
 *   and the end of the session stop it, and its full output goes to a file.
 */
import type { CommandDisplay } from "@dawg/protocol";
import type { PermissionSubject } from "../../contracts/permissions.ts";
import type {
  ToolContext,
  ToolDefinition,
  ToolOutput,
  ToolProbeContext,
} from "../../contracts/tools.ts";
import type { WrappedCommand } from "../../sandbox/runtime.ts";
import { displayForPlan, getSessionSandbox, type SandboxPlan } from "../../sandbox/session.ts";
import { scheduleRunnerOf } from "../../schedule/runner.ts";
import { type BackgroundTaskInfo, getBackgroundTasks } from "../bash/background.ts";
import { formatDuration, KILL_GRACE_MS, OUTPUT_FILE_CAP_BYTES } from "../bash/bash.ts";
import {
  buildShellEnv,
  envFilePrelude,
  findBash,
  getShellState,
  isDirectory,
  nextCommandCwd,
  sessionEnvFiles,
} from "../bash/shell.ts";
import { getMonitorHub, MAX_LINE_CHARS } from "./hub.ts";

export interface MonitorInput {
  description: string;
  command: string;
  timeout_ms?: number;
}

export const MONITOR_DEFAULT_TIMEOUT_MS = 5 * 60_000;
export const MONITOR_MAX_TIMEOUT_MS = 30 * 60_000;
/** Documented: at most 10 minutes in a non-interactive (`-p`) run. */
export const MONITOR_MAX_TIMEOUT_NON_INTERACTIVE_MS = 10 * 60_000;
/** The shortest deadline taken; anything shorter is raised to it. */
const MONITOR_MIN_TIMEOUT_MS = 1000;
/** A monitor that prints more than this is stopped: it is meant to print a little, often. */
const MONITOR_OUTPUT_LIMIT_BYTES = OUTPUT_FILE_CAP_BYTES;

const DESCRIPTION = `Run a shell command in the background and receive each line it prints as it arrives, while the conversation goes on: follow a log, poll a build or a pull request, watch for changes. Print one short line per event worth knowing and nothing else.
- It runs as Bash runs a command: same permission rules, sandbox and working directory; no input, no terminal.
- Lines arrive during your turns, or start a turn while the session is idle. Each is cut at ${MAX_LINE_CHARS} characters and bursts are summarised; all output is kept in a file.
- timeout_ms: the deadline, default ${MONITOR_DEFAULT_TIMEOUT_MS} (5 minutes), at most ${MONITOR_MAX_TIMEOUT_MS} (10 minutes when non-interactive). At the deadline it stops and you are told once. Stop it sooner with TaskStop.
- description: what is watched, in a few words.`;

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    description: { type: "string" },
    command: { type: "string" },
    timeout_ms: { type: "integer", minimum: 1 },
  },
  required: ["description", "command"],
  additionalProperties: false,
} as const;

export interface MonitorToolOptions {
  /** The bash binary to run commands with. Defaults to the first bash on the command's PATH. */
  bashPath?: string;
  /** Time between SIGINT and SIGKILL when the command is stopped. */
  killGraceMs?: number;
}

function errorOutput(message: string): ToolOutput {
  return { content: [{ type: "text", text: message }], isError: true };
}

function planFor(command: string, ctx: ToolProbeContext, cwd: string): SandboxPlan | null {
  const sandbox = getSessionSandbox(ctx.state);
  if (sandbox === null) return null;
  return sandbox.plan(command, false, cwd);
}

/** What the model is told when the command ends; null when it needs no word. */
function endNotice(info: BackgroundTaskInfo, timeoutMs: number): string | null {
  switch (info.stopReason) {
    case "time_limit":
      return `it reached its deadline (${formatDuration(timeoutMs)}) and was stopped. Start it again if you still need it.`;
    case "output_limit":
      return `it printed more than ${Math.round(MONITOR_OUTPUT_LIMIT_BYTES / 1024 / 1024)} MB and was stopped.`;
    case "requested":
    case "session_end":
      return null;
    default:
      if (info.exitCode !== null) return `the command exited with code ${info.exitCode}.`;
      return `the command ended${info.signal === null ? "" : ` (${info.signal})`}.`;
  }
}

export function createMonitorTool(options: MonitorToolOptions = {}): ToolDefinition<MonitorInput> {
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  return {
    name: "Monitor",
    description: DESCRIPTION,
    inputSchema: INPUT_SCHEMA,
    readOnly: false,

    permission(input: MonitorInput, ctx: ToolProbeContext): PermissionSubject {
      // Judged exactly as Bash judges the same command line (without dangerouslyDisableSandbox).
      const cwd = nextCommandCwd(ctx.state, ctx.cwd);
      const plan = planFor(input.command, ctx, cwd);
      if (plan === null) return { kind: "command", command: input.command, cwd };
      return {
        kind: "command",
        command: input.command,
        cwd,
        sandbox: plan.run === "refused" ? { run: "inside", autoAllow: false } : plan,
      };
    },

    async execute(input: MonitorInput, ctx: ToolContext): Promise<ToolOutput> {
      const command = input.command;
      if (!command.trim()) return errorOutput("The command is empty.");
      if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error("aborted");
      const description = input.description.replace(/\s+/g, " ").trim() || command.trim();
      const runner = scheduleRunnerOf(ctx.state);
      const max =
        runner !== null && !runner.interactive
          ? MONITOR_MAX_TIMEOUT_NON_INTERACTIVE_MS
          : MONITOR_MAX_TIMEOUT_MS;
      const asked = input.timeout_ms ?? MONITOR_DEFAULT_TIMEOUT_MS;
      const timeoutMs = Math.min(max, Math.max(MONITOR_MIN_TIMEOUT_MS, Math.floor(asked)));
      const notes: string[] = [];
      if (timeoutMs < asked) {
        notes.push(
          `The deadline asked for is longer than allowed here, so it is ${formatDuration(timeoutMs)}.`,
        );
      }

      const state = getShellState(ctx.state, ctx.cwd);
      if (!(await isDirectory(state.cwd))) {
        notes.push(
          `The previous working directory ${state.cwd} no longer exists, so the command runs in ${ctx.cwd}.`,
        );
        state.cwd = ctx.cwd;
      }
      const cwd = state.cwd;
      const env = buildShellEnv(process.env, ctx.env, cwd);
      const shell = options.bashPath ?? findBash(env.PATH);
      const plan = planFor(command, ctx, cwd);
      if (plan?.run === "refused") return errorOutput(plan.why);
      const session = plan === null ? null : getSessionSandbox(ctx.state);
      const prelude = envFilePrelude(sessionEnvFiles(ctx.state));
      let wrapped: WrappedCommand | null = null;
      if (plan?.run === "inside" && session !== null) {
        try {
          wrapped = await session.wrap({
            script: prelude + command,
            commandText: command,
            shell,
            cwd,
            workingDirectories: ctx.workingDirectories,
            signal: ctx.signal,
          });
        } catch (error) {
          if (ctx.signal.aborted) throw ctx.signal.reason ?? error;
          const detail = error instanceof Error ? error.message : String(error);
          return errorOutput(
            `The sandbox could not start, so the monitor did not start (${detail}).`,
          );
        }
      } else if (plan?.run === "outside" && plan.why === "unavailable") {
        const reason = session?.host.availability().reason ?? "The sandbox cannot run here.";
        notes.push(`${reason} The sandbox is on in the settings, so this monitor runs without it.`);
      }
      const outputPath = await ctx.saveOutput("monitor-output.txt", "").catch((error: unknown) => {
        wrapped?.release();
        throw error;
      });

      const tasks = getBackgroundTasks(ctx.state);
      const hub = getMonitorHub(ctx.state);
      const deadlineAt = Date.now() + timeoutMs;
      // Output can only arrive once the process runs, after `start` returns; kept just in case.
      let id: string | null = null;
      let early = "";
      const release = wrapped?.release;
      const info = tasks.start({
        ...(wrapped === null
          ? prelude === ""
            ? {}
            : { script: prelude + command }
          : { script: wrapped.command }),
        ...(release === undefined ? {} : { onEnded: release }),
        command,
        description,
        cwd,
        shell,
        env,
        outputPath,
        timeLimitMs: timeoutMs,
        killGraceMs,
        outputLimitBytes: MONITOR_OUTPUT_LIMIT_BYTES,
        monitor: { deadlineAt },
        onOutput: (chunk) => {
          if (id === null) early += chunk;
          else hub.push(id, chunk);
        },
      });
      id = info.id;
      hub.add({ taskId: info.id, description, outputPath, deadlineAt });
      if (early !== "") hub.push(info.id, early);
      const stopFollowing = tasks.onFinished((ended) => {
        if (ended.id !== info.id) return;
        stopFollowing();
        hub.end(info.id, endNotice(ended, timeoutMs));
      });

      const lines = [
        `Monitor started as task ${info.id}: ${description}.`,
        `Each line it prints reaches you as it arrives. It stops at its deadline, in ${formatDuration(timeoutMs)}; stop it sooner with TaskStop (task_id "${info.id}").`,
        `Every line is also written to ${outputPath}.`,
        ...notes,
      ];
      const display: CommandDisplay = {
        kind: "command",
        command,
        cwd,
        exitCode: null,
        durationMs: null,
        timedOut: false,
        interrupted: false,
        backgroundTaskId: info.id,
        outputPath,
        output: null,
        notes: [],
        ...(plan === null ? {} : { sandbox: displayForPlan(plan) }),
      };
      return { content: [{ type: "text", text: lines.join("\n") }], display };
    },
  };
}

export const monitorTool: ToolDefinition<MonitorInput> = createMonitorTool();
