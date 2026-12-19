/**
 * `dawg dawgs …` (Phase 6, milestone 1): the dawgs of this data root, listed, shown, made,
 * changed and deleted. No engine is started: the work is the engine package's store, the one the
 * app uses (packages/engine/src/dawgs), so an open app sees a change within a second.
 *
 * Every word printed here is in the engine's dawgs/words.ts, which one test keeps free of the
 * words a dawg is never called by.
 *
 * `list` and `show` change nothing, not even by making the data root. `new` asks for what is
 * missing and `rm` asks first, in a terminal only and never with `--json`; with nobody to ask,
 * what is missing is bad usage.
 *
 * Milestone 9: `export` writes a dawg's record and instructions as a folder, and `import` reads
 * one back. An import is someone else's text, so it is shown whole, written out, as the card in
 * the app shows it, and asked about first (or `--yes`).
 */
import { createReadStream } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import {
  budgetsOf,
  DAWGS_HELP,
  DawgDesk,
  DawgError,
  type DawgRecord,
  type DawgStore,
  exportDawg,
  importPreview,
  proposalOf,
  type RecordRead,
  STARTING_ROLES,
  type StoredDawg,
  TERMINAL,
  toDawg,
  WORDS,
} from "@dawg/engine";
import {
  checkDawgLine,
  DAWG_LIMITS,
  DAWG_RUN_BUDGETS,
  type DawgFrom,
  DawgPictureInputSchema,
  type DawgProposal,
  type DawgRunBudget,
  type DawgRunBudgetsChange,
  DawgRunBudgetsChangeSchema,
  visibleLine,
  visibleText,
  writtenDawgHandle,
} from "@dawg/protocol";
import { resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

export class UsageError extends Error {}
/** Ctrl+C at a question. */
export class Interrupted extends Error {}

/** Asks for one line; null when the input ends instead (Ctrl+D). */
export type Ask = (question: string) => Promise<string | null>;

/**
 * Asks at the terminal, or null where standard input or output is not one. Review: one reader for
 * every question of a run, which keeps the lines typed or pasted ahead of a question for it.
 */
export function terminalAsk(io: Io): Terminal | null {
  if (io.stdin.isTTY !== true || io.stdout.isTTY !== true) return null;
  let rl: ReturnType<typeof createInterface> | null = null;
  const lines: string[] = [];
  let ended: "closed" | "interrupted" | null = null;
  let waiting: { resolve: (line: string | null) => void; reject: (error: Error) => void } | null =
    null;
  /** Review: the rest of the input, once a question has opened the reader (`rest`). */
  let collecting: { take: (line: string) => void; done: () => void; fail: () => void } | null =
    null;
  const open = () => {
    if (rl !== null) return rl;
    rl = createInterface({ input: io.stdin, output: io.stdout, terminal: true });
    rl.on("line", (line) => {
      if (collecting !== null) collecting.take(line);
      else if (waiting === null) lines.push(line);
      else waiting.resolve(line);
      waiting = null;
    });
    // The terminal is raw while it is read, so Ctrl+C arrives here, not as a signal.
    rl.on("SIGINT", () => {
      ended = "interrupted";
      waiting?.reject(new Interrupted());
      waiting = null;
      collecting?.fail();
      rl?.close();
    });
    // Ctrl+D, or the input ending.
    rl.on("close", () => {
      ended ??= "closed";
      waiting?.resolve(null);
      waiting = null;
      collecting?.done();
    });
    return rl;
  };
  /**
   * Review: what is typed after the questions, up to Ctrl+D, as `--instructions -` reads it once
   * the reader holds the input: the reader keeps it, and lines typed ahead are part of it. Null
   * when no question opened the reader, and the input is read as it is.
   */
  const rest = (max: number): Promise<string> | null => {
    if (rl === null) return null;
    const reader = rl;
    return new Promise((resolve, reject) => {
      const taken: string[] = [];
      let size = 0;
      const text = () => taken.map((line) => `${line}\n`).join("");
      const take = (line: string) => {
        taken.push(line);
        size += Buffer.byteLength(line, "utf8") + 1;
        // Read no further than the limit: what was read already says it is over.
        if (size > max) reader.close();
      };
      for (const line of lines.splice(0)) take(line);
      const now = state();
      if (now === "interrupted") reject(new Interrupted());
      else if (now === "closed" || size > max) resolve(text());
      else {
        collecting = {
          take,
          done: () => resolve(text()),
          fail: () => reject(new Interrupted()),
        };
      }
    });
  };
  /** Read afresh: the reader's handlers change it while a question is written. */
  const state = (): typeof ended => ended;
  const ask: Ask = (question) => {
    const reader = open();
    if (ended === "interrupted") return Promise.reject(new Interrupted());
    reader.setPrompt(question);
    reader.prompt(true);
    const line = lines.shift();
    if (line !== undefined) {
      io.stdout.write(`${line}\n`);
      return Promise.resolve(line);
    }
    // Ctrl+C or Ctrl+D may have come while the question was being written.
    const now = state();
    if (now === "interrupted") return Promise.reject(new Interrupted());
    if (now !== null) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      waiting = { resolve, reject };
    });
  };
  return { ask, rest, close: () => rl?.close() };
}

