/**
 * The editor's terminals as a session's command terminal (round 8): when the editor advertises
 * `terminal`, Bash runs a foreground command through `terminal/create`, with the terminal shown
 * in the tool call (the editor shows its output live), then `terminal/wait_for_exit` and
 * `terminal/output`; `terminal/kill` at the time limit or on cancel; `terminal/release` always.
 *
 * The engine decided first, exactly as for a command it runs itself: the same permission
 * decision, and the same sandbox when it is on. The editor gets the argv dawg would spawn (the
 * shell, `-c`, and the approved command in dawg's script, the sandbox's wrapper included), the
 * working directory, and only the variables dawg adds to its own environment. Background
 * commands, Monitor, hooks and status lines run here, as before.
 *
 * What comes back is bounded: the editor keeps at most `OUTPUT_BYTE_LIMIT` bytes (and anything
 * longer is cut here to its end), and Bash then cuts what reaches the model as it cuts any
 * command's output. A malformed answer, an error, or no answer in time fails the call with a
 * sentence; once a command was told to stop, it is waited on for `KILL_WAIT_MS` at most.
 */
import type { AgentContext } from "@agentclientprotocol/sdk/unstable";
import type { CommandTerminal, TerminalExit } from "@dawg/engine";
import { askEditor, editorReason } from "./files.ts";

/** Bytes of a command's output the editor keeps (the last ones). */
export const OUTPUT_BYTE_LIMIT = 1024 * 1024;
/** How long the editor has to answer anything but the wait for a command to end. */
const TERMINAL_REQUEST_MS = 30_000;
/** How long a command told to stop is waited on before dawg stops waiting. */
const KILL_WAIT_MS = 10_000;
/** Longest terminal id taken from the editor. */
const MAX_TERMINAL_ID = 1_000;

export interface EditorTerminalDeps {
  acp: AgentContext;
  sessionId: string;
  /** Shows the terminal in the tool call the editor was shown for it. */
  show: (toolCallId: string, terminalId: string) => void;
  log: (line: string) => void;
  /** For tests. */
  requestMs?: number;
  killWaitMs?: number;
}

/** The exit the editor reported, or null when its answer was not one. */
function exitFrom(reply: unknown): { code: number | null; signal: string | null } | null {
  if (reply === null || typeof reply !== "object") return null;
  const { exitCode, signal } = reply as { exitCode?: unknown; signal?: unknown };
  const code = exitCode ?? null;
  const sig = signal ?? null;
  if (code !== null && !(typeof code === "number" && Number.isSafeInteger(code))) return null;
  if (sig !== null && !(typeof sig === "string" && /^[A-Za-z0-9_+-]{1,32}$/.test(sig))) return null;
  return { code, signal: sig };
}

