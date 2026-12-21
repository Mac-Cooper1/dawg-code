/**
 * Phase 6, milestone 1 (review): what one part of a shell command may do to the dawgs, for the
 * permission check to ask the person about (../dawgs.ts). Only the person makes, changes or
 * deletes a dawg, so these ask in every mode, and no rule, hook or check answers in their place.
 *
 * - `runsDawgs`: it runs `dawg dawgs` with a command that changes something: anything but `list`,
 *   `show` and the help. Found by the program's base name (`/usr/local/bin/dawg`, `npx dawg`,
 *   `pnpm dawg`, `npm run dawg --`), inside the wrappers the analyser sees through (`env`, `nohup`,
 *   `bash -c`, `xargs`, `sudo`), and as `<anything> dawgs rm` from a program dawg-code does not
 *   know (`node main.ts`, an alias).
 * - `fills`: folders a copy, a move, an archive or `find` may fill or empty with names the line
 *   does not show: `cp -R evil/dawgs ~/.dawg`, `tar -x -C ~/.dawg`, `rsync -a evil/ ~/.dawg/`.
 * - `named`: every path a program names when no table says what it does with it (`perl -pi`,
 *   `patch`, `git -C`, `sed -i` with a glob, `find -delete`), brace expansions included.
 * - `opaque`: the part runs something whose effect on files cannot be read from its words (an
 *   interpreter, an unknown program, a computed path), so the line's text is read for paths.
 *
 * What a script does once it runs is out of sight: a script file, or code read from a pipe. The
 * sandbox, where it is on, closes the records to every command (../../sandbox/dawgs.ts).
 */
import path from "node:path";
import type { Arg } from "./commands.ts";
import { hasBraceExpansion, type ShellWord, staticValue } from "./parse.ts";

/** A path a part may touch; the analyser's own type (./analyze.ts). */
export interface DawgTarget {
  raw: string;
  paths: string[];
  unknown: string | null;
  globDirs: string[];
  globRest: string[];
}

export interface DawgFill {
  /** The folder things land in. */
  dest: DawgTarget;
  /** Whether what lands there is not named in the line (a folder's contents, an archive). */
  contents: boolean;
  /** Where each named source lands: the destination and the source's last name. */
  landings: DawgTarget[];
}

export interface DawgUse {
  runsDawgs: boolean;
  fills: DawgFill[];
  named: DawgTarget[];
  opaque: boolean;
  /**
   * Review: it runs commands written elsewhere in the line: a shell reading its standard input
   * (`printf '…' | sh`, `sh <<< '…'`), or a git alias that runs one (`git -c alias.x='!…' x`). The
   * line's text is then read for a `dawgs` command that changes something (`textRunsDawgs`).
   */
  feedsShell: boolean;
}

/** Paths of one part, and of a line's text, looked at; a longer line asks on its own anyway. */
const MAX_NAMED = 200;

export const NO_DAWG_USE: DawgUse = {
  runsDawgs: false,
  fills: [],
  named: [],
  opaque: false,
  feedsShell: false,
};

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish"]);

/** `dawg dawgs` commands that change nothing, and options that may stand before them. */
const DAWGS_READS = new Set(["list", "show", "help"]);
const DAWGS_OPTIONS = new Set(["--json", "--yes", "-y"]);
const DAWGS_HELP = new Set(["--help", "-h"]);
/** Options of `dawg dawgs` that take the next word as their value, which is then no option. */
const DAWGS_VALUES = new Set([
  "--name",
  "--role",
  "--description",
  "--from",
  "--handle",
  "--instructions",
]);
/** The commands of `dawg dawgs` that change something, to know it from a program dawg-code does not know. */
const DAWGS_CHANGES = new Set([
  "new",
  "edit",
  "rm",
  "pause",
  "resume",
  "grant",
  "revoke",
  "groups",
  "jobs",
  "send",
  "chat",
  "import",
  "host",
]);

/** Programs whose words say exactly which files they change (./commands.ts, `fileEffects`). */
const EXACT = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "touch",
  "mkdir",
  "truncate",
  "tee",
  "chmod",
  "chown",
  "chgrp",
  "mv",
  "cp",
  "install",
  "ln",
  "dd",
  "curl",
  "wget",
  "tar",
  "unzip",
]);

/** Programs that only read, whatever odd arguments made them look otherwise. */
const READERS = new Set([
  "cat",
  "head",
  "tail",
  "wc",
  "nl",
  "tac",
  "rev",
  "od",
  "hexdump",
  "strings",
  "cut",
  "fold",
  "fmt",
  "expand",
  "unexpand",
  "paste",
  "column",
  "comm",
  "join",
  "cmp",
  "diff",
  "stat",
  "du",
  "df",
  "readlink",
  "realpath",
  "ls",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "echo",
  "printf",
  "which",
  "type",
  "test",
  "[",
  "[[",
  "cd",
  "pushd",
  "popd",
]);

