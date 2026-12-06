/**
 * Claude Code's preview servers: `.claude/launch.json` (code.claude.com/docs/en/desktop,
 * "Configure preview servers"), and dawg's own `.dawg/launch.json`, which wins name by name.
 *
 * The file is JSON with comments: `{ version, configurations: [...], autoVerify }`. Each entry
 * names a server and either a command (`runtimeExecutable` with `runtimeArgs`, or `program` run
 * with `node` and its `args`) or only a `url` to attach to a server the person already runs. The
 * preview opens `url`, or `http://localhost:<port>` (port 3000 when none is given).
 *
 * This file only reads. Starting a configured command runs code the project supplies, so the app
 * starts one only with the person's consent (the engine's trust store, `launchConfigId`).
 */
import { isAbsolute, resolve } from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { isWithin } from "../internal/paths.ts";

/** The documented version; anything else is read the same way, with a note. */
export const LAUNCH_FILE_VERSION = "0.0.1";
/** `port` when an entry gives none (documented). */
export const DEFAULT_LAUNCH_PORT = 3000;
/** The documented package managers whose scripts may hard-code a port (`autoPort` unset). */
export const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["npm", "yarn", "pnpm", "bun"]);

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "runtimeExecutable",
  "runtimeArgs",
  "port",
  "cwd",
  "env",
  "autoPort",
  "program",
  "args",
  "url",
]);
const KNOWN_TOP_LEVEL: ReadonlySet<string> = new Set(["version", "configurations", "autoVerify"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// biome-ignore lint/suspicious/noTemplateCurlyInString: the launch file's own placeholder, as written.
const WORKSPACE_FOLDER = "${workspaceFolder}";
/** Plenty for any real list; a file with more is cut there, with a note. */
const MAX_CONFIGURATIONS = 64;
const MAX_ARGS = 256;
const MAX_TEXT = 4096;
/**
 * An entry's variables are shown in full before the person approves it (each reaches what runs),
 * so an entry with more of them, or longer ones, cannot be used.
 */
const MAX_ENV = 32;
const MAX_ENV_VALUE = 1000;

export interface LaunchCommand {
  /** Run as written, looked up on the login shell's PATH; never part of a shell string. */
  executable: string;
  args: string[];
}

export interface LaunchConfiguration {
  /** The entry's `name`, or "entry N" when it has none (then it is invalid). */
  name: string;
  /** What starts the server; null for an entry that only attaches to `url`. */
  command: LaunchCommand | null;
  /** How the command was written: `runtimeExecutable`, `program`, or neither (attach). */
  form: "runtime" | "program" | "attach";
  port: number;
  /** Whether the entry wrote `port` (else it is the documented 3000). */
  portGiven: boolean;
  /**
   * Absolute and inside the project, lexically. Links are the app's to check: it resolves the
   * folder when it starts the server and refuses one that leads outside the project.
   */
  cwd: string;
  /** `cwd` as written, for people; "" for the project root. */
  cwdLabel: string;
  env: Record<string, string>;
  autoPort: boolean | null;
  /** Where the preview goes: `url` as written, or `http://localhost:<port>/`. */
  url: string;
  /** The entry exactly as the file holds it, for consent: any change asks again. */
  raw: unknown;
  source: CompatSource;
  /** invalid: cannot be used; partly-supported: some fields are ignored (notes name them). */
  status: "loaded" | "partly-supported" | "invalid";
  notes: string[];
}

export interface LaunchFile {
  source: CompatSource;
  /** Null when the file sets none. */
  autoVerify: boolean | null;
  configurations: LaunchConfiguration[];
  /** Why the file as a whole cannot be used; null when it can. */
  error: string | null;
  /** Sentences about the file itself (version, fields dawg does not use). */
  notes: string[];
}

/**
 * Removes `//` and block comments outside strings, and commas before a closing bracket, so the
 * text parses as JSON. Line breaks inside comments are kept, so positions in errors still match.
 */
export function stripJsonComments(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i += 1;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += c;
      i += 1;
    }
  }
  // Trailing commas, which editors of JSON with comments allow: `[1, 2,]`, `{"a": 1,}`.
  return out.replace(/,(\s*[\]}])/g, "$1");
}

/** Loopback hosts the preview opens: localhost, `*.localhost`, 127.0.0.1 and ::1. */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_TEXT &&
    !value.includes("\0")
    ? value
    : null;
}

