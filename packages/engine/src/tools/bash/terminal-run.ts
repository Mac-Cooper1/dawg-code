/**
 * Added (Phase 5, round 8): a foreground command run in a client's terminal (an ACP editor's,
 * ../../contracts/client-access.ts) instead of as a child process here, behind the same handle
 * Bash uses for a child, so its time limit, interrupt, output limits, sandbox report and result
 * are Bash's own.
 *
 * The client runs exactly what dawg would: the shell, `-c` and the script (the approved command,
 * dawg's working-directory report and, when the sandbox is on, its wrapper). Only what dawg adds
 * to its own environment goes with it. The output arrives once the command has ended: the
 * client shows it live meanwhile.
 */
import type { CommandTerminal, TerminalExit } from "../../contracts/client-access.ts";
import type { ExitInfo, OutputStream, ProcessHandle } from "../exec/process.ts";

/** A child process's handle, less the child. */
export type RunningCommand = Omit<ProcessHandle, "child">;

/** The variables in `env` that are not in `base` with the same value. */
export function addedEnvironment(
  env: NodeJS.ProcessEnv,
  base: NodeJS.ProcessEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && base[name] !== value) out[name] = value;
  }
  return out;
}

export function startInTerminal(
  terminal: CommandTerminal,
  command: {
    toolCallId: string;
    file: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
  },
  onOutput: (stream: OutputStream, text: string) => void,
  signal?: AbortSignal,
): RunningCommand {
  const started = terminal.start(command, signal);
  let killing: Promise<void> | null = null;
  const exited: Promise<ExitInfo> = started.then(
    async (run) => {
      const end: TerminalExit = await run.done;
      if (end.output !== "") onOutput("stdout", end.output);
      if (end.error !== undefined) return { code: null, signal: null, error: new Error(end.error) };
      return { code: end.code, signal: end.signal as NodeJS.Signals | null };
    },
    (error: unknown) => ({
      code: null,
      signal: null,
      error: error instanceof Error ? error : new Error(String(error)),
    }),
  );
  return {
    pid: undefined,
    exited,
    // The output comes with the end, so it is drained once the command has ended.
    drained: exited.then(() => undefined),
    terminate() {
      killing ??= started.then(
        async (run) => {
          await run.kill();
          await exited;
        },
        () => {},
      );
      return killing;
    },
    detachOutput() {},
    pauseOutput() {},
    resumeOutput() {},
  };
}
