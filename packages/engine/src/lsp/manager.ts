/**
 * The language servers of one engine (Phase 5 spec, "Notebook editing and LSP diagnostics"): at
 * most one process per project and server, shared by the project's sessions, started only when a
 * file of its language is read or edited (./server.ts), and stopped when the project's last
 * session closes, after a while unused, or when the engine closes.
 *
 * Which servers a project may use: the servers of its plugins (approved with the plugin), then the
 * well-known servers its languages call for (@dawg/compat's lsp table), each with the person's
 * consent for the project (./trust.ts). None is bundled: a server dawg cannot find is reported as
 * not installed, and a tool never waits on one that is missing, refused or failing.
 *
 * Round 9:
 * - Each file type is handled by one server: the first one, in that order, that is installed and
 *   claims the type (./claims.ts). Claude Code's docs say the same of two plugins' servers: the
 *   first registered handles the files and the other is not used for them.
 * - Consent given or taken back applies at once (`refresh`): a server no longer allowed is
 *   stopped, and the project's open sessions are told, so they add or remove the LSP tool.
 * - A failed server can be started again from Settings (`restart`), only while it has consent.
 * - Review (round 9): every start of a process, a restart after a crash or from Settings
 *   included, checks consent again first (`mayStart`). For a plugin's server that means its
 *   plugin is still on and approved with the very code it had when the session opened
 *   (`PluginCode`), so a plugin changed in place never runs unapproved.
 */
import path from "node:path";
import {
  detectLanguageServers,
  type KnownServer,
  type PluginLspServer,
  type ProgramFinder,
  programFinder,
} from "@dawg/compat";
import type { CompatSource, LanguageServerState } from "@dawg/protocol";
import type { CodeTrust } from "../trust/index.ts";
import { type ExtensionOwner, notUsedFor } from "./claims.ts";
import { serverEnvironment } from "./env.ts";
import { LanguageServer, type ServerState } from "./server.ts";
import {
  languageServerAllowed,
  languageServerId,
  languageServerSource,
  serverProgram,
} from "./trust.ts";

export interface LspManagerOptions {
  homeDir: string;
  trust: CodeTrust;
  /** How programs are looked up; tests give their own. */
  find?: ProgramFinder;
  /** The well-known servers' table; tests give their own. */
  known?: readonly KnownServer[];
  /** dawg's own environment, which servers take a few variables from (./env.ts). */
  env?: NodeJS.ProcessEnv;
  /** How long an edit waits for the problems it brought, a server's start included. */
  diagnosticsWaitMs: number;
  startupTimeoutMs: number;
  requestTimeoutMs: number;
  shutdownTimeoutMs: number;
  /** A server unused this long is stopped; it starts again when next needed. */
  idleMs: number;
  maxRestarts: number;
  restartBackoffMs: number;
  now?: () => number;
}

export const DEFAULT_LSP_OPTIONS = {
  diagnosticsWaitMs: 3000,
  startupTimeoutMs: 30_000,
  requestTimeoutMs: 15_000,
  shutdownTimeoutMs: 3000,
  idleMs: 15 * 60_000,
  maxRestarts: 3,
  restartBackoffMs: 1000,
} as const;

/** One server a project may use. */
export interface ServerCandidate {
  /** Unique within a project: "dawg:gopls", "plugin:<plugin id>:<name>". */
  key: string;
  /** Its name, for people and in tool results. */
  name: string;
  /** The plugin's name for a plugin's server; null for a well-known one. */
  plugin: string | null;
  /** The program, absolute; null when it is not installed. */
  command: string | null;
  /** As written (a name on PATH, or a path), for people when it is not found. */
  written: string;
  args: readonly string[];
  languages: Readonly<Record<string, string>>;
  extraEnv: Readonly<Record<string, string>>;
  initializationOptions?: unknown;
  settings?: unknown;
  /** The folder it works in: the project's, unless a plugin's server names another. */
  root: string;
  startupTimeoutMs: number | null;
  requestTimeoutMs: number | null;
  shutdownTimeoutMs: number | null;
  restartOnCrash: boolean;
  maxRestarts: number | null;
  /** Whether problems after edits are asked of it. */
  diagnostics: boolean;
  /** Its consent, by hash; null when its plugin's approval covers it. */
  consent: { source: CompatSource; id: string } | null;
  /**
   * Review (round 9): for a plugin's server, its plugin's id and code hash when the session
   * opened, and how to check them again; null for a well-known server, or when the caller gave
   * no way to check (tests).
   */
  pluginApproval: PluginApproval | null;
}