interface Terminal {
  ask: Ask;
  rest: (max: number) => Promise<string> | null;
  close: () => void;
}

/**
 * Review: JSON for a terminal. What another process wrote (instructions, a path) may hold control
 * or invisible characters: each is written as its `\u` escape, which JSON reads back the same.
 */
export function jsonText(value: unknown, indent = 2): string {
  return JSON.stringify(value, null, indent).replace(
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    (character) =>
      character === "\n"
        ? character
        : [...character]
            .flatMap((c) => c.split(""))
            .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
            .join(""),
  );
}

/** Milestone 19: a dawg's own limits on its runs, and the most each may be. */
const LIMITS = {
  "--run-minutes": "minutesPerRun",
  "--run-tokens": "tokensPerRun",
  "--day-minutes": "minutesPerDay",
  "--day-runs": "runsPerDay",
  "--disk": "homeBytes",
} as const satisfies Record<string, DawgRunBudget>;
type LimitOption = keyof typeof LIMITS;
const LIMIT_OPTIONS = Object.keys(LIMITS) as LimitOption[];

const VALUES = [
  "--name",
  "--role",
  "--description",
  "--from",
  "--handle",
  "--instructions",
  ...LIMIT_OPTIONS,
] as const;
type ValueOption = (typeof VALUES)[number];
type Flag = "--json" | "--yes" | "--help";
const FLAGS: Readonly<Record<string, Flag>> = {
  "--json": "--json",
  "--yes": "--yes",
  "-y": "--yes",
  "--help": "--help",
  "-h": "--help",
};

/** What each command takes, `--json` and `--help` apart. */
const COMMANDS: Readonly<Record<string, readonly (ValueOption | Flag)[]>> = {
  list: [],
  show: [],
  new: ["--role", "--description", "--from", "--handle", "--instructions"],
  edit: ["--name", "--role", "--description", "--handle", "--instructions", ...LIMIT_OPTIONS],
  rm: ["--yes"],
  // Milestone 19.
  pause: [],
  resume: [],
  // Milestone 9.
  export: [],
  import: ["--name", "--handle", "--yes"],
};

interface Parsed {
  command: string | undefined;
  words: string[];
  values: Partial<Record<ValueOption, string>>;
  flags: ReadonlySet<Flag>;
}

const isValueOption = (option: string): option is ValueOption =>
  (VALUES as readonly string[]).includes(option);

function parse(argv: readonly string[]): Parsed {
  const words: string[] = [];
  const values: Parsed["values"] = {};
  const flags = new Set<Flag>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      words.push(arg);
      continue;
    }
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const option = equals === -1 ? arg : arg.slice(0, equals);
    if (isValueOption(option)) {
      const value = equals === -1 ? argv[++i] : arg.slice(equals + 1);
      if (value === undefined) throw new UsageError(TERMINAL.needsValue(option));
      values[option] = value;
      continue;
    }
    const flag = Object.hasOwn(FLAGS, option) ? FLAGS[option] : undefined;
    if (flag === undefined) throw new UsageError(TERMINAL.unknownOption(visibleLine(option, 40)));
    if (equals !== -1) throw new UsageError(TERMINAL.takesNoValue(option));
    flags.add(flag);
  }
  const [command, ...rest] = words;
  return { command, words: rest, values, flags };
}

/** Refuses an option the command would do nothing with. */
function checkOptions(command: string, { values, flags }: Parsed): void {
  const takes = COMMANDS[command] ?? [];
  for (const option of [...Object.keys(values), ...flags] as (ValueOption | Flag)[]) {
    if (option === "--json" || takes.includes(option)) continue;
    throw new UsageError(TERMINAL.optionNotHere(option, command));
  }
}

