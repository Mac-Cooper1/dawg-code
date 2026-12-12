/**
 * Round 9: the part of `.gitignore` that language server detection (./detect.ts) needs, so files
 * the project keeps out of git (built output, generated code, a virtualenv under another name)
 * do not make dawg offer a server for a language the project does not use.
 *
 * The rules are git's common ones (git-scm.com/docs/gitignore): `#` comments, `!` to take a
 * pattern back, `\` before a character that would mean something else, trailing spaces dropped
 * unless escaped, a trailing `/` for folders only, a pattern with a slash is relative to its
 * file's folder and one without matches a name at any depth, `*` and `?` (never across a `/`),
 * `[...]` (with `!` or `^`, ranges and `[:alpha:]`-style classes) and `**` as a whole part of
 * the path. The last rule that matches wins, and a deeper `.gitignore` comes after the ones above
 * it. A pattern git could not use (an unclosed `[`) is left out.
 *
 * Review (round 9): a cloned project's `.gitignore` is read before the person is asked anything,
 * so matching must never be slow, whatever the pattern. A regular expression engine that
 * backtracks (as picomatch's does) can take seconds or hours on a pattern like `*a*a*a*a*ab`
 * against a long name, so patterns are matched here by stepping through the name once while
 * keeping the set of places the pattern could be at: time grows with the name's length times the
 * pattern's, never more.
 */
import path from "node:path";

/** A `.gitignore` larger than this is read only this far. */
export const MAX_GITIGNORE_CHARS = 64 * 1024;
/** Rules taken from one file, at most. */
const MAX_RULES = 1000;
/** A pattern longer than this (in characters) is left out. */
const MAX_PATTERN = 256;
/** How many rules are matched between two looks at the clock (`ignored`'s deadline). */
const CLOCK_EVERY = 64;

/** One step of a compiled pattern. */
type Token =
  | { kind: "char"; char: string }
  /** `?`: any one character but `/`. */
  | { kind: "one" }
  /** `[...]`: one character but `/`. */
  | { kind: "set"; test: (char: string) => boolean }
  /** `*`: any run of characters without `/`. */
  | { kind: "star" }
  /** A trailing `/**`'s `**`: anything at all. */
  | { kind: "all" }
  /** A `**` part followed by `/`, at the start or after a `/`: no folder, or any folders. */
  | { kind: "dirs" };