/**
 * Review (round 9): how a session's plugin servers are checked before each start. `hashes` are
 * the plugins' code hashes as the session read them; `check` answers whether a plugin is still
 * on, usable and approved, with exactly that code now.
 */
export interface PluginCode {
  hashes: ReadonlyMap<string, string | null>;
  check: (pluginId: string, codeHash: string | null) => Promise<boolean>;
}

export interface PluginApproval {
  pluginId: string;
  /** Undefined when the session did not read the plugin, which is then never allowed. */
  codeHash: string | null | undefined;
  check: PluginCode["check"];
}

/** A server's state for the report: its own word, and why it failed. */
export interface ServerStatus {
  state: LanguageServerState;
  failure: string | null;
}

function reportState(state: ServerState): LanguageServerState | null {
  switch (state) {
    case "running":
      return "running";
    case "starting":
      return "starting";
    case "failed":
      return "failed";
    // A crashed server starts again when next needed; idle and stopped ones are "ready".
    default:
      return null;
  }
}

/** A plugin's `workspaceFolder`: inside the project, or the project itself. */
function pluginRoot(projectDir: string, folder: string | null): string {
  if (folder === null) return projectDir;
  const resolved = path.resolve(projectDir, folder);
  const inside = path.relative(projectDir, resolved);
  return inside.startsWith("..") || path.isAbsolute(inside) ? projectDir : resolved;
}

/** Round 9: a server process with the candidate it was made for, to check its consent again. */
interface Entry {
  server: LanguageServer;
  candidate: ServerCandidate;
}

/** Round 9: what restarting a server came to. */
export type RestartOutcome =
  | { kind: "done"; status: ServerStatus }
  | { kind: "not-found" }
  | { kind: "needs-approval" }
  | { kind: "busy"; status: ServerStatus };

export class LspManager {
  readonly options: LspManagerOptions;
  readonly #find: ProgramFinder;
  /** By project folder, then candidate key. */
  readonly #servers = new Map<string, Map<string, Entry>>();
  /** Open sessions, by id: their project folders, and what to tell them when consent changes. */
  readonly #sessions = new Map<string, { dir: string; changed: (() => Promise<void>) | null }>();
  /** Round 9: the candidates the project's sessions last opened with, for the report. */
  readonly #lastCandidates = new Map<string, readonly ServerCandidate[]>();
  #idleTimer: NodeJS.Timeout | null = null;
  #closed = false;

  constructor(options: LspManagerOptions) {
    this.options = options;
    this.#find = options.find ?? programFinder({ homeDir: options.homeDir });
  }

  #now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * The servers a project may use, in the order they are chosen for a file: its plugins' first,
   * then the well-known ones its languages call for. Never throws.
   */
  async candidates(
    projectDir: string,
    plugins: readonly PluginLspServer[],
    pluginCode?: PluginCode,
  ): Promise<ServerCandidate[]> {
    const root = path.resolve(projectDir);
    const out: ServerCandidate[] = [];
    for (const server of plugins) {
      const { config } = server;
      const command = await this.#find(config.command).catch(() => null);
      const pluginId = server.source.plugin ?? server.plugin;
      out.push({
        key: `plugin:${server.plugin}:${server.name}`,
        name: server.name,
        plugin: server.plugin,
        command,
        written: config.command,
        args: config.args,
        languages: config.extensionToLanguage,
        extraEnv: config.env,
        initializationOptions: config.initializationOptions,
        settings: config.settings,
        root: pluginRoot(root, config.workspaceFolder),
        startupTimeoutMs: config.startupTimeout,
        requestTimeoutMs: config.requestTimeout,
        shutdownTimeoutMs: config.shutdownTimeout,
        restartOnCrash: config.restartOnCrash,
        maxRestarts: config.maxRestarts,
        diagnostics: config.diagnostics,
        consent: null,
        pluginApproval:
          pluginCode === undefined
            ? null
            : {
                pluginId,
                codeHash: pluginCode.hashes.has(pluginId)
                  ? pluginCode.hashes.get(pluginId)
                  : undefined,
                check: pluginCode.check,
              },
      });
    }
    const found = await detectLanguageServers({
      projectDir: root,
      homeDir: this.options.homeDir,
      find: this.#find,
      ...(this.options.known === undefined ? {} : { servers: this.options.known }),
    }).catch(() => []);
    for (const { server, command } of found) {
      // A program inside the project is consented to with its content (review, round 6).
      const program = command === null ? null : await serverProgram(command, root);
      out.push({
        key: `dawg:${server.name}`,
        name: server.name,
        plugin: null,
        command,
        written: server.name,
        args: server.args,
        languages: server.extensions,
        extraEnv: {},
        root,
        startupTimeoutMs: null,
        requestTimeoutMs: null,
        shutdownTimeoutMs: null,
        restartOnCrash: true,
        maxRestarts: null,
        diagnostics: true,
        pluginApproval: null,
        consent:
          command === null
            ? null
            : {
                source: languageServerSource(command),
                id: languageServerId(
                  server.name,
                  command,
                  server.args,
                  program?.contentHash ?? null,
                ),
              },
      });
    }
    return out;
  }

