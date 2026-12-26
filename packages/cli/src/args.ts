/**
 * Command-line parsing. Flag names follow the public CLI reference where it has them
 * (`-p`, `--output-format`, `--allowedTools`, `--continue`...). No library: rule lists and
 * `--add-dir` take several values after one flag, which `node:util`'s parser cannot express.
 */
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { parseRuleList } from "@dawg/compat";
import {
  isProjectTextPlacement,
  isPromptSetId,
  PROJECT_TEXT_PLACEMENTS,
  PROMPT_SET_IDS,
  type ProjectTextPlacement,
  type PromptSetId,
} from "@dawg/engine";
import { type PermissionMode, PermissionModeSchema } from "@dawg/protocol";

export type OutputFormat = "text" | "json" | "stream-json";

export interface CliOptions {
  command: "run" | "serve" | "compat" | "acp";
  /** `-p`: one turn, nobody to answer, then exit. */
  print: boolean;
  /** Prompt words given on the command line, joined by spaces; null when none. */
  prompt: string | null;
  outputFormat: OutputFormat;
  model: string | null;
  /** Reasoning effort for the session; null keeps the model's default. */
  effort: string | null;
  endpoint: string | null;
  modelFile: string | null;
  /** Context window per conversation for `--model-file`, in tokens. */
  contextSize: number | null;
  /**
   * `--prompt-set`: the instructions and tools sessions start with. Null or left out (`auto`):
   * `DAWG_PROMPT_SET`, else what suits the model.
   */
  promptSet?: PromptSetId | null;
  /**
   * `--project-text`: where sessions have the project's instruction files and memory. Null or left
   * out (`auto`): `DAWG_PROJECT_TEXT`, else what suits the model.
   */
  projectText?: ProjectTextPlacement | null;
  permissionMode: PermissionMode | null;
  allowedTools: string[];
  disallowedTools: string[];
  maxTurns: number | null;
  continue: boolean;
  resume: string | null;
  cwd: string | null;
  addDirs: string[];
  verbose: boolean;
  /**
   * `--approve-project-code`: approve the hooks, skills and MCP servers the project defines now,
   * without asking (see trust.ts).
   */
  approveProjectCode: boolean;
  /** Added (Phase 4, sandbox): `--sandbox`, which turns the sandbox on for shell commands. */
  sandbox: boolean;
  /**
   * Added (Phase 4, round 3): `--mcp-config`, each a file or a JSON string holding an
   * `mcpServers` object, as Claude Code's CLI takes them: the session's own MCP servers.
   */
  mcpConfigs: string[];
  /** `--strict-mcp-config`: only the `--mcp-config` servers, none of the project's or yours. */
  strictMcpConfig: boolean;
  /**
   * Added (Phase 4, round 4): `--agents`, the session's own subagents as JSON (or, with `-p`, a
   * file holding it); read by agents-flag.ts. Null when not given.
   */
  agents: string | null;
  /**
   * Added (Phase 4, round 5): `--agent`, the agent a new session runs as (its prompt, tools,
   * model and settings), over the `agent` setting. Null when not given.
   */
  agent: string | null;
  /**
   * Added (round 7 follow-up): `--json-schema`, with `-p` only: the JSON Schema the turn's answer
   * must follow (structured output), parsed here and compiled by the engine. Null when not given.
   */
  jsonSchema: Record<string, unknown> | null;
  /** `dawg compat`: the folder to report on (default: the current one). */
  path: string | null;
  /** `dawg compat --json`: the report as JSON. */
  json: boolean;
}

export type ParsedArgs =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "options"; options: CliOptions }
  | { kind: "error"; message: string };

export class UsageError extends Error {
  override name = "UsageError";
}

type Spec =
  | { type: "boolean"; key: keyof CliOptions | "help" | "version" | "skipPermissions" }
  | { type: "value"; key: string; metavar: string }
  | {
      type: "list";
      key: "allowedTools" | "disallowedTools" | "addDirs" | "mcpConfigs";
      metavar: string;
    };

