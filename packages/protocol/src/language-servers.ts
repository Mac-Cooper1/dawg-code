/**
 * Added (Phase 5, round 9): restarting a project's failed language server from Settings →
 * Project setup (Phase 5 spec, "Notebook editing and LSP diagnostics").
 *
 * A server that would not start, or crashed more often than it may restart, stays failed. The
 * person can start it again: the engine forgets its failures and starts it at once, with the
 * same check of the person's consent as any start, so a restart never runs a server waiting for
 * approval or a program that changed since it was approved.
 */
import { z } from "zod";
import { LanguageServerStateSchema } from "./lsp.ts";

export const LspRestartParamsSchema = z.object({
  /** The project (absolute). */
  projectDir: z.string().min(1),
  /** The server's name, as `CompatItem.languageServer.server` gives it. */
  server: z.string().min(1).max(200),
});
export type LspRestartParams = z.infer<typeof LspRestartParamsSchema>;

export const LspRestartResultSchema = z.object({
  /**
   * Its state once the start ended or gave up: running, or failed again (with why), or still
   * starting when it takes longer than its start allows.
   */
  state: LanguageServerStateSchema,
  /** Why it failed, for people; null unless failed. Untrusted text from the server. */
  failure: z.string().nullable(),
});
export type LspRestartResult = z.infer<typeof LspRestartResultSchema>;

/**
 * Invalid params when the project has no process of that server (it never started here, or its
 * sessions closed); InvalidState when it is not failed (running or starting) or waits for the
 * person's approval.
 */
export const LspRestartMethod = {
  params: LspRestartParamsSchema,
  result: LspRestartResultSchema,
} as const;
