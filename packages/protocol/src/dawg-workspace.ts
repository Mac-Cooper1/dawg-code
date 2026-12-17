/**
 * A dawg's workspace (Phase 6, milestone 17; the spec's "The workspace: a dawg's own computer"):
 * its home's size against its limit, its files, the folders granted to it, and its copies of the
 * person's repositories. Additive to protocol version 3: five methods, no event.
 *
 * - `dawg.workspace` is what the Workspace view shows. The home is measured as a run's limit
 *   measures it (no link followed, bounded), so the meter and the files' sizes are the same walk.
 * - A copy (a clone) is made by the person (`dawg.clone.make`) from one of their repositories,
 *   inside the dawg's sandbox, with the repository read as a folder granted for reading: nothing in
 *   it is written. The copy is the dawg's: it works there, on branches, with git in its sandbox.
 *   Files that would run code (settings, MCP servers, skills, editor folders) are left out of the
 *   copy's files, as the sandbox keeps them from its commands; they stay in the repository.
 * - What a branch holds (`dawg.clone.branch`, `dawg.clone.diff`) is read by git in the dawg's
 *   sandbox, never by a program of the app's outside it, each read bound to one commit by its id.
 *   Every text in it is the dawg's: data, written out where it hides or reorders characters. A
 *   change to a file that would run code is flagged (`DawgChange.code`).
 * - `dawg.clone.bring` is the one way a dawg's work reaches the person's repository: the branch
 *   arrives under a new name (`dawg/<handle>/<branch>`), fetched as data, with nothing of the
 *   copy's config, hooks or filters run. The person's branches, working tree and current branch
 *   are not touched, and a branch already there is never written over. Only the person calls it.
 *
 * A refusal is an `InvalidParams` error whose message says why, for a person.
 */
import { z } from "zod";
import { TimestampSchema } from "./common.ts";
import { DawgGrantsSchema, DawgIdSchema } from "./dawgs.ts";

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

export const DAWG_WORKSPACE_LIMITS = {
  /** Entries at the top of the home named in `files`; the rest are counted. */
  files: 200,
  /** Copies one dawg keeps. */
  clones: 8,
  /** Branches of a copy listed. */
  branches: 50,
  /** Commits of a branch listed, newest first. */
  commits: 50,
  /** Files of a branch's changes listed. */
  changes: 300,
  /** Lines of one file's changes shown. */
  diffLines: 3000,
  /** Files that would run code, left out of a copy, named; the rest are counted. */
  leftOut: 50,
  /** Characters of a name, a path or a line. */
  text: 4096,
} as const;

const text = z.string().max(DAWG_WORKSPACE_LIMITS.text + 1);
/** A commit's id: forty or sixty-four hexadecimal characters, as git names it. */
export const CommitIdSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
/** A copy's folder, by its name in the home. */
export const CloneNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*$/);
/**
 * A branch dawg-code brings: letters, digits, `.`, `_`, `-` and `/`, as git allows them. A branch
 * named otherwise stays in the copy, and the view says why.
 */
export const BRANCH_NAME_PATTERN =
  /^(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)|\/\.|\.\/))(?![-./])[A-Za-z0-9._/-]{1,200}(?<![./])$/;
export const BranchNameSchema = z.string().regex(BRANCH_NAME_PATTERN);

// ---------------------------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------------------------

/** The home as one walk measured it, and its limit. */
export const DawgDiskSchema = z.object({
  /** What its files hold on disk, in bytes. */
  bytes: z.number().int().nonnegative(),
  /** Its limit (`budgets.homeBytes`, else the default): over it, no run starts. */
  limit: z.number().int().positive(),
  /** False when the walk stopped at its bound: `bytes` is then at least this, and counts as over. */
  complete: z.boolean(),
  measuredAt: TimestampSchema,
});
export type DawgDisk = z.infer<typeof DawgDiskSchema>;

/** One entry at the top of the home, with what it holds on disk. */
export const DawgHomeFileSchema = z.object({
  /** Its name, written out where it hides or reorders characters. */
  name: text,
  kind: z.enum(["file", "folder", "link", "other"]),
  bytes: z.number().int().nonnegative(),
});
export type DawgHomeFile = z.infer<typeof DawgHomeFileSchema>;

