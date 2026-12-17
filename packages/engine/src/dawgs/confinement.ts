/**
 * What a dawg can touch (Phase 6, milestone 3; the spec's "The workspace" and "Security"). This is
 * the one place that turns a dawg's record, the data root and the person's home folder into what
 * the rest of the engine asks: which folders its file tools read and change, what its commands
 * read, write and reach, which rules count, which MCP servers it has. The sandbox
 * (../sandbox/session.ts), the permission engine (../permissions/confined.ts), the session and
 * its subagents (../runtime/session.ts) and MCP ask a `Confinement`; none decides for itself.
 *
 * In one sentence, for a person: a dawg works in its own folder, and asks before anything else.
 *
 * - Its home is its own. The file tools change files there without asking, in every mode but
 *   plan, as in its memory; protected names inside it (`.git/hooks`, `.dawg`, `.mcp.json`...)
 *   still ask. Its commands write only there, in their own temp folder, and in folders the person
 *   granted for writing.
 * - Reading outside its home, its memory, its session's own output and granted folders asks, in
 *   every mode that asks; no rule opens it. Its commands cannot read any account's home folder,
 *   other disks or the data root, except the toolchains below, without asking: the sandbox says no.
 * - The rest of the data root (another dawg, its own record, transcripts and chat state) is
 *   refused in every mode, to read and to write, and no answer or rule opens it.
 * - Its commands reach only granted hosts: none at first. They get no variable of the engine's
 *   that could be a secret, and their HOME is its home. The Keychain is closed to them.
 * - The person's settings only tighten it: their deny rules and the sandbox's deny lists count;
 *   their allow lists for the sandbox, their folders and their hosts do not.
 * - The record is read when a turn starts, and again at once when this engine changes it, so a
 *   grant taken back stops working at the next call (`DawgRole.confinement`).
 *
 * A `Confinement` is a snapshot: it never changes. Folders are checked when it is made, so a
 * granted folder that has gone, or has become a link, grants nothing (`broken`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  defaultSandboxSettings,
  type PermissionRule,
  type SandboxSettings,
  type SettingsFlags,
} from "@dawg/compat";
import type { DawgGrants } from "@dawg/protocol";
import type { PermissionConfinement } from "../contracts/permissions.ts";
import { isProjectRule } from "../permissions/auto/rules.ts";
import type { ConfinedCommands } from "../sandbox/session.ts";
import { HOME_DIR, isItself, LOG_DIR, MEMORY_DIR } from "./folders.ts";
import { folderGrantProblem, hostProblem } from "./grants.ts";
import type { DawgRecord } from "./record.ts";
import type { DawgSettings } from "./settings.ts";
import { DAWGS_DIR, RECORD_FILE } from "./store.ts";
import { GRANTS } from "./words.ts";

/**
 * Folders in the person's home that toolchains run from, which a dawg's commands may read: each
 * holds programs and what they fetched, not the person's work. Where a tool keeps a secret inside
 * one, it is in `TOOLCHAIN_SECRETS`, which stays closed. A list in code, with its test
 * (confinement.test.ts): a folder is added here, never by a setting or a file.
 */
export const TOOLCHAIN_FOLDERS: readonly string[] = [
  ".asdf",
  ".bun",
  // pnpm and Yarn through corepack.
  ".cache/node/corepack",
  // Rust: cargo, and the crates it fetched. Its credentials stay closed.
  ".cargo",
  ".deno",
  ".fnm",
  // Ruby's gems installed for the person. Its credentials stay closed.
  ".gem",
  ".jenv",
  // Where pipx, uv and others put programs.
  ".local/bin",
  ".local/share/fnm",
  ".local/share/mise",
  ".local/share/pnpm",
  ".local/share/uv",
  ".nvm",
  ".pyenv",
  ".rbenv",
  ".rustup",
  ".sdkman",
  ".volta",
  // Go's GOPATH: its programs and the modules it fetched.
  "go",
  // pnpm's home on a Mac.
  "Library/pnpm",
];

/** Secrets the toolchains keep inside the folders above. Never readable by a command. */
export const TOOLCHAIN_SECRETS: readonly string[] = [
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".gem/credentials",
  ".local/share/uv/credentials",
];

/**
 * Where an account's files are, on any Mac: every home folder, and other disks. Closed to a
 * dawg's commands, as are the person's home folder wherever it is and the data root.
 */
const OTHER_PEOPLE: readonly string[] = ["/Users", "/Volumes"];

/**
 * Review (milestone 3): the variables a dawg's commands take from the engine's environment. Any
 * other may be a secret (a token, a key), and a command could send it to a granted host. `LC_*`
 * pass too, and dawg-code's own variables that keep a command from waiting on a person.
 */
