/**
 * One session's sandbox: where each of its shell commands runs, and what the sandbox around a
 * command allows, from the session's settings, working directories and permission rules.
 *
 * The session keeps it in its state bag (`SANDBOX_STATE_KEY`), so the Bash tool finds it both
 * when a call is judged (synchronously, for the permission engine) and when it runs. Settings
 * are read through a getter, so an edit to the settings files applies from the next turn, like
 * the rest of them.
 */
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { defaultSandboxSettings, type PermissionRule, type SandboxSettings } from "@dawg/compat";
import type { CommandSandbox, CompatSource } from "@dawg/protocol";
import type { CommandSandboxPlan } from "../contracts/permissions.ts";
import type { SessionStateBag } from "../contracts/tools.ts";
import { diskFolded } from "../permissions/fold.ts";
import { isWithin } from "../permissions/paths.ts";
import { dawgWriteEntries } from "./dawgs.ts";
import { isExcludedCommand } from "./excluded.ts";
import { type GitPlaces, gitPlaces, NO_GIT } from "./git-places.ts";
import { steadyPath } from "./inside.ts";
import { type ProtectedFolder, protectedProfileRules } from "./profile-rules.ts";
import { rulesForSandbox } from "./rules.ts";
import type { SandboxHost, WrappedCommand } from "./runtime.ts";
import { describeViolations } from "./violations.ts";

export const SANDBOX_STATE_KEY = "sandbox.session";

export interface SessionSandboxOptions {
  host: SandboxHost;
  /** The session's merged settings' `sandbox`, as they are now. */
  settings(): SandboxSettings | undefined;
  /** The session's permission rules, as they are now. */
  rules(): { allow: readonly PermissionRule[]; deny: readonly PermissionRule[] };
  homeDir: string;
  /** Phase 6: the data root, whose dawgs' records no command may write (./dawgs.ts). */
  dataRoot?: string;
  /**
   * Whether the person has approved the code and hosts of one of the project's files (the
   * engine's trust store, `CodeTrust.allows`). Hosts a project's files list reach the sandbox's
   * list only when it says yes. Absent: none of them do.
   */
  allows?(source: CompatSource): Promise<boolean>;
  /**
   * Added (Phase 6, milestone 3): a dawg's session, whose commands its confinement places
   * (../dawgs/confinement.ts) in place of the settings and the working directories. Read at each
   * call. Absent, or null: every other session, as before.
   */
  confined?(): ConfinedCommands | null;
}

/**
 * Added (Phase 6, milestone 3): what a dawg's commands may read, write and reach. The person's
 * own deny lists and rules still close what they close; nothing else opens anything.
 */
export interface ConfinedCommands {
  /** The sandbox's settings: on, failing closed, nothing of the person's that loosens it. */
  settings: SandboxSettings;
  /** Its home: there its commands write a repository's `.git` too, protected everywhere else. */
  home: string;
  /**
   * Where commands write, beside their own temp folder: its home, its memory and folders granted
   * for that.
   */
  writable: string[];
  /** Closed again inside `writable`: its work log, which dawg-code keeps. */
  unwritable: string[];
  /** Read again inside what `unreadable` closes. */
  readable: string[];
  /** Closed to reading, beside the person's own deny lists. */
  unreadable: string[];
  /** The only hosts they reach. */
  hosts: string[];
  /** The name of its own temp folder inside the sandbox's, which no other dawg's commands read. */
  temp: string;
  /** Review: the environment its commands start with, from the engine's: no secret passes. */
  environment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
}

/** Review (milestone 3): what one run of a dawg's file tools adds to, or takes from, the usual. */
export interface ConfinedRun {
  /** Only these files may be written (literal real paths), in place of its folders. */
  writes?: readonly string[];
  /** These files or folders may be read too (literal real paths). */
  reads?: readonly string[];
}

/** The hosts a command may reach, and the project's hosts still waiting for approval. */
export interface SandboxHosts {
  allowed: string[];
  pending: string[];
}

/** Where a command runs, or why it does not run at all. Null from `plan` when the sandbox is off. */
export type SandboxPlan = CommandSandboxPlan | { run: "refused"; why: string };

/**
 * File names that can make code run later, kept read-only in every working directory. Phase 6,
 * milestone 17: and left out of a dawg's copy of a repository (../dawgs/clone-git.ts).
 */