const FLAGS: Record<string, Spec> = {
  "-p": { type: "boolean", key: "print" },
  "--print": { type: "boolean", key: "print" },
  "--output-format": { type: "value", key: "outputFormat", metavar: "format" },
  "--model": { type: "value", key: "model", metavar: "id" },
  "--effort": { type: "value", key: "effort", metavar: "level" },
  "--endpoint": { type: "value", key: "endpoint", metavar: "url" },
  "--model-file": { type: "value", key: "modelFile", metavar: "path" },
  "--context-size": { type: "value", key: "contextSize", metavar: "tokens" },
  "--prompt-set": { type: "value", key: "promptSet", metavar: "set" },
  "--project-text": { type: "value", key: "projectText", metavar: "place" },
  "--permission-mode": { type: "value", key: "permissionMode", metavar: "mode" },
  "--dangerously-skip-permissions": { type: "boolean", key: "skipPermissions" },
  "--allowedTools": { type: "list", key: "allowedTools", metavar: "rules" },
  "--allowed-tools": { type: "list", key: "allowedTools", metavar: "rules" },
  "--disallowedTools": { type: "list", key: "disallowedTools", metavar: "rules" },
  "--disallowed-tools": { type: "list", key: "disallowedTools", metavar: "rules" },
  "--max-turns": { type: "value", key: "maxTurns", metavar: "n" },
  "-c": { type: "boolean", key: "continue" },
  "--continue": { type: "boolean", key: "continue" },
  "-r": { type: "value", key: "resume", metavar: "id" },
  "--resume": { type: "value", key: "resume", metavar: "id" },
  "--cwd": { type: "value", key: "cwd", metavar: "dir" },
  "--add-dir": { type: "list", key: "addDirs", metavar: "dir" },
  "--verbose": { type: "boolean", key: "verbose" },
  "--approve-project-code": { type: "boolean", key: "approveProjectCode" },
  "--sandbox": { type: "boolean", key: "sandbox" },
  "--mcp-config": { type: "list", key: "mcpConfigs", metavar: "file or JSON" },
  "--strict-mcp-config": { type: "boolean", key: "strictMcpConfig" },
  "--agents": { type: "value", key: "agents", metavar: "JSON" },
  "--agent": { type: "value", key: "agent", metavar: "name" },
  "--json-schema": { type: "value", key: "jsonSchema", metavar: "JSON or @file" },
  "--json": { type: "boolean", key: "json" },
  "-h": { type: "boolean", key: "help" },
  "--help": { type: "boolean", key: "help" },
  "-v": { type: "boolean", key: "version" },
  "--version": { type: "boolean", key: "version" },
};

/** One rule, or a comma list of them: `Read`, `Bash(git log *)`, `mcp__server__tool`. */
const RULE_WORD =
  /^(?:(?:[A-Z][A-Za-z0-9_]*|mcp__[A-Za-z0-9_-]+|\*)(?:\(.*\))?)(?:\s*,\s*(?:[A-Z][A-Za-z0-9_]*|mcp__[A-Za-z0-9_-]+|\*)(?:\(.*\))?)*$/s;

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Whether a word after a list flag belongs to the list. Rule lists take words shaped like rules,
 * `--add-dir` takes existing directories, so `dawg -p --allowedTools Read "fix the bug"` keeps
 * the prompt out of the list.
 */
function continuesList(
  key: "allowedTools" | "disallowedTools" | "addDirs" | "mcpConfigs",
  word: string,
): boolean {
  if (word.startsWith("-")) return false;
  if (key === "mcpConfigs") return word.trim().startsWith("{") || isFile(word);
  return key === "addDirs" ? isDirectory(word) : RULE_WORD.test(word.trim());
}

const MODE_ALIASES: Record<string, PermissionMode> = { manual: "default" };

function parseMode(value: string): PermissionMode {
  const mode = MODE_ALIASES[value] ?? PermissionModeSchema.safeParse(value).data;
  if (mode === undefined) {
    throw new UsageError(
      `--permission-mode must be one of ${PermissionModeSchema.options.join(", ")} (or manual), not "${value}".`,
    );
  }
  return mode;
}

/** `--prompt-set`: a set, or null for `auto`. */
function parsePromptSet(value: string): PromptSetId | null {
  if (value === "auto") return null;
  if (isPromptSetId(value)) return value;
  throw new UsageError(
    `--prompt-set must be one of ${["auto", ...PROMPT_SET_IDS].join(", ")}, not "${value}".`,
  );
}

