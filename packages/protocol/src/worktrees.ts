/**
 * Added (Phase 4, round 5): WorktreeCreate and WorktreeRemove hooks for the app's worktree
 * sessions (code.claude.com/docs/en/hooks, "WorktreeCreate" and "WorktreeRemove").
 *
 * The app makes a session's worktree with git itself; a project's approved WorktreeCreate hooks
 * replace that, as they do for a subagent's worktree. Before it runs git, the app asks the engine
 * to run the project's hooks (`worktreeHooks.create`): a path back means a hook made the worktree,
 * and the engine remembers it; no path means no hook ran, and git makes it as before. When the app
 * removes a worktree, it asks the engine first (`worktreeHooks.remove`): for a worktree a hook made,
 * the project's WorktreeRemove hooks run instead of git; for any other, nothing runs and the app
 * removes it with git as before.
 *
 * Round 5 (review): a worktree a hook made is the project's folder, wherever the hook put it, so
 * archiving or deleting its session never removes it. The hooks run only when the removal is
 * `confirmed`; otherwise the engine keeps the folder and says where it is.
 */
import { z } from "zod";
import { SessionIdSchema } from "./common.ts";

/** A folder (absolute); the engine refuses one that is not. */
const AbsoluteSchema = z.string().min(1);

export const WorktreeHooksCreateParamsSchema = z.object({
  /** The project the worktree is for (absolute): its hooks run there. */
  projectDir: AbsoluteSchema,
  /** The worktree's name, as the app would name its folder and branch (`name` in the hook's input). */
  name: z.string().trim().min(1).max(200),
});

export const WorktreeHooksCreateResultSchema = z.object({
  /**
   * The folder a WorktreeCreate hook made (absolute, checked as for a subagent's worktree), or
   * null when no hook ran, so the app makes the worktree with git. A hook that fails, prints no
   * path or one the checks refuse is InvalidState with the reason: the worktree is not made.
   */
  path: z.string().nullable(),
  /**
   * True when the project has WorktreeCreate hooks that wait for the person's approval of its
   * code, so none ran. The app says so and makes the worktree with git.
   */
  waitingForApproval: z.boolean(),
});

export const WorktreeHooksRemoveParamsSchema = z.object({
  /** The project the worktree belongs to (absolute). */
  projectDir: AbsoluteSchema,
  /** The worktree's folder (absolute), as `worktreeHooks.create` returned it. */
  worktreePath: AbsoluteSchema,
  /** The session that worked in it, for the hooks' `session_id`; absent when there is none. */
  sessionId: SessionIdSchema.optional(),
  /**
   * Added (round 5, review): true only when the person confirmed removing this folder, or the app
   * is undoing a worktree it made a moment ago for a session that then failed to start. Without
   * it, a worktree a hook made is kept (`handled` true, `removed` false, a reason naming the
   * folder), so archive and delete never run WorktreeRemove on their own.
   */
  confirmed: z.boolean().optional(),
});

export const WorktreeHooksRemoveResultSchema = z.object({
  /**
   * False when no hook made this worktree, or no WorktreeRemove hook runs for it: nothing ran,
   * and the app removes it with git as before.
   */
  handled: z.boolean(),
  /** Whether the folder is gone now. */
  removed: z.boolean(),
  /** Why it was kept, for people; null when it was removed or nothing ran. */
  reason: z.string().nullable(),
});

export const WorktreeHooksCreateMethod = {
  params: WorktreeHooksCreateParamsSchema,
  result: WorktreeHooksCreateResultSchema,
};

export const WorktreeHooksRemoveMethod = {
  params: WorktreeHooksRemoveParamsSchema,
  result: WorktreeHooksRemoveResultSchema,
};