/**
 * A text file or standard input, read no further than a dawg's instructions can go. A pipe is
 * welcome (`--instructions <(…)`), so it is read as a stream.
 */
async function readInstructions(from: string, io: Io, terminal: Terminal | null): Promise<string> {
  // Review: after questions, the terminal's reader holds standard input, and reads it.
  const typed = from === "-" ? (terminal?.rest(DAWG_LIMITS.instructionsBytes) ?? null) : null;
  if (typed !== null) {
    const text = await typed;
    if (Buffer.byteLength(text, "utf8") > DAWG_LIMITS.instructionsBytes) {
      throw new UsageError(TERMINAL.instructionsOver);
    }
    return text;
  }
  const stream: Readable = from === "-" ? io.stdin : createReadStream(path.resolve(io.cwd, from));
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
      size += bytes.length;
      if (size > DAWG_LIMITS.instructionsBytes) throw new UsageError(TERMINAL.instructionsOver);
      chunks.push(bytes);
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    const shown = visibleLine(from, 200);
    throw new UsageError(
      code === "ENOENT" ? TERMINAL.noSuchFile(shown) : TERMINAL.fileNotRead(shown, code),
    );
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new UsageError(WORDS.instructionsNotText);
  }
}

type Line = "name" | "role" | "description";
const LINES: Readonly<Record<Line, { question: string; max: number }>> = {
  name: { question: TERMINAL.askName, max: DAWG_LIMITS.nameCharacters },
  role: { question: TERMINAL.askRole, max: DAWG_LIMITS.roleCharacters },
  description: { question: TERMINAL.askDescription, max: DAWG_LIMITS.descriptionCharacters },
};

/** A line given as an argument, checked before anything is asked. */
function givenLine(line: Line, text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const checked = checkDawgLine(text, LINES[line].max);
  if (!checked.ok) throw new UsageError(WORDS.line(line, checked.problem));
  return checked.line;
}

/**
 * Asks for one line until it can be used. Undefined where nobody can be asked, and when the person
 * ends the input instead.
 */
async function askLine(
  ask: Ask | null,
  out: (text: string) => void,
  line: Line,
): Promise<string | undefined> {
  for (;;) {
    const answer = ask === null ? null : await ask(LINES[line].question);
    if (answer === null) return undefined;
    const checked = checkDawgLine(answer, LINES[line].max);
    if (checked.ok) return checked.line;
    out(WORDS.line(line, checked.problem));
  }
}

/**
 * What `--from` names: a starting role, or a dawg to copy. With an "@" it is a dawg. Without, a
 * starting role comes before a dawg with the same handle.
 */
async function startFrom(store: DawgStore, text: string): Promise<DawgFrom> {
  const word = text.trim();
  if (!word.startsWith("@")) {
    const role = STARTING_ROLES.find(({ id }) => id === word.toLowerCase());
    if (role !== undefined) return { kind: "startingRole", id: role.id };
    const { dawgs, unreadable } = await store.list();
    const known = [
      ...dawgs.flatMap(({ record }) => [record.id, record.handle]),
      ...unreadable.flatMap(({ id, handle }) => [id, handle]),
    ];
    if (!known.includes(word) && !known.includes(writtenDawgHandle(word))) {
      throw new UsageError(TERMINAL.noSuchStart(visibleLine(word, 40)));
    }
  }
  const found = await store.find(word);
  return {
    kind: "dawg",
    dawgId: found.kind === "ok" ? found.dawg.record.id : found.dawg.id,
  };
}

const UNITS: Readonly<Record<string, number>> = {
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
};

/**
 * Milestone 19: the limits given, as `dawg.update` takes them: a number, or null for `default`,
 * which goes back to the Dawgs settings. Undefined when none is given.
 */
