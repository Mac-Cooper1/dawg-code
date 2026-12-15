/**
 * Preview servers from the project's launch files (`.claude/launch.json`, `.dawg/launch.json`;
 * packages/compat/src/launch). An entry with a command runs the project's code, so it starts only
 * when the person asks from the Preview pane and only once they have approved that exact entry in
 * the project's trust dialog (packages/engine/src/preview/trust.ts); the files are read again on
 * every start, so what runs is what was approved.
 *
 * The command runs as an argument list through the person's login shell, so it finds what their
 * PATH finds without any of the entry being read as shell text. Round 9: the shell is interactive
 * too (`-i`), so it also reads `.zshrc` (or bash's interactive files through its profile), where
 * version managers are often set up. Startup files that never finish (one that waits for input,
 * or starts another program) stop the server after `shellTimeoutMs`: the script prints a marker
 * once they are done, which the server's output leaves out. The shell's script is fixed
 * (`SERVER_SCRIPT`): once the shell has read its startup files, it prints the marker, goes back to
 * the entry's folder (a `.zshrc` may change folder), exports the entry's variables and PORT, given
 * as words, then becomes the command. So no variable of the entry's (ZDOTDIR, BASH_ENV, ...) can
 * point the shell's startup at the project's files; and every variable is shown to the person
 * before they approve the entry. It runs in the entry's folder, resolved through links and refused
 * when it leads outside the project; the shell starts there too.
 *
 * Round 9: a worktree session's servers come from the worktree's own launch files and run in the
 * worktree (`folder`); the entries still need the project's approval (the hash names the file
 * relative to its folder, so an entry the worktree has unchanged is the approved one).
 *
 * Each server leads a process group of its own. Stop and quitting signal the whole group, also
 * after its leader has ended: SIGTERM, then SIGKILL to whatever is left after `killAfterMs`. A
 * leader that ends before the server listened takes its group with it. A server's state is final
 * only once nothing of its group is left. Its output is kept (the last lines) for when it fails.
 * It counts as started once something answers on its port.
 *
 * When the entry's port is taken: with `autoPort: true` it gets a free port; with `false` it does
 * not start; unset, the pane asks ("Start on another port").
 */

import { spawn as spawnProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  describeLaunchCommand,
  describeLaunchEnv,
  type LaunchConfiguration,
  type LaunchSetup,
} from "@dawg/compat";
import type { Unsubscribe } from "../../shared/bridge.ts";
import {
  type PreviewServerInfo,
  type PreviewServerInput,
  type PreviewServersState,
  type PreviewStartResult,
  stripTerminalControls,
} from "../../shared/preview.ts";
import { IN_A_DAWG_FOLDER, type IsDawgFolder } from "../dawg-folders.ts";

/** The slice of a child process and its process group the service uses (a fake in tests). */
export interface ServerProcess {
  readonly pid: number | undefined;
  onOutput(listener: (text: string) => void): void;
  /** The group's leader (the shell, which became the command) ended. */
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  /** Signals the whole process group, whether or not its leader has ended, while any of it is left. */
  signal(signal: NodeJS.Signals): void;
  /** Whether anything of the group is left. Without it, the group counts as gone with its leader. */
  alive?(): boolean;
}

/** Where a server runs: its folder through links, or why it may not run there. */
export type FolderCheck = { ok: true; path: string } | { ok: false; message: string };

export type SpawnServer = (
  file: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> },
) => ServerProcess;

export interface ServerServiceOptions {
  /** The launch files of a folder (the project's, or a worktree's), read now. */
  readSetup(folder: string): Promise<LaunchSetup>;
  /** Whether the person approved this exact entry for the project. Fails closed. */
  allowed(config: LaunchConfiguration, projectDir: string): Promise<boolean>;
  spawn?: SpawnServer;
  /** Whether something answers on a loopback port. */
  portInUse?(port: number): Promise<boolean>;
  /** A free loopback port, trying from `from` up. */
  freePort?(from: number): Promise<number>;
  /** The environment servers start from (the app's own, by default). */
  env?: NodeJS.ProcessEnv;
  log: (message: string) => void;
  /** How long a server has to start listening, and how often that is checked. */
  readyTimeoutMs?: number;
  pollMs?: number;
  /** How long after SIGTERM a server that has not ended gets SIGKILL. */
  killAfterMs?: number;
  /** How often a group whose leader has ended is checked for what is left of it. */
  groupPollMs?: number;
  /** The entry's folder through links, inside the project's (`checkFolder` by default). */
  checkFolder?(folder: string, projectDir: string): Promise<FolderCheck>;
  /** Round 9: how long the shell's startup files may take before the command runs. */
  shellTimeoutMs?: number;
  /** Round 9: the marker the shell prints once its startup files are done (random by default). */
  marker?: () => string;
  /**
   * Phase 6: a dawg's folders (../dawg-folders.ts). A launch file there is the dawg's to write, and
   * the app runs no program there: its entries never start.
   */
  isDawgFolder?: IsDawgFolder;
}