  /**
   * Whether a candidate may run for the project now. Review (round 9): a plugin's server is
   * checked against its plugin as it is now (`PluginApproval`), which reads the plugin's files;
   * `quick` skips that for a process already running or starting, whose start was checked (and
   * which `refresh` stops when the plugin changes).
   */
  async allowed(
    candidate: ServerCandidate,
    projectDir: string,
    options: { quick?: boolean } = {},
  ): Promise<boolean> {
    if (candidate.command === null) return false;
    const dir = path.resolve(projectDir);
    if (candidate.consent === null) {
      const approval = candidate.pluginApproval;
      if (approval === null) return true;
      if (approval.codeHash === undefined) return false;
      if (options.quick === true) {
        const state = this.#servers.get(dir)?.get(candidate.key)?.server.state;
        if (state === "running" || state === "starting") return true;
      }
      return approval.check(approval.pluginId, approval.codeHash);
    }
    // Review (round 6): a program inside the project is checked with its content now, so a
    // change to it since the session opened asks again (hashes are kept by size and time).
    const program = await serverProgram(candidate.command, dir);
    return languageServerAllowed(this.options.trust, {
      id:
        program.contentHash === null
          ? candidate.consent.id
          : languageServerId(
              candidate.name,
              candidate.command,
              candidate.args,
              program.contentHash,
            ),
      command: candidate.command,
      projectDir: dir,
    });
  }

