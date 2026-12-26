/**
 * `dawg dawgs chat <handle>` (Phase 6, milestone 2): the interactive `dawg` in a chat with a dawg.
 * Everything after the handle is the first message. The model's options are the ones `dawg` takes;
 * what would give the chat a folder, rules, tools or a mode of its own is refused, since the dawg
 * has its own.
 *
 * Every word of it is in the engine's dawgs/words.ts, as `dawg dawgs` has them.
 *
 * Milestone 16: a model file of its own is refused while another process runs the dawgs' work
 * (the app, or `dawg dawgs host`): a second copy of the model would not fit in memory beside it. A
 * server named with --endpoint is fine.
 */
import { CHAT, CHAT_HELP, DawgError, DawgStore, HOSTING } from "@dawg/engine";
import { type DawgChatChoice, visibleLine } from "@dawg/protocol";
import { type CliOptions, parseArgs } from "./args.ts";
import { hostHolder } from "./dawgs-host.ts";
import { resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import { runInteractive } from "./interactive.ts";
import type { Io } from "./io.ts";

/** Words `dawg` takes for commands of its own when they come first. */
const COMMANDS: ReadonlySet<string> = new Set(["serve", "compat", "acp"]);

/** The options given that a chat does not take. */
function refusedOptions(options: CliOptions): string[] {
  return [
    options.print && "-p",
    options.permissionMode !== null && "--permission-mode",
    options.allowedTools.length > 0 && "--allowedTools",
    options.disallowedTools.length > 0 && "--disallowedTools",
    options.continue && "--continue",
    options.resume !== null && "--resume",
    options.cwd !== null && "--cwd",
    options.addDirs.length > 0 && "--add-dir",
    options.mcpConfigs.length > 0 && "--mcp-config",
    options.strictMcpConfig && "--strict-mcp-config",
    options.agents !== null && "--agents",
    options.agent !== null && "--agent",
    options.promptSet != null && "--prompt-set",
    options.projectText != null && "--project-text",
  ].filter((option): option is string => typeof option === "string");
}

export async function runDawgsChat(argv: readonly string[], io: Io): Promise<number> {
  const say = (message: string) => void io.stderr.write(`dawg dawgs: ${message}\n`);
  const isNew = argv.includes("--new");
  const rest = argv.filter((word) => word !== "--new");
  if (COMMANDS.has(rest[0] ?? "")) rest[0] = `@${rest[0]}`;
  const parsed = parseArgs(rest);
  if (parsed.kind === "help" || parsed.kind === "version") {
    io.stdout.write(CHAT_HELP);
    return EXIT.ok;
  }
  if (parsed.kind === "error") {
    say(parsed.message);
    return EXIT.usage;
  }
  const { options } = parsed;
  const refused = refusedOptions(options);
  if (refused.length > 0) {
    say(CHAT.optionsNotHere(refused));
    return EXIT.usage;
  }
  const [, handle, message] = /^(\S+)\s*([\s\S]*)$/.exec(options.prompt?.trim() ?? "") ?? [];
  if (handle === undefined) {
    say(CHAT.nameHandle);
    return EXIT.usage;
  }
  // Milestone 16: no second copy of the model beside the one the host process has.
  if (options.modelFile !== null) {
    const holder = await hostHolder(resolvePaths(io.env));
    if (holder !== null) {
      say(HOSTING.noSecondModel(HOSTING.who(holder.by), holder.pid, visibleLine(holder.host, 80)));
      return EXIT.error;
    }
  }
  // Looked for before a model is started: a wrong handle is told at once.
  try {
    const found = await new DawgStore({ dataRoot: resolvePaths(io.env).dawgHome }).find(handle);
    if (found.kind === "unreadable") {
      say(found.dawg.message);
      return EXIT.error;
    }
    const prompt = message === undefined || message === "" ? null : message;
    const chat: DawgChatChoice = { kind: isNew ? "new" : "main" };
    const talk = { dawgId: found.dawg.record.id, chat };
    return await runInteractive({ ...options, prompt }, io, talk);
  } catch (error) {
    if (!(error instanceof DawgError)) throw error;
    say(error.message);
    return error.code === "InvalidParams" ? EXIT.usage : EXIT.error;
  }
}