export interface ServerService {
  /** The entries of `folder`'s launch files (the project's when left out), approved for the project. */
  list(projectDir: string, folder?: string): Promise<PreviewServersState>;
  /** Starts an entry (or answers an entry's url when it runs nothing). Never rejects. */
  start(input: PreviewServerInput): Promise<PreviewStartResult>;
  stop(input: { projectDir: string; folder?: string; name: string }): Promise<void>;
  /** A folder's servers changed (started, listening, ended): the folder they run from. */
  onChange(listener: (folder: string) => void): Unsubscribe;
  /**
   * Quitting: no start begins any more, and every group gets SIGTERM, then SIGKILL after
   * `killAfterMs`. Resolves once they are gone, or soon after the SIGKILL. Never rejects.
   */
  stopAll(): Promise<void>;
  /** The app is going: SIGKILL to whatever is left of any group, now. */
  disposeAll(): void;
}

interface Server {
  key: string;
  /** The folder whose launch files it is from: the project's, or a worktree's. */
  folder: string;
  name: string;
  status: "starting" | "running" | "stopped" | "failed";
  port: number;
  url: string;
  message: string | null;
  output: string[];
  partial: string;
  /** Its process group; null when it could not be spawned. Kept after the leader ends. */
  group: ServerProcess | null;
  /** How the group's leader ended ("with exit code 0"), once it has. */
  leaderEnded: string | null;
  stopping: boolean;
  /** Why the app stopped it, when that was a failure (it never listened). */
  failure: string | null;
  ready: Promise<PreviewStartResult>;
  killTimer: NodeJS.Timeout | null;
  /** Checks what is left of the group after its leader ended. */
  watchTimer: NodeJS.Timeout | null;
  settled: boolean;
  /** Round 9: the shell's marker, and whether it came (its startup files are done). */
  marker: string;
  shellReady: boolean;
}

/** A start on its way, before its process exists: a second start shares it, Stop cancels it. */
interface Attempt {
  result: Promise<PreviewStartResult>;
  cancelled: boolean;
}

/** How long a server may take to listen. PreviewStart then opens its page, within the engine's wait. */
export const SERVER_READY_MS = 120_000;
const OUTPUT_LINES = 40;
const LINE_CHARS = 500;
const SHELLS = /\/(zsh|bash|sh|ksh|dash)$/;

/** The shell commands start through: the person's, when it takes `-c` like sh does; else zsh. */
export function serverShell(env: NodeJS.ProcessEnv): string {
  const shell = env.SHELL;
  return shell !== undefined && path.isAbsolute(shell) && SHELLS.test(shell) ? shell : "/bin/zsh";
}

/**
 * The login shell's whole script. Its words come after it: the marker, the entry's folder,
 * `NAME=value` pairs, `--`, then the command and its arguments. It runs after the shell's startup
 * files: it prints the marker on a line of its own (round 9), goes back to the folder, exports
 * each pair, then becomes the command. It reads only its positional words, so no variable it
 * exports changes what it does; a pair always holds "=", so none is the `--`.
 *
 * Going back (review, round 9): startup files may change folder (`cd ~/code` is common), and the
 * approved command must run in the folder the person was shown. They may also replace `cd` with a
 * function or an alias, so the script asks for the shell's own: `command cd` in bash, dash and
 * ksh, and in zsh, where that names a program, `cd` without its function (the backslashes keep
 * aliases out). What counts is the check after it: unless the shell is in that very folder
 * (`-ef`), nothing runs.
 */