  /** The project's process for a candidate, made (not started) when there is none. */
  server(projectDir: string, candidate: ServerCandidate): LanguageServer | null {
    if (this.#closed || candidate.command === null) return null;
    const dir = path.resolve(projectDir);
    let servers = this.#servers.get(dir);
    if (servers === undefined) {
      servers = new Map();
      this.#servers.set(dir, servers);
    }
    let server = servers.get(candidate.key)?.server;
    if (server === undefined) {
      const o = this.options;
      server = new LanguageServer(
        {
          name: candidate.name,
          command: candidate.command,
          args: candidate.args,
          env: serverEnvironment(candidate.command, {
            homeDir: o.homeDir,
            ...(o.env === undefined ? {} : { env: o.env }),
            extra: candidate.extraEnv,
          }),
          root: candidate.root,
          languages: candidate.languages,
          ...(candidate.initializationOptions === undefined
            ? {}
            : { initializationOptions: candidate.initializationOptions }),
          ...(candidate.settings === undefined ? {} : { settings: candidate.settings }),
          startupTimeoutMs: candidate.startupTimeoutMs ?? o.startupTimeoutMs,
          requestTimeoutMs: candidate.requestTimeoutMs ?? o.requestTimeoutMs,
          shutdownTimeoutMs: candidate.shutdownTimeoutMs ?? o.shutdownTimeoutMs,
          restartOnCrash: candidate.restartOnCrash,
          maxRestarts: candidate.maxRestarts ?? o.maxRestarts,
          restartBackoffMs: o.restartBackoffMs,
          // Review (round 9): each start, a restart after a crash included, asks again.
          mayStart: () => this.allowed(candidate, dir),
        },
        { now: () => this.#now() },
      );
      servers.set(candidate.key, { server, candidate });
      this.#watchIdle();
    }
    return server;
  }

  /** The state of a project's servers that have a process, by name, for the report. */
  states(projectDir: string): Map<string, ServerStatus> {
    const out = new Map<string, ServerStatus>();
    const servers = this.#servers.get(path.resolve(projectDir));
    for (const { server } of servers?.values() ?? []) {
      const state = reportState(server.state);
      if (state !== null) out.set(server.spec.name, { state, failure: server.failure });
    }
    return out;
  }

  /**
   * Round 9: the installed servers the project's sessions do not use for some of their file
   * types, because a server before them claims those types, by name. Empty until a session of the
   * project has opened.
   */
  notUsed(projectDir: string): Map<string, ExtensionOwner[]> {
    return notUsedFor(this.#lastCandidates.get(path.resolve(projectDir)) ?? []);
  }

  /**
   * A session of the project opened. Round 9: `changed` is called when the person's consent for
   * the project changes (`refresh`), and `candidates` are kept for the report.
   */
  attach(
    sessionId: string,
    projectDir: string,
    options: {
      changed?: () => Promise<void>;
      candidates?: readonly ServerCandidate[];
    } = {},
  ): void {
    const dir = path.resolve(projectDir);
    this.#sessions.set(sessionId, { dir, changed: options.changed ?? null });
    if (options.candidates !== undefined) this.#lastCandidates.set(dir, options.candidates);
  }

  /** A session closed: once its project has none open, the project's servers stop. */
  async release(sessionId: string): Promise<void> {
    const dir = this.#sessions.get(sessionId)?.dir;
    if (dir === undefined) return;
    this.#sessions.delete(sessionId);
    if ([...this.#sessions.values()].some((s) => s.dir === dir)) return;
    const servers = this.#servers.get(dir);
    this.#servers.delete(dir);
    this.#lastCandidates.delete(dir);
    await Promise.all([...(servers?.values() ?? [])].map(({ server }) => server.stop()));
  }

  /**
   * Round 9: the person's consent for a project changed (the trust dialog, Settings → Project
   * setup, the CLI's question, `--approve-project-code`). A server of the project that may no
   * longer run is stopped at once, and dropped, so a later approval starts a new process; then
   * the project's open sessions look again at what they may offer. Never throws.
   */
  async refresh(projectDir: string): Promise<void> {
    const dir = path.resolve(projectDir);
    const servers = this.#servers.get(dir);
    const stopping: Promise<void>[] = [];
    for (const [key, entry] of servers ?? []) {
      if (await this.allowed(entry.candidate, dir).catch(() => false)) continue;
      servers?.delete(key);
      stopping.push(entry.server.stop().catch(() => {}));
    }
    await Promise.all(stopping);
    const sessions = [...this.#sessions.values()].filter((s) => s.dir === dir);
    await Promise.all(sessions.map((s) => s.changed?.().catch(() => {})));
  }

  /**
   * Review (round 9): `refresh` for every project with servers or open sessions, after a plugin
   * was approved, turned on or off, updated or removed (any project may use it). Never throws.
   */
  async refreshAll(): Promise<void> {
    const dirs = new Set([
      ...this.#servers.keys(),
      ...[...this.#sessions.values()].map((s) => s.dir),
    ]);
    await Promise.all([...dirs].map((dir) => this.refresh(dir).catch(() => {})));
  }

  /**
   * Round 9: starts a project's failed server again (Settings → Project setup), by its name, and
   * waits for it to start. Consent is checked as it is for any start, so a restart never runs a
   * server the person has not approved, or a program that changed since they did.
   */
  async restart(projectDir: string, name: string): Promise<RestartOutcome> {
    const dir = path.resolve(projectDir);
    const entries = [...(this.#servers.get(dir)?.values() ?? [])].filter(
      (entry) => entry.server.spec.name === name,
    );
    const entry = entries.find((e) => e.server.state === "failed" || e.server.state === "crashed");
    const status = (server: LanguageServer): ServerStatus => ({
      state: reportState(server.state) ?? "ready",
      failure: server.failure,
    });
    if (entry === undefined) {
      const live = entries[0];
      return live === undefined
        ? { kind: "not-found" }
        : { kind: "busy", status: status(live.server) };
    }
    if (!(await this.allowed(entry.candidate, dir).catch(() => false))) {
      return { kind: "needs-approval" };
    }
    const { server } = entry;
    if (!server.reset()) return { kind: "busy", status: status(server) };
    await server.ready(this.#now() + server.spec.startupTimeoutMs);
    return { kind: "done", status: status(server) };
  }

  /** Stops every server. */
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#idleTimer !== null) clearInterval(this.#idleTimer);
    this.#idleTimer = null;
    const all = [...this.#servers.values()].flatMap((servers) => [...servers.values()]);
    this.#servers.clear();
    this.#sessions.clear();
    this.#lastCandidates.clear();
    await Promise.all(all.map(({ server }) => server.stop()));
  }

  /** Stops servers unused for `idleMs`; they start again when next needed. */
  async stopIdle(): Promise<void> {
    const now = this.#now();
    const idle: LanguageServer[] = [];
    for (const servers of this.#servers.values()) {
      for (const { server } of servers.values()) {
        if (server.state === "running" && now - server.lastUsed >= this.options.idleMs) {
          idle.push(server);
        }
      }
    }
    await Promise.all(idle.map((server) => server.stop({ idle: true })));
  }

  #watchIdle(): void {
    if (this.#idleTimer !== null) return;
    const every = Math.max(1000, Math.min(60_000, Math.floor(this.options.idleMs / 2)));
    this.#idleTimer = setInterval(() => {
      void this.stopIdle().catch(() => {});
    }, every);
    this.#idleTimer.unref?.();
  }
}