export const PROTECTED_FILES = [
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".profile",
  ".gitconfig",
  ".gitmodules",
  ".ripgreprc",
  ".mcp.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".dawg/settings.json",
  ".dawg/settings.local.json",
  ".dawg/mcp.json",
  ".git/config",
];
/**
 * Sandbox review (2026-12-17): the other files that say where git finds a repository's settings and
 * hooks. Listed on a Mac, and elsewhere only where they are: what the runtime puts in place of one
 * that is not (an empty file) stops git. Submodules' and worktrees' are found for each command
 * (./git-places.ts).
 */
const GIT_POINTERS = [".git/commondir", ".git/config.worktree"];
/** The same day: folders of hooks kept in the project itself, which husky has git run. */
const HOOK_DIRS = [".husky"];
/**
 * Phase 6, milestone 3 (review): a repository's own git files, which a dawg's commands write in its
 * home (`git init`, `git clone`): nothing outside its sandbox runs git there.
 */
const GIT_INSIDE: ReadonlySet<string> = new Set([
  ".git/config",
  ".git/hooks",
  ...GIT_POINTERS,
  ...HOOK_DIRS,
]);

/** Folders that hold configuration that runs code, kept read-only in every working directory. */
export const PROTECTED_DIRS = [
  ".vscode",
  ".idea",
  ".git/hooks",
  ".claude/commands",
  ".claude/agents",
  ".claude/skills",
  ".claude/hooks",
  ".dawg/commands",
  ".dawg/agents",
  ".dawg/skills",
  ".dawg/hooks",
];

/**
 * The write denies for one working directory: each protected name in it, and below it at any
 * depth. The runtime's own list is anchored at the process's directory, not the session's, so
 * dawg lists them for every working directory itself.
 */
export function protectedWriteEntries(
  dir: string,
  /** Phase 6, milestone 3 (review): names left open, in a dawg's home. */
  except: ReadonlySet<string> = new Set(),
): (string | { path: string; literal: true })[] {
  const out: (string | { path: string; literal: true })[] = [];
  for (const name of PROTECTED_FILES) {
    if (except.has(name)) continue;
    out.push({ path: path.join(dir, name), literal: true });
    out.push(path.join(dir, "**", name));
  }
  for (const name of [...PROTECTED_DIRS, ...HOOK_DIRS]) {
    if (except.has(name)) continue;
    out.push({ path: path.join(dir, name), literal: true });
    out.push(path.join(dir, "**", name, "**"));
  }
  for (const name of GIT_POINTERS) {
    if (except.has(name)) continue;
    const file = path.join(dir, name);
    if (process.platform === "darwin" || existsSync(file)) out.push({ path: file, literal: true });
    out.push(path.join(dir, "**", name));
  }
  return out;
}

/** The folder an entry of `filesystem.allowWrite` opens, or the one its pattern starts in. */
function openedFolder(entry: string, homeDir: string): string {
  const expanded = entry === "~" || entry.startsWith("~/") ? homeDir + entry.slice(1) : entry;
  const at = expanded.search(/[*?[]/);
  return path.resolve(at === -1 ? expanded : path.dirname(`${expanded.slice(0, at)}x`));
}

/** What the runtime leaves writable unasked (its `getDefaultWritePaths`), apart from stdio. */
function runtimeConvenienceWrites(): string[] {
  return [
    "/tmp/claude",
    "/private/tmp/claude",
    path.join(homedir(), ".npm", "_logs"),
    path.join(homedir(), ".claude", "debug"),
  ];
}

function realOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    // Not there yet: where it would be, by its folder's real path.
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realOr(parent), path.basename(p));
  }
}

/**
 * The git repositories of the folders commands work in and of others they may write, with what may
 * not be written of them (./git-places.ts). `more`: where else they write.
 */
function repositories(
  working: readonly string[],
  others: readonly string[],
  more: readonly string[],
): Promise<ProtectedFolder[]> {
  const roots = [...working, ...others, ...more].map((dir) => diskFolded(realOr(dir)));
  const inside = (p: string) => roots.some((root) => isWithin(diskFolded(p), root));
  const all = [
    ...working.map((dir) => ({ dir, works: true })),
    ...[...new Set(others)].map((dir) => ({ dir, works: false })),
  ];
  return Promise.all(
    all.map(async (folder) => ({ ...folder, git: await gitPlaces(folder.dir, inside) })),
  );
}