export const PASSED_VARIABLES: ReadonlySet<string> = new Set([
  "PATH",
  "LANG",
  "LANGUAGE",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "TZ",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "DEVELOPER_DIR",
  "SDKROOT",
  "JAVA_HOME",
  "GOROOT",
  // Where toolchains are, beside those found in the person's home below. Not where they keep
  // what they download (CARGO_HOME, BUN_INSTALL): that goes in its home.
  "RUSTUP_HOME",
  "NVM_DIR",
  "PYENV_ROOT",
  "VOLTA_HOME",
  "COREPACK_HOME",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "SDKMAN_DIR",
  "RBENV_ROOT",
  "MISE_DATA_DIR",
  // What dawg-code itself sets for a command or a hook.
  "PAGER",
  "GIT_PAGER",
  "MANPAGER",
  "GH_PAGER",
  "GIT_TERMINAL_PROMPT",
  "GCM_INTERACTIVE",
  "GH_PROMPT_DISABLED",
  "GIT_EDITOR",
  "EDITOR",
  "VISUAL",
  "DEBIAN_FRONTEND",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_ENV_FILE",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_DATA",
]);

/**
 * Where toolchains in the person's home keep themselves, for a command whose HOME is the dawg's:
 * a variable, the folder it names by default. Set only when the folder is there and the engine's
 * environment did not name another.
 */
const TOOL_HOMES: readonly [string, string][] = [
  ["RUSTUP_HOME", ".rustup"],
  ["NVM_DIR", ".nvm"],
  ["PYENV_ROOT", ".pyenv"],
  ["VOLTA_HOME", ".volta"],
  ["COREPACK_HOME", ".cache/node/corepack"],
  ["ASDF_DATA_DIR", ".asdf"],
  ["RBENV_ROOT", ".rbenv"],
  ["MISE_DATA_DIR", ".local/share/mise"],
];

let personalTemp: { folder: string; xcrun: string } | null | undefined;

/**
 * The person's own temporary folders (`/var/folders/<a>/<b>/`), where every app keeps what it is
 * working on, and the one file in them the developer tools read: xcrun's cache, without which
 * every git, make or cc takes seconds to start. Null away from macOS.
 */
function personsTemp(): { folder: string; xcrun: string } | null {
  if (personalTemp !== undefined) return personalTemp;
  personalTemp = null;
  if (process.platform !== "darwin") return personalTemp;
  try {
    const temp = realpathSync(
      execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim(),
    );
    personalTemp = { folder: path.dirname(temp), xcrun: path.join(temp, "xcrun_db") };
  } catch {
    // Without it, the folder stays as readable as the rest of the system.
  }
  return personalTemp;
}

export interface ConfinementPlaces {
  /** `DAWG_HOME`, else `~/.dawg`. */
  dataRoot: string;
  /** The person's home folder. */
  homeDir: string;
}

/** A granted folder as it is now. */
export interface FolderGrant {
  path: string;
  access: "read" | "write";
  /** Why it grants nothing now, for a person; null while it works. */
  broken: string | null;
}

export type Rules = { allow: PermissionRule[]; ask: PermissionRule[]; deny: PermissionRule[] };
type RulesIn = {
  allow: readonly PermissionRule[];
  ask: readonly PermissionRule[];
  deny: readonly PermissionRule[];
};

/** What a session adds to its dawg's confinement: its own folders, and what its turn has read. */
export interface SessionPart {
  /** The session's own output (saved tool results, workflow results), which it reads. */
  output: readonly string[];
  /** Text from outside (a web page, a search result, an MCP result) entered the turn. */
  outsideText: boolean;
}

/**
 * What a dawg's chat, and every session it starts (subagents at any depth, forks, workflows'
 * agents), asks of its confinement. ./role.ts keeps it.
 */
export interface SessionConfinement {
  /** As the record was last read: when a turn starts, and at once when this engine changes it. */
  now(): Confinement;
  /** The settings of a session of the dawg that works in `cwd` (./settings.ts). */
  settings(cwd: string, flags?: SettingsFlags): Promise<DawgSettings>;
  /** "Always allow" in a chat or anything it started: saved to the record, in force at once. */
  allowAlways(rules: readonly string[]): Promise<void>;
  /** Its handle, for what is said to the person. */
  handle(): string;
  /**
   * Review: calls `narrowed` each time a grant is taken back (./grants.ts), so that what runs with
   * it stops. Returns what stops the calls.
   */
  watch?(narrowed: () => void): () => void;
}

