/**
 * The engine process of one query: `dawg serve` built from the CLI's own parts, with what a
 * library run needs. It is started by engine-process.ts and never by hand.
 *
 * - Standard input and output carry the engine protocol (newline-delimited JSON) and nothing
 *   else; diagnostics go to standard error, which the caller sees only through `stderr`.
 * - File descriptor 3 is a side channel to the library: it receives the run's settings as one
 *   JSON line (so nothing secret is in the arguments or inherited by tools), and sends back
 *   `ready` (or `failed`) and, for each session opened, the names of its tools. After the
 *   settings it takes requests (`listModels`), one JSON line each.
 * - As `dawg -p` does, it makes no titles, runs no status line and schedules nothing.
 * - The query's hook callbacks (`options.hooks`) become the engine's callback hooks, reached on
 *   the query's loopback server and nowhere else (hooks.ts, `engineCallbacks`).
 * - When its input ends (the library closed the query, or its process died), every session is
 *   closed, a running turn interrupted first, what they started is stopped, and it exits.
 */
import net from "node:net";
import {
  buildEngine,
  type CliOptions,
  cliVersion,
  type Io,
  parseArgs,
  runErrorFrom,
  searchFromEnvironment,
  settingsFlagsFrom,
  startModels,
} from "@dawg/cli";
import type { SettingsFlags } from "@dawg/compat";
import {
  createEngineHost,
  createPromptAssembler,
  type Engine,
  FIXED_MCP_TOOLS,
  type PromptAssembler,
  type SessionRuntime,
  STRUCTURED_OUTPUT_TOOL,
} from "@dawg/engine";
import { createNdjsonTransport, DEFAULT_MAX_LINE_LENGTH } from "@dawg/protocol";
import type { EngineSettings, SideMessage, SideRequest } from "./engine-process.ts";
import { engineCallbacks } from "./hooks.ts";

/** The text between dawg's instructions and an appended system prompt. */
const SEPARATOR = "\n\n";

const env: NodeJS.ProcessEnv = { ...process.env };
// The keys come on the side channel (the library leaves them out of this process's environment,
// where `ps -E` would show them); any that arrive here anyway are not passed on to commands.
delete process.env.DAWG_API_KEY;
delete process.env.DAWG_SEARCH_API_KEY;

const side = new net.Socket({ fd: 3, readable: true, writable: true });
side.on("error", () => {});
const tell = (message: SideMessage) => {
  if (!side.destroyed) side.write(`${JSON.stringify(message)}\n`);
};
const log = (line: string) => process.stderr.write(`${line}\n`);
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

/** Added (round 8): answers the library's requests that follow the settings. */
let answer: ((request: SideRequest) => void) | null = null;
const waiting: SideRequest[] = [];

function readSettings(): Promise<EngineSettings> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      if (newline === -1 && buffer.length > 16 * 1024 * 1024) {
        side.off("data", onData);
        if (!settled) reject(new Error("The settings line is too long."));
        settled = true;
        return;
      }
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!settled) {
          settled = true;
          side.off("end", onEnd);
          try {
            resolve(JSON.parse(line) as EngineSettings);
          } catch (error) {
            reject(error);
          }
          continue;
        }
        let request: SideRequest;
        try {
          request = JSON.parse(line) as SideRequest;
        } catch {
          continue;
        }
        if (answer === null) waiting.push(request);
        else answer(request);
      }
    };
    const onEnd = () => reject(new Error("The library closed before sending the settings."));
    side.on("data", onData);
    side.on("end", onEnd);
  });
}

/**
 * `systemPrompt`: a replacement for dawg's instructions, or text after them. Added (round 8):
 * `tools`, the built-in tools every session offers (MCP tools and the structured answer's tool
 * are not built in, and stay).
 */
