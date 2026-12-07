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

export class LspManager {
  readonly options: LspManagerOptions;
  readonly #find: ProgramFinder;
  /** By project folder, then candidate key. */
  readonly #servers = new Map<string, Map<string, LanguageServer>>();
  /** Open sessions, by id, and their project folders. */
  readonly #sessions = new Map<string, string>();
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
  ): Promise<ServerCandidate[]> {
    const root = path.resolve(projectDir);
    const out: ServerCandidate[] = [];
    for (const server of plugins) {
      const { config } = server;
      const command = await this.#find(config.command).catch(() => null);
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

  /** Whether a candidate may run for the project now. */
  async allowed(candidate: ServerCandidate, projectDir: string): Promise<boolean> {
    if (candidate.command === null) return false;
    if (candidate.consent === null) return true;
    const dir = path.resolve(projectDir);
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
    let server = servers.get(candidate.key);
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
        },
        { now: () => this.#now() },
      );
      servers.set(candidate.key, server);
      this.#watchIdle();
    }
    return server;
  }

  /** The state of a project's servers that have a process, by name, for the report. */
  states(projectDir: string): Map<string, ServerStatus> {
    const out = new Map<string, ServerStatus>();
    const servers = this.#servers.get(path.resolve(projectDir));
    for (const server of servers?.values() ?? []) {
      const state = reportState(server.state);
      if (state !== null) out.set(server.spec.name, { state, failure: server.failure });
    }
    return out;
  }

  /** A session of the project opened. */
  attach(sessionId: string, projectDir: string): void {
    this.#sessions.set(sessionId, path.resolve(projectDir));
  }

  /** A session closed: once its project has none open, the project's servers stop. */
  async release(sessionId: string): Promise<void> {
    const dir = this.#sessions.get(sessionId);
    if (dir === undefined) return;
    this.#sessions.delete(sessionId);
    if ([...this.#sessions.values()].includes(dir)) return;
    const servers = this.#servers.get(dir);
    this.#servers.delete(dir);
    await Promise.all([...(servers?.values() ?? [])].map((server) => server.stop()));
  }

  /** Stops every server. */
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#idleTimer !== null) clearInterval(this.#idleTimer);
    this.#idleTimer = null;
    const all = [...this.#servers.values()].flatMap((servers) => [...servers.values()]);
    this.#servers.clear();
    this.#sessions.clear();
    await Promise.all(all.map((server) => server.stop()));
  }

  /** Stops servers unused for `idleMs`; they start again when next needed. */
  async stopIdle(): Promise<void> {
    const now = this.#now();
    const idle: LanguageServer[] = [];
    for (const servers of this.#servers.values()) {
      for (const server of servers.values()) {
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