/** `--project-text`: a place, or null for `auto`. */
function parseProjectText(value: string): ProjectTextPlacement | null {
  if (value === "auto") return null;
  if (isProjectTextPlacement(value)) return value;
  throw new UsageError(
    `--project-text must be one of ${["auto", ...PROJECT_TEXT_PLACEMENTS].join(", ")}, not "${value}".`,
  );
}

function positiveInt(flag: string, value: string): number {
  if (!/^\d+$/.test(value) || Number(value) <= 0 || !Number.isSafeInteger(Number(value))) {
    throw new UsageError(`${flag} needs a positive whole number, not "${value}".`);
  }
  return Number(value);
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  try {
    return parseOrThrow(argv);
  } catch (error) {
    if (error instanceof UsageError) return { kind: "error", message: error.message };
    throw error;
  }
}

function parseOrThrow(argv: readonly string[]): ParsedArgs {
  const values: Record<string, string> = {};
  const lists = {
    allowedTools: [] as string[],
    disallowedTools: [] as string[],
    addDirs: [] as string[],
    mcpConfigs: [] as string[],
  };
  const flags = new Set<string>();
  /** Every option as typed, for `dawg compat`, which takes almost none. */
  const given: string[] = [];
  const positionals: string[] = [];
  let command: CliOptions["command"] = "run";
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (afterDoubleDash || !arg.startsWith("-") || arg === "-") {
      if (i === 0 && arg === "serve" && !afterDoubleDash) {
        command = "serve";
        continue;
      }
      if (i === 0 && arg === "compat" && !afterDoubleDash) {
        command = "compat";
        continue;
      }
      // Round 7: `dawg acp`, the Agent Client Protocol for editors (./acp/run.ts).
      if (i === 0 && arg === "acp" && !afterDoubleDash) {
        command = "acp";
        continue;
      }
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? null : arg.slice(eq + 1);
    const spec = FLAGS[name];
    if (spec === undefined) throw new UsageError(`Unknown option ${name}.`);
    given.push(name);
    if (spec.type === "boolean") {
      if (inline !== null) throw new UsageError(`${name} takes no value.`);
      flags.add(spec.key);
      continue;
    }
    const take = (): string => {
      if (inline !== null) return inline;
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith("-") && next !== "-")) {
        throw new UsageError(`${name} needs a ${spec.metavar}.`);
      }
      i += 1;
      return next;
    };
    if (spec.type === "value") {
      if (values[spec.key] !== undefined) throw new UsageError(`${name} was given twice.`);
      values[spec.key] = take();
      continue;
    }
    lists[spec.key].push(take());
    if (inline === null) {
      while (i + 1 < argv.length && continuesList(spec.key, argv[i + 1] as string)) {
        i += 1;
        lists[spec.key].push(argv[i] as string);
      }
    }
  }

  if (flags.has("help")) return { kind: "help" };
  if (flags.has("version")) return { kind: "version" };
  if (command === "compat") {
    return { kind: "options", options: compatOptions(given, flags, positionals) };
  }

  const outputFormat = values.outputFormat ?? "text";
  if (outputFormat !== "text" && outputFormat !== "json" && outputFormat !== "stream-json") {
    throw new UsageError(
      `--output-format must be text, json or stream-json, not "${outputFormat}".`,
    );
  }
  let permissionMode =
    values.permissionMode === undefined ? null : parseMode(values.permissionMode);
  if (flags.has("skipPermissions")) {
    if (permissionMode !== null && permissionMode !== "bypassPermissions") {
      throw new UsageError(
        `--dangerously-skip-permissions conflicts with --permission-mode ${permissionMode}.`,
      );
    }
    permissionMode = "bypassPermissions";
  }
  const options: CliOptions = {
    command,
    print: flags.has("print"),
    prompt: positionals.length === 0 ? null : positionals.join(" "),
    outputFormat,
    model: values.model ?? null,
    effort: values.effort === undefined ? null : effortLevel(values.effort),
    endpoint: values.endpoint ?? null,
    modelFile: values.modelFile ?? null,
    contextSize:
      values.contextSize === undefined ? null : positiveInt("--context-size", values.contextSize),
    promptSet: values.promptSet === undefined ? null : parsePromptSet(values.promptSet),
    projectText: values.projectText === undefined ? null : parseProjectText(values.projectText),
    permissionMode,
    allowedTools: parseRuleList(lists.allowedTools),
    disallowedTools: parseRuleList(lists.disallowedTools),
    maxTurns: values.maxTurns === undefined ? null : positiveInt("--max-turns", values.maxTurns),
    continue: flags.has("continue"),
    resume: values.resume ?? null,
    cwd: values.cwd ?? null,
    addDirs: lists.addDirs,
    verbose: flags.has("verbose"),
    approveProjectCode: flags.has("approveProjectCode"),
    sandbox: flags.has("sandbox"),
    mcpConfigs: lists.mcpConfigs,
    strictMcpConfig: flags.has("strictMcpConfig"),
    agents: values.agents ?? null,
    agent: values.agent === undefined ? null : agentName(values.agent),
    jsonSchema: values.jsonSchema === undefined ? null : jsonSchema(values.jsonSchema),
    path: null,
    json: false,
  };

  if (options.endpoint !== null && options.modelFile !== null) {
    throw new UsageError("Give --endpoint or --model-file, not both.");
  }
  if (options.contextSize !== null && options.modelFile === null) {
    throw new UsageError("--context-size only applies to --model-file.");
  }
  if (options.continue && options.resume !== null) {
    throw new UsageError("Give --continue or --resume, not both.");
  }
  if (flags.has("json")) throw new UsageError("--json only applies to dawg compat.");
  if (options.agent !== null && (options.continue || options.resume !== null)) {
    // A resumed session keeps the agent it started as; --agent names one for a new session.
    throw new UsageError(
      `--agent starts a new session as that agent; a session you ${options.continue ? "continue" : "resume"} runs as the agent it started with.`,
    );
  }
  if (!options.print && values.outputFormat !== undefined && command === "run") {
    throw new UsageError("--output-format only applies with -p.");
  }
  // Round 7 follow-up: as in Claude Code, structured output is for print mode only.
  if (!options.print && options.jsonSchema !== null && command === "run") {
    throw new UsageError("--json-schema only applies with -p.");
  }
  if (command === "serve") {
    const refused = [
      options.print && "-p",
      values.outputFormat !== undefined && "--output-format",
      options.continue && "--continue",
      options.resume !== null && "--resume",
      options.effort !== null && "--effort",
      options.prompt !== null && "a prompt",
      options.mcpConfigs.length > 0 && "--mcp-config",
      options.strictMcpConfig && "--strict-mcp-config",
      options.agents !== null && "--agents",
      options.agent !== null && "--agent",
      options.jsonSchema !== null && "--json-schema",
    ].filter((x): x is string => typeof x === "string");
    if (refused.length > 0) {
      throw new UsageError(`dawg serve does not take ${refused.join(", ")}: clients send those.`);
    }
  }
  // Round 7: an editor drives sessions over ACP; it sends the folder, the prompts and its own
  // MCP servers, so only what sets up the model, the permissions and consent is taken here.
  if (command === "acp") {
    const refused = [
      options.print && "-p",
      values.outputFormat !== undefined && "--output-format",
      options.continue && "--continue",
      options.resume !== null && "--resume",
      options.effort !== null && "--effort",
      options.prompt !== null && "a prompt",
      options.cwd !== null && "--cwd",
      options.mcpConfigs.length > 0 && "--mcp-config",
      options.strictMcpConfig && "--strict-mcp-config",
      options.agents !== null && "--agents",
      options.agent !== null && "--agent",
      options.jsonSchema !== null && "--json-schema",
    ].filter((x): x is string => typeof x === "string");
    if (refused.length > 0) {
      throw new UsageError(`dawg acp does not take ${refused.join(", ")}: the editor sends those.`);
    }
  }
  return { kind: "options", options };
}