/** Programs whose arguments are prose more often than paths (commit messages, titles). */
const PROSE = new Set(["git", "gh", "glab", "hub", "hg", "svn", "jj"]);

/** Whether a part runs commands written as text elsewhere in the line (`DawgUse.feedsShell`). */
function feedsShell(
  knownName: string | null,
  role: DawgUseInput["role"],
  args: readonly Arg[],
): boolean {
  if (knownName === null || role !== "command") return false;
  const values = args.map((a) => a.value);
  if (SHELLS.has(knownName)) {
    // No script file to run: it reads what it runs from its input.
    const operand = values.find((v) => v === null || !v.startsWith("-") || v === "-s");
    return operand === undefined || operand === "-s" || operand === "-";
  }
  if (knownName === "git") {
    return (
      values.some((v) => v === null || /^alias\./i.test(v)) && values.some((v) => v?.includes("!"))
    );
  }
  return false;
}

/**
 * Review: whether a line's text holds a `dawgs` command that changes something, wherever it is,
 * for a part that runs text from elsewhere in the line (`DawgUse.feedsShell`).
 */
export function textRunsDawgs(text: string): boolean {
  const words = text.split(/[\s"'`;|&()<>{}]+/).map((word) => word.replace(/^!/, ""));
  return words.some((word, i) => word === "dawgs" && dawgsChanges(words.slice(i + 1), false));
}

/** Whether a word names the `dawg` command: by its base name, or as the package. */
export function isDawgProgram(value: string | null): boolean {
  if (value === null) return false;
  if (/^@dawg\/cli(@[^/]*)?$/i.test(value)) return true;
  const base = path.basename(value).toLowerCase();
  const name = base.replace(/@[^@]*$/, "").replace(/\.[cm]?[jt]s$/, "");
  return name === "dawg";
}

/** Whether the words run `dawg dawgs` with a command that may change a dawg. */
export function runsDawgs(
  values: readonly (string | null)[],
  options: { appendsArguments: boolean; launcher: boolean },
): boolean {
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i] ?? null;
    // As a word of another program, only of one that may run it (`npx`, `pnpm`, `node`).
    if (isDawgProgram(value) && (i === 0 || options.launcher)) {
      let j = i + 1;
      while (values[j] === "--") j += 1;
      if (j >= values.length) {
        // `dawg` alone is a chat; with words xargs adds, anything.
        if (options.appendsArguments) return true;
        continue;
      }
      const sub = values[j] ?? null;
      if (sub === null) return true;
      if (sub !== "dawgs") continue;
      return dawgsChanges(values.slice(j + 1), options.appendsArguments);
    }
    // Without its name: a program dawg-code does not know, run with `dawgs` and a command that
    // changes a dawg (`node main.ts dawgs rm`, an alias for dawg).
    if (i >= 1 && value === "dawgs" && options.launcher) {
      const next = values.slice(i + 1).find((v) => v === null || !DAWGS_OPTIONS.has(v));
      if (next === null || (next !== undefined && DAWGS_CHANGES.has(next))) return true;
    }
  }
  return false;
}

/**
 * What follows `dawg dawgs`: whether it may change a dawg. Read as its parser reads it
 * (packages/cli/src/dawgs.ts): the help, wherever it is an option rather than a value, does
 * nothing else; otherwise the first word that is no option names the command.
 */
function dawgsChanges(rest: readonly (string | null)[], appendsArguments: boolean): boolean {
  let command: string | null | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const value = rest[i] ?? null;
    if (value === null) return true;
    if (value === "--") {
      command ??= rest[i + 1] ?? (appendsArguments ? null : undefined);
      break;
    }
    if (DAWGS_HELP.has(value)) return false;
    if (DAWGS_VALUES.has(value)) {
      i += 1;
      continue;
    }
    if (value.startsWith("-")) continue;
    command ??= value;
  }
  // `dawg dawgs` on its own prints its help, unless xargs adds a command.
  if (command === undefined) return appendsArguments;
  return command === null || !DAWGS_READS.has(command);
}

