/**
 * A dawg's confinement as one of its sessions applies it (Phase 6, milestone 3): its chats, and
 * every session one starts, subagents at any depth, forks and workflows' agents. The session
 * (../runtime/session.ts) asks this at each call and changes nothing of its own; what is decided
 * is ./confinement.ts's.
 *
 * It also keeps what the session's turn has read: once text from outside (a web page, a search
 * result, an MCP result, a subagent's answer) is in it, allow rules stop covering what could carry
 * that text out, until the next turn (../permissions/confined.ts).
 */

import { realpathSync } from "node:fs";
import path from "node:path";
import type { SandboxSettings, SettingsFlags } from "@dawg/compat";
import type { FileAccess } from "../contracts/client-access.ts";
import type { PermissionState } from "../contracts/permissions.ts";
import type { McpServerPlan } from "../mcp/manager.ts";
import type { McpToolFilter } from "../mcp/session-mcp.ts";
import { confinedReadOf } from "../permissions/decide.ts";
import { isWithin } from "../permissions/paths.ts";
import type { ConfinedCommands, SessionSandbox } from "../sandbox/session.ts";
import { confinedFiles } from "./confined-files.ts";
import { bringsOutsideText, type Confinement, type SessionConfinement } from "./confinement.ts";
import type { DawgSettings } from "./settings.ts";
import { GRANTS } from "./words.ts";

/** Tools whose result is what a command printed. */
const COMMAND_OUTPUT: ReadonlySet<string> = new Set(["Bash", "TaskOutput"]);
/** The input fields by which a tool names a file or folder it reads. */
const PATH_FIELDS = ["file_path", "notebook_path", "path"] as const;

/** Where a path leads now, or as written when it does not exist. */
function leadsTo(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

export class ConfinedSession {
  readonly confinement: SessionConfinement;
  #outsideText = false;
  /** What was set aside of the settings, as it was last said; said again only when it changes. */
  #said: string | null = null;

  constructor(confinement: SessionConfinement) {
    this.confinement = confinement;
  }

  get now(): Confinement {
    return this.confinement.now();
  }

  /** A turn starts. One carried on after a restart may have read anything, so it counts as such. */
  turnStarts(carriedOn: boolean): void {
    this.#outsideText = carriedOn;
  }

  /** A call's result entered the turn. */
  /**
   * After a call: whether what it brought may be text from outside. Review: besides the tools that
   * bring it (`bringsOutsideText`), a command's output while the dawg has a host to reach, and a
   * read of what the session saved (a tool's result kept whole, an MCP server's among them).
   */
  resultOf(
    toolName: string,
    call: { input: unknown; cwd: string; saved: readonly string[] } | null = null,
  ): void {
    if (bringsOutsideText(toolName)) this.#outsideText = true;
    if (COMMAND_OUTPUT.has(toolName)) this.commandOutput();
    if (call === null || this.#outsideText) return;
    // Second review: by where the path leads, whatever the tool, a link to a saved result too.
    const input = (call.input ?? {}) as Record<string, unknown>;
    const saved = call.saved.map((dir) => leadsTo(path.resolve(dir)));
    for (const field of PATH_FIELDS) {
      const named = input[field];
      if (typeof named !== "string") continue;
      const file = leadsTo(path.resolve(call.cwd, named));
      if (saved.some((dir) => isWithin(file, dir))) this.#outsideText = true;
    }
  }

  /**
   * Milestone 14 (review): text from outside reached the turn as a note: a teammate's report, a
   * background subagent's or a workflow's result.
   */
  heard(): void {
    this.#outsideText = true;
  }

  /** Output of the dawg's commands reached the model (a call, a monitor's lines). */
  commandOutput(): void {
    if (this.now.hosts.length > 0) this.#outsideText = true;
  }

  /**
   * The session's permission state, confined: the rules that count, its home and folders granted
   * for writing as its working directories, and what the judge needs of the rest. A folder the
   * session was given some other way (`/add-dir`, the settings) is not one.
   */
  permissionState(state: PermissionState): PermissionState {
    const now = this.now;
    const { projectDirectories: _notHere, ...rest } = state;
    return {
      ...rest,
      rules: now.rules(state.rules),
      workingDirectories: [state.cwd, ...now.writeFolders],
      confinement: now.permission({
        output: state.readableDirectories ?? [],
        outsideText: this.#outsideText,
      }),
    };
  }

  /** What its commands may read, write and reach. */
  commands(person: SandboxSettings | undefined, output: readonly string[]): ConfinedCommands {
    return this.now.commands(person, { output, outsideText: this.#outsideText });
  }

  /**
   * Its MCP view: the person's own servers it was granted, as the record says at each call. A
   * server in a file in its home, or the person's for a project, is never started for it.
   */
  mcp(): { only: (plan: McpServerPlan) => boolean; filter: McpToolFilter } {
    const allows = (server: string) => this.now.allowsServer(server);
    return {
      only: (plan) => plan.scope === "user" && allows(plan.name),
      filter: { allowsServer: allows, allowsTool: (_tool, server) => allows(server) },
    };
  }

  /**
   * How its file tools write: in its own folders, through its sandbox (./confined-files.ts). A
   * client's file access, where one lends it, comes first.
   */
  files(sandbox: () => SessionSandbox | null): FileAccess {
    return confinedFiles({
      sandbox,
      writable: () => [
        this.now.home,
        ...(this.now.memory === null ? [] : [this.now.memory]),
        ...this.now.writeFolders,
      ],
    });
  }

  /** Whether Glob and Grep leave a path out of what they find. */
  readDenied(file: string, state: PermissionState): boolean {
    return confinedReadOf(file, state) !== null;
  }

  /** In place of a file the person mentioned that is not to be read, the note; null to read it. */
  mention(file: string, state: PermissionState, name: string): string | null {
    const why = confinedReadOf(file, state);
    if (why === null) return null;
    return why === "refused" ? GRANTS.mentionRefused(file) : GRANTS.mentionOutside(file, name);
  }

  /** Why a dawg's chat takes no editor's files and terminal (ACP). */
  noClientAccess(): string {
    return GRANTS.noEditor;
  }

  /** Why a dawg's subagents get no git worktree. */
  worktreesOff(): string {
    return GRANTS.noWorktree;
  }

  /** Why `/add-dir` and the like give a dawg nothing. */
  addDirectory(): string {
    return GRANTS.addDir(this.confinement.handle());
  }

  /**
   * The settings of a session of the dawg working in `cwd`, and what was set aside when that was
   * not said yet in this session.
   */
  async settings(
    cwd: string,
    flags: SettingsFlags | undefined,
  ): Promise<DawgSettings & { notice: string | null }> {
    const read = await this.confinement.settings(cwd, flags);
    const notice = read.setAside !== null && read.setAside !== this.#said ? read.setAside : null;
    this.#said = read.setAside;
    return { ...read, notice };
  }
}