/** An array of strings without NUL characters, or null. */
function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_ARGS) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length > MAX_TEXT || item.includes("\0")) return null;
    out.push(item);
  }
  return out;
}

/** Checks a written `url`: a reason when the preview cannot use it, else null. */
export function launchUrlProblem(url: string, port: number): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `url "${url}" is not an address.`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `url "${url}" must be http or https.`;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return `url "${url}" must not hold a user name or password.`;
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    return `url "${url}" is not on this Mac: dawg's preview opens only localhost, *.localhost, 127.0.0.1 and ::1.`;
  }
  if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search !== "" || parsed.hash) {
    return `url "${url}" must be the server's origin only, with no path or query.`;
  }
  const urlPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  if (urlPort !== port) return `url "${url}" uses port ${urlPort}, but port is ${port}.`;
  return null;
}

/** One entry of `configurations`. */
function parseEntry(
  raw: unknown,
  index: number,
  source: CompatSource,
  projectDir: string,
): LaunchConfiguration {
  const fallbackName = `entry ${index + 1}`;
  const notes: string[] = [];
  const problems: string[] = [];
  const base = {
    raw,
    source,
    port: DEFAULT_LAUNCH_PORT,
    portGiven: false,
    cwd: projectDir,
    cwdLabel: "",
    env: {},
    autoPort: null,
    command: null,
    form: "attach" as const,
    url: `http://localhost:${DEFAULT_LAUNCH_PORT}/`,
  };
  if (!isPlainObject(raw)) {
    return {
      ...base,
      name: fallbackName,
      status: "invalid",
      notes: ["The entry is not a JSON object."],
    };
  }
  const name = cleanText(raw.name);
  if (name === null) problems.push("It has no name.");

  for (const key of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(key)) notes.push(`"${key}" is not a documented field and is ignored.`);
  }

  let port = DEFAULT_LAUNCH_PORT;
  let portGiven = false;
  if (raw.port !== undefined) {
    if (
      typeof raw.port === "number" &&
      Number.isInteger(raw.port) &&
      raw.port > 0 &&
      raw.port < 65536
    ) {
      port = raw.port;
      portGiven = true;
    } else {
      problems.push("port must be a whole number from 1 to 65535.");
    }
  }

  // cwd: relative to the project root, `${workspaceFolder}` naming the root.
  let cwd = projectDir;
  let cwdLabel = "";
  if (raw.cwd !== undefined) {
    const written = cleanText(raw.cwd);
    if (written === null) {
      problems.push("cwd must be a folder's path.");
    } else {
      const expanded = written.split(WORKSPACE_FOLDER).join(projectDir);
      if (expanded.includes("${")) {
        problems.push(
          `cwd "${written}" uses a variable dawg does not know; only \${workspaceFolder} is documented.`,
        );
      } else {
        const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(projectDir, expanded);
        if (!isWithin(absolute, projectDir)) {
          problems.push(`cwd "${written}" is outside the project.`);
        } else {
          cwd = absolute;
          cwdLabel = written;
        }
      }
    }
  }

  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (!isPlainObject(raw.env)) {
      problems.push("env must be an object of names and values.");
    } else {
      for (const [key, value] of Object.entries(raw.env)) {
        if (!ENV_NAME.test(key)) {
          notes.push(`env "${key}" is not a variable name and is ignored.`);
        } else if (typeof value !== "string" || value.includes("\0")) {
          notes.push(`env ${key} is not text and is ignored.`);
        } else if (value.length > MAX_ENV_VALUE) {
          problems.push(`env ${key} is longer than ${MAX_ENV_VALUE} characters.`);
        } else {
          env[key] = value;
        }
      }
      if (Object.keys(env).length > MAX_ENV) {
        problems.push(`env sets more than ${MAX_ENV} variables.`);
      }
    }
  }

  let autoPort: boolean | null = null;
  if (raw.autoPort !== undefined) {
    if (typeof raw.autoPort === "boolean") autoPort = raw.autoPort;
    else notes.push("autoPort must be true or false; it is read as unset.");
  }

  // The command: runtimeExecutable with runtimeArgs, or program (run with node) with args.
  let command: LaunchCommand | null = null;
  let form: LaunchConfiguration["form"] = "attach";
  if (raw.runtimeExecutable !== undefined) {
    const executable = cleanText(raw.runtimeExecutable);
    const args = raw.runtimeArgs === undefined ? [] : stringList(raw.runtimeArgs);
    if (executable === null) problems.push("runtimeExecutable must be a command's name.");
    if (args === null) problems.push("runtimeArgs must be a list of strings.");
    if (executable !== null && args !== null) {
      command = { executable, args };
      form = "runtime";
    }
    if (raw.program !== undefined)
      notes.push("program is ignored, since runtimeExecutable is set.");
    if (raw.args !== undefined) notes.push("args is ignored, since runtimeExecutable is set.");
  } else if (raw.program !== undefined) {
    const program = cleanText(raw.program);
    const args = raw.args === undefined ? [] : stringList(raw.args);
    if (program === null) problems.push("program must be a script's path.");
    if (args === null) problems.push("args must be a list of strings.");
    if (program !== null && args !== null) {
      command = { executable: "node", args: [program, ...args] };
      form = "program";
    }
    if (raw.runtimeArgs !== undefined) {
      notes.push("runtimeArgs is ignored without runtimeExecutable.");
    }
  } else {
    if (raw.runtimeArgs !== undefined) {
      notes.push("runtimeArgs is ignored without runtimeExecutable.");
    }
    if (raw.args !== undefined) notes.push("args is ignored without program.");
  }

  let url = `http://localhost:${port}/`;
  if (raw.url !== undefined) {
    const written = cleanText(raw.url);
    const problem = written === null ? "url must be an address." : launchUrlProblem(written, port);
    if (problem !== null) problems.push(problem);
    else if (written !== null) url = new URL(written).href;
  } else if (command === null && problems.length === 0) {
    problems.push("It gives no command to run and no url to open.");
  }

  const status = problems.length > 0 ? "invalid" : notes.length > 0 ? "partly-supported" : "loaded";
  return {
    raw,
    source,
    name: name ?? fallbackName,
    command: problems.length > 0 ? null : command,
    form,
    port,
    portGiven,
    cwd,
    cwdLabel,
    env,
    autoPort,
    url,
    status,
    notes: [...problems, ...notes],
  };
}