/** `dawg compat [path] [--json]`: a folder, and nothing for sessions or models. */
function compatOptions(
  given: readonly string[],
  flags: ReadonlySet<string>,
  positionals: readonly string[],
): CliOptions {
  const refused = [...new Set(given.filter((name) => name !== "--json" && name !== "--verbose"))];
  if (refused.length > 0) {
    throw new UsageError(`dawg compat takes a folder and --json, not ${refused.join(", ")}.`);
  }
  if (positionals.length > 1) throw new UsageError("dawg compat takes one folder.");
  return {
    command: "compat",
    print: false,
    prompt: null,
    outputFormat: "text",
    model: null,
    effort: null,
    endpoint: null,
    modelFile: null,
    contextSize: null,
    promptSet: null,
    projectText: null,
    permissionMode: null,
    allowedTools: [],
    disallowedTools: [],
    maxTurns: null,
    continue: false,
    resume: null,
    cwd: null,
    addDirs: [],
    verbose: flags.has("verbose"),
    approveProjectCode: false,
    sandbox: false,
    mcpConfigs: [],
    strictMcpConfig: false,
    agents: null,
    agent: null,
    jsonSchema: null,
    path: positionals[0] ?? null,
    json: flags.has("json"),
  };
}

/**
 * `--json-schema`'s value read as JSON: an object, or bad usage. Whether it is a schema dawg can
 * use is the engine's to say (headless.ts asks before the run starts).
 *
 * Round 8: `@<path>` reads it from a file instead, relative to the working directory, once, here
 * (JSON never starts with "@", so no value that parsed before means anything else now).
 */