function givenLimits(values: Parsed["values"]): DawgRunBudgetsChange | undefined {
  const change: Partial<Record<DawgRunBudget, number | null>> = {};
  for (const option of LIMIT_OPTIONS) {
    const given = values[option];
    if (given === undefined) continue;
    const budget = LIMITS[option];
    const text = given.trim().toLowerCase();
    if (text === "default") {
      change[budget] = null;
      continue;
    }
    const size = /^(\d{1,15})(?:\.(\d{1,3}))?\s*([kmgt]b)$/.exec(text);
    const value =
      option !== "--disk"
        ? /^\d{1,15}$/.test(text)
          ? Number(text)
          : Number.NaN
        : size === null
          ? Number.NaN
          : Math.round(Number(`${size[1]}.${size[2] ?? "0"}`) * (UNITS[size[3] ?? ""] ?? 1));
    // The same bounds as the app's and `dawg.update`'s.
    const shape = DawgRunBudgetsChangeSchema.shape[budget];
    if (!shape.safeParse(value).success) {
      const shown = visibleLine(given, 40);
      const most = mostOf(budget);
      throw new UsageError(
        option === "--disk" ? TERMINAL.badDisk(shown) : TERMINAL.badLimit(option, shown, most),
      );
    }
    change[budget] = value;
  }
  return Object.keys(change).length === 0 ? undefined : change;
}

/** The most a limit may be, for a person. Found from the schema, so it is never out of step. */
function mostOf(budget: DawgRunBudget): string {
  const shape = DawgRunBudgetsChangeSchema.shape[budget];
  let low: number = DAWG_RUN_BUDGETS[budget];
  let high = Number.MAX_SAFE_INTEGER;
  while (low < high) {
    const middle = low + Math.ceil((high - low) / 2);
    if (shape.safeParse(middle).success) low = middle;
    else high = middle - 1;
  }
  return low.toLocaleString("en-US");
}

/** Milestone 19: a dawg's limits as they hold now: its own, else the Dawgs settings'. */
async function limitsOf(store: DawgStore, record: DawgRecord): Promise<string[]> {
  const { settings } = await store.settings();
  return TERMINAL.limits(budgetsOf(record, settings, 0), record.budgets);
}

/** A dawg by its handle where that can be told, for a person and for the next command. */
function handleOf(read: RecordRead): string {
  if (read.kind === "ok") return `@${read.dawg.record.handle}`;
  return read.dawg.handle === null ? read.dawg.id : `@${read.dawg.handle}`;
}

/** The dawg a command is about, which must be one that can be used. */
async function usable(store: DawgStore, text: string): Promise<StoredDawg> {
  const read = await store.find(text);
  if (read.kind === "unreadable") throw new DawgError("InvalidState", read.dawg.message);
  return read.dawg;
}

/**
 * Milestone 9: an import with the name or the handle the person gave in place of its own, checked
 * again as the card checks them.
 */
async function withOwn(
  store: DawgStore,
  proposal: DawgProposal,
  values: Parsed["values"],
): Promise<DawgProposal> {
  const name = values["--name"];
  const handle = values["--handle"];
  if (name === undefined && handle === undefined) return proposal;
  const picture = DawgPictureInputSchema.safeParse(proposal.picture);
  const again = proposalOf(
    {
      name: name ?? proposal.name,
      handle: handle ?? proposal.handle,
      role: proposal.role,
      description: proposal.description,
      instructions: proposal.instructions,
      tools: proposal.tools,
      skills: proposal.skills,
      picture: picture.success ? picture.data : null,
      grants: [],
    },
    await store.list(),
    null,
  );
  // Review: its texts were written out already, so the second look finds nothing to write out.
  // What the first found stays said.
  const writtenOut = [...new Set([...proposal.writtenOut, ...again.writtenOut])];
  return { ...again, writtenOut };
}

export interface DawgsCliDeps {
  /** Asks for a line; default reads one from the terminal. Null where nobody can be asked. */
  ask?: Ask | null;
}

