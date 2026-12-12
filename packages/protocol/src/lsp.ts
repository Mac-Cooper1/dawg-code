/**
 * Added (Phase 5, round 6): notebook edits and language servers (Phase 5 spec, "Notebook editing
 * and LSP diagnostics"). Every shape here hangs off an existing one as a new optional field, so
 * the wire format stays version 2:
 *
 * - `DiffDisplay.notebook`: which cell a NotebookEdit call changed, and how;
 * - `DiffDisplay.diagnostics`: the errors and warnings a language server reported for the file
 *   after an Edit, Write or NotebookEdit call, as the model was told them;
 * - `CompatItem.languageServer`: a language server in the compatibility report, with its state.
 */
import { z } from "zod";

/** One cell a NotebookEdit call changed. */
export const NotebookCellEditSchema = z.object({
  /** The cell's id; null for a notebook whose format has no ids (nbformat before 4.5). */
  cellId: z.string().nullable(),
  cellType: z.enum(["code", "markdown", "raw"]),
  editMode: z.enum(["replace", "insert", "delete"]),
  /** Its place in the notebook, counting from 0: after the edit, or where it was for a delete. */
  index: z.number().int().nonnegative(),
});
export type NotebookCellEdit = z.infer<typeof NotebookCellEditSchema>;

/** One problem a language server reported in a file. */
export const FileDiagnosticSchema = z.object({
  /** Counting from 1, as Read numbers lines. */
  line: z.number().int().positive(),
  /** Counting from 1, in characters. */
  column: z.number().int().positive(),
  severity: z.enum(["error", "warning"]),
  /** The server's words, cut to a few hundred characters. Untrusted text. */
  message: z.string(),
  /** What reported it ("ts", "pyright"), when the server says. */
  source: z.string().nullable(),
  code: z.string().nullable(),
  /**
   * Added (round 9): in a notebook, the cell the problem is in, by the id Read shows for it;
   * `line` and `column` then count within that cell. Absent for other files.
   */
  cell: z.string().optional(),
});
export type FileDiagnostic = z.infer<typeof FileDiagnosticSchema>;

/** The problems a file has after an edit, as the tool result told the model. */
export const EditDiagnosticsSchema = z.object({
  /** The language server's name: "typescript-language-server". */
  server: z.string(),
  /** The problems listed, at most a few dozen. */
  items: z.array(FileDiagnosticSchema),
  /** How many there were in all; more than `items.length` when the list was cut. */
  total: z.number().int().nonnegative(),
  /**
   * True when the server's report from before the edit was known, so `items` holds only the
   * problems the edit brought; false when every error and warning in the file is listed.
   */
  compared: z.boolean(),
});
export type EditDiagnostics = z.infer<typeof EditDiagnosticsSchema>;

/**
 * A language server for a project: running; ready (approved, starts when a file of its language
 * is read or edited); starting; needs-approval; not-installed (its program is not on this Mac);
 * failed (it would not start, or kept crashing).
 */
export const LanguageServerStateSchema = z.enum([
  "running",
  "ready",
  "starting",
  "needs-approval",
  "not-installed",
  "failed",
]);
export type LanguageServerState = z.infer<typeof LanguageServerStateSchema>;

export const LanguageServerStatusSchema = z.object({
  /** Its name: "typescript-language-server", or the name a plugin gives it. */
  server: z.string().min(1),
  state: LanguageServerStateSchema,
  /** The command line it runs (or would run), for people. */
  command: z.string(),
  /** The file extensions it handles: [".ts", ".tsx"]. */
  extensions: z.array(z.string()),
});
export type LanguageServerStatus = z.infer<typeof LanguageServerStatusSchema>;
