/**
 * Hooks and project trust in the mock engine, answered as the real engine answers them (Phase 4:
 * `project.inspect`, `project.trust`, `hooks.list`, `hooks.setEnabled`, and `hook.ran`).
 *
 * The setup it pretends to read:
 * - `~/code/notes-cli/.claude/settings.json` (Claude Code's project file): a PreToolUse hook on
 *   Bash and a UserPromptSubmit hook, both commands, and a Stop hook of the `prompt` type, which
 *   dawg does not run yet.
 * - `~/.dawg/settings.json` (the person's own): a Notification hook, which needs no consent.
 *
 * - Round 6: `~/code/dawg-console`, a TypeScript project with no recorded sessions (a folder the
 *   person picks for a new session), calls for typescript-language-server, installed in
 *   `/opt/homebrew/bin`. A language server reads the project's code, so it waits for consent like
 *   hooks do (the real engine's lsp/trust.ts), and it starts out waiting. It is a project of its
 *   own so the recorded sessions' projects open without a trust dialog.
 * - Round 9: `~/code/gopher`, a Go project (also picked as a folder), whose gopls is approved but
 *   failed: it exits as it starts. Settings → Project setup's Restart (`lsp.restart`) starts it
 *   again, and it runs.
 *
 * The project's code starts approved, as if the person said yes on an earlier day: a dialog that
 * opened by itself on a recorded session would stand in front of every walk through the mock app.
 * Taking consent back (`project.trust` with `approved: false`) makes it wait again.
 *
 * No Node APIs (the mock runs in a browser tab too), so the "hash" is a plain string hash.
 */
import type {
  CodeApproval,
  CompatItem,
  CompatSource,
  EventPayloadInput,
  HookInfo,
  HookReaches,
} from "@dawg/protocol";
import { ErrorCodes, RpcError } from "@dawg/protocol";

interface MockHook {
  event: string;
  matcher: string | null;
  type: string;
  command: string;
  timeout: number | null;
  source: CompatSource;
  /** Needs the person's consent (the project's files, or Claude Code's own user files). */
  consent: boolean;
  /** Runs in this version. */
  supported: boolean;
  /** What a hook that is not a command reaches (Settings → Hooks). */
  reaches?: HookReaches;
  /** What it does, for the trust dialog, when it does not run a command. */
  does?: string;
}

/** "PreToolUse on Bash: ./scripts/check-command.sh", as the engine names report items. */
function itemName(hook: MockHook): string {
  const matcher = hook.matcher?.trim() ?? "";
  const on = matcher === "" || matcher === "*" ? "" : ` on ${matcher}`;
  return `${hook.event}${on}: ${hook.command}`;
}

/** FNV-1a over the text: stable, and enough to tell definitions apart in a mock. */
function hashOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function idOf(hook: MockHook): string {
  return `hook:${hashOf(JSON.stringify([hook.source.path, hook.event, hook.matcher, hook.command]))}`;
}

const PROJECT_CODE = "Runs a command from the project's files.";

/** Round 6: a well-known language server a project's languages call for, installed. */
interface MockLanguageServer {
  server: string;
  path: string;
  args: string[];
  extensions: string[];
  /** What it may run or fetch, as the real engine's table says (compat's lsp/servers.ts). */
  runs: string;
  /** Round 9: why it failed, for one that fails until it is restarted. */
  failure?: string;
}

/** ".ts, .tsx and .js" */
function extensionList(extensions: readonly string[]): string {
  if (extensions.length <= 1) return extensions.join("");
  return `${extensions.slice(0, -1).join(", ")} and ${extensions.at(-1)}`;
}

/** What it runs, as the real engine says it (lsp/trust.ts `languageServerNotes`, first note). */
function serverNote(server: MockLanguageServer): string {
  return `Runs ${[server.path, ...server.args].join(" ")} in the project's folder for ${extensionList(server.extensions)} files, once one is read or edited`;
}

/** Round 6 review: the consent's second note, as the real engine writes it for this server. */
function serverMayNote(server: MockLanguageServer): string {
  return `A language server may run the project's own code and fetch its dependencies over the network: ${server.server} ${server.runs}.`;
}

export class MockTrust {
  readonly #homeDir: string;
  /** Projects whose code the person approved, with the hash they approved. */
  readonly #approved = new Map<string, string>();
  /** Hooks the person turned off, by id. */
  readonly #off = new Set<string>();
  /** Round 9: failed language servers the person restarted, by project and name. */
  readonly #restarted = new Set<string>();

  constructor(homeDir: string) {
    this.#homeDir = homeDir.replace(/\/+$/, "");
    for (const project of [this.#notesCli(), this.#gopher()]) {
      const approval = this.#approval(project);
      if (approval !== null) this.#approved.set(project, approval.hash);
    }
  }

  #gopher(): string {
    return `${this.#homeDir}/code/gopher`;
  }