/** `{a,b}c` as `ac` and `bc`; a range or anything odd as a `*`, which the check reads widely. */
export function expandBraces(text: string, limit = 64): string[] {
  const match = /\{([^{}]*)\}/.exec(text);
  if (match === null) return [text];
  const inner = match[1] ?? "";
  const options = inner.includes(",") ? inner.split(",") : ["*"];
  const out: string[] = [];
  for (const option of options) {
    const next = text.slice(0, match.index) + option + text.slice(match.index + match[0].length);
    for (const expanded of expandBraces(next, limit)) {
      if (out.length >= limit) return out;
      out.push(expanded);
    }
  }
  return out;
}

export interface DawgUseInput {
  /** The name the tables know the program by, or null. */
  knownName: string | null;
  /** Whether the program is in the tables at all (./commands.ts). */
  tabled: boolean;
  role: "command" | "wrapper" | "exec_wrapper";
  readOnly: boolean;
  suspicious: string | null;
  words: readonly ShellWord[];
  args: readonly Arg[];
  appendsArguments: boolean;
  writes: readonly DawgTarget[];
  /** A path as the analyser resolves it, against every directory the line may be in. */
  target: (word: ShellWord) => DawgTarget;
}

function literal(text: string): ShellWord {
  return { raw: text, segments: [{ kind: "literal", text, quoted: false }] };
}

/** What one part may do to the dawgs. */
export function dawgUse(input: DawgUseInput): DawgUse {
  const { knownName, args, role } = input;
  if (input.words.length === 0) {
    return {
      ...NO_DAWG_USE,
      opaque: input.writes.some((t) => t.unknown !== null && t.globDirs.length === 0),
    };
  }
  const values = input.words.map((w, i) =>
    i === 0
      ? staticValue(w)
      : (args[i - 1]?.glob ?? false) || hasBraceExpansion(w)
        ? null
        : staticValue(w),
  );
  const program = values[0] ?? null;
  const launcher = !input.tabled && !isDawgProgram(program);
  const use: DawgUse = {
    runsDawgs: runsDawgs(values, { appendsArguments: input.appendsArguments, launcher }),
    fills: [],
    named: [],
    // A computed path to write: the line says where only when it runs.
    opaque:
      input.suspicious !== null ||
      input.writes.some((t) => t.unknown !== null && t.globDirs.length === 0),
    feedsShell: feedsShell(knownName, role, args),
  };
  if (role === "wrapper" || input.readOnly || use.runsDawgs) return use;
  if (knownName !== null && READERS.has(knownName)) return use;
  if (isDawgProgram(program)) return use;

  const operands = args.filter((a) => !(a.value?.startsWith("-") ?? false));
  const here = () => input.target(literal("."));
  const landing = (dest: DawgTarget, source: Arg): DawgTarget | null => {
    const v = source.value;
    if (v === null || source.glob || v.endsWith("/") || /(^|\/)\.\.?$/.test(v)) return null;
    return input.target(literal(path.join(dest.raw, path.basename(v))));
  };
  const fill = (destWord: ShellWord | null, sources: readonly Arg[], allContents: boolean) => {
    const dest = destWord === null ? here() : input.target(destWord);
    const landings = sources.map((s) => landing(dest, s));
    use.fills.push({
      dest,
      contents: allContents || landings.some((l) => l === null),
      landings: landings.filter((l): l is DawgTarget => l !== null),
    });
  };
  const flagValue = (names: readonly string[]): ShellWord | null => {
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i]?.value ?? "";
      if (names.includes(v)) return args[i + 1]?.word ?? null;
      for (const name of names) {
        if (name.startsWith("--") && v.startsWith(`${name}=`))
          return literal(v.slice(name.length + 1));
      }
    }
    return null;
  };

  switch (knownName) {
    case "cp":
    case "mv":
    case "ln":
    case "install": {
      const recursive =
        knownName !== "cp" ||
        args.some(
          (a) =>
            /^-[A-Za-z]*[rRa]/.test(a.value ?? "") ||
            ["--recursive", "--archive"].includes(a.value ?? ""),
        );
      const target = flagValue(["-t", "--target-directory"]);
      const dest = target ?? operands.at(-1)?.word ?? null;
      const sources = target === null ? operands.slice(0, -1) : operands;
      if (recursive && dest !== null) fill(dest, sources, false);
      // A link made to a record can be written through.
      if (knownName === "ln") for (const s of sources) use.named.push(input.target(s.word));
      return use;
    }
    case "tar":
    case "unzip": {
      const listing = args.some((a) =>
        knownName === "unzip"
          ? ["-l", "-t", "-v", "-Z"].includes(a.value ?? "")
          : /^-?[A-Za-z]*[tc][A-Za-z]*$/.test(a.value ?? "") && !/x/.test(a.value ?? ""),
      );
      if (!listing) fill(flagValue(knownName === "tar" ? ["-C", "--directory"] : ["-d"]), [], true);
      return use;
    }
    case "find": {
      // Where an action may reach: the start folders, unless every name it tests is one no
      // dawg's file or folder can have.
      if (findMayReachRecords(args)) {
        const starts = args.filter(
          (a, i) => i < firstExpression(args) && !(a.value?.startsWith("-") ?? false),
        );
        for (const start of starts.length === 0 ? [null] : starts)
          fill(start?.word ?? null, [], true);
      }
      break;
    }
    default:
      if (knownName !== null && EXACT.has(knownName)) return use;
  }
  if (knownName === "rsync" || knownName === "ditto" || knownName === "scp") {
    const dest = operands.at(-1);
    if (dest !== undefined) fill(dest.word, operands.slice(0, -1), knownName === "ditto");
  }
  // Every path it names, braces expanded, since nothing says which it changes.
  for (const arg of args) {
    const v = staticValue(arg.word);
    if (v === null) continue;
    const value = /^--[^=]+=/.test(v) ? v.slice(v.indexOf("=") + 1) : v;
    if (value === "" || value === "-") continue;
    // Review: a value joined to its flag (`7z x e.7z -o/path`), as the path it is too.
    const joined = /^-[A-Za-z][^-]/.test(value) ? [value.slice(2)] : [];
    const shown = [...(hasBraceExpansion(arg.word) ? expandBraces(value) : [value]), ...joined];
    for (const one of shown) {
      if (use.named.length < MAX_NAMED) use.named.push(input.target(literal(one)));
    }
  }
  if (knownName === null || !PROSE.has(knownName)) use.opaque = true;
  return use;
}

