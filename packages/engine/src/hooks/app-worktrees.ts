/**
 * Added (Phase 4, round 5): WorktreeCreate and WorktreeRemove hooks for the app's worktree
 * sessions (code.claude.com/docs/en/hooks, "WorktreeCreate" and "WorktreeRemove";
 * protocol `worktreeHooks.create` and `worktreeHooks.remove`).
 *
 * The app makes a worktree session's folder before the session exists, so the hooks run here on
 * their own, with the project's settings and its consent, as a session's would:
 *
 * - Create: the project's WorktreeCreate hooks replace git when it has any the person approved.
 *   The path they return is checked as for a subagent's worktree (./worktree.ts). Hooks that wait
 *   for approval do not run, and the app makes the worktree with git, saying why.
 * - Remove: only for a worktree a WorktreeCreate hook made ("It applies only to worktrees your
 *   WorktreeCreate hook created"), which is remembered in the data root. The WorktreeRemove hooks
 *   replace git there; a folder they leave is kept, never removed with git, and its branch is
 *   never touched. Round 5 (review): the hooks run only for a confirmed removal. Archiving or
 *   deleting the session keeps the folder, because a project's hook chose where it is and what is
 *   in it, and removing it on its own could take the person's work with it.
 *
 * There is no session yet when a worktree is made, so `session_id` is empty then, and
 * `transcript_path` always is.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SettingsFlags } from "@dawg/compat";
import type { CompatSource } from "@dawg/protocol";
import { RuntimeError } from "../runtime/errors.ts";
import { loadSessionSettings } from "../runtime/settings-reload.ts";
import { needsConsent } from "../trust/definitions.ts";
import type { CodeTrust } from "../trust/index.ts";
import { SessionHooks } from "./session-hooks.ts";
import { checkedWorktreePath } from "./worktree.ts";

/** The file, in the data root, of the worktrees hooks made. */
export const HOOK_WORKTREES_FILE = "worktree-hooks.json";

export interface AppWorktreeHooksOptions {
  homeDir: string;
  /** The data root (`~/.dawg`). */
  storeRoot: string;
  trust: CodeTrust;
  now: () => number;
  settingsFlags?: SettingsFlags;
}

interface Made {
  projectDir: string;
  path: string;
}

export class AppWorktreeHooks {
  readonly #o: AppWorktreeHooksOptions;
  /** One change to the record at a time. */
  #writing: Promise<unknown> = Promise.resolve();

  constructor(options: AppWorktreeHooksOptions) {
    this.#o = options;
  }

  get #file(): string {
    return path.join(this.#o.storeRoot, HOOK_WORKTREES_FILE);
  }

  async #hooksFor(projectDir: string, sessionId: string): Promise<SessionHooks> {
    const { settings } = await loadSessionSettings({
      projectDir,
      localDir: projectDir,
      homeDir: this.#o.homeDir,
      ...(this.#o.settingsFlags === undefined ? {} : { flags: this.#o.settingsFlags }),
    });
    const hooks = new SessionHooks({
      sessionId,
      cwd: projectDir,
      projectDir,
      homeDir: this.#o.homeDir,
      transcriptPath: "",
      trust: this.#o.trust,
      env: () => settings.env,
      mode: () => settings.permissions.defaultMode ?? "default",
      // Nothing listens: the app reports what came of the request itself.
      emit: () => {},
      queueNote: () => {},
      now: this.#o.now,
    });
    await hooks.reload();
    return hooks;
  }