export const SERVER_SCRIPT = [
  `printf '\\n%s\\n' "$1" >&2`,
  '[ . -ef "$2" ] || \\command \\cd -- "$2" 2>/dev/null',
  '[ . -ef "$2" ] || { \\unset -f cd 2>/dev/null; \\cd -- "$2"; }',
  `[ . -ef "$2" ] || { printf '%s\\n' "The shell could not go back to $2 after its startup files." >&2; exit 1; }`,
  "shift 2",
  'while [ "$1" != "--" ]; do export "$1"; shift; done',
  "shift",
  'exec "$@"',
].join("; ");

/**
 * Round 9: the folder whose launch files a start uses: the project's own, or one of its session
 * worktrees (`<project>/.dawg/worktrees/<name>`, workspace/worktrees.ts). Anything else is null:
 * the window names the folder, and its approval is the project's.
 */
export function serverHome(projectDir: string, folder: string | undefined): string | null {
  if (folder === undefined || folder === projectDir) return projectDir;
  const parent = path.join(projectDir, ".dawg", "worktrees");
  return path.dirname(folder) === parent && path.basename(folder) !== ".." ? folder : null;
}

/**
 * The argument list for the shell: the folder, the variables, the command and its arguments stay
 * words. A login shell that is interactive too (round 9), so it reads `.zshrc` as a terminal's
 * would. `folder` is the entry's checked folder (`checkFolder`), where the command runs.
 */
export function shellArgs(
  command: { executable: string; args: string[] },
  folder: string,
  env: Record<string, string> = {},
  marker = "dawg-preview-ready",
): string[] {
  const pairs = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  return [
    "-l",
    "-i",
    "-c",
    SERVER_SCRIPT,
    "dawg-preview",
    marker,
    folder,
    ...pairs,
    "--",
    command.executable,
    ...command.args,
  ];
}

/** `--port 3000`, `--port=3000` and `-p 3000` moved to the port the server really gets. */
export function rewritePortArgs(args: readonly string[], from: number, to: number): string[] {
  const out = [...args];
  if (from === to) return out;
  for (let index = 0; index < out.length; index += 1) {
    const arg = out[index];
    if ((arg === "--port" || arg === "-p") && out[index + 1] === String(from)) {
      out[index + 1] = String(to);
      index += 1;
    } else if (arg === `--port=${from}`) {
      out[index] = `--port=${to}`;
    }
  }
  return out;
}

/** The entry's url on the port the server really gets. */
export function urlOnPort(url: string, from: number, to: number): string {
  if (from === to) return url;
  try {
    const parsed = new URL(url);
    if (parsed.port === String(from)) parsed.port = String(to);
    return parsed.href;
  } catch {
    return url;
  }
}

/**
 * What the login shell starts with: the app's environment without Electron's, and PORT. The
 * entry's own variables are not here: the shell's script exports them after its startup files.
 */
export function serverEnv(base: NodeJS.ProcessEnv, port: number): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || key.startsWith("ELECTRON_")) continue;
    env[key] = value;
  }
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = "en_US.UTF-8";
  env.PORT = String(port);
  return env;
}

/** The variables the script exports: the entry's, then PORT, which wins. */
export function exportedEnv(own: Record<string, string>, port: number): Record<string, string> {
  return { ...own, PORT: String(port) };
}

/** The folder through links, refused when it is missing or leads outside the project's own. */
export async function checkFolder(folder: string, projectDir: string): Promise<FolderCheck> {
  let real: string;
  let root: string;
  try {
    [real, root] = await Promise.all([realpath(folder), realpath(projectDir)]);
  } catch {
    return { ok: false, message: `Its folder ${folder} cannot be found, so it was not started.` };
  }
  const relative = path.relative(root, real);
  const outside =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (outside) {
    return {
      ok: false,
      message: `Its folder leads outside the project (to ${real}), so it was not started.`,
    };
  }
  return { ok: true, path: real };
}

function fileLabel(config: LaunchConfiguration): string {
  return config.source.origin === "dawg" ? ".dawg/launch.json" : ".claude/launch.json";
}

function commandText(config: LaunchConfiguration): string | null {
  return config.command === null ? null : describeLaunchCommand(config);
}

/**
 * Spawns in a new process group, output piped, stdin closed. Detached, the child leads a group
 * whose id is its pid. That id stays taken while anything of the group is left, so the group is
 * signalled until it is gone, and never after (`gone`), when the id could be another's.
 */
