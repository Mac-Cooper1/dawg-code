/**
 * `dawg auto-mode …` (round 7 follow-up), as code.claude.com/docs/en/auto-mode-config ("Inspect
 * the defaults and your effective config") and the CLI reference document `claude auto-mode`:
 *
 * - `defaults [--label <prefix>]`: the rules auto mode's check is built with, as one JSON object
 *   of four lists (engine `permissions/auto/defaults.ts`, printed, never restated here);
 * - `config`: the same lists with the person's `autoMode` settings laid over them, read as the
 *   engine reads them (compat `loadSettings`): from the person's own files only, never a
 *   project's. Standard error says which files that was;
 * - `critique`: the person's own entries to the model for review (engine
 *   `permissions/auto/critique.ts`), on the helper model when there is one;
 * - `reset`: removes `autoMode` from `~/.dawg/settings.json`, after showing it and asking, through
 *   compat's settings writer, which writes only dawg's own files. Claude Code's
 *   `~/.claude/settings.json` is read, to say whether it has a section of its own, and never
 *   written.
 *
 * No engine and no session: the rules come from the engine package, the settings from compat,
 * and only `critique` talks to a model.
 */
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  type AutoModeSettings,
  dawgSettingsPath,
  editDawgSettingsFile,
  loadSettings,
  parseSettingsText,
  type Settings,
  type SettingsFileSpec,
  SettingsWriteError,
  settingsFilePaths,
  settingsWriteProblem,
} from "@dawg/compat";
import {
  AUTO_MODE_LIST_KEYS,
  type AutoModeListKey,
  autoModeListsAsDocumented,
  autoModeListsWithoutDefaults,
  autoModeModelAsked,
  autoModeModelNote,
  autoModeRuleLabel,
  critiqueAutoMode,
  customAutoModeEntries,
  DEFAULT_LISTS,
  getModelProfile,
  matchAutoModeLabel,
  resolveAutoModeLists,
} from "@dawg/engine";
import { resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";
import { type ModelSetup, ModelSetupError, type ModelSetupOptions, setupModels } from "./models.ts";
import { profileIdForModel } from "./profiles.ts";

export const AUTO_MODE_HELP = `Usage: dawg auto-mode <command> [options]

The rules auto mode's safety check judges by: dawg's own, and the entries you add in the
autoMode section of your settings (environment, allow, soft_deny and hard_deny).

Commands:
  defaults [--label <prefix>]   dawg's built-in rules, as one JSON object with the lists
                                allow, soft_deny, hard_deny and environment. --label prints
                                only the rules whose label starts with <prefix> (any case)
  config                        The same lists with your autoMode settings applied, "$defaults"
                                spliced in where you put it. Read from your own settings files
                                only (~/.dawg/settings.json, ~/.claude/settings.json), never a
                                project's; standard error says which
  critique [model options]      Ask the model to review the entries you wrote, for ones that
                                are ambiguous, redundant or likely to misfire. Uses the helper
                                model when there is one. Sends nothing if you wrote none
  reset [-y]                    Remove the autoMode section from ~/.dawg/settings.json, after
                                showing it and asking; -y (--yes) does not ask. Claude Code's
                                ~/.claude/settings.json is never changed

Model options (critique), as for dawg:
  --endpoint <url>  --model-file <path.gguf>  --context-size <tokens>  --model <id>
  (or DAWG_ENDPOINT); --verbose says where the request goes

Exit codes: 0 done (or nothing to do), 1 the model failed or a file could not be changed,
2 bad usage or no model configured, 130 interrupted (SIGINT), 143 terminated (SIGTERM).
`;

/** How long `critique` waits for a helper model that is still loading before using the model. */
export const HELPER_WAIT_MS = 60_000;

/** Characters of a settings section `reset` prints before asking. */
const SHOWN_SECTION_CHARS = 20_000;

/** A yes-or-no answer, or Ctrl+C at the question. */
export type ConfirmAnswer = boolean | "interrupted";

export interface AutoModeCliDeps {
  /** Asks a yes-or-no question; default reads a line from the terminal. */
  confirm?: (question: string) => Promise<ConfirmAnswer>;
  /** The review's time limit; default the engine's `CRITIQUE_TIMEOUT_MS`. */
  critiqueTimeoutMs?: number;
  /** How long to wait for a loading helper model; default `HELPER_WAIT_MS`. */
  helperWaitMs?: number;
  /** Sets up the model from the model options; default `setupModels`. For tests. */
  setupModels?: (options: ModelSetupOptions) => Promise<ModelSetup>;
}

class UsageError extends Error {}

const COMMANDS = ["defaults", "config", "critique", "reset"] as const;
type Command = (typeof COMMANDS)[number];

const VALUE_FLAGS = new Set(["--label", "--endpoint", "--model", "--model-file", "--context-size"]);
const BOOLEAN_FLAGS = new Set(["--yes", "--verbose", "--help"]);
const SHORT: Record<string, string> = { "-y": "--yes", "-h": "--help" };

/** The options each command takes. */
const TAKES: Record<Command, readonly string[]> = {
  defaults: ["--label"],
  config: [],
  critique: ["--endpoint", "--model", "--model-file", "--context-size", "--verbose"],
  reset: ["--yes"],
};

interface Parsed {
  words: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

function parse(argv: readonly string[]): Parsed {
  const words: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (afterDoubleDash || !arg.startsWith("-") || arg === "-") {
      words.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const typed = eq === -1 ? arg : arg.slice(0, eq);
    const name = SHORT[typed] ?? typed;
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq !== -1) throw new UsageError(`${typed} takes no value.`);
      flags.add(name);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new UsageError(`Unknown option ${printable(typed)}.`);
    let value: string;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith("-") && next !== "-")) {
        throw new UsageError(`${name} needs a value.`);
      }
      value = next;
      i += 1;
    }
    if (values.has(name)) throw new UsageError(`${name} was given twice.`);
    values.set(name, value);
  }
  return { words, flags, values };
}

