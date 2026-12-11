/**
 * `dawg acp`: the Agent Client Protocol, version 1, on standard input and output, for editors
 * (agentclientprotocol.com). Standard output carries ACP messages and nothing else: anything the
 * process would print there through `console` goes to standard error, with the diagnostics.
 *
 * The engine runs in this process, as for `dawg -p`, with what nobody can answer turned off:
 * scheduled prompts, loops and monitors' idle turns are off (CronCreate and /loop say why), and
 * no status line command runs. Permission requests and plans go to the editor. Questions
 * (AskUserQuestion) and MCP servers' requests for input go to an editor that advertises ACP
 * elicitation, while its prompt runs; otherwise they get the engine's "nobody can answer".
 *
 * The end of input, SIGINT and SIGTERM close every session (a running turn is interrupted
 * first), stop what they started and exit, 0 for the end of input; SIGHUP does the same within
 * a time limit (exit 129, see `hangUp` in ../cli.ts), as `dawg serve` does.
 */
import { format } from "node:util";
import type { ClientCapabilities } from "@dawg/protocol";
import type { CliOptions } from "../args.ts";
import { cliVersion } from "../engine.ts";
import { EXIT } from "../exit-codes.ts";
import type { Io } from "../io.ts";
import { runErrorFrom } from "../session.ts";
import { type Running, start } from "../start.ts";
import { serveAcp } from "./agent.ts";
import { createStdioStream } from "./stdio.ts";

/**
 * What the editor can answer for the engine: permission requests and plans. Questions and MCP
 * servers' forms start off for every session, and are turned on for one session only while an
 * editor that shows forms has a prompt running in it (./session.ts).
 */
const EDITOR_ANSWERS: ClientCapabilities = {
  permissionPrompts: true,
  questions: false,
  planApproval: true,
  elicitation: false,
};

/** How many times a closing session's work is interrupted before it is closed regardless. */
const CLOSE_INTERRUPTS = 10;

/** Sends `console.log`, `info` and `debug` to standard error until the returned call. */
function consoleToStderr(log: (line: string) => void): () => void {
  const saved = { log: console.log, info: console.info, debug: console.debug };
  const toStderr = (...args: unknown[]) => log(format(...args));
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  return () => {
    console.log = saved.log;
    console.info = saved.info;
    console.debug = saved.debug;
  };
}

export async function runAcp(options: CliOptions, io: Io): Promise<number> {
  const log = (line: string) => io.stderr.write(`${line}\n`);
  const verbose = options.verbose ? log : () => {};
  const restoreConsole = consoleToStderr(log);
  let signalled: number | null = null;
  let stop: (() => void) | null = null;
  const stopSignals = io.onSignal((signal) => {
    const code = signal === "SIGTERM" ? EXIT.terminated : EXIT.interrupted;
    // Before the editor is served there is nothing of dawg's own to close; a second signal
    // never waits.
    if (signalled !== null || stop === null) io.exitNow(code);
    signalled = code;
    stop();
  });
  let running: Running | null = null;
  try {
    running = await start(options, io, {
      capabilities: EDITOR_ANSWERS,
      generateTitles: true,
      statusLine: false,
      scheduling: false,
      log,
      verbose,
    });
    const { client, models, paths, engine } = running;
    const served = serveAcp(
      createStdioStream({ input: io.stdin, output: io.stdout, onProblem: log }),
      {
        client,
        options,
        homeDir: paths.homeDir,
        version: cliVersion(),
        images: async () =>
          (await models.provider.connect(options.model)).client.endpoint.capabilities.vision,
        models: async () => (await models.available?.()) ?? [],
        // `session/close`: as `session/cancel`, then as the end of the connection for this one
        // session. Interrupted first, so a turn waiting on the editor ends rather than waiting
        // for the next opening; a turn dawg starts by itself meanwhile is interrupted too.
        closeSession: async (sessionId) => {
          const runtime = engine.get(sessionId);
          if (runtime === undefined) return;
          for (let i = 0; i < CLOSE_INTERRUPTS && runtime.busy && !runtime.closed; i++) {
            runtime.interrupt();
            await runtime.waitForIdle();
          }
          await runtime.close();
        },
        answering: (sessionId, on) => engine.get(sessionId)?.setCapabilities(on),
        // Round 8: the editor's files and terminals, for the session's own tools.
        clientAccess: (sessionId, access) => engine.get(sessionId)?.setClientAccess(access),
        roots: (sessionId) => {
          const runtime = engine.get(sessionId);
          return runtime === undefined ? [] : [runtime.cwd, ...runtime.additionalDirectories];
        },
        // `--approve-project-code` approves for this process only: the editor picks the folders.
        approveForNow: async (projectDir) => {
          const { approval } = await client.request("project.inspect", { projectDir });
          if (approval === null || approval.approved) return null;
          const approve = engine.trust.approveForNow?.bind(engine.trust);
          if (approve === undefined) throw new Error("This engine cannot approve for one run.");
          await approve(projectDir, approval.hash);
          // The project's MCP servers start in its open sessions now.
          await engine.mcp.refresh(projectDir);
          // Round 9: and its language servers, with the LSP tool, in a session resumed first.
          await engine.lsp?.refresh(projectDir);
          return approval.items.filter((item) => item.status === "needs-approval");
        },
        log,
        verbose,
      },
    );
    stop = () => served.close();
    verbose("Serving the Agent Client Protocol on standard input and output.");
    await served.closed;
    return signalled ?? EXIT.ok;
  } catch (error) {
    const failure = runErrorFrom(error);
    log(`Error: ${failure.message}`);
    return failure.exitCode;
  } finally {
    stopSignals();
    await running?.close();
    restoreConsole();
  }
}