/**
 * One launch file's text, read as Claude Code documents it. `projectDir` is the folder the
 * file's `.claude` or `.dawg` folder is in: `cwd` is relative to it and must stay inside it.
 */
export function parseLaunchText(
  text: string,
  source: CompatSource,
  projectDir: string,
): LaunchFile {
  const root = resolve(projectDir);
  const empty = { source, autoVerify: null, configurations: [], notes: [] };
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (stripped.trim() === "") return { ...empty, error: null };
  let data: unknown;
  try {
    data = JSON.parse(stripJsonComments(stripped));
  } catch {
    return { ...empty, error: "The file is not valid JSON (comments are allowed)." };
  }
  if (!isPlainObject(data)) return { ...empty, error: "The file is not a JSON object." };

  const notes: string[] = [];
  if (data.version !== undefined && data.version !== LAUNCH_FILE_VERSION) {
    notes.push(
      `version is ${JSON.stringify(data.version)}; dawg reads it as ${LAUNCH_FILE_VERSION}.`,
    );
  }
  for (const key of Object.keys(data)) {
    if (!KNOWN_TOP_LEVEL.has(key)) notes.push(`"${key}" is not a documented field and is ignored.`);
  }
  let autoVerify: boolean | null = null;
  if (data.autoVerify !== undefined) {
    if (typeof data.autoVerify === "boolean") autoVerify = data.autoVerify;
    else notes.push("autoVerify must be true or false.");
  }
  if (data.configurations === undefined) return { ...empty, autoVerify, notes, error: null };
  if (!Array.isArray(data.configurations)) {
    return { ...empty, autoVerify, notes, error: "configurations must be a list." };
  }
  const entries = data.configurations.slice(0, MAX_CONFIGURATIONS);
  if (data.configurations.length > MAX_CONFIGURATIONS) {
    notes.push(`Only the first ${MAX_CONFIGURATIONS} configurations are read.`);
  }
  const seen = new Set<string>();
  const configurations = entries.map((entry, index) => {
    const config = parseEntry(entry, index, source, root);
    if (config.status !== "invalid" && seen.has(config.name)) {
      return {
        ...config,
        command: null,
        status: "invalid" as const,
        notes: [`An earlier entry in this file is also named "${config.name}".`, ...config.notes],
      };
    }
    seen.add(config.name);
    return config;
  });
  return { source, autoVerify, configurations, error: null, notes };
}