/** Tools whose results are text from outside: what the turn has read is no longer only the person's. */
export function bringsOutsideText(toolName: string): boolean {
  return (
    toolName === "WebFetch" ||
    toolName === "WebSearch" ||
    toolName.startsWith("mcp__") ||
    // An MCP tool called through the dispatcher, and the descriptions its server wrote.
    toolName === "CallMcpTool" ||
    toolName === "ToolSearch" ||
    toolName === "ListMcpResourcesTool" ||
    toolName === "ReadMcpResourceTool" ||
    // A subagent's answer, a workflow's, may carry what they read.
    toolName === "Agent" ||
    toolName === "Task" ||
    toolName === "SendMessage" ||
    toolName === "Workflow" ||
    // Milestone 6: so may a teammate's.
    toolName === "DawgSend"
  );
}

function realOrNull(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * Whether a granted folder still grants anything, and why not: it is gone, it is no folder, or a
 * link leads to it now (its real path is no longer the one granted), or it is one dawg-code would
 * refuse today.
 */
function folderState(
  grant: DawgRecord["grants"]["folders"][number],
  places: ConfinementPlaces,
): FolderGrant {
  const shown = { path: grant.path, access: grant.access };
  const real = realOrNull(grant.path);
  if (real === null) return { ...shown, broken: GRANTS.gone };
  if (real !== grant.path) return { ...shown, broken: GRANTS.becameLink(real) };
  if (!lstatSync(real, { throwIfNoEntry: false })?.isDirectory()) {
    return { ...shown, broken: GRANTS.notFolder };
  }
  const problem = folderGrantProblem(real, places);
  return { ...shown, broken: problem };
}

export class Confinement {
  readonly id: string;
  /** `<data root>/dawgs/<id>`. */
  readonly folder: string;
  readonly home: string;
  /** Its memory folder; null while it is not itself (a link put in its place), and so unused. */
  readonly memory: string | null;
  readonly folders: readonly FolderGrant[];
  readonly hosts: readonly string[];
  readonly mcp: readonly string[];
  readonly #record: DawgRecord;
  readonly #places: ConfinementPlaces;

  private constructor(record: DawgRecord, places: ConfinementPlaces) {
    this.id = record.id;
    this.folder = path.join(places.dataRoot, DAWGS_DIR, record.id);
    this.home = path.join(this.folder, HOME_DIR);
    const memory = path.join(this.folder, MEMORY_DIR);
    this.memory = isItself(places.dataRoot, memory) ? memory : null;
    this.folders = record.grants.folders.map((grant) => folderState(grant, places));
    // A host written into the record by hand that dawg-code would refuse grants nothing.
    this.hosts = record.grants.hosts.filter((host) => hostProblem(host) === null);
    this.mcp = [...record.mcp];
    this.#record = record;
    this.#places = places;
  }

  /** The confinement of a dawg as its record says, its folders checked now. */
  static of(record: DawgRecord, places: ConfinementPlaces): Confinement {
    return new Confinement(record, places);
  }

  get places(): ConfinementPlaces {
    return this.#places;
  }

  /** Folders it reads beside its own: those granted, for reading or for writing, that work. */
  get readFolders(): string[] {
    return this.folders.filter((f) => f.broken === null).map((f) => f.path);
  }

  /** Folders its commands and file tools write in beside its home: those granted for writing. */
  get writeFolders(): string[] {
    return this.folders.filter((f) => f.broken === null && f.access === "write").map((f) => f.path);
  }

  /**
   * Whether a command the sandbox holds runs without asking, as the sandbox's documented default
   * does: while every place it could write is the dawg's own. Once a folder outside its home is
   * granted for writing, commands are judged by the mode and the rules like any other.
   */
  get commandsHeld(): boolean {
    return this.writeFolders.length === 0;
  }

  /** Whether its MCP view may hold this server of the person's. */
  /**
   * Review: whether this takes something back from `before` (a folder, writing, a host, a server).
   * What the dawg's commands then still run with is stopped.
   */
  narrows(before: Confinement): boolean {
    const lost = (was: readonly string[], now: readonly string[]) =>
      was.some((item) => !now.includes(item));
    return (
      lost(before.writeFolders, this.writeFolders) ||
      lost(before.readFolders, this.readFolders) ||
      lost(before.hosts, this.hosts) ||
      lost(before.mcp, this.mcp)
    );
  }

  allowsServer(name: string): boolean {
    return this.mcp.includes(name);
  }

  /** The grants, as `dawg.get` and `dawg dawgs show` give them. */
  grants(): DawgGrants {
    return {
      folders: this.folders.map((f) => ({ ...f })),
      hosts: [...this.#record.grants.hosts],
      mcp: [...this.mcp],
      // Milestone 6: whom it may hand work to. It touches nothing more by it: its teammate works
      // under its own confinement.
      dawgs: this.#record.grants.dawgs === "all" ? "all" : [...this.#record.grants.dawgs],
    };
  }

  // Rules -------------------------------------------------------------------------------------

  /**
   * The rules a call of a dawg's session is judged by: the person's own and the record's. An allow
   * rule from a file inside the home, or a repository in it, never counts (the dawg could have
   * written it), nor one a skill found there grants: only their ask and deny rules do. A granted
   * host is an allow rule for WebFetch. Giving the result back to it changes nothing.
   */
  rules(session: RulesIn): Rules {
    const from = {
      source: "user" as const,
      origin: "dawg" as const,
      path: path.join(this.folder, RECORD_FILE),
    };
    const own = (rule: string): PermissionRule => ({ rule, from });
    const { rules } = this.#record;
    return {
      allow: unique([
        ...rules.allow.map(own),
        ...this.hosts.map((host) => own(`WebFetch(domain:${host})`)),
        ...session.allow.filter((rule) => !isProjectRule(rule)),
      ]),
      ask: unique([...session.ask, ...rules.ask.map(own)]),
      deny: unique([...session.deny, ...rules.deny.map(own)]),
    };
  }

  // Files -------------------------------------------------------------------------------------

  /** What the permission engine is told (../permissions/confined.ts). */
  permission(session: SessionPart): PermissionConfinement {
    const own = [this.home];
    const memory = this.memory === null ? [] : [this.memory];
    const theirs = [...session.output, ...memory];
    return {
      own,
      readable: [...this.readFolders, ...theirs],
      closed: [this.#places.dataRoot],
      open: [...own, ...theirs],
      // Its work log is dawg-code's: it reads it, and never changes it.
      sealed: this.memory === null ? [] : [path.join(this.memory, LOG_DIR)],
      outsideText: session.outsideText,
      reachesHosts: this.hosts.length > 0,
    };
  }

  // Commands ----------------------------------------------------------------------------------

  /**
   * The sandbox's settings for its commands, from the person's: always on, failing closed, and
   * nothing that loosens it. Their deny lists and hidden credentials count; their allow lists,
   * excluded commands and switches do not.
   */
  sandbox(person: SandboxSettings | undefined): SandboxSettings {
    const theirs = person ?? defaultSandboxSettings();
    const none = defaultSandboxSettings();
    return {
      ...none,
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: this.commandsHeld,
      allowUnsandboxedCommands: false,
      excludedCommands: [],
      ignoreViolations: theirs.ignoreViolations,
      network: { ...none.network, deniedDomains: [...theirs.network.deniedDomains] },
      filesystem: {
        ...none.filesystem,
        denyWrite: [...theirs.filesystem.denyWrite],
        denyRead: [...theirs.filesystem.denyRead],
      },
      credentials: {
        files: [...theirs.credentials.files],
        envVars: [...theirs.credentials.envVars],
      },
      enabledBy: null,
    };
  }

  /** What its commands may read, write and reach, for one session of it. */
  commands(person: SandboxSettings | undefined, session: SessionPart): ConfinedCommands {
    const { homeDir, dataRoot } = this.#places;
    const inHome = (names: readonly string[]) => names.map((name) => path.join(homeDir, name));
    const temp = personsTemp();
    const home = this.home;
    return {
      settings: this.sandbox(person),
      home,
      // Its memory is its own, as its home is (a command appends to MEMORY.md); its work log in it
      // is dawg-code's.
      writable: [home, ...(this.memory === null ? [] : [this.memory]), ...this.writeFolders],
      unwritable: this.memory === null ? [] : [path.join(this.memory, LOG_DIR)],
      readable: [
        home,
        ...(this.memory === null ? [] : [this.memory]),
        ...session.output,
        ...this.readFolders,
        ...inHome(TOOLCHAIN_FOLDERS),
        ...(temp === null ? [] : [temp.xcrun]),
      ],
      unreadable: [
        ...OTHER_PEOPLE,
        homeDir,
        dataRoot,
        ...inHome(TOOLCHAIN_SECRETS),
        ...(temp === null ? [] : [temp.folder]),
      ],
      hosts: [...this.hosts],
      temp: this.id,
      environment: (base) => commandEnvironment(base, home, homeDir),
    };
  }
}

/**
 * Review (milestone 3): a dawg's command's environment, from what the engine would give it: only
 * `PASSED_VARIABLES` and `LC_*`, HOME its own home, and the toolchains of the person's home found
 * where they are.
 */
export function commandEnvironment(
  base: NodeJS.ProcessEnv,
  home: string,
  personHome: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && (PASSED_VARIABLES.has(name) || name.startsWith("LC_"))) {
      env[name] = value;
    }
  }
  for (const [name, folder] of TOOL_HOMES) {
    const there = path.join(personHome, folder);
    if (env[name] === undefined && existsSync(there)) env[name] = there;
  }
  env.HOME = home;
  return env;
}

function unique(rules: readonly PermissionRule[]): PermissionRule[] {
  const seen = new Set<string>();
  return rules.filter((rule) => {
    if (seen.has(rule.rule)) return false;
    seen.add(rule.rule);
    return true;
  });
}