export const spawnServer: SpawnServer = (file, args, options) => {
  const child = spawnProcess(file, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exitListeners: ((code: number | null, signal: string | null) => void)[] = [];
  const group = child.pid;
  let gone = group === undefined;
  let ended = false;
  const end = (code: number | null, signal: string | null) => {
    if (ended) return;
    ended = true;
    for (const listener of exitListeners) listener(code, signal);
  };
  child.on("exit", (code, signal) => end(code, signal));
  child.on("error", () => end(null, null));
  const alive = (): boolean => {
    if (gone || group === undefined) return false;
    try {
      process.kill(-group, 0);
      return true;
    } catch {
      // ESRCH: nothing is left. EPERM: nothing left is ours to signal.
      gone = true;
      return false;
    }
  };
  return {
    pid: child.pid,
    onOutput(listener) {
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (text: string) => listener(text));
      child.stderr?.on("data", (text: string) => listener(text));
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    signal(signal) {
      if (group === undefined || !alive()) return;
      try {
        process.kill(-group, signal);
      } catch {
        if (ended) return;
        try {
          child.kill(signal);
        } catch {
          // Gone already.
        }
      }
    },
    alive,
  };
};

function connects(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Something answers on 127.0.0.1 or [::1] (servers bound to "localhost" may take only one). */
export async function loopbackPortInUse(port: number): Promise<boolean> {
  const [v4, v6] = await Promise.all([
    connects("127.0.0.1", port, 400),
    connects("::1", port, 400),
  ]);
  return v4 || v6;
}

function canBind(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(null));
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const bound = typeof address === "object" && address !== null ? address.port : null;
      server.close(() => resolve(bound));
    });
  });
}

/** The first port from `from` that nothing answers on and that can be bound, else any free one. */
export async function findFreePort(from: number): Promise<number> {
  for (let port = Math.max(1024, from); port < Math.min(65535, from + 50); port += 1) {
    if (await loopbackPortInUse(port)) continue;
    if ((await canBind(port)) !== null) return port;
  }
  const any = await canBind(0);
  if (any === null) throw new Error("No free port was found.");
  return any;
}