/**
 * What a file that runs code would do: one left out of a copy, or one a branch changes. The last
 * five are files a copy keeps that run code once the person checks the branch out, builds it or
 * opens it: git's hooks (`.githooks/`, `.husky/`, the person's `core.hooksPath` inside the
 * repository), `.gitattributes` (its filters), `.envrc`, CI workflows, and package scripts.
 */
export const DawgCodeKindSchema = z.enum([
  "settings",
  "mcp",
  "skills",
  "commands",
  "agents",
  "hooks",
  "editor",
  "shell",
  "submodules",
  "githooks",
  "attributes",
  "environment",
  "workflows",
  "scripts",
]);
export type DawgCodeKind = z.infer<typeof DawgCodeKindSchema>;

/** A file of the repository left out of the copy's files, because it would run code. */
export const DawgLeftOutSchema = z.object({
  /** Its path in the repository, written out. */
  path: text,
  kind: DawgCodeKindSchema,
});
export type DawgLeftOut = z.infer<typeof DawgLeftOutSchema>;

/** One time the person brought a branch in. */
export const DawgBroughtSchema = z.object({
  /** The copy's branch. */
  branch: BranchNameSchema,
  /** The branch it arrived as in the person's repository: `dawg/<handle>/<branch>`. */
  as: z.string().min(1).max(300),
  commit: CommitIdSchema,
  at: TimestampSchema,
});
export type DawgBrought = z.infer<typeof DawgBroughtSchema>;

/** A branch of a copy. */
export const DawgCloneBranchSchema = z.object({
  /** Written out where it hides or reorders characters. */
  name: text,
  /** Its last commit. */
  commit: CommitIdSchema,
  /** Commits on it since the copy was made; null when that cannot be told. */
  commits: z.number().int().nonnegative().nullable(),
  /** The branch the copy has out. */
  current: z.boolean(),
  /**
   * The name it would arrive as in the person's repository. Null when dawg-code does not bring
   * it: `why` says so.
   */
  bringAs: z.string().min(1).max(300).nullable(),
  /** Why it cannot be brought, for a person; null when it can. */
  why: z.string().nullable(),
  /** The last time it was brought in; null when never. */
  brought: DawgBroughtSchema.nullable(),
});
export type DawgCloneBranch = z.infer<typeof DawgCloneBranchSchema>;

/** A copy of one of the person's repositories, in the dawg's home. */
export const DawgCloneSchema = z.object({
  /** Its folder's name in the home. */
  name: CloneNameSchema,
  /** Its folder, absolute. */
  folder: z.string().min(1),
  /** The person's repository it was copied from, absolute: where a branch is brought. */
  source: z.string().min(1),
  /** The branch the repository had out when the copy was made; null when none. */
  sourceBranch: BranchNameSchema.nullable(),
  /** The commit the copy started from. */
  base: CommitIdSchema,
  madeAt: TimestampSchema,
  /** Why it cannot be read now (gone, the sandbox cannot run), for a person; null when it can. */
  problem: z.string().nullable(),
  /** The branch it has out; null when none, or when it cannot be read. */
  current: text.nullable(),
  branches: z.array(DawgCloneBranchSchema).max(DAWG_WORKSPACE_LIMITS.branches),
  /** Files changed in its working tree and not committed: they stay in the copy. Null: unknown. */
  uncommitted: z.number().int().nonnegative().nullable(),
  /** Files of the repository left out of the copy, which would run code there. None of it runs. */
  leftOut: z.array(DawgLeftOutSchema).max(DAWG_WORKSPACE_LIMITS.leftOut),
  /** How many more were left out than are named. */
  leftOutMore: z.number().int().nonnegative(),
});
export type DawgClone = z.infer<typeof DawgCloneSchema>;

/** Everything the Workspace view shows. */
export const DawgWorkspaceSchema = z.object({
  /** Its home, absolute. */
  home: z.string().min(1),
  disk: DawgDiskSchema,
  /** The top of its home, folders first, then by name. */
  files: z.array(DawgHomeFileSchema).max(DAWG_WORKSPACE_LIMITS.files),
  /** Entries at the top of the home not named in `files`. */
  more: z.number().int().nonnegative(),
  /** The folders granted to it, as `dawg.get`'s grants give them. */
  folders: DawgGrantsSchema.shape.folders,
  clones: z.array(DawgCloneSchema).max(DAWG_WORKSPACE_LIMITS.clones),
  /** Why its copies cannot be listed (their list is broken, or newer), for a person; else null. */
  clonesProblem: z.string().nullable(),
});
export type DawgWorkspace = z.infer<typeof DawgWorkspaceSchema>;