const POSIX_CLASSES: Readonly<Record<string, (char: string) => boolean>> = {
  alnum: (c) => /^[A-Za-z0-9]$/.test(c),
  alpha: (c) => /^[A-Za-z]$/.test(c),
  blank: (c) => c === " " || c === "\t",
  cntrl: (c) => (c.codePointAt(0) ?? 0) < 32 || c === "\u007f",
  digit: (c) => /^[0-9]$/.test(c),
  graph: (c) => /^[!-~]$/.test(c),
  lower: (c) => /^[a-z]$/.test(c),
  print: (c) => /^[ -~]$/.test(c),
  punct: (c) => /^[!-/:-@[-`{-~]$/.test(c),
  space: (c) => /^\s$/.test(c),
  upper: (c) => /^[A-Z]$/.test(c),
  xdigit: (c) => /^[0-9A-Fa-f]$/.test(c),
};

/**
 * A `[...]` starting at `chars[start]` (the `[`): its test and the index after its `]`, or null
 * when it is not closed.
 */
function parseSet(
  chars: readonly string[],
  start: number,
): { test: (char: string) => boolean; next: number } | null {
  let i = start + 1;
  let negate = false;
  if (chars[i] === "!" || chars[i] === "^") {
    negate = true;
    i += 1;
  }
  const parts: ((char: string) => boolean)[] = [];
  let first = true;
  while (i < chars.length) {
    let char = chars[i] as string;
    if (char === "]" && !first) {
      const test = (c: string) => parts.some((part) => part(c)) !== negate;
      return { test, next: i + 1 };
    }
    first = false;
    if (char === "[" && chars[i + 1] === ":") {
      const close = chars.indexOf(":", i + 2);
      if (close !== -1 && chars[close + 1] === "]") {
        const named = POSIX_CLASSES[chars.slice(i + 2, close).join("")];
        // An unknown class name makes the pattern unusable, as in git.
        if (named === undefined) return null;
        parts.push(named);
        i = close + 2;
        continue;
      }
    }
    if (char === "\\") {
      i += 1;
      if (i >= chars.length) return null;
      char = chars[i] as string;
    }
    if (chars[i + 1] === "-" && chars[i + 2] !== undefined && chars[i + 2] !== "]") {
      let high = chars[i + 2] as string;
      let after = i + 3;
      if (high === "\\") {
        if (chars[i + 3] === undefined) return null;
        high = chars[i + 3] as string;
        after = i + 4;
      }
      const low = char.codePointAt(0) ?? 0;
      const top = high.codePointAt(0) ?? 0;
      parts.push((c) => {
        const point = c.codePointAt(0) ?? 0;
        return point >= low && point <= top;
      });
      i = after;
      continue;
    }
    const literal = char;
    parts.push((c) => c === literal);
    i += 1;
  }
  return null;
}

/** A pattern's steps, or null when git could not use it. */
function compile(pattern: string): Token[] | null {
  const chars = Array.from(pattern);
  const tokens: Token[] = [];
  let i = 0;
  while (i < chars.length) {
    const char = chars[i] as string;
    if (char === "*") {
      let end = i;
      while (chars[end] === "*") end += 1;
      const atStart = i === 0 || chars[i - 1] === "/";
      const atEnd = end === chars.length || chars[end] === "/";
      if (end - i >= 2 && atStart && atEnd) {
        if (end === chars.length) {
          tokens.push({ kind: "all" });
          i = end;
        } else {
          tokens.push({ kind: "dirs" });
          i = end + 1;
        }
      } else {
        // Any other run of stars is one `*`.
        tokens.push({ kind: "star" });
        i = end;
      }
      continue;
    }
    if (char === "?") {
      tokens.push({ kind: "one" });
      i += 1;
      continue;
    }
    if (char === "[") {
      const set = parseSet(chars, i);
      if (set === null) return null;
      tokens.push({ kind: "set", test: set.test });
      i = set.next;
      continue;
    }
    if (char === "\\") {
      // A trailing `\` matches nothing in git.
      if (i + 1 >= chars.length) return null;
      tokens.push({ kind: "char", char: chars[i + 1] as string });
      i += 2;
      continue;
    }
    tokens.push({ kind: "char", char });
    i += 1;
  }
  return tokens;
}

/**
 * Whether `subject` matches the compiled pattern. The places the pattern could be at after each
 * character are kept as two sets of flags: at token `i`, or inside token `i`'s folders (`dirs`).
 * Each character is looked at once against each token, so a pattern cannot make this slow.
 */
export function matchTokens(tokens: readonly Token[], subject: string): boolean {
  const n = tokens.length;
  let at = new Uint8Array(n + 1);
  let inDirs = new Uint8Array(n + 1);
  // Moves that use no character: past a star (it may match nothing), into or past folders.
  const close = (flags: Uint8Array, dirs: Uint8Array) => {
    for (let i = 0; i < n; i++) {
      if (flags[i] !== 1) continue;
      const kind = (tokens[i] as Token).kind;
      if (kind === "star" || kind === "all") flags[i + 1] = 1;
      else if (kind === "dirs") {
        flags[i + 1] = 1;
        dirs[i] = 1;
      }
    }
  };
  at[0] = 1;
  close(at, inDirs);
  for (const char of subject) {
    const nextAt = new Uint8Array(n + 1);
    const nextDirs = new Uint8Array(n + 1);
    let alive = false;
    for (let i = 0; i < n; i++) {
      if (inDirs[i] === 1) {
        // Inside folders: any character; a `/` may also end them.
        nextDirs[i] = 1;
        if (char === "/") nextAt[i + 1] = 1;
        alive = true;
      }
      if (at[i] !== 1) continue;
      const token = tokens[i] as Token;
      switch (token.kind) {
        case "char":
          if (char === token.char) nextAt[i + 1] = 1;
          break;
        case "one":
          if (char !== "/") nextAt[i + 1] = 1;
          break;
        case "set":
          if (char !== "/" && token.test(char)) nextAt[i + 1] = 1;
          break;
        case "star":
          if (char !== "/") nextAt[i] = 1;
          break;
        case "all":
          nextAt[i] = 1;
          break;
        case "dirs":
          break;
      }
    }
    close(nextAt, nextDirs);
    at = nextAt;
    inDirs = nextDirs;
    if (!alive && !at.includes(1)) return false;
  }
  return at[n] === 1;
}

/**
 * Whether `subject` matches a glob in git's sense (`*`, `?`, `[...]`, `**` between slashes, `\`),
 * in time linear in the subject's length. False for a pattern git could not use.
 */
export function wildmatch(pattern: string, subject: string): boolean {
  const tokens = compile(pattern);
  return tokens !== null && matchTokens(tokens, subject);
}

interface Rule {
  negate: boolean;
  dirOnly: boolean;
  /** Matched against the name alone when the pattern has no slash, else the relative path. */
  byName: boolean;
  tokens: readonly Token[];
}

/** The rules of one `.gitignore`, with the folder it is in. */
export interface IgnoreFile {
  dir: string;
  rules: readonly Rule[];
}

/** Trailing spaces go, unless the last one is escaped (`\ `). */
function trimTrailing(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    if (end >= 2 && line[end - 2] === "\\") break;
    end -= 1;
  }
  return line.slice(0, end);
}

export function parseGitignore(dir: string, text: string): IgnoreFile {
  const rules: Rule[] = [];
  for (const raw of text.slice(0, MAX_GITIGNORE_CHARS).split(/\r?\n/)) {
    if (rules.length >= MAX_RULES) break;
    let line = trimTrailing(raw);
    if (line === "" || line.startsWith("#")) continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.replace(/\/+$/, "");
    }
    if (line === "") continue;
    // A slash at the start or in the middle ties the pattern to this folder.
    const byName = !line.includes("/");
    const pattern = line.replace(/^\//, "");
    if (pattern === "" || Array.from(pattern).length > MAX_PATTERN) continue;
    const tokens = compile(pattern);
    // A pattern git cannot use is left out.
    if (tokens !== null) rules.push({ negate, dirOnly, byName, tokens });
  }
  return { dir, rules };
}

/** Thrown by `ignored` when its deadline passes: the caller stops looking. */
export class IgnoreDeadlineError extends Error {
  constructor() {
    super("Out of time for .gitignore rules.");
    this.name = "IgnoreDeadlineError";
  }
}

/**
 * Whether `file` (absolute, inside every folder of `files`) is ignored by these files, read from
 * the top folder down. With a `deadline` (a `Date.now()` time), throws `IgnoreDeadlineError` once
 * it has passed, looked at every few rules.
 */
export function ignored(
  files: readonly IgnoreFile[],
  file: string,
  isDirectory: boolean,
  deadline = Number.POSITIVE_INFINITY,
): boolean {
  let result = false;
  let count = 0;
  for (const { dir, rules } of files) {
    const relative = path.relative(dir, file).split(path.sep).join("/");
    if (relative === "" || relative.startsWith("..")) continue;
    const name = path.basename(file);
    for (const rule of rules) {
      count += 1;
      if (count % CLOCK_EVERY === 0 && Date.now() > deadline) throw new IgnoreDeadlineError();
      if (rule.dirOnly && !isDirectory) continue;
      if (rule.negate !== result) continue;
      if (matchTokens(rule.tokens, rule.byName ? name : relative)) result = !rule.negate;
    }
  }
  return result;
}