function jsonSchema(value: string): Record<string, unknown> {
  const fromFile = value.startsWith("@");
  const text = fromFile ? schemaFile(value.slice(1)) : value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new UsageError(
      `--json-schema is not a valid JSON Schema: ${fromFile ? `${value.slice(1)} is` : "it is"} not JSON (${why}).`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageError(
      "--json-schema is not a valid JSON Schema: the schema must be a JSON object.",
    );
  }
  return parsed as Record<string, unknown>;
}

/**
 * The most `--json-schema @<path>` reads, in bytes. The engine's own limit (100,000 characters as
 * compact JSON) applies after; this one only keeps a wrong path (a log, an image) from being read
 * whole.
 */
export const MAX_SCHEMA_FILE_BYTES = 1_000_000;

/** The text of `--json-schema @<path>`'s file, read at most MAX_SCHEMA_FILE_BYTES. */
function schemaFile(given: string): string {
  if (given === "") {
    throw new UsageError("--json-schema @<path> needs the file's path after the @.");
  }
  const file = path.resolve(given);
  let fd: number;
  try {
    // Without waiting (round 8 review fix): opening a named pipe for reading blocks until something
    // writes to it, and the path could become one after any check made before opening. So the
    // check is of what was opened. A link to a file is followed, as before.
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    throw new UsageError(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? `--json-schema: there is no file ${given}.`
        : `--json-schema: could not read ${given} (${(error as Error).message}).`,
    );
  }
  try {
    if (!fstatSync(fd).isFile()) throw new UsageError(`--json-schema: ${given} is not a file.`);
    // One byte more than the limit says whether there is more, whatever the file grew to.
    const buffer = Buffer.alloc(MAX_SCHEMA_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_SCHEMA_FILE_BYTES) {
      throw new UsageError(
        `--json-schema: ${given} is over the limit of ${MAX_SCHEMA_FILE_BYTES.toLocaleString("en-US")} bytes.`,
      );
    }
    return buffer.toString("utf8", 0, length);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`--json-schema: could not read ${given} (${(error as Error).message}).`);
  } finally {
    closeSync(fd);
  }
}

/** An agent's name, as `--agent` gives it: whether one has it is the engine's to say. */
function agentName(value: string): string {
  const name = value.trim();
  if (name === "" || name.startsWith("-")) {
    throw new UsageError(
      `--agent takes the name of an agent, such as code-reviewer, not "${value}".`,
    );
  }
  return name;
}

/** Effort levels come from the model's chat template, so only their shape is checked here. */
function effortLevel(value: string): string {
  const level = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(level)) {
    throw new UsageError(`--effort takes a level name such as low or high, not "${value}".`);
  }
  return level;
}

