/** The `dawg` command's dispatch, and the process's streams and signals. */
import { runAcp } from "./acp/run.ts";
import { HELP, parseArgs } from "./args.ts";
import { runAutoMode } from "./auto-mode-command.ts";
import { runCompat } from "./compat.ts";
import { runDawgs } from "./dawgs.ts";
import { runDawgsChat } from "./dawgs-chat.ts";
import { runDawgsGrant } from "./dawgs-grants.ts";
import { runDawgsGroups } from "./dawgs-groups.ts";
import { runDawgsHost } from "./dawgs-host.ts";
import { runDawgsJobs } from "./dawgs-jobs.ts";
import { runDawgsLog, runDawgsRuns } from "./dawgs-runs.ts";
import { runDawgsSend } from "./dawgs-send.ts";
import { cliVersion } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import { runHeadless } from "./headless.ts";
import { runInteractive } from "./interactive.ts";
import { HANGUP_CLOSE_MS, type Io } from "./io.ts";
import { runPlugin } from "./plugin.ts";
import { runServe } from "./serve.ts";

export function processIo(): Io {
  const handlers = new Set<(signal: "SIGINT" | "SIGTERM") => void>();
  const dispatch = (signal: "SIGINT" | "SIGTERM") => {
    if (handlers.size === 0)
      process.exit(signal === "SIGTERM" ? EXIT.terminated : EXIT.interrupted);
    for (const handler of [...handlers]) handler(signal);
  };
  process.on("SIGINT", () => dispatch("SIGINT"));
  process.on("SIGTERM", () => dispatch("SIGTERM"));
  const closers = new Set<() => Promise<void>>();
  let hungUp = false;
  process.on("SIGHUP", () => {
    // The shell passes the hangup on, and the system can send another as the shell exits.
    if (hungUp) return;
    hungUp = true;
    hangUp([...closers]);
  });
  // A reader that went away (`dawg -p ... | head -1`) is not an error worth a stack trace, and
  // neither is a closed terminal (EIO): what is written after that goes nowhere.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  // The key is for the model endpoint alone. Taken out of the process environment, it is not
  // inherited by the commands the agent runs, which could otherwise print it.
  const env = { ...process.env };
  delete process.env.DAWG_API_KEY;
  // Likewise the search service's key (WebSearch reads it from `env`).
  delete process.env.DAWG_SEARCH_API_KEY;
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env,
    cwd: process.cwd(),
    onSignal(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    onHangup(close) {
      closers.add(close);
      return () => {
        closers.delete(close);
      };
    },
    exitNow(code): never {
      process.exit(code);
    },
  };
}

/**
 * The terminal closed (SIGHUP): nobody is left to see or answer anything, so dawg closes what it
 * runs (a running turn is interrupted and saved, monitors and background commands are stopped,
 * language servers shut down) and exits with `EXIT.hangup`, within `HANGUP_CLOSE_MS`. Nothing
 * waits on the terminal.
 *
 * Exiting, rather than dying of the signal, runs the exit hooks, which kill whatever is left of
 * the process groups dawg started. Those are sessions of their own, so the hangup never reaches
 * them: before this, a monitor's `tail -f` ran on after its terminal had closed.
 */
function hangUp(closers: readonly (() => Promise<void>)[]): void {
  // However the process ends from here (the command can also finish by itself, since its input
  // ended with the terminal), it ends with the hangup's code.
  process.once("exit", () => {
    process.exitCode = EXIT.hangup;
  });
  const exit = () => process.exit(EXIT.hangup);
  setTimeout(exit, HANGUP_CLOSE_MS);
  void Promise.allSettled(closers.map(async (close) => close())).then(exit);
}

export async function main(argv: readonly string[], io: Io): Promise<number> {
  // Round 5: `dawg plugin …` has its own commands and options (plugin.ts).
  if (argv[0] === "plugin" || argv[0] === "plugins") return runPlugin(argv.slice(1), io);
  // Phase 6: `dawg dawgs chat …`, a chat with a dawg (dawgs-chat.ts).
  if (argv[0] === "dawgs" && argv[1] === "chat") return runDawgsChat(argv.slice(2), io);
  // Phase 6, milestone 3: `dawg dawgs grant …` and `revoke …` (dawgs-grants.ts).
  if (argv[0] === "dawgs" && (argv[1] === "grant" || argv[1] === "revoke")) {
    return runDawgsGrant(argv[1], argv.slice(2), io);
  }
  // Phase 6, milestone 12: `dawg dawgs send …`, a message left in a dawg's inbox (dawgs-send.ts).
  if (argv[0] === "dawgs" && argv[1] === "send") return runDawgsSend(argv.slice(2), io);
  // Phase 6, milestone 19: what the dawgs did by themselves, their jobs and their group chats.
  if (argv[0] === "dawgs" && argv[1] === "runs") return runDawgsRuns(argv.slice(2), io);
  if (argv[0] === "dawgs" && argv[1] === "log") return runDawgsLog(argv.slice(2), io);
  if (argv[0] === "dawgs" && argv[1] === "jobs") return runDawgsJobs(argv.slice(2), io);
  if (argv[0] === "dawgs" && argv[1] === "groups") return runDawgsGroups(argv.slice(2), io);
  // Phase 6, milestone 16: `dawg dawgs host`, the dawgs' work from this terminal (dawgs-host.ts).
  if (argv[0] === "dawgs" && argv[1] === "host") return runDawgsHost(argv.slice(2), io);
  // Phase 6: `dawg dawgs …`, the dawgs of this data root (dawgs.ts).
  if (argv[0] === "dawgs") return runDawgs(argv.slice(1), io);
  // Round 7 follow-up: `dawg auto-mode …` shows, reviews and resets auto mode's rules.
  if (argv[0] === "auto-mode") return runAutoMode(argv.slice(1), io);
  const parsed = parseArgs(argv);
  switch (parsed.kind) {
    case "help":
      io.stdout.write(HELP);
      return EXIT.ok;
    case "version":
      io.stdout.write(`dawg ${cliVersion()}\n`);
      return EXIT.ok;
    case "error":
      io.stderr.write(`dawg: ${parsed.message}\nRun dawg --help for the options.\n`);
      return EXIT.usage;
    case "options": {
      const { options } = parsed;
      if (options.command === "serve") return runServe(options, io);
      if (options.command === "compat") return runCompat(options, io);
      if (options.command === "acp") return runAcp(options, io);
      if (options.print) return runHeadless(options, io);
      return runInteractive(options, io);
    }
  }
}