/** Their write denies. Off a Mac only what is there: see `GIT_POINTERS`. */
function readOnlyEntries(git: GitPlaces): { path: string; literal: true }[] {
  return git.readOnly
    .filter((p) => process.platform === "darwin" || existsSync(p))
    .map((p) => ({ path: p, literal: true as const }));
}

/** What a finished sandboxed command reports. */
export interface SandboxOutcome {
  display: CommandSandbox;
  /** Sentences for the model, after the output. Empty when there is nothing to say. */
  notes: string[];
}

export class SessionSandbox {
  readonly #options: SessionSandboxOptions;
  /** The hosts each running command was given, for what its result says. */
  readonly #hostsFor = new Map<string, SandboxHosts>();
  /** Review (Phase 6, milestone 3): a dawg's commands wrapped and not yet released. */
  readonly #live = new Set<string>();

  constructor(options: SessionSandboxOptions) {
    this.#options = options;
  }

  /** The settings in force, or the documented defaults (off). Phase 6: a dawg's, its own. */
  settings(): SandboxSettings {
    const confined = this.#options.confined?.() ?? null;
    if (confined !== null) return confined.settings;
    return this.#options.settings() ?? defaultSandboxSettings();
  }

  get host(): SandboxHost {
    return this.#options.host;
  }

  /** Sandbox review (2026-12-17): whether this session's commands run in the sandbox now. */
  get on(): boolean {
    return this.settings().enabled && this.#options.host.availability().available;
  }