function assemblerFor(settings: EngineSettings): PromptAssembler | undefined {
  const replace = settings.systemPrompt?.replace;
  const append = settings.systemPrompt?.append;
  const only = settings.tools === undefined ? null : new Set(settings.tools);
  if (replace === undefined && append === undefined && only === null) return undefined;
  const base = createPromptAssembler();
  const unknown = new Set<string>();
  // MCP tools stay, with the tools that come with MCP servers (search, the dispatcher, the
  // resource tools: the engine offers those only when the session has servers), and the
  // structured answer's tool.
  const offered = (name: string) =>
    only === null ||
    only.has(name) ||
    name.startsWith("mcp__") ||
    FIXED_MCP_TOOLS.has(name) ||
    name === STRUCTURED_OUTPUT_TOOL;
  return {
    ...base,
    prefix(full) {
      let input = full;
      if (only !== null) {
        input = { ...full, tools: full.tools.filter((tool) => offered(tool.name)) };
        // Names no session has are said once, so a typo is not mistaken for a tool turned off.
        const known = new Set(full.tools.map((tool) => tool.name));
        for (const name of only) {
          if (known.has(name) || unknown.has(name)) continue;
          unknown.add(name);
          log(`The tools option names ${name}, which this session does not have.`);
        }
      }
      if (replace === undefined && append === undefined) return base.prefix(input);
      // Subagents keep their own instructions; only the main conversation's change.
      if (input.agent !== undefined && input.agent !== "") return base.prefix(input);
      if (replace !== undefined) return base.prefix({ ...input, agent: replace });
      const prefix = base.prefix(input);
      return {
        ...prefix,
        system: { ...prefix.system, content: `${prefix.system.content}${SEPARATOR}${append}` },
      };
    },
  };
}

function cliOptions(settings: EngineSettings): CliOptions {
  const parsed = parseArgs(["serve"]);
  if (parsed.kind !== "options") throw new Error("Could not set up the engine's options.");
  return {
    ...parsed.options,
    endpoint: settings.endpoint ?? null,
    modelFile: settings.modelFile ?? null,
    contextSize: settings.contextSize ?? null,
    model: settings.model ?? null,
    allowedTools: settings.allowedTools,
    disallowedTools: settings.disallowedTools,
    maxTurns: settings.maxTurns ?? null,
    sandbox: settings.sandbox === true,
    verbose: true,
  };
}

/** Reports each session's tools as it opens, for the query's first message. */
function reportTools(engine: Engine): void {
  const report = (runtime: SessionRuntime) => {
    tell({
      kind: "session",
      sessionId: runtime.id,
      tools: runtime.prefix.tools.map((t) => t.name),
    });
    return runtime;
  };
  const create = engine.createSession.bind(engine);
  const resume = engine.resumeSession.bind(engine);
  const fork = engine.forkSession.bind(engine);
  engine.createSession = async (...args) => report(await create(...args));
  engine.resumeSession = async (...args) => report(await resume(...args));
  engine.forkSession = async (...args) => report(await fork(...args));
  // Phase 6, milestone 19: a chat opened for its dawg (`options.dawg.handle`).
  const { chats } = engine;
  const open = chats.open.bind(chats);
  chats.open = async (...args) => report(await open(...args));
}

/** `forkSession`: the copy is made before the protocol starts, so it opens like any session. */
async function forkFirst(engine: Engine, fork: NonNullable<EngineSettings["fork"]>) {
  let id = fork.sessionId;
  if (id === null) {
    const { sessions } = await engine.listSessions({ projectDir: fork.cwd, limit: 1 });
    id = sessions[0]?.id ?? null;
  }
  if (id === null) return null;
  const runtime = await engine.forkSession(id, {});
  const forked = runtime.id;
  await runtime.close();
  return forked;
}