/** At most the last `limit` bytes of `text`, starting on a whole character. */
function lastBytes(text: string, limit: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  let start = bytes.length - limit;
  // Continuation bytes are 10xxxxxx: move on to the next character's first byte.
  while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

/** The command's output from the editor's answer, bounded, with a line where it was cut. */
function outputFrom(reply: unknown): string {
  const output =
    reply !== null && typeof reply === "object" ? (reply as { output?: unknown }).output : null;
  if (typeof output !== "string") return "[The editor did not return the command's output.]\n";
  const truncated = (reply as { truncated?: unknown }).truncated === true;
  const kept = lastBytes(output, OUTPUT_BYTE_LIMIT);
  if (!truncated && kept === output) return output;
  return `[The editor kept only the last ${OUTPUT_BYTE_LIMIT / (1024 * 1024)} MiB of the output; what came before is not shown.]\n${kept}`;
}

/** The terminal id in the editor's answer to `terminal/create`, or null when it has none. */
function terminalIdFrom(reply: unknown): string | null {
  const id =
    reply !== null && typeof reply === "object"
      ? (reply as { terminalId?: unknown }).terminalId
      : null;
  return typeof id === "string" && id !== "" && id.length <= MAX_TERMINAL_ID ? id : null;
}

const INTERRUPTED = "The command was not run: the turn was interrupted.";

export function editorTerminal(deps: EditorTerminalDeps): CommandTerminal {
  const { acp, sessionId, log } = deps;
  const ms = deps.requestMs ?? TERMINAL_REQUEST_MS;
  const killWaitMs = deps.killWaitMs ?? KILL_WAIT_MS;

  /** A terminal the editor made after dawg stopped waiting: stopped and released. */
  const stopLate = async (terminalId: string): Promise<void> => {
    const ids = { sessionId, terminalId };
    log(`The editor started terminal ${terminalId} after dawg stopped waiting: stopping it.`);
    await askEditor(acp, "terminal/kill", ids, { ms }).catch(() => {});
    await askEditor(acp, "terminal/release", ids, { ms }).catch((error: unknown) =>
      log(`The editor did not release terminal ${terminalId}: ${editorReason(error)}`),
    );
  };

  return {
    async start(command, signal) {
      if (signal?.aborted === true) throw new Error(INTERRUPTED);
      // Not given up on with the request (review fix): an editor that answers after dawg stopped
      // waiting may have started the command, which is then stopped and released here.
      const stop = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        stop.abort();
      }, ms);
      const onAbort = () => stop.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      const creating = acp.request<unknown>(
        "terminal/create",
        {
          sessionId,
          command: command.file,
          args: command.args,
          env: Object.entries(command.env).map(([name, value]) => ({ name, value })),
          cwd: command.cwd,
          outputByteLimit: OUTPUT_BYTE_LIMIT,
        },
        // `$/cancel_request` once dawg stops waiting; the editor's answer is still awaited.
        { cancellationSignal: stop.signal },
      );
      const stopped = new Promise<never>((_, reject) => {
        stop.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      });
      let reply: unknown;
      try {
        reply = await Promise.race([creating, stopped]);
      } catch (error) {
        if (stop.signal.aborted) {
          void creating.then(
            (late) => {
              const id = terminalIdFrom(late);
              if (id !== null) void stopLate(id);
            },
            () => {},
          );
        }
        if (timedOut) {
          throw new Error(
            "The editor could not run the command in a terminal: it did not answer in time. If it starts the command later, dawg stops it.",
          );
        }
        if (stop.signal.aborted) throw new Error(INTERRUPTED);
        throw new Error(
          `The editor could not run the command in a terminal: ${editorReason(error)}.`,
        );
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
      const terminalId = terminalIdFrom(reply);
      if (terminalId === null) {
        throw new Error("The editor's answer to starting a terminal was malformed.");
      }
      const ids = { sessionId, terminalId };
      deps.show(command.toolCallId, terminalId);

      /** Aborted to stop waiting on a command that was told to stop and did not say it did. */
      const giveUp = new AbortController();
      let killed = false;
      let gaveUp = false;
      const done = (async (): Promise<TerminalExit> => {
        let end: TerminalExit;
        try {
          const exit = exitFrom(
            await askEditor(acp, "terminal/wait_for_exit", ids, {
              ms: null,
              signal: giveUp.signal,
            }),
          );
          if (exit === null) {
            end = {
              code: null,
              signal: null,
              output: "",
              error: "The editor's terminal did not say how the command ended.",
            };
          } else if (exit.code === null && exit.signal === null && !killed) {
            end = {
              ...exit,
              output: "",
              error: "The editor's terminal did not say how the command ended.",
            };
          } else {
            end = { ...exit, output: "" };
          }
        } catch (error) {
          end = gaveUp
            ? { code: null, signal: null, output: "" }
            : {
                code: null,
                signal: null,
                output: "",
                error: `The editor's terminal stopped answering: ${editorReason(error)}.`,
              };
        }
        // A command that was given up on gets no output: the editor stopped answering.
        if (end.error === undefined && !gaveUp) {
          end.output = await askEditor(acp, "terminal/output", ids, { ms }).then(
            outputFrom,
            (error: unknown) =>
              `[The editor did not return the command's output: ${editorReason(error)}.]\n`,
          );
        }
        // Always, whatever happened: it also stops a command still running.
        await askEditor(acp, "terminal/release", ids, { ms }).catch((error: unknown) =>
          log(`The editor did not release terminal ${terminalId}: ${editorReason(error)}`),
        );
        return end;
      })();

      let killing: Promise<void> | null = null;
      return {
        done,
        kill() {
          killing ??= (async () => {
            killed = true;
            await askEditor(acp, "terminal/kill", ids, { ms }).catch((error: unknown) =>
              log(`The editor did not stop terminal ${terminalId}: ${editorReason(error)}`),
            );
            const timer = setTimeout(() => {
              gaveUp = true;
              giveUp.abort();
            }, killWaitMs);
            void done.finally(() => clearTimeout(timer));
          })();
          return killing;
        },
      };
    },
  };
}