export async function runDawgs(
  argv: readonly string[],
  io: Io,
  deps: DawgsCliDeps = {},
): Promise<number> {
  const out = (text: string) => void io.stdout.write(`${text}\n`);
  let closeTerminal: (() => void) | null = null;
  try {
    const parsed = parse(argv);
    const { command, words, values, flags } = parsed;
    if (command === undefined || command === "help" || flags.has("--help")) {
      io.stdout.write(DAWGS_HELP);
      return command === undefined && !flags.has("--help") ? EXIT.usage : EXIT.ok;
    }
    if (!Object.hasOwn(COMMANDS, command)) {
      throw new UsageError(TERMINAL.unknownCommand(visibleLine(command, 40)));
    }
    checkOptions(command, parsed);
    const json = flags.has("--json");
    const print = (value: unknown) => out(jsonText(value));
    const terminal = json || deps.ask !== undefined ? null : terminalAsk(io);
    closeTerminal = terminal?.close ?? null;
    const ask = json ? null : deps.ask === undefined ? (terminal?.ask ?? null) : deps.ask;
    // Milestone 19: the store, with what the files tell of each dawg's work beside it.
    const desk = new DawgDesk({ dataRoot: resolvePaths(io.env).dawgHome });
    const { store } = desk;
    const one = (): string => {
      const [handle, ...more] = words;
      if (handle === undefined) throw new UsageError(TERMINAL.nameHandle(command));
      if (more.length > 0) throw new UsageError(TERMINAL.oneHandle);
      return handle;
    };

    switch (command) {
      case "list": {
        if (words.length > 0) throw new UsageError(TERMINAL.listAlone);
        const listing = await desk.roster();
        if (json) {
          print(listing);
          return EXIT.ok;
        }
        if (listing.dawgs.length === 0 && listing.unreadable.length === 0) out(TERMINAL.none);
        for (const dawg of listing.dawgs) out(`${TERMINAL.row(dawg)}\n    ${dawg.description}`);
        if (listing.unreadable.length > 0) {
          if (listing.dawgs.length > 0) out("");
          out(TERMINAL.unusable);
          for (const dawg of listing.unreadable) out(`${dawg.id}  ${dawg.message}`);
        }
        return EXIT.ok;
      }

      case "show": {
        const stored = await usable(store, one());
        const dawg = await desk.show(stored);
        const { text, problem } = await store.instructions(dawg.id);
        if (json) {
          const { budgets } = stored.record;
          print({ dawg, instructions: text, instructionsProblem: problem, budgets });
          return EXIT.ok;
        }
        // The folder's path is the data root's, which may hold anything.
        for (const line of TERMINAL.card(dawg, visibleText(store.folder(dawg.id)))) out(line);
        for (const line of await limitsOf(store, stored.record)) out(line);
        if (problem !== null) out(problem);
        else if (text.trim() === "") out(TERMINAL.noInstructions);
        // Another process may have written the file: nothing in it reaches the terminal hidden.
        else out(`${TERMINAL.instructions}\n\n${visibleText(text.trimEnd())}`);
        return EXIT.ok;
      }

      case "new": {
        if (words.length > 1) throw new UsageError(TERMINAL.oneName);
        let name = givenLine("name", words[0]);
        let role = givenLine("role", values["--role"]);
        let description = givenLine("description", values["--description"]);
        const start = values["--from"];
        const from = start === undefined ? undefined : await startFrom(store, start);
        name ??= await askLine(ask, out, "name");
        if (name === undefined) throw new UsageError(TERMINAL.nameDawg);
        if (from === undefined) {
          role ??= await askLine(ask, out, "role");
          if (role !== undefined) description ??= await askLine(ask, out, "description");
          const missing = [
            ...(role === undefined ? ["--role"] : []),
            ...(description === undefined ? ["--description"] : []),
          ];
          if (missing.length > 0) throw new UsageError(TERMINAL.missing(name, missing));
        }
        const file = values["--instructions"];
        const instructions =
          file === undefined ? undefined : await readInstructions(file, io, terminal);
        const dawg = toDawg(
          await store.create({
            name,
            role,
            description,
            from,
            handle: values["--handle"],
            instructions,
          }),
        );
        if (json) print({ dawg });
        else out(TERMINAL.made(dawg));
        return EXIT.ok;
      }

      case "edit": {
        const { record } = await usable(store, one());
        if (Object.keys(values).length === 0) throw new UsageError(TERMINAL.nothingToChange);
        const file = values["--instructions"];
        const budgets = givenLimits(values);
        const changed = await store.update(record.id, {
          ...(budgets === undefined ? {} : { budgets }),
          name: values["--name"],
          role: values["--role"],
          description: values["--description"],
          handle: values["--handle"],
          instructions: file === undefined ? undefined : await readInstructions(file, io, terminal),
        });
        const dawg = toDawg(changed);
        if (json) print({ dawg, budgets: changed.record.budgets });
        else {
          out(TERMINAL.changed(dawg));
          if (budgets !== undefined) {
            for (const line of await limitsOf(store, changed.record)) if (line !== "") out(line);
          }
        }
        return EXIT.ok;
      }

      // Milestone 19: paused, nothing of it starts by itself and no teammate hands it work.
      case "pause":
      case "resume": {
        const { record } = await usable(store, one());
        const paused = command === "pause";
        const dawg = toDawg(await store.update(record.id, { paused }));
        if (json) print({ dawg });
        else out(paused ? TERMINAL.paused(dawg) : TERMINAL.resumed(dawg));
        return EXIT.ok;
      }

      case "export": {
        const [handle, folder, ...more] = words;
        if (handle === undefined || more.length > 0) throw new UsageError(TERMINAL.exportWhat);
        const { record } = await usable(store, handle);
        // ./<handle> where no folder is named, as it would be found again.
        const written = await exportDawg(
          store,
          record.id,
          path.resolve(io.cwd, folder ?? record.handle),
        );
        if (json) print({ folder: written });
        else out(TERMINAL.exported(record.name, visibleText(written)));
        return EXIT.ok;
      }

      case "import": {
        const [folder, ...more] = words;
        if (folder === undefined) throw new UsageError(TERMINAL.nameFolder);
        if (more.length > 0) throw new UsageError(TERMINAL.oneFolder);
        const proposal = await withOwn(
          store,
          await importPreview(store, path.resolve(io.cwd, folder)),
          values,
        );
        // Someone else's text: shown whole, as the card in the app shows it, before anything.
        if (!json) {
          out(TERMINAL.fromFolder);
          out("");
          for (const line of TERMINAL.proposalCard(proposal)) out(line);
          if (proposal.writtenOut.length > 0) out(TERMINAL.writtenOut);
        }
        const problems = Object.entries(proposal.problems);
        if (problems.length > 0) {
          if (!json) {
            out(TERMINAL.mendFirst);
            for (const [field, problem] of problems) out(TERMINAL.problemAt(field, problem));
          }
          const byFlags = problems.every(([field]) => field === "handle" || field === "name");
          throw new UsageError(TERMINAL.importBlocked(byFlags));
        }
        if (!flags.has("--yes")) {
          if (ask === null) throw new UsageError(TERMINAL.needsYesImport);
          const answer = await ask(TERMINAL.askImport(visibleLine(proposal.name)));
          if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
            out(TERMINAL.notMade);
            return EXIT.ok;
          }
        }
        // As shown: written out, in default mode, the person's own, with nothing granted.
        const dawg = toDawg(
          await store.create({
            name: proposal.name,
            handle: proposal.handle,
            role: proposal.role,
            description: proposal.description,
            instructions: proposal.instructions,
            tools: proposal.tools,
            skills: proposal.skills,
            picture: DawgPictureInputSchema.parse(proposal.picture),
          }),
        );
        if (json) print({ dawg });
        else out(TERMINAL.made(dawg));
        return EXIT.ok;
      }

      default: {
        // `rm`. One that cannot be used can be deleted all the same.
        const read = await store.find(one());
        const { id, name } = read.kind === "ok" ? read.dawg.record : read.dawg;
        const handle = handleOf(read);
        const who = name === null ? handle : `${name} (${handle})`;
        if (!json) out(TERMINAL.willDelete(who, visibleText(store.folder(id))));
        if (!flags.has("--yes")) {
          if (ask === null) throw new UsageError(TERMINAL.needsYes);
          const answer = await ask(TERMINAL.askDelete(who));
          if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
            out(TERMINAL.notDeleted);
            return EXIT.ok;
          }
        }
        // By its id: the dawg that was shown, whatever took its handle meanwhile.
        await store.delete(id);
        if (json)
          print({ deleted: { id, name, handle: handle.startsWith("@") ? handle.slice(1) : null } });
        else out(TERMINAL.deleted(handle));
        return EXIT.ok;
      }
    }
  } catch (error) {
    const say = (message: string) => void io.stderr.write(`dawg dawgs: ${message}\n`);
    if (error instanceof UsageError) {
      say(error.message);
      return EXIT.usage;
    }
    if (error instanceof Interrupted) {
      out("");
      return EXIT.interrupted;
    }
    if (error instanceof DawgError) {
      say(error.message);
      return error.code === "InvalidParams" ? EXIT.usage : EXIT.error;
    }
    // The disk said no: the folder cannot be read or written.
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code !== "string") throw error;
    say(TERMINAL.notChanged(code));
    return EXIT.error;
  } finally {
    closeTerminal?.();
  }
}