export function createServerService(options: ServerServiceOptions): ServerService {
  const { log } = options;
  const spawn = options.spawn ?? spawnServer;
  const portInUse = options.portInUse ?? loopbackPortInUse;
  const freePort = options.freePort ?? findFreePort;
  const resolveFolder = options.checkFolder ?? checkFolder;
  const readyTimeoutMs = options.readyTimeoutMs ?? SERVER_READY_MS;
  const pollMs = options.pollMs ?? 250;
  const killAfterMs = options.killAfterMs ?? 3000;
  const groupPollMs = options.groupPollMs ?? 250;
  const shellTimeoutMs = options.shellTimeoutMs ?? 20_000;
  const newMarker =
    options.marker ?? (() => `dawg-preview-ready-${randomBytes(8).toString("hex")}`);
  const servers = new Map<string, Server>();
  const attempts = new Map<string, Attempt>();
  const listeners = new Set<(folder: string) => void>();
  /** Quitting: nothing starts any more. */
  let closing = false;

  /** By the folder its launch file is in: a worktree's servers are its own. */
  const keyOf = (folder: string, name: string) => `${folder}\u0000${name}`;

  function changed(folder: string): void {
    for (const listener of listeners) {
      try {
        listener(folder);
      } catch (error) {
        log(`A servers listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  function remember(server: Server, text: string): void {
    const lines = (server.partial + stripTerminalControls(text)).split(/\r\n|\r|\n/);
    server.partial = (lines.pop() ?? "").slice(-LINE_CHARS);
    for (const line of lines) {
      if (line.trim() === "") continue;
      // Round 9: the shell's startup files are done; the line is the app's, not the server's.
      if (!server.shellReady && line.trim() === server.marker) {
        server.shellReady = true;
        continue;
      }
      server.output.push(line.slice(0, LINE_CHARS));
    }
    if (server.output.length > OUTPUT_LINES)
      server.output.splice(0, server.output.length - OUTPUT_LINES);
  }

  function info(config: LaunchConfiguration, allowed: boolean): PreviewServerInfo {
    const base = {
      name: config.name,
      url: config.url,
      port: config.port,
      command: commandText(config),
      env: describeLaunchEnv(config),
      where: config.cwdLabel,
      file: fileLabel(config),
      message: null,
      output: [],
    };
    if (config.status === "invalid") {
      return {
        ...base,
        status: "invalid",
        message: config.notes[0] ?? "This entry cannot be used.",
      };
    }
    return { ...base, status: config.command === null || allowed ? "ready" : "needs-approval" };
  }

  /** Whether anything of the server's process group is left. */
  function groupAlive(server: Server): boolean {
    const group = server.group;
    if (group === null) return false;
    return group.alive ? group.alive() : server.leaderEnded === null;
  }

  /** SIGTERM to the whole group now, SIGKILL to whatever is left of it after `killAfterMs`. */
  function endGroup(server: Server): void {
    const group = server.group;
    if (group === null || !groupAlive(server)) return;
    group.signal("SIGTERM");
    if (server.killTimer === null) {
      server.killTimer = setTimeout(() => {
        server.killTimer = null;
        if (groupAlive(server)) group.signal("SIGKILL");
        settle(server);
      }, killAfterMs);
      server.killTimer.unref?.();
    }
  }

  /**
   * Once the leader has ended and nothing of its group is left, the server's state is final.
   * Until then a group whose leader ended is checked every `groupPollMs`: a server that went on
   * running in it still shows, and Stop still reaches it.
   */
  function settle(server: Server): void {
    if (server.leaderEnded === null || server.settled) return;
    if (groupAlive(server)) {
      if (server.watchTimer === null) {
        server.watchTimer = setInterval(() => settle(server), groupPollMs);
        server.watchTimer.unref?.();
      }
      return;
    }
    server.settled = true;
    if (server.watchTimer !== null) clearInterval(server.watchTimer);
    if (server.killTimer !== null) clearTimeout(server.killTimer);
    server.watchTimer = null;
    server.killTimer = null;
    if (server.failure !== null) {
      Object.assign(server, { status: "failed", message: server.failure });
    } else if (server.stopping) {
      Object.assign(server, { status: "stopped", message: null });
    } else {
      Object.assign(server, { status: "failed", message: `It ended ${server.leaderEnded}.` });
    }
    log(`The preview server "${server.name}" ended (${server.status}).`);
    changed(server.folder);
  }

  async function startProcess(
    config: LaunchConfiguration & { command: NonNullable<LaunchConfiguration["command"]> },
    /** The folder the entry's launch file is in: a worktree's, or the project. */
    home: string,
    port: number,
    cwd: string,
  ): Promise<PreviewStartResult> {
    const key = keyOf(home, config.name);
    const url = urlOnPort(config.url, config.port, port);
    const args = rewritePortArgs(config.command.args, config.port, port);
    const env = serverEnv(options.env ?? process.env, port);
    const shell = serverShell(options.env ?? process.env);
    let resolveReady: (result: PreviewStartResult) => void = () => {};
    const marker = newMarker();
    const server: Server = {
      key,
      folder: home,
      name: config.name,
      status: "starting",
      port,
      url,
      message: null,
      output: [],
      partial: "",
      group: null,
      leaderEnded: null,
      stopping: false,
      failure: null,
      ready: new Promise((resolve) => {
        resolveReady = resolve;
      }),
      killTimer: null,
      watchTimer: null,
      settled: false,
      marker,
      shellReady: false,
    };
    servers.set(key, server);
    let child: ServerProcess;
    try {
      child = spawn(
        shell,
        shellArgs(
          { executable: config.command.executable, args },
          cwd,
          exportedEnv(config.env, port),
          marker,
        ),
        { cwd, env },
      );
    } catch (error) {
      const message = `It could not start: ${error instanceof Error ? error.message : String(error)}.`;
      Object.assign(server, { status: "failed", message, settled: true });
      changed(home);
      return { ok: false, reason: "failed", message };
    }
    server.group = child;
    log(`Started the preview server "${config.name}" (pid ${child.pid ?? "?"}) on port ${port}.`);
    child.onOutput((text) => remember(server, text));
    child.onExit((code, signal) => {
      server.leaderEnded =
        signal !== null ? `on signal ${signal}` : `with exit code ${code === null ? "?" : code}`;
      if (server.partial.trim() !== "") remember(server, "\n");
      if (server.status === "starting") {
        // It ended before it listened: what it left in its group goes too.
        if (server.failure === null && !server.stopping) {
          server.failure = `It ended ${server.leaderEnded} before it listened on port ${port}.`;
        }
        Object.assign(server, {
          status: server.failure === null ? "stopped" : "failed",
          message: server.failure,
        });
        resolveReady({
          ok: false,
          reason: "failed",
          message: server.failure ?? "It was stopped before it listened.",
        });
        endGroup(server);
        changed(home);
      }
      settle(server);
    });
    changed(home);

    // Round 9: startup files that never finish (they wait for input, or start another program)
    // stop it, rather than leaving it to the longer wait for its port.
    const shellTimer = setTimeout(() => {
      if (server.shellReady || server.status !== "starting" || servers.get(key) !== server) return;
      const seconds = Math.max(1, Math.round(shellTimeoutMs / 1000));
      const message = `The login shell's startup files (such as ~/.zshrc) did not finish within ${seconds} second${seconds === 1 ? "" : "s"}, so it was stopped.`;
      server.failure = message;
      stopServer(server);
      Object.assign(server, { status: "failed", message });
      changed(home);
      resolveReady({ ok: false, reason: "failed", message });
    }, shellTimeoutMs);
    shellTimer.unref?.();
    void server.ready.finally(() => clearTimeout(shellTimer));

    // Ready once something answers on its port.
    const started = Date.now();
    const poll = async (): Promise<void> => {
      if (server.status !== "starting" || servers.get(key) !== server) return;
      if (await portInUse(port)) {
        if (server.status !== "starting") return;
        server.status = "running";
        changed(home);
        resolveReady({ ok: true, url });
        return;
      }
      if (Date.now() - started >= readyTimeoutMs) {
        const message = `It did not listen on port ${port} within ${Math.round(readyTimeoutMs / 1000)} seconds, so it was stopped.`;
        server.failure = message;
        stopServer(server);
        Object.assign(server, { status: "failed", message });
        changed(home);
        resolveReady({ ok: false, reason: "failed", message });
        return;
      }
      setTimeout(() => void poll(), pollMs).unref?.();
    };
    void poll();
    return server.ready;
  }

  function stopServer(server: Server): void {
    server.stopping = true;
    endGroup(server);
  }

  /** The checks and waits before a start's process exists. */
  async function attemptStart(
    input: PreviewServerInput,
    attempt: Attempt,
  ): Promise<PreviewStartResult> {
    const home = serverHome(input.projectDir, input.folder);
    if (home === null) {
      return {
        ok: false,
        reason: "invalid",
        message: "That folder is not the project's or one of its worktrees.",
      };
    }
    if (
      options.isDawgFolder?.(input.projectDir) === true ||
      options.isDawgFolder?.(home) === true
    ) {
      return { ok: false, reason: "invalid", message: IN_A_DAWG_FOLDER };
    }
    let setup: LaunchSetup;
    try {
      setup = await options.readSetup(home);
    } catch (error) {
      const message = `The launch files could not be read: ${error instanceof Error ? error.message : String(error)}.`;
      return { ok: false, reason: "invalid", message };
    }
    const config = setup.configurations.find((entry) => entry.name === input.name);
    if (!config) {
      return {
        ok: false,
        reason: "invalid",
        message: `There is no preview server named "${input.name}".`,
      };
    }
    if (config.status === "invalid") {
      return {
        ok: false,
        reason: "invalid",
        message: config.notes[0] ?? "This entry cannot be used.",
      };
    }
    if (config.command === null) return { ok: true, url: config.url };
    const existing = servers.get(keyOf(home, config.name));
    if (existing?.status === "running") return { ok: true, url: existing.url };
    if (existing?.status === "starting") return existing.ready;
    if (existing !== undefined && groupAlive(existing)) {
      return {
        ok: false,
        reason: "failed",
        message: "Its last run is still ending. Try again in a moment.",
      };
    }
    if (!(await options.allowed(config, input.projectDir).catch(() => false))) {
      return {
        ok: false,
        reason: "needs-approval",
        message: "It runs the project’s code, so it waits for your approval of the project.",
      };
    }
    const folder = await resolveFolder(config.cwd, home);
    if (!folder.ok) return { ok: false, reason: "invalid", message: folder.message };
    let port = config.port;
    if (await portInUse(port)) {
      // The entry's own `false` wins over the pane's "Start on another port".
      if (config.autoPort === false) {
        return {
          ok: false,
          reason: "failed",
          message: `Port ${port} is in use, and the entry’s autoPort is false.`,
        };
      } else if (input.anotherPort === true || config.autoPort === true) {
        port = await freePort(config.port + 1);
      } else {
        return { ok: false, reason: "port-busy", message: `Port ${port} is in use.` };
      }
    }
    if (attempt.cancelled || closing) {
      return { ok: false, reason: "failed", message: "It was stopped before it started." };
    }
    const { command } = config;
    return startProcess({ ...config, command }, home, port, folder.path);
  }

  return {
    async list(projectDir, from) {
      const folder = serverHome(projectDir, from) ?? projectDir;
      let setup: LaunchSetup;
      try {
        setup = await options.readSetup(folder);
      } catch (error) {
        return {
          projectDir,
          folder,
          servers: [],
          problems: [
            `The launch files could not be read: ${error instanceof Error ? error.message : String(error)}.`,
          ],
        };
      }
      const problems = setup.files
        .filter((file) => file.error !== null)
        .map(
          (file) =>
            `${file.source.origin === "dawg" ? ".dawg" : ".claude"}/launch.json: ${file.error}`,
        );
      const list: PreviewServerInfo[] = [];
      for (const config of setup.configurations) {
        const allowed =
          config.command !== null && config.status !== "invalid"
            ? await options.allowed(config, projectDir).catch(() => false)
            : false;
        const entry = info(config, allowed);
        const server = servers.get(keyOf(folder, config.name));
        if (server && entry.status !== "invalid") {
          list.push({
            ...entry,
            url: server.url,
            port: server.port,
            status: server.status,
            message: server.message,
            output:
              server.status === "failed" || server.status === "stopped" ? [...server.output] : [],
          });
        } else {
          list.push(entry);
        }
      }
      return { projectDir, folder, servers: list, problems };
    },

    start(input) {
      // Recorded before the first wait, so a second start (another window, the pane again)
      // shares this one instead of spawning a process nothing would stop.
      const key = keyOf(serverHome(input.projectDir, input.folder) ?? "", input.name);
      const current = attempts.get(key);
      if (current) return current.result;
      if (closing) {
        return Promise.resolve<PreviewStartResult>({
          ok: false,
          reason: "failed",
          message: "dawg is quitting.",
        });
      }
      const attempt: Attempt = { result: Promise.resolve({ ok: true, url: "" }), cancelled: false };
      // Set before attemptStart's first wait: it reads only `cancelled`.
      attempt.result = attemptStart(input, attempt)
        .catch(
          (error: unknown): PreviewStartResult => ({
            ok: false,
            reason: "failed",
            message: `It could not start: ${error instanceof Error ? error.message : String(error)}.`,
          }),
        )
        .finally(() => {
          if (attempts.get(key) === attempt) attempts.delete(key);
        });
      attempts.set(key, attempt);
      return attempt.result;
    },

    async stop(input) {
      const home = serverHome(input.projectDir, input.folder);
      if (home === null) return;
      const key = keyOf(home, input.name);
      const attempt = attempts.get(key);
      if (attempt) attempt.cancelled = true;
      const server = servers.get(key);
      if (!server || !groupAlive(server)) return;
      stopServer(server);
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async stopAll() {
      closing = true;
      for (const attempt of attempts.values()) attempt.cancelled = true;
      const running = [...servers.values()].filter(groupAlive);
      for (const server of running) stopServer(server);
      // SIGKILL goes at `killAfterMs`; give the groups a moment after it to be gone.
      const deadline = Date.now() + killAfterMs + 1000;
      while (running.some(groupAlive) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },

    disposeAll() {
      closing = true;
      for (const attempt of attempts.values()) attempt.cancelled = true;
      for (const server of servers.values()) {
        server.stopping = true;
        if (server.killTimer !== null) clearTimeout(server.killTimer);
        if (server.watchTimer !== null) clearInterval(server.watchTimer);
        if (groupAlive(server)) server.group?.signal("SIGTERM");
      }
      // What SIGTERM (here, or in `stopAll` before) has not ended does not outlive the app.
      for (const server of servers.values()) {
        if (groupAlive(server)) server.group?.signal("SIGKILL");
      }
      servers.clear();
      listeners.clear();
    },
  };
}