function firstExpression(args: readonly Arg[]): number {
  let i = 0;
  while (i < args.length && ["-H", "-L", "-P"].includes(args[i]?.value ?? "")) i += 1;
  while (i < args.length) {
    const v = args[i]?.value ?? "";
    if (v.startsWith("-") || ["(", "!", ")", ","].includes(v)) return i;
    i += 1;
  }
  return i;
}

const NAMES = [
  "dawg.json",
  "INSTRUCTIONS.md",
  "ABOUT.md",
  "group.json",
  "jobs.json",
  "host.lock",
  "watching.json",
  "dawgs",
  "groups",
];

/** Whether a `-name` pattern may match one of the dawgs' names, an id among them. */
function nameMayMatch(pattern: string): boolean {
  const folded = pattern.toLowerCase();
  // A dawg's or a group chat's folder: letters, digits and a hyphen.
  if (/^[0-9a-z*?[\]-]*$/.test(folded)) return true;
  const re = new RegExp(
    `^${folded
      .split("")
      .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|\\]/g, "\\$&")))
      .join("")}$`,
  );
  return NAMES.some((name) => re.test(name.toLowerCase()));
}

function findMayReachRecords(args: readonly Arg[]): boolean {
  const names: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]?.value ?? null;
    if (v === null) return true;
    if (
      [
        "-o",
        "-or",
        "!",
        "-not",
        "(",
        ")",
        ",",
        "-path",
        "-ipath",
        "-wholename",
        "-iwholename",
        "-regex",
        "-iregex",
      ].includes(v)
    ) {
      return true;
    }
    if (v === "-name" || v === "-iname") {
      const pattern = args[i + 1]?.value ?? null;
      if (pattern === null) return true;
      names.push(pattern);
    }
  }
  return names.length === 0 || names.some(nameMayMatch);
}

/**
 * Paths a command line's text names, for a line with a part dawg-code cannot see into
 * (`python3 -c 'open("…/dawg.json", "w")'`): every word-like piece with a `/` in it, or one of the
 * dawgs' names, `$HOME` and `$DAWG_HOME` read as what they are.
 */
export function pathsInText(
  text: string,
  options: { homeDir: string; dataRoot?: string },
): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(/[^\s"'`;|&()<>,=]+/g)) {
    let token = match[0];
    token = token
      // A value joined to its flag: `-o/path`.
      .replace(/^-[A-Za-z](?=[/~.$])/, "")
      .replace(/^\$\{?HOME\}?(?=\/|$)/, options.homeDir)
      .replace(/^~(?=\/|$)/, options.homeDir);
    if (options.dataRoot !== undefined) {
      token = token.replace(/^\$\{?DAWG_HOME\}?(?=\/|$)/, options.dataRoot);
    }
    if (token.includes("$")) continue;
    const named = NAMES.some((name) => token.toLowerCase() === name.toLowerCase());
    if (!token.includes("/") && !named && token !== "..") continue;
    out.add(token);
    if (out.size >= MAX_NAMED) break;
  }
  return [...out];
}