export const HELP = `dawg: a coding agent for local models.

Usage:
  dawg [options] [prompt]          Start an interactive session (optionally with a first prompt)
  dawg -p [options] [prompt]       Run one turn without asking anything, print the result, exit
  dawg serve [options]             Serve the engine protocol on standard input and output
  dawg acp [options]               Serve the Agent Client Protocol on standard input and
                                   output, for editors such as Zed. Takes the model and
                                   permission options, --approve-project-code and --verbose
  dawg compat [path] [--json]      Show what dawg makes of the Claude Code setup in a folder
                                   (default: the current one) and your home folder
  dawg plugin <command>            Install and manage plugins and marketplaces
                                   (dawg plugin --help for the commands)
  dawg dawgs <command>             Make, list, change and delete dawgs, long-lived helpers
                                   with a role (dawg dawgs --help for the commands)
  dawg auto-mode <command>         Show, review and reset auto mode's rules: defaults,
                                   config, critique, reset (dawg auto-mode --help)

The prompt for -p comes from the arguments, or from standard input when none is given.

Model (one of):
  --endpoint <url>                 An OpenAI-compatible root, e.g. http://127.0.0.1:8080/v1.
                                   The API key is read from DAWG_API_KEY only.
  --model-file <path.gguf>         Run a local model file with the bundled llama-server
  --context-size <tokens>          Context window for --model-file (default 32768)
  (neither)                        Use the endpoint in DAWG_ENDPOINT
  --model <id>                     The model to use on the endpoint
  --effort <level>                 Reasoning effort, from the levels the model offers
                                   (for example low, medium or xhigh)
  --prompt-set <set>               What sessions start with: full (all instructions and tools),
                                   lean (fewer, so a small model answers sooner and keeps more
                                   of its context window) or auto (default: DAWG_PROMPT_SET,
                                   else what suits the model)
  --project-text <place>           Where sessions have the project's instruction files and
                                   memory: start (in the system message), note (in the first
                                   note, so the system message is the same in every project)
                                   or auto (default: DAWG_PROJECT_TEXT, else what suits the
                                   model)

Output (with -p):
  --output-format <format>         text (default): the final message
                                   json: one object with the result, usage and session id
                                   stream-json: every protocol event, one JSON object per line,
                                   then a result line ("type": "result")
  --json-schema <JSON|@file>       Structured output: the answer must be a JSON object that
                                   follows this JSON Schema (draft-07 unless $schema names
                                   2019-09 or 2020-12), given inline or read from a file with
                                   @path. Printed as JSON with text, in "structured_output" with
                                   json, and on turn.finished and the result line with
                                   stream-json

Permissions:
  --permission-mode <mode>         default, acceptEdits, plan, dontAsk, bypassPermissions or
                                   auto (experimental: a safety check answers in your place;
                                   turns the sandbox on, which it needs)
  --dangerously-skip-permissions   Same as --permission-mode bypassPermissions
  --allowedTools <rules...>        Allow rules, e.g. "Bash(npm test *)" Edit Read
  --disallowedTools <rules...>     Deny rules, in the same form
  --sandbox                        Run shell commands in the sandbox (macOS): they may write
                                   only in the working directories and temp, and reach only
                                   the hosts in sandbox.network.allowedDomains. Same as
                                   "sandbox": { "enabled": true } in a settings file

Session:
  -c, --continue                   Continue the most recent session in the working directory
  -r, --resume <id>                Resume a session by id, from any directory
  --cwd <dir>                      Working directory (default: the current one)
  --add-dir <dir...>               More directories the agent may read and edit
  --max-turns <n>                  Most model requests in one turn
  --approve-project-code           Approve the hooks, skills and MCP servers the project
                                   defines now, without asking (otherwise -p never runs
                                   them until they are approved)

MCP servers:
  --mcp-config <file or JSON...>   The session's own servers: a file, or a JSON string, with
                                   an "mcpServers" object as in .mcp.json. Repeatable; a later
                                   one wins for the same name. They need no approval
  --strict-mcp-config              Only the --mcp-config servers, none of the project's or yours

Subagents:
  --agents <JSON>                  The session's own subagents: '{"name": {"description": ...,
                                   "prompt": ..., and any agent file field}}'. They come before
                                   agent files of the same name and need no approval. With -p,
                                   a file holding the JSON works too
  --agent <name>                   Run a new session as this agent: its prompt, tools, model
                                   and settings, from an agent file or --agents. Over the
                                   "agent" setting. Its initialPrompt is the first turn

Web search (WebSearch is offered only when a service is set; WebFetch needs nothing):
  DAWG_SEARCH_PROVIDER             brave (the default with a key), tavily or searxng
  DAWG_SEARCH_API_KEY              Your key for Brave Search or Tavily
  DAWG_SEARXNG_URL                 A SearXNG instance's address

Other:
  --verbose                        Diagnostics on standard error
  -h, --help                       This help
  -v, --version                    The version

Exit codes: 0 completed, 1 model or engine error, 2 bad usage, 3 turn limit reached,
4 a dawg finished and needs you (dawg dawgs send --wait),
129 terminal closed (SIGHUP), 130 interrupted (SIGINT), 143 terminated (SIGTERM).
`;