/** One commit of a branch, newest first. */
export const DawgCommitSchema = z.object({
  commit: CommitIdSchema,
  /** Its first line, written out. */
  subject: text,
  at: TimestampSchema,
});
export type DawgCommit = z.infer<typeof DawgCommitSchema>;

/** One file a branch changed since the copy was made. */
export const DawgChangeSchema = z.object({
  /** Written out where it hides or reorders characters. */
  path: text,
  status: z.enum(["added", "changed", "removed"]),
  /** Lines added and removed; null for a file git does not read as text. */
  added: z.number().int().nonnegative().nullable(),
  removed: z.number().int().nonnegative().nullable(),
  /**
   * What the file would do once the person opens the branch, when it is one left out of the copy
   * because it runs code: a commit can change it all the same. Null for any other file.
   */
  code: DawgCodeKindSchema.nullable(),
});
export type DawgChange = z.infer<typeof DawgChangeSchema>;

/** One line of a file's changes. */
export const DawgDiffLineSchema = z.object({
  kind: z.enum(["hunk", "added", "removed", "same", "note"]),
  /** Written out where it hides or reorders characters; the leading `+`, `-` or space left off. */
  text,
});
export type DawgDiffLine = z.infer<typeof DawgDiffLineSchema>;

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

const CloneParams = { dawgId: DawgIdSchema, clone: CloneNameSchema };

/** The Workspace view: the home measured now, its files, folders and copies. */
export const DawgWorkspaceMethod = {
  params: z.object({ dawgId: DawgIdSchema }),
  result: DawgWorkspaceSchema,
};

/**
 * The person makes a copy of one of their repositories in the dawg's home. The folder is granted
 * to the dawg for reading when it was not (it may fetch newer work from it); one it may change is
 * refused, since a copy is for a repository it cannot write. The copy is made in its sandbox.
 */
export const DawgCloneMakeMethod = {
  params: z.object({
    dawgId: DawgIdSchema,
    /** The repository's folder, absolute: one with a `.git` folder in it. */
    source: z.string().min(1).max(4096),
  }),
  result: z.object({ clone: DawgCloneSchema }),
};

/** What a branch of a copy holds beyond the commit the copy started from. */
export const DawgCloneBranchMethod = {
  params: z.object({ ...CloneParams, branch: z.string().min(1).max(256) }),
  result: z.object({
    branch: DawgCloneBranchSchema,
    commits: z.array(DawgCommitSchema).max(DAWG_WORKSPACE_LIMITS.commits),
    changes: z.array(DawgChangeSchema).max(DAWG_WORKSPACE_LIMITS.changes),
    /** Files changed beyond those listed. */
    more: z.number().int().nonnegative(),
  }),
};

/**
 * One file's changes in a commit of a copy, since it parted from where the copy started: the
 * branch's commit as `dawg.clone.branch` gave it, so what shows is what would be brought in.
 */
export const DawgCloneDiffMethod = {
  params: z.object({
    ...CloneParams,
    commit: CommitIdSchema,
    /** As `dawg.clone.branch` listed it. */
    path: z.string().min(1).max(DAWG_WORKSPACE_LIMITS.text),
  }),
  result: z.object({
    lines: z.array(DawgDiffLineSchema).max(DAWG_WORKSPACE_LIMITS.diffLines),
    /** True when there were more lines than are given. */
    cut: z.boolean(),
  }),
};

/**
 * Brings a branch of a copy into the person's repository, as `as`, at `commit`: the name and the
 * commit the person was shown. Refused when either is not what it is now, when a branch of that
 * name is there already, or when the repository is gone. The person's only.
 */
export const DawgCloneBringMethod = {
  params: z.object({
    ...CloneParams,
    branch: BranchNameSchema,
    commit: CommitIdSchema,
    as: z.string().min(1).max(300),
  }),
  result: z.object({
    brought: DawgBroughtSchema.extend({
      /** The person's repository, absolute. */
      repository: z.string().min(1),
      /** Commits it brought that none of the person's branches had. */
      commits: z.number().int().nonnegative(),
    }),
  }),
};