function positiveInt(flag: string, value: string): number {
  if (!/^\d+$/.test(value) || Number(value) <= 0 || !Number.isSafeInteger(Number(value))) {
    throw new UsageError(`${flag} needs a positive whole number, not "${printable(value)}".`);
  }
  return Number(value);
}

export async function runAutoMode(
  argv: readonly string[],
  io: Io,
  deps: AutoModeCliDeps = {},
): Promise<number> {
  try {
    const parsed = parse(argv);
    const command = parsed.words[0];
    if (parsed.flags.has("--help") || command === "help") {
      io.stdout.write(AUTO_MODE_HELP);
      return EXIT.ok;
    }
    if (command === undefined) {
      io.stdout.write(AUTO_MODE_HELP);
      return EXIT.usage;
    }
    if (!(COMMANDS as readonly string[]).includes(command)) {
      throw new UsageError(
        `Unknown command ${printable(command)}. Run dawg auto-mode --help for the commands.`,
      );
    }
    const verb = command as Command;
    if (parsed.words.length > 1) {
      throw new UsageError(`dawg auto-mode ${verb} takes no arguments.`);
    }
    const refused = [...parsed.flags, ...parsed.values.keys()].filter(
      (name) => !TAKES[verb].includes(name),
    );
    if (refused.length > 0) {
      throw new UsageError(`dawg auto-mode ${verb} does not take ${refused.join(", ")}.`);
    }
    switch (verb) {
      case "defaults":
        return defaults(io, parsed.values.get("--label"));
      case "config":
        return await config(io);
      case "critique":
        return await critique(io, parsed, deps);
      case "reset":
        return await reset(io, parsed.flags.has("--yes"), deps);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr.write(`dawg auto-mode: ${error.message}\n`);
      return EXIT.usage;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------------------------------

/**
 * Characters JSON leaves as they are that a terminal would act on or hide: DEL and the C1
 * controls, line and paragraph separators, direction marks and zero-width characters.
 */
const UNSAFE_IN_JSON =
  /[\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** In one line of text, the same and the C0 controls too. */
const UNSAFE_IN_LINE = new RegExp(`[\\u0000-\\u001f${UNSAFE_IN_JSON.source.slice(1, -1)}]`, "g");

function escapeChar(c: string): string {
  return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/**
 * JSON for a terminal: what settings files hold is printed as data, so anything a terminal would
 * act on is written as an escape, which reads back as the same value.
 */
function printableJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(UNSAFE_IN_JSON, escapeChar);
}

/** One line of text from a file or the command line, with nothing a terminal would act on. */
function printable(text: string): string {
  return text.replace(UNSAFE_IN_LINE, escapeChar);
}

/** A path under the home folder written from `~`, as the settings docs write them. */
function tilde(p: string, homeDir: string): string {
  const home = path.resolve(homeDir);
  if (p === home) return "~";
  return printable(p.startsWith(`${home}${path.sep}`) ? `~${p.slice(home.length)}` : p);
}

function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

// ---------------------------------------------------------------------------------------------
// defaults
// ---------------------------------------------------------------------------------------------

function defaults(io: Io, label: string | undefined): number {
  const lists = autoModeListsAsDocumented(DEFAULT_LISTS);
  if (label === undefined) {
    io.stdout.write(`${printableJson(lists)}\n`);
    return EXIT.ok;
  }
  if (label.trim() === "") {
    throw new UsageError("--label needs the start of a rule's label, such as 'Destroying work'.");
  }
  const picked = matchAutoModeLabel(lists, label);
  io.stdout.write(`${printableJson(picked)}\n`);
  if (Object.values(picked).every((rules) => rules.length === 0)) {
    // Labels are dawg's own, so one copied from Claude Code's docs finds nothing: name them.
    const known = AUTO_MODE_LIST_KEYS.map(
      ([key]) => `  ${key}: ${lists[key].map(autoModeRuleLabel).join("; ")}`,
    );
    io.stderr.write(
      `No rule's label starts with ${printable(JSON.stringify(label.trim()))}. dawg's rules are labelled:\n${known.join("\n")}\n`,
    );
  }
  return EXIT.ok;
}

// ---------------------------------------------------------------------------------------------
// Reading the person's settings, as the engine does
// ---------------------------------------------------------------------------------------------

interface OwnFile {
  spec: SettingsFileSpec;
  exists: boolean;
  /** The `autoMode` keys it sets (lists and `classifyAllShell`); null when it has no `autoMode`. */
  sets: string[] | null;
  /** What is wrong with the file, or inside its `autoMode`, as sentences. */
  problems: string[];
}

interface OwnSettings {
  homeDir: string;
  /** Merged as a session in the current folder gets them. */
  settings: Settings;
  /** The person's own files, as `loadSettings` reads them, highest precedence first. */
  files: OwnFile[];
  /** Files of the project's whose `autoMode` the engine set aside. */
  ignored: string[];
}

async function readOwnFile(spec: SettingsFileSpec): Promise<OwnFile> {
  let text: string;
  try {
    text = await readFile(spec.path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { spec, exists: false, sets: null, problems: [] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return { spec, exists: true, sets: null, problems: [`could not be read: ${detail}`] };
  }
  const read = parseSettingsText(text, spec.path, spec.origin);
  const own = read.autoMode;
  const sets =
    own === null
      ? null
      : [
          ...AUTO_MODE_LIST_KEYS.filter(([, field]) => own[field] !== null).map(([key]) => key),
          ...(own.classifyAllShell === null ? [] : ["classifyAllShell"]),
        ];
  const problems = [
    ...read.problems
      .filter((p) => p.key === null || p.key === "autoMode" || p.key.startsWith("autoMode."))
      .map((p) => (p.key === null ? p.message : `${p.key}: ${p.message}`)),
    ...read.ignoredKeys
      .filter((key) => key.startsWith("autoMode."))
      .map((key) => `${key} is not an autoMode setting; ignored.`),
  ];
  return { spec, exists: true, sets, problems };
}

async function readOwnSettings(io: Io): Promise<OwnSettings> {
  const { homeDir } = resolvePaths(io.env);
  const projectDir = path.resolve(io.cwd);
  // Exactly the engine's reading: every level is read, and only the person's own files may set
  // autoMode (compat settings/load.ts). The project is read only so that what it would have set
  // can be named as not used.
  const settings = await loadSettings({ projectDir, homeDir });
  const files = await Promise.all(settingsFilePaths(null, homeDir).map(readOwnFile));
  const own = new Set(files.map((f) => f.spec.path));
  const ignored = settings.problems
    .filter((p) => p.key === "autoMode" && !own.has(p.path))
    .map((p) => p.path);
  return { homeDir, settings, files, ignored: [...new Set(ignored)] };
}

/** Where auto mode's settings came from, for standard error. */
function sourceLines(
  read: OwnSettings,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const lines = [
    "Auto mode's settings come from your own files only; their entries are combined, the first file's first:",
  ];
  for (const file of read.files) {
    const where = tilde(file.spec.path, read.homeDir);
    const what = !file.exists
      ? "not there"
      : file.sets === null
        ? "no autoMode"
        : file.sets.length === 0
          ? "autoMode, with nothing in it"
          : `autoMode sets ${file.sets.join(", ")}`;
    lines.push(`  ${where}: ${what}`);
    for (const problem of file.problems) lines.push(`  ${where}: ${printable(problem)}`);
  }
  for (const file of read.ignored) {
    lines.push(
      `Not used: ${tilde(file, read.homeDir)} has autoMode, but a project's files cannot change what auto mode allows.`,
    );
  }
  const auto = read.settings.autoMode;
  if (auto?.classifyAllShell === true) {
    lines.push(
      "autoMode.classifyAllShell is on: in auto mode every shell command goes to the check.",
    );
  }
  if (auto?.disabled === true) {
    lines.push(
      "Auto mode is turned off by permissions.disableAutoMode, so no session uses these rules now.",
    );
  }
  // Round 9: the model the check is asked to run on, and what it comes to.
  const model = autoModeModelNote(autoModeModelAsked(read.settings, env));
  if (model !== null) lines.push(printable(model));
  return lines;
}

// ---------------------------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------------------------

async function config(io: Io): Promise<number> {
  const read = await readOwnSettings(io);
  io.stderr.write(`${sourceLines(read, io.env).join("\n")}\n`);
  const lists = autoModeListsAsDocumented(resolveAutoModeLists(read.settings.autoMode));
  io.stdout.write(`${printableJson(lists)}\n`);
  return EXIT.ok;
}

// ---------------------------------------------------------------------------------------------
// critique
// ---------------------------------------------------------------------------------------------

/** What `critique` adds by itself: lists that replace dawg's defaults, which the docs warn of. */
function replacedNotes(settings: AutoModeSettings | undefined): string[] {
  const fields = new Map<string, keyof typeof DEFAULT_LISTS>(
    AUTO_MODE_LIST_KEYS.map(([key, field]) => [key, field]),
  );
  return autoModeListsWithoutDefaults(settings).map((key: AutoModeListKey) => {
    const field = fields.get(key) as keyof typeof DEFAULT_LISTS;
    const defaults = count(
      DEFAULT_LISTS[field].length,
      `default ${key} rule`,
      `default ${key} rules`,
    );
    const own = settings?.[field] ?? [];
    if (own.every((entry) => entry.trim() === "")) {
      return `Note: your ${key} list is empty, with no "$defaults", so auto mode has no ${key} rules at all: it replaces dawg's ${defaults} with nothing. Add "$defaults" to it to keep them.`;
    }
    return `Note: your ${key} list has no "$defaults", so it replaces dawg's ${defaults}. Add "$defaults" to it to keep them.`;
  });
}

/** Waits for a helper model that is still loading, within `waitMs`, unless stopped. */
async function waitForHelper(
  models: ModelSetup,
  waitMs: number,
  signal: AbortSignal,
  log: (line: string) => void,
): Promise<void> {
  if (models.helperReady === undefined) return;
  const ready = models.helperReady();
  // Without a helper, or with one already up, this settles at once; say why there is a wait.
  const pending = await Promise.race([
    ready.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 0)),
  ]);
  if (!pending) return;
  log(`Waiting for the helper model to load (up to ${Math.round(waitMs / 1000)} s)...`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  try {
    await Promise.race([
      ready,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
      new Promise<void>((resolve) => {
        onAbort = resolve;
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function critique(io: Io, parsed: Parsed, deps: AutoModeCliDeps): Promise<number> {
  const endpoint = parsed.values.get("--endpoint") ?? null;
  const modelFile = parsed.values.get("--model-file") ?? null;
  const contextText = parsed.values.get("--context-size");
  if (endpoint !== null && modelFile !== null) {
    throw new UsageError("Give --endpoint or --model-file, not both.");
  }
  if (contextText !== undefined && modelFile === null) {
    throw new UsageError("--context-size only applies to --model-file.");
  }
  const contextSize = contextText === undefined ? null : positiveInt("--context-size", contextText);
  const log = (line: string) => io.stderr.write(`${line}\n`);
  const verbose = parsed.flags.has("--verbose") ? log : () => {};

  const read = await readOwnSettings(io);
  for (const file of read.ignored) {
    log(
      `Not used: ${tilde(file, read.homeDir)} has autoMode, but a project's files cannot change what auto mode allows.`,
    );
  }
  for (const file of read.files) {
    for (const problem of file.problems) {
      log(`${tilde(file.spec.path, read.homeDir)}: ${printable(problem)}`);
    }
  }
  const own = read.settings.autoMode;
  const entries = customAutoModeEntries(own);
  if (entries.length === 0) {
    // A list set to [] has no entries to review, yet it takes dawg's defaults away.
    const notes = replacedNotes(own);
    io.stdout.write(
      notes.length === 0
        ? "You have no auto mode entries of your own to review: neither ~/.dawg/settings.json nor ~/.claude/settings.json adds any to autoMode, so auto mode uses dawg's defaults (dawg auto-mode defaults). Nothing was sent.\n"
        : `You have no auto mode entries of your own to review, so nothing was sent.\n${notes.join("\n")}\n`,
    );
    return EXIT.ok;
  }

  const paths = resolvePaths(io.env);
  let models: ModelSetup;
  try {
    models = await (deps.setupModels ?? setupModels)({
      endpoint,
      modelFile,
      contextSize,
      model: parsed.values.get("--model") ?? null,
      env: io.env,
      dawgHome: paths.dawgHome,
      log: verbose,
    });
  } catch (error) {
    if (error instanceof ModelSetupError) {
      io.stderr.write(`dawg auto-mode: ${error.message}\n`);
      return error.kind === "usage" ? EXIT.usage : EXIT.error;
    }
    throw error;
  }

  const controller = new AbortController();
  let signalled: "SIGINT" | "SIGTERM" | null = null;
  const codeFor = (signal: "SIGINT" | "SIGTERM") =>
    signal === "SIGTERM" ? EXIT.terminated : EXIT.interrupted;
  const stopSignals = io.onSignal((signal) => {
    // A second signal does not wait for the request to wind down.
    if (signalled !== null) io.exitNow(codeFor(signal));
    signalled = signal;
    controller.abort();
  });
  const stopHangup = io.onHangup?.(async () => {
    controller.abort();
    await models.close();
  });
  try {
    await waitForHelper(models, deps.helperWaitMs ?? HELPER_WAIT_MS, controller.signal, log);
    if (signalled !== null) return codeFor(signalled);
    const connection = await models.provider.connect(null);
    // The side client: the helper while it is ready, else the model, as the check's requests go.
    const side = connection.utility ?? { client: connection.client };
    const model = side.client.endpoint;
    const weakest = model.template?.reasoningEffortLevels?.[0];
    const kwargs = getModelProfile(profileIdForModel(model.model)).chatTemplateKwargs;
    const perList = AUTO_MODE_LIST_KEYS.map(
      ([key]) => [key, entries.filter((e) => e.list === key).length] as const,
    )
      .filter(([, n]) => n > 0)
      .map(([key, n]) => `${key} ${n}`);
    log(
      `Asking ${printable(model.model)} to review your ${count(entries.length, "entry", "entries")} (${perList.join(", ")})...`,
    );
    const result = await critiqueAutoMode({
      target: {
        client: side.client,
        ...(side.slot === undefined ? {} : { slot: side.slot }),
        ...(weakest === undefined ? {} : { reasoningEffort: weakest }),
        ...(kwargs === null ? {} : { chatTemplateKwargs: kwargs }),
      },
      settings: own,
      signal: controller.signal,
      ...(deps.critiqueTimeoutMs === undefined ? {} : { timeoutMs: deps.critiqueTimeoutMs }),
    });
    if (signalled !== null) return codeFor(signalled);
    if (result.kind === "nothing") return EXIT.ok;
    if (result.kind === "failed") {
      io.stderr.write(`dawg auto-mode: ${result.reason}\n`);
      return EXIT.error;
    }
    if (result.cut > 0) {
      log(
        `${count(result.cut, "entry was", "entries were")} too long to send whole: only the start of each went.`,
      );
    }
    if (result.leftOut > 0) {
      log(
        `${count(result.leftOut, "entry was", "entries were")} past the review's limit and not sent.`,
      );
    }
    if (result.truncated) log("The review was cut short.");
    const notes = replacedNotes(own);
    io.stdout.write(`${result.text}\n${notes.length === 0 ? "" : `\n${notes.join("\n")}\n`}`);
    return EXIT.ok;
  } finally {
    stopSignals();
    stopHangup?.();
    await models.close();
  }
}

// ---------------------------------------------------------------------------------------------
// reset
// ---------------------------------------------------------------------------------------------

function terminalConfirm(io: Io): ((question: string) => Promise<ConfirmAnswer>) | null {
  if (io.stdin.isTTY !== true || io.stdout.isTTY !== true) return null;
  return (question) =>
    new Promise((resolve) => {
      const rl = createInterface({ input: io.stdin, output: io.stdout });
      let answered = false;
      const answer = (value: ConfirmAnswer, endLine: boolean) => {
        if (answered) return;
        answered = true;
        // What follows starts on a line of its own, not after the question.
        if (endLine) io.stdout.write("\n");
        resolve(value);
        rl.close();
      };
      rl.question(`${question} [y/N] `, (line) => answer(/^y(es)?$/i.test(line.trim()), false));
      // The terminal is raw while readline reads, so Ctrl+C arrives here, not as a signal.
      rl.on("SIGINT", () => answer("interrupted", true));
      // Ctrl+D, or the input ending, is no.
      rl.on("close", () => answer(false, true));
    });
}

/** A settings file's top-level object, or null when it is missing or holds none. */
async function readObject(file: string): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return null;
  }
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (body.trim() === "") return {};
  try {
    const data: unknown = JSON.parse(body);
    return typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

class ChangedMeanwhile extends Error {}

async function reset(io: Io, yes: boolean, deps: AutoModeCliDeps): Promise<number> {
  const out = (text: string) => io.stdout.write(`${text}\n`);
  const { homeDir } = resolvePaths(io.env);
  const file = dawgSettingsPath("user", { projectDir: null, homeDir });
  const shownFile = tilde(file, homeDir);
  const claudeFile = path.join(path.resolve(homeDir), ".claude", "settings.json");
  // Read only, to say whether Claude Code's own file has a section that stays: when links make
  // the two one file, it would not stay (and compat's writer refuses that write).
  const claude = await readObject(claudeFile);
  const [realFile, realClaudeFile] = await Promise.all(
    [file, claudeFile].map((p) => realpath(p).catch(() => path.resolve(p))),
  );
  const claudeNote =
    claude !== null && Object.hasOwn(claude, "autoMode") && realFile !== realClaudeFile
      ? `${tilde(claudeFile, homeDir)} has an autoMode section too. It is Claude Code's file, which dawg never changes, so it stays, and auto mode goes on reading it. Remove it there yourself if you want dawg's defaults alone.`
      : null;

  // What would stop the write (a file that is not JSON, a link into a .claude folder) stops it
  // here, before anything is shown or asked.
  const problem = await settingsWriteProblem(file, { homeDir });
  if (problem !== null) {
    io.stderr.write(`dawg auto-mode: ${printable(problem)} Nothing was changed.\n`);
    return EXIT.error;
  }
  const data = await readObject(file);
  if (data === null || !Object.hasOwn(data, "autoMode")) {
    out(`${shownFile} has no autoMode section: nothing to reset.`);
    if (claudeNote !== null) out(claudeNote);
    return EXIT.ok;
  }

  const section = data.autoMode;
  const shown = printableJson(section);
  out(`This removes the autoMode section from ${shownFile}:`);
  out(
    shown.length <= SHOWN_SECTION_CHARS
      ? shown
      : `${shown.slice(0, SHOWN_SECTION_CHARS)}\n… (${(shown.length - SHOWN_SECTION_CHARS).toLocaleString("en-US")} more characters; see the file)`,
  );
  out(
    claudeNote ??
      "Auto mode then uses dawg's defaults (dawg auto-mode defaults); classifyAllShell goes too.",
  );
  if (!yes) {
    const confirm = deps.confirm ?? terminalConfirm(io);
    if (confirm === null) {
      io.stderr.write(
        "dawg auto-mode: nothing to ask here. Read what goes above, then run again with --yes to remove it.\n",
      );
      return EXIT.usage;
    }
    const answer = await confirm(`Remove autoMode from ${shownFile}?`);
    if (answer === "interrupted") {
      io.stderr.write("Nothing was changed.\n");
      return EXIT.interrupted;
    }
    if (!answer) {
      out("Nothing was changed.");
      return EXIT.ok;
    }
  }

  const expected = JSON.stringify(section);
  try {
    // compat's writer: only dawg's own settings files, never under a .claude folder (links
    // followed), never a file it cannot parse; every other key stays where it was.
    await editDawgSettingsFile(
      file,
      (current) => {
        // What is removed is what was shown: a section changed since then is left alone.
        if (JSON.stringify(current.autoMode) !== expected) throw new ChangedMeanwhile();
        delete current.autoMode;
      },
      { homeDir },
    );
  } catch (error) {
    if (error instanceof ChangedMeanwhile) {
      io.stderr.write(
        `dawg auto-mode: ${shownFile} changed after it was shown, so nothing was removed. Run dawg auto-mode reset again.\n`,
      );
      return EXIT.error;
    }
    if (error instanceof SettingsWriteError) {
      io.stderr.write(`dawg auto-mode: ${printable(error.message)} Nothing was changed.\n`);
      return EXIT.error;
    }
    // The system refused the write (permissions, a full disk): the file is as it was, since
    // the writer replaces it in one step.
    const detail = error instanceof Error ? error.message : String(error);
    io.stderr.write(
      `dawg auto-mode: could not change ${shownFile}: ${printable(detail)} Nothing was changed.\n`,
    );
    return EXIT.error;
  }
  out(
    claudeNote === null
      ? `Removed autoMode from ${shownFile}. Auto mode uses dawg's defaults.`
      : `Removed autoMode from ${shownFile}. Auto mode still reads the autoMode section in ${tilde(claudeFile, homeDir)}.`,
  );
  return EXIT.ok;
}