  /** Whether some of the project's hooks on `event` wait for the person's approval. */
  async #waiting(hooks: SessionHooks, event: string, projectDir: string): Promise<boolean> {
    const sources = new Map<string, CompatSource>();
    for (const hook of hooks.loaded?.hooks ?? []) {
      if (hook.event === event && needsConsent(hook.source))
        sources.set(hook.source.path, hook.source);
    }
    for (const source of sources.values()) {
      if (!(await this.#o.trust.allows(source, projectDir).catch(() => false))) return true;
    }
    return false;
  }

  /**
   * The project's WorktreeCreate hooks make the worktree `name`. Null path: none ran, and git
   * makes it. Throws InvalidState when a hook failed or its path was refused.
   */
  async create(
    projectDir: string,
    name: string,
  ): Promise<{ path: string | null; waitingForApproval: boolean }> {
    const hooks = await this.#hooksFor(projectDir, "");
    try {
      if (!hooks.has("WorktreeCreate")) return { path: null, waitingForApproval: false };
      const made = await hooks.worktreeCreate({ name, turnId: null });
      if (made === null) {
        return {
          path: null,
          waitingForApproval: await this.#waiting(hooks, "WorktreeCreate", projectDir),
        };
      }
      if ("error" in made) throw new RuntimeError("InvalidState", made.error);
      let checked: string;
      try {
        // Round 5 (review): never the home folder, the project or its parents, or the data root.
        checked = await checkedWorktreePath(made.path, projectDir, {
          homeDir: this.#o.homeDir,
          projectDir,
          storeRoot: this.#o.storeRoot,
        });
      } catch (error) {
        throw new RuntimeError(
          "InvalidState",
          error instanceof Error ? error.message : String(error),
        );
      }
      await this.#remember({ projectDir, path: checked }, true);
      return { path: checked, waitingForApproval: false };
    } finally {
      hooks.close();
    }
  }

  /**
   * Before the app removes a worktree: for one a hook made, the project's WorktreeRemove hooks
   * remove it instead of git. `handled` false: nothing ran, and the app removes it as before.
   */
  async remove(
    projectDir: string,
    worktreePath: string,
    sessionId: string | null,
    /** The person confirmed it, or the app is undoing a worktree its session never used. */
    confirmed = false,
  ): Promise<{ handled: boolean; removed: boolean; reason: string | null }> {
    const resolved = path.resolve(worktreePath);
    const made = (await this.#read()).some(
      (entry) => entry.path === resolved && entry.projectDir === path.resolve(projectDir),
    );
    if (!made) return { handled: false, removed: false, reason: null };
    if (!confirmed) {
      return {
        handled: true,
        removed: false,
        reason: `a project hook made it, so it stays at ${resolved} for you to remove when you are done with it.`,
      };
    }
    const hooks = await this.#hooksFor(projectDir, sessionId ?? "");
    try {
      if (!hooks.has("WorktreeRemove")) return { handled: false, removed: false, reason: null };
      const result = await hooks.worktreeRemove({ worktreePath: resolved, turnId: null });
      if (result === null) {
        const waiting = await this.#waiting(hooks, "WorktreeRemove", projectDir);
        return {
          handled: true,
          removed: false,
          reason: waiting
            ? "Its WorktreeRemove hooks wait for your approval of the project's code, so the worktree was kept."
            : "Its WorktreeRemove hooks are switched off, so the worktree was kept.",
        };
      }
      if (result.removed) await this.#remember({ projectDir, path: resolved }, false);
      return { handled: true, removed: result.removed, reason: result.reason };
    } finally {
      hooks.close();
    }
  }

  async #read(): Promise<Made[]> {
    try {
      const data: unknown = JSON.parse(await readFile(this.#file, "utf8"));
      const list = (data as { worktrees?: unknown } | null)?.worktrees;
      if (!Array.isArray(list)) return [];
      return list.filter(
        (entry): entry is Made =>
          typeof entry?.projectDir === "string" && typeof entry?.path === "string",
      );
    } catch {
      return [];
    }
  }

  /** Adds or drops one worktree in the record, written whole and swapped in. */
  #remember(entry: Made, made: boolean): Promise<void> {
    const work = this.#writing.then(async () => {
      const key = { projectDir: path.resolve(entry.projectDir), path: path.resolve(entry.path) };
      const rest = (await this.#read()).filter(
        (e) => !(e.path === key.path && e.projectDir === key.projectDir),
      );
      const worktrees = made ? [...rest, key] : rest;
      await mkdir(this.#o.storeRoot, { recursive: true });
      const temp = `${this.#file}.${randomUUID()}.tmp`;
      await writeFile(temp, `${JSON.stringify({ worktrees }, null, 2)}\n`);
      await rename(temp, this.#file);
    });
    this.#writing = work.catch(() => {});
    return work;
  }
}