  /**
   * Review (Phase 6, milestone 3): the environment a sandboxed command of this session starts with.
   * A dawg's gets no variable of the engine's that could be a secret; every other session, `base`.
   */
  environment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return this.#options.confined?.()?.environment(base) ?? base;
  }

  /** Whether this is a dawg's session, whose commands its confinement places. */
  get confinedNow(): boolean {
    return (this.#options.confined?.() ?? null) !== null;
  }

  /**
   * Review (Phase 6, milestone 3): what a read of `target` by a dawg's file tools opens beside what
   * its commands read: nothing for a path in a folder its commands write; for a path elsewhere
   * (one the person said yes to reading), that one real path, found by following its links one at
   * a time, and nothing when one of them is in a folder its commands write.
   */
  async approvedReads(target: string): Promise<string[]> {
    const confined = this.#options.confined?.() ?? null;
    if (confined === null) return [];
    const temp = this.tempFolder();
    const roots = [...confined.writable, ...(temp === null ? [] : [temp])].map(realOr);
    const lexical = path.resolve(target);
    if ([...confined.writable, ...roots].some((root) => isWithin(lexical, path.resolve(root)))) {
      return [];
    }
    const real = await steadyPath(lexical, roots);
    return real === null ? [] : [real];
  }

  /**
   * Review (Phase 6, milestone 3): a grant was taken back. The commands of this session still
   * running reach no host from now on (they are being stopped too).
   */
  dropHosts(): void {
    for (const commandId of this.#live) this.#options.host.dropHosts(commandId);
  }

  /**
   * The folder this session's sandboxed commands use as temp and may write in, its shell's own
   * files included; null before the runtime has started. Phase 6, milestone 3: a dawg's is its
   * own, inside the sandbox's, which another dawg's commands never see.
   */
  tempFolder(): string | null {
    const shared = this.#options.host.tempDir;
    const confined = this.#options.confined?.() ?? null;
    if (shared === null || confined === null) return shared;
    const own = path.join(shared, confined.temp);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    // What another session's command put in its place is not used.
    if (!lstatSync(own).isDirectory()) throw new Error(`${own} is not a folder.`);
    return own;
  }

  /**
   * Where a command will run. Synchronous and cheap, for the permission check; `execute` asks
   * again and gets the same answer for the same settings.
   */
  plan(command: string, retryOutside: boolean, cwd: string): SandboxPlan | null {
    const s = this.settings();
    if (!s.enabled) return null;
    const availability = this.#options.host.availability();
    if (!availability.available) {
      if (s.failIfUnavailable) {
        return {
          run: "refused",
          why: `${availability.reason ?? "The sandbox cannot run here."} sandbox.failIfUnavailable is on, so commands do not run without it.`,
        };
      }
      return { run: "outside", why: "unavailable" };
    }
    if (retryOutside && s.allowUnsandboxedCommands) return { run: "outside", why: "retry" };
    if (isExcludedCommand(command, s.excludedCommands, { cwd, homeDir: this.#options.homeDir })) {
      return { run: "outside", why: "excluded" };
    }
    return {
      run: "inside",
      autoAllow: s.autoAllowBashIfSandboxed,
      // Round 9: auto mode does not let a project's own settings skip its check.
      ...(s.autoAllowBashIfSandboxed && s.autoAllowFromProject !== undefined
        ? { autoAllowFromProject: s.autoAllowFromProject }
        : {}),
    };
  }

  /**
   * Wraps a script for the sandbox, starting the runtime on first use. The caller runs the
   * returned command line with bash and calls `release` when it ends.
   */
  async wrap(input: {
    script: string;
    commandText: string;
    shell: string;
    cwd: string;
    workingDirectories: readonly string[];
    signal?: AbortSignal;
    /** Phase 6, milestone 3: for a dawg's file tools, what this one run may touch. */
    run?: ConfinedRun;
    /**
     * Review (milestone 3): the environment the caller starts the command with. A dawg's command
     * gets only the variables its confinement passes, whatever the caller gives it.
     */
    env?: NodeJS.ProcessEnv;
    /**
     * Second review: HOME for a dawg's command in place of its home: the person's, for a hook,
     * so that `~` in the person's settings never names a file the dawg wrote.
     */
    home?: string;
    /** Phase 6, milestone 18: what all it starts is found by afterwards (./marks.ts). */
    marks?: readonly string[];
  }): Promise<WrappedCommand> {
    const host = this.#options.host;
    await host.start();
    // Phase 6, milestone 3: a dawg's command is placed by its confinement alone.
    const confined = this.#options.confined?.() ?? null;
    if (confined !== null) return this.#wrapConfined(input, confined);
    const s = this.settings();
    const tempDir = host.tempDir;
    const workingDirectories = [...new Set(input.workingDirectories.map(realOr))];
    const fromRules = rulesForSandbox(this.#options.rules(), {
      cwd: input.workingDirectories[0] ?? input.cwd,
      homeDir: this.#options.homeDir,
    });
    const denyWrite: (string | { path: string; literal: true })[] = [
      ...s.filesystem.denyWrite,
      ...fromRules.denyWrite,
      ...workingDirectories.flatMap((dir) => protectedWriteEntries(dir)),
    ];
    // Their repositories, and those of folders the settings open: a worktree's is somewhere else, and
    // opening it is how its commits work here.
    const opened = s.filesystem.allowWrite.map((p) =>
      realOr(openedFolder(p, this.#options.homeDir)),
    );
    const git = s.filesystem.disabled
      ? []
      : await repositories(
          workingDirectories,
          opened.filter((dir) => !workingDirectories.includes(dir)),
          tempDir === null ? [] : [tempDir],
        );
    denyWrite.push(...git.flatMap((found) => readOnlyEntries(found.git)));
    const { dataRoot } = this.#options;
    if (dataRoot !== undefined) denyWrite.push(...dawgWriteEntries(dataRoot, workingDirectories));
    if (host.installDir !== null) denyWrite.push({ path: host.installDir, literal: true });
    // The runtime keeps a few places writable for its own convenience: its default temp folder
    // (dawg gives commands one of its own) and two log folders in the home folder. Writes go to
    // the working directories and temp only, so they are closed again.
    for (const place of runtimeConvenienceWrites()) denyWrite.push({ path: place, literal: true });
    // Every script starts by pointing temp files at the sandbox's own temp folder.
    const script =
      tempDir === null ? input.script : `export TMPDIR=${shellQuote(tempDir)}; ${input.script}`;
    const hosts = await this.hosts();
    const wrapped = await host.wrap({
      script,
      commandText: input.commandText,
      shell: input.shell,
      allowWrite: [
        ...workingDirectories,
        ...(tempDir === null ? [] : [tempDir]),
        ...s.filesystem.allowWrite,
      ],
      denyWrite,
      denyRead: [...s.filesystem.denyRead, ...fromRules.denyRead],
      allowRead: s.filesystem.allowRead,
      filesystemDisabled: s.filesystem.disabled,
      allowedDomains: hosts.allowed,
      deniedDomains: [...s.network.deniedDomains, ...fromRules.deniedDomains],
      credentials: s.credentials,
      // Sandbox review: what the runtime's entries cannot say about the protected names.
      ...(s.filesystem.disabled
        ? {}
        : { profileRules: (message) => protectedProfileRules({ folders: git }, message) }),
      switches: {
        allowLocalBinding: s.network.allowLocalBinding,
        allowUnixSockets: s.network.allowUnixSockets,
        allowAllUnixSockets: s.network.allowAllUnixSockets,
        allowMachLookup: s.network.allowMachLookup,
        enableWeakerNetworkIsolation: s.enableWeakerNetworkIsolation,
        enableWeakerNestedSandbox: s.enableWeakerNestedSandbox,
        allowAppleEvents: s.allowAppleEvents,
        allowNestedUserNamespaces: s.allowNestedUserNamespaces,
      },
      ...(input.marks === undefined ? {} : { marks: input.marks }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    // Read by `outcome` when the command ends; background commands never are, so few are kept.
    this.#hostsFor.set(wrapped.commandId, hosts);
    if (this.#hostsFor.size > 64) this.#hostsFor.delete(this.#hostsFor.keys().next().value ?? "");
    return wrapped;
  }

  /**
   * The hosts sandboxed commands of this session may reach now. Hosts the person's own settings
   * and rules list always count; those a project's files list (shared or personal, `.claude` or
   * `.dawg`, in `sandbox.network.allowedDomains` or as `WebFetch(domain:…)` rules) count only
   * once the person has approved the project's setup, like its hooks (Phase 4, principle 3).
   */
  async hosts(): Promise<SandboxHosts> {
    // Phase 6, milestone 3: a dawg's commands reach the hosts it was granted, and no others.
    const confined = this.#options.confined?.() ?? null;
    if (confined !== null) return { allowed: [...confined.hosts], pending: [] };
    const s = this.settings();
    const fromRules = rulesForSandbox(this.#options.rules(), {
      cwd: "/",
      homeDir: this.#options.homeDir,
    });
    const personal = new Set<string>();
    const byFile = new Map<string, { source: CompatSource; domains: string[] }>();
    const fromProject = (path: string, scope: "local" | "project", origin: "dawg" | "claude") => {
      let entry = byFile.get(path);
      if (entry === undefined) {
        entry = { source: { path, scope, origin }, domains: [] };
        byFile.set(path, entry);
      }
      return entry;
    };
    const listed = new Set<string>();
    for (const from of s.network.allowedDomainsFrom) {
      for (const domain of from.domains) listed.add(domain);
      if (from.source === "user") for (const domain of from.domains) personal.add(domain);
      else fromProject(from.path, from.source, from.origin).domains.push(...from.domains);
    }
    // Hosts whose file is not known (the command line, settings built by hand) are the person's.
    for (const domain of s.network.allowedDomains) if (!listed.has(domain)) personal.add(domain);
    for (const { domain, from } of fromRules.allowedDomainsFrom) {
      const scope = from.source;
      if ((scope === "local" || scope === "project") && from.path !== null) {
        fromProject(from.path, scope, from.origin ?? "dawg").domains.push(domain);
      } else if (scope !== "local" && scope !== "project") {
        personal.add(domain);
      }
    }
    const allowed = new Set(personal);
    const pending = new Set<string>();
    for (const { source, domains } of byFile.values()) {
      const approved =
        this.#options.allows === undefined
          ? false
          : await this.#options.allows(source).catch(() => false);
      for (const domain of domains) (approved ? allowed : pending).add(domain);
    }
    for (const domain of allowed) pending.delete(domain);
    return { allowed: [...allowed], pending: [...pending] };
  }

  /**
   * Phase 6, milestone 3: a dawg's command. It writes in its home, folders granted for writing and
   * a temp folder of its dawg's own; reads what its confinement leaves open, inside the person's
   * deny lists and rules; reaches its granted hosts; and nothing in the person's settings loosens
   * any of it.
   */
  async #wrapConfined(
    input: Parameters<SessionSandbox["wrap"]>[0],
    confined: ConfinedCommands,
  ): Promise<WrappedCommand> {
    const host = this.#options.host;
    const s = confined.settings;
    const shared = host.tempDir;
    const tempDir = this.tempFolder();
    const run = input.run;
    const writable = [...new Set(confined.writable.map(realOr))];
    const home = realOr(confined.home);
    const fromRules = rulesForSandbox(this.#options.rules(), {
      cwd: input.cwd,
      homeDir: this.#options.homeDir,
    });
    // A run of its file tools writes the files it was allowed and nothing else: no protected
    // name is open but those. Its commands write its folders, with the protected names closed; in
    // its home, a repository's own `.git` is its to write (review).
    const denyWrite: (string | { path: string; literal: true })[] = [
      ...s.filesystem.denyWrite,
      ...fromRules.denyWrite,
      ...(run?.writes !== undefined
        ? []
        : writable.flatMap((dir) =>
            protectedWriteEntries(dir, dir === home ? GIT_INSIDE : undefined),
          )),
    ];
    // Sandbox review: the repositories of folders it was granted for writing, the person's. Its
    // own, in its home and its temp folder, are its to make and change.
    const granted = run?.writes !== undefined ? [] : writable.filter((dir) => dir !== home);
    const git = await repositories(granted, [], writable);
    denyWrite.push(...git.flatMap((found) => readOnlyEntries(found.git)));
    if (host.installDir !== null) denyWrite.push({ path: host.installDir, literal: true });
    for (const place of runtimeConvenienceWrites()) denyWrite.push({ path: place, literal: true });
    for (const sealed of confined.unwritable)
      denyWrite.push({ path: realOr(sealed), literal: true });
    const temp = tempDir === null ? "" : `export TMPDIR=${shellQuote(tempDir)}; `;
    const script = `${temp}${input.script}`;
    const hosts = { allowed: run?.writes !== undefined ? [] : [...confined.hosts], pending: [] };
    const wrapped = await host.wrap({
      script,
      commandText: input.commandText,
      shell: input.shell,
      allowWrite:
        run?.writes !== undefined
          ? run.writes.map((file) => ({ path: file, literal: true as const }))
          : [...writable, ...(tempDir === null ? [] : [tempDir])],
      denyWrite,
      denyRead: [
        ...s.filesystem.denyRead,
        ...fromRules.denyRead,
        ...confined.unreadable,
        ...(shared === null ? [] : [shared]),
      ],
      allowRead: [
        ...confined.readable,
        ...(tempDir === null ? [] : [tempDir]),
        ...(run?.reads ?? []),
      ],
      filesystemDisabled: false,
      allowedDomains: hosts.allowed,
      deniedDomains: [...s.network.deniedDomains, ...fromRules.deniedDomains],
      credentials: s.credentials,
      switches: {
        allowLocalBinding: false,
        allowUnixSockets: [],
        allowAllUnixSockets: false,
        allowMachLookup: [],
        enableWeakerNetworkIsolation: false,
        enableWeakerNestedSandbox: false,
        allowAppleEvents: false,
        allowNestedUserNamespaces: false,
      },
      // Review: the Keychain's services, which the runtime's own profile leaves open, are closed.
      closeKeychain: true,
      ...(input.marks === undefined ? {} : { marks: input.marks }),
      // Sandbox review: what the runtime's entries cannot say about the protected names.
      ...(run?.writes !== undefined
        ? {}
        : {
            profileRules: (message) =>
              protectedProfileRules(
                {
                  folders: [...git, { dir: home, works: true, git: NO_GIT }],
                  own: [home, ...(tempDir === null ? [] : [tempDir])],
                },
                message,
              ),
          }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    this.#hostsFor.set(wrapped.commandId, hosts);
    if (this.#hostsFor.size > 64) this.#hostsFor.delete(this.#hostsFor.keys().next().value ?? "");
    // Review: only the variables its confinement passes reach the command, HOME its home. The
    // caller's environment ends at `env -i`, before the sandbox starts.
    const env = confined.environment({ ...process.env, ...(input.env ?? {}) });
    if (input.home !== undefined) env.HOME = input.home;
    const pairs = Object.entries(env)
      .filter(
        (pair): pair is [string, string] => pair[1] !== undefined && /^[A-Za-z_]\w*$/.test(pair[0]),
      )
      .map(([name, value]) => shellQuote(`${name}=${value}`));
    const commandId = wrapped.commandId;
    this.#live.add(commandId);
    return {
      ...wrapped,
      command: `/usr/bin/env -i ${pairs.join(" ")} ${wrapped.command}`,
      release: () => {
        this.#live.delete(commandId);
        wrapped.release();
      },
    };
  }

  /**
   * What to tell the model and show the person about a sandboxed command that has ended: what
   * the sandbox stopped, and what the model can do about it.
   */
  outcome(input: {
    commandId: string;
    commandText: string;
    failed: boolean;
    output: string;
  }): SandboxOutcome {
    const s = this.settings();
    const hosts = this.#hostsFor.get(input.commandId) ?? { allowed: [], pending: [] };
    this.#hostsFor.delete(input.commandId);
    const refused = /operation not permitted|permission denied|read-only file system/i.test(
      input.output,
    );
    const lines = this.#options.host.violations(input.commandId);
    let blocked = describeViolations(
      // `git stash` tries to remove `.git` on its way, and goes on when it cannot: not news.
      refused ? lines : lines.filter((line) => !/ file-write-unlink \/.*\/\.git$/.test(line)),
      input.commandText,
      s.ignoreViolations,
    );
    // The system's log can miss a refusal (it is busy, or was not listening yet); the paths the
    // command itself said it was refused stand in for it.
    if (blocked.length === 0) blocked = refusedInOutput(input.output);
    const display: CommandSandbox = { placement: "inside", reason: null, blocked };
    const notes: string[] = [];
    // The card lists what was refused; the model is told when it can matter: the command failed, its
    // output says that something was refused, or a host was (a page that says so is no failure to
    // curl). (Sandbox review: one that did its work was said to have been blocked.)
    const unreached = blocked.some((line) => line.startsWith("Connecting to "));
    const matters =
      blocked.length === 0 ? input.failed && refused : input.failed || refused || unreached;
    if (!matters) return { display, notes };
    const domains = hosts.allowed;
    let limits = `Sandboxed commands may write only in the working directories and $TMPDIR, apart from files that can make code run there (git's settings and hooks, a new .git, tool settings), and reach only ${
      domains.length === 0 ? "no hosts at all" : `these hosts: ${domains.join(", ")}`
    }.`;
    if (hosts.pending.length > 0) {
      limits += ` The project's settings also list ${hosts.pending.join(", ")}, which the person has not approved yet; ask them to review the project's setup if the command needs ${hosts.pending.length === 1 ? "it" : "them"}.`;
    }
    const retry = s.allowUnsandboxedCommands
      ? "If the command really needs this, run it again with dangerouslyDisableSandbox set to true: it then runs outside the sandbox, and the person is asked first."
      : "Running commands outside the sandbox is turned off here, so find another way, or explain to the person what is needed.";
    notes.push(
      blocked.length > 0
        ? `The sandbox blocked this command: ${blocked.join("; ")}. ${limits} ${retry}`
        : `This command ran in the sandbox, which may be why it was refused permission. ${limits} ${retry}`,
    );
    return { display, notes };
  }
}

/**
 * "Not permitted: /etc/hosts" for each path a command printed "Operation not permitted" for. Only a
 * whole path: of one printed as it was typed (`old/.git: Operation not permitted`) the end alone
 * would name something else. Of a rename, where it was to go.
 */
export function refusedInOutput(output: string): string[] {
  const out: string[] = [];
  for (const m of output.matchAll(
    /(?<![^\s'"`:=(])(\/(?:(?! to \/)[^\n:])*?)['"`]?: (?:Operation not permitted|Read-only file system)/g,
  )) {
    const line = `Not permitted: ${m[1]}`;
    if (!out.includes(line)) out.push(line);
    if (out.length >= 10) break;
  }
  return out;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The session's sandbox, or null where none was set up (a session-less test, a subagent). */
/**
 * Phase 6, milestone 3 (review): the session's sandbox when it is a dawg's, whose file tools then
 * read and search in it; null in every other session.
 */
export function confinedSandbox(ctx: { state: SessionStateBag }): SessionSandbox | null {
  const sandbox = getSessionSandbox(ctx.state);
  return sandbox?.confinedNow === true ? sandbox : null;
}

export function getSessionSandbox(state: SessionStateBag): SessionSandbox | null {
  return state.get<SessionSandbox | null>(SANDBOX_STATE_KEY, () => null);
}

/** What a command's display says about the sandbox, for a plan made before it ran. */
export function displayForPlan(plan: SandboxPlan | null): CommandSandbox | undefined {
  if (plan === null || plan.run === "refused") return undefined;
  if (plan.run === "inside") return { placement: "inside", reason: null, blocked: [] };
  return { placement: "outside", reason: plan.why, blocked: [] };
}