  #notesCli(): string {
    return `${this.#homeDir}/code/notes-cli`;
  }

  /** Every hook that applies to a project (or only the person's own, for null), in file order. */
  #hooks(projectDir: string | null): MockHook[] {
    const own: MockHook = {
      event: "Notification",
      matcher: "permission_prompt",
      type: "command",
      command: `osascript -e 'display notification "dawg needs you"'`,
      timeout: null,
      source: { path: `${this.#homeDir}/.dawg/settings.json`, origin: "dawg", scope: "user" },
      consent: false,
      supported: true,
    };
    if (projectDir === null || projectDir.replace(/\/+$/, "") !== this.#notesCli()) return [own];
    const source: CompatSource = {
      path: `${this.#notesCli()}/.claude/settings.json`,
      origin: "claude",
      scope: "project",
    };
    return [
      {
        event: "PreToolUse",
        matcher: "Bash",
        type: "command",
        command: "./scripts/check-command.sh",
        timeout: 10,
        source,
        consent: true,
        supported: true,
      },
      {
        event: "UserPromptSubmit",
        matcher: null,
        type: "command",
        command: "./scripts/add-ticket-context.sh",
        timeout: null,
        source,
        consent: true,
        supported: true,
      },
      {
        event: "Stop",
        matcher: null,
        type: "prompt",
        command: "Check that the tests pass before stopping.",
        timeout: null,
        source,
        consent: true,
        supported: true,
        reaches: { host: null, model: null, server: null, tool: null },
        does: "Asks the model to check each event, with instructions from the project's files.",
      },
      own,
    ];
  }

  /** Round 6: the language servers a project calls for (only dawg-console's, here). */
  #languageServers(projectDir: string | null): MockLanguageServer[] {
    const dir = projectDir?.replace(/\/+$/, "");
    if (dir === this.#gopher()) {
      return [
        {
          server: "gopls",
          path: "/opt/homebrew/bin/gopls",
          args: ["serve"],
          extensions: [".go"],
          runs: "runs the go command, which may download the project's modules over the network",
          failure:
            "It stopped: it exited with code 1. It said: gopls: go.mod requires go >= 1.24 (running go 1.23; GOTOOLCHAIN=local)",
        },
      ];
    }
    if (dir !== `${this.#homeDir}/code/dawg-console`) return [];
    return [
      {
        server: "typescript-language-server",
        path: "/opt/homebrew/bin/typescript-language-server",
        args: ["--stdio"],
        extensions: [".ts", ".tsx", ".js", ".jsx"],
        runs: "runs the TypeScript in the project's node_modules when the project has one",
      },
    ];
  }

  #approval(projectDir: string): CodeApproval | null {
    const needing = this.#hooks(projectDir).filter((hook) => hook.consent);
    const servers = this.#languageServers(projectDir);
    if (needing.length === 0 && servers.length === 0) return null;
    // Hooks alone hash as they did before round 6, so consent given then still holds.
    const hash = `mock:${hashOf(JSON.stringify(servers.length === 0 ? needing : [needing, servers]))}`;
    const approved = this.#approved.get(projectDir) === hash;
    return {
      hash,
      approved,
      items: [
        ...needing.map((hook) => this.#item(hook, approved)),
        ...servers.map(
          (server): CompatItem => ({
            kind: "other",
            name: `Language server: ${server.server}`,
            source: { path: server.path, origin: "dawg", scope: "project" },
            status: approved ? "loaded" : "needs-approval",
            notes: [`${serverNote(server)}.`, serverMayNote(server)],
          }),
        ),
      ],
    };
  }

  /** Round 6: a language server in the report, with its state (the real engine's lsp/report.ts). */
  #serverItem(
    projectDir: string | null,
    server: MockLanguageServer,
    approved: boolean,
  ): CompatItem {
    const note = serverNote(server);
    // Round 9: approved, it ran and failed, until the person restarts it.
    const failed =
      approved &&
      server.failure !== undefined &&
      !this.#restarted.has(`${projectDir}\0${server.server}`);
    const restarted = approved && server.failure !== undefined && !failed;
    return {
      kind: "other",
      name: `Language server: ${server.server}`,
      source: { path: server.path, origin: "dawg", scope: "project" },
      status: approved ? "loaded" : "needs-approval",
      notes: [
        ...(failed
          ? [
              `It failed. Restart starts it again; so does reopening the project's sessions. ${server.failure}`,
            ]
          : []),
        approved ? `${note}.` : `${note}, so it waits for your approval.`,
      ],
      languageServer: {
        server: server.server,
        state: !approved ? "needs-approval" : failed ? "failed" : restarted ? "running" : "ready",
        command: [server.path, ...server.args].join(" "),
        extensions: server.extensions,
      },
    };
  }

  #item(hook: MockHook, approved: boolean): CompatItem {
    const notes: string[] = [];
    if (hook.consent) notes.push(hook.does ?? PROJECT_CODE);
    return {
      kind: "hook",
      name: itemName(hook),
      source: hook.source,
      status: !hook.supported
        ? "not-supported"
        : hook.consent && !approved
          ? "needs-approval"
          : "loaded",
      notes,
    };
  }

  /** `project.inspect`: the hooks found, and what needs consent. */
  inspect(projectDir: string | null) {
    const approval = projectDir === null ? null : this.#approval(projectDir);
    const approved = approval?.approved ?? true;
    return {
      projectDir,
      items: [
        ...this.#hooks(projectDir).map((hook) => this.#item(hook, approved)),
        ...this.#languageServers(projectDir).map((server) =>
          this.#serverItem(projectDir, server, approved),
        ),
      ],
      approval,
    };
  }

  /** `project.trust`: refuses a hash that is not what the project holds now. */
  trust(projectDir: string, hash: string, approved: boolean): { approved: boolean } {
    const approval = this.#approval(projectDir);
    if (approval === null || approval.hash !== hash) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        "The project's hooks changed since they were listed; review them again.",
      );
    }
    if (approved) this.#approved.set(projectDir, hash);
    else this.#approved.delete(projectDir);
    return { approved };
  }

  /**
   * Round 9: `lsp.restart`, as the real engine answers it (lsp/host-handlers.ts): a failed server
   * starts again, only while the project's code is approved.
   */
  restartLanguageServer(projectDir: string, name: string): { state: "running"; failure: null } {
    const server = this.#languageServers(projectDir).find((s) => s.server === name);
    const key = `${projectDir.replace(/\/+$/, "")}\0${name}`;
    if (server === undefined || server.failure === undefined) {
      throw new RpcError(
        ErrorCodes.InvalidParams,
        `No language server named ${name} has run in this project since its sessions opened.`,
      );
    }
    if (!(this.#approval(projectDir)?.approved ?? false)) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${name} waits for your approval for this project, so it was not started. Review it first.`,
      );
    }
    if (this.#restarted.has(key)) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${name} has not failed (it is running), so there is nothing to restart.`,
      );
    }
    this.#restarted.add(key);
    return { state: "running", failure: null };
  }

  /** `hooks.list`. */
  list(projectDir: string | null): {
    projectDir: string | null;
    hooks: HookInfo[];
    disabledBy: string | null;
  } {
    const approved = projectDir === null ? true : (this.#approval(projectDir)?.approved ?? true);
    const hooks = this.#hooks(projectDir).map((hook): HookInfo => {
      const item = this.#item(hook, approved);
      return {
        id: idOf(hook),
        event: hook.event,
        matcher: hook.matcher,
        type: hook.type,
        command: hook.command,
        timeout: hook.timeout,
        source: hook.source,
        status: item.status,
        notes: item.notes,
        enabled: !this.#off.has(idOf(hook)),
        reaches: hook.reaches ?? null,
      };
    });
    return { projectDir, hooks, disabledBy: null };
  }

  /** `hooks.setEnabled`. */
  setEnabled(projectDir: string | null, id: string, enabled: boolean): { enabled: boolean } {
    if (!this.#hooks(projectDir).some((hook) => idOf(hook) === id)) {
      throw new RpcError(ErrorCodes.InvalidParams, `No hook with the id ${id} applies here.`);
    }
    if (enabled) this.#off.delete(id);
    else this.#off.add(id);
    return { enabled };
  }

  /**
   * The `hook.ran` a prompt sent in a session of this project gets from its UserPromptSubmit
   * hook (before the turn starts, so with no turn), or null when none would run: not approved,
   * turned off, or no such hook.
   */
  promptHookRan(
    projectDir: string,
    durationMs: number,
  ): Omit<EventPayloadInput<"hook.ran">, "sessionId" | "seq" | "time"> | null {
    const hook = this.#hooks(projectDir).find((h) => h.event === "UserPromptSubmit");
    if (hook === undefined || this.#off.has(idOf(hook))) return null;
    if (hook.consent && !(this.#approval(projectDir)?.approved ?? false)) return null;
    return {
      turnId: null,
      toolCallId: null,
      hook: {
        event: hook.event,
        matcher: hook.matcher,
        type: hook.type,
        command: hook.command,
        source: hook.source,
      },
      outcome: "success",
      exitCode: 0,
      durationMs,
      decision: null,
      message: null,
    };
  }
}