async function main(): Promise<number> {
  let settings: EngineSettings;
  try {
    settings = await readSettings();
  } catch (error) {
    log(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (settings.apiKey !== undefined) env.DAWG_API_KEY = settings.apiKey;
  if (settings.searchApiKey !== undefined) env.DAWG_SEARCH_API_KEY = settings.searchApiKey;
  const options = cliOptions(settings);
  const settingsFlags: SettingsFlags = {
    ...settingsFlagsFrom(options),
    ...(settings.bypassDisabled === true ? { bypassDisabled: true } : {}),
    // Round 8: the `settings` option's env, at the flag settings level.
    ...(settings.settingsEnv === undefined ? {} : { env: settings.settingsEnv }),
  };
  const io: Io = {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env,
    cwd: process.cwd(),
    onSignal: () => () => {},
    exitNow: (code) => process.exit(code),
  };
  let stop: (() => void) | null = null;
  let stopping = false;
  const quit = () => {
    stopping = true;
    stop?.();
  };
  // The library ends a query by closing standard input; these are for everything else. SIGINT
  // is the caller's to handle (the process has its own group, so a terminal's Ctrl+C does not
  // reach it), and an end of the side channel means the library is gone.
  process.on("SIGTERM", quit);
  process.on("SIGHUP", quit);
  process.on("SIGINT", () => {});
  side.on("end", quit);
  try {
    const callbacks = engineCallbacks(settings.hooks);
    const { paths, models } = await startModels(options, io, log);
    try {
      const search = await searchFromEnvironment(env, paths.dawgHome, log);
      const assembler = assemblerFor(settings);
      const engine = buildEngine({
        options,
        paths,
        models,
        generateTitles: false,
        statusLine: false,
        scheduling: false,
        search,
        env,
        settingsFlags,
        ...(assembler === undefined ? {} : { assembler }),
        ...(callbacks.length === 0 ? {} : { callbackHooks: callbacks }),
        ...(settings.skills === undefined ? {} : { skillNames: settings.skills }),
        // Without Bash among the tools, skills' `!` commands do not run either.
        ...(settings.tools !== undefined && !settings.tools.includes("Bash")
          ? { noSkillShell: true }
          : {}),
      });
      // Round 8: the models the endpoint offers, for `supportedModels()`.
      answer = (request) => {
        if (request.kind !== "listModels") return;
        const list = models.available?.() ?? Promise.resolve([]);
        void list.then(
          (found) =>
            tell({
              kind: "models",
              id: request.id,
              models: found.map((m) => ({
                id: m.id,
                contextWindow: m.contextWindow,
                vision: m.vision,
              })),
            }),
          (error: unknown) =>
            tell({
              kind: "models",
              id: request.id,
              models: null,
              error: error instanceof Error ? error.message : String(error),
            }),
        );
      };
      for (const request of waiting.splice(0)) answer(request);
      const forked = settings.fork === undefined ? null : await forkFirst(engine, settings.fork);
      reportTools(engine);
      const host = createEngineHost(
        engine,
        createNdjsonTransport({ input: process.stdin, output: process.stdout }),
        {
          engineInfo: { name: "dawg", version: cliVersion() },
          homeDir: paths.homeDir,
          settingsFlags,
          describeEndpoint: (session) => models.describe(session.modelInfo().id),
          // Nothing outlives the query: a turn left running when it closes is stopped.
          detachGraceMs: 0,
          maxMessageLength: DEFAULT_MAX_LINE_LENGTH,
          onProblem: (p) => log(`${p.kind}: ${p.message}`),
        },
      );
      stop = () => {
        void host.close();
      };
      if (stopping) stop();
      tell({ kind: "ready", version: cliVersion(), forked });
      await host.done;
      await engine.close().catch(() => {});
    } finally {
      await models.close();
    }
    return 0;
  } catch (error) {
    const failure = runErrorFrom(error);
    log(`Error: ${failure.message}`);
    tell({ kind: "failed", message: failure.message });
    return failure.exitCode;
  }
}

const code = await main();
side.end();
await new Promise<void>((resolve) => process.stderr.write("", () => resolve()));
process.exit(code);
