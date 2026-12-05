/**
 * Importing Claude Code's auto memory for a project (Phase 4 spec, "Memory"; added in round 4).
 * Claude Code keeps the notes it saves about a project in `~/.claude/projects/<project>/memory/`:
 * a `MEMORY.md` index and topic files. dawg never reads them for a session. The person can copy
 * them into dawg's memory folder for the project in one explicit step that first shows what it
 * would copy (`memory.importPreview`), then copies exactly that (`memory.import`).
 *
 * Claude Code's folder is only read. A dawg memory file is never overwritten: when one of the
 * same name differs, both are kept and the copy takes another name. `MEMORY.md` is merged: the
 * imported index lines are appended to dawg's under a heading that says where they came from.
 */
import { z } from "zod";
import { TimestampSchema } from "./common.ts";

/** One file of Claude Code's memory folder, and what the import does with it. */
export const MemoryImportFileSchema = z.object({
  /** Its path inside Claude Code's memory folder, with "/": "feedback_testing.md". */
  name: z.string().min(1),
  /** Its size in bytes. */
  bytes: z.number().int().nonnegative(),
  /**
   * - copy: copied into dawg's folder under the same name;
   * - keep-both: dawg has a different file of that name, which stays as it is; the copy takes
   *   `target` instead;
   * - merge: `MEMORY.md`, whose new lines (`indexLines`) are appended to dawg's index;
   * - skip: not copied, and `reason` says why (the same file is there already, it was imported
   *   before, or it cannot be copied).
   */
  action: z.enum(["copy", "keep-both", "merge", "skip"]),
  /** Its path inside dawg's memory folder; null when skipped. */
  target: z.string().nullable(),
  /** Why it is skipped or renamed, in plain words; null otherwise. */
  reason: z.string().nullable(),
});
export type MemoryImportFile = z.infer<typeof MemoryImportFileSchema>;

export const MemoryImportPreviewParamsSchema = z.object({
  /** The project (absolute). Its main working tree names the memory, as for dawg's own. */
  projectDir: z.string().min(1),
});

/** What `memory.import` would do, with a hash of it: the import does only what was shown. */
export const MemoryImportPlanSchema = z.object({
  projectDir: z.string(),
  /** Claude Code's memory folder for the project, or null when it has none: nothing to offer. */
  from: z.string().nullable(),
  /** dawg's memory folder for the project, where the copies go. */
  to: z.string(),
  /** A hash of what the import would do; null when there is nothing to import. */
  hash: z.string().nullable(),
  /** Every file found, `MEMORY.md` first, then by name. */
  files: z.array(MemoryImportFileSchema),
  /**
   * The lines of Claude Code's `MEMORY.md` that would be appended to dawg's, under `heading`,
   * each link to a file copied under another name pointing to the copy. Lines dawg's index holds
   * already, or that were imported before, are left out.
   */
  indexLines: z.array(z.string()),
  /** The heading they go under: "## Imported from Claude Code's memory (2026-12-04)". */
  heading: z.string(),
  /** When Claude Code's memory for the project was last imported, or null. */
  importedAt: TimestampSchema.nullable(),
});
export type MemoryImportPlan = z.infer<typeof MemoryImportPlanSchema>;

export const MemoryImportParamsSchema = z.object({
  projectDir: z.string().min(1),
  /** The plan's `hash` the person saw. InvalidState when either folder changed since. */
  hash: z.string().min(1),
});

export const MemoryImportResultSchema = z.object({
  /** Files copied, `MEMORY.md`'s merge not counted. */
  copied: z.number().int().nonnegative(),
  /** Of those, copies that took another name because dawg had a different file of that name. */
  renamed: z.number().int().nonnegative(),
  /** Index lines appended to dawg's `MEMORY.md`. */
  indexLines: z.number().int().nonnegative(),
  /** dawg's memory folder for the project. */
  path: z.string(),
});
export type MemoryImportResult = z.infer<typeof MemoryImportResultSchema>;
