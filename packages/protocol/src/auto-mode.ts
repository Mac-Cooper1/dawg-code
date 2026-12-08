/**
 * Added (Phase 5, round 7): auto mode's safety check (Phase 5 spec, "Auto mode";
 * code.claude.com/docs/en/permission-modes, "auto"). In auto mode a call that only the mode
 * would have asked about goes to a classifier on a local model, which answers allow or ask. It
 * never refuses a call on its own: anything it is unsure of, and every way it can fail, comes to
 * the person, or is refused where nobody can answer (`dawg -p`), as any other ask is.
 *
 * Additive to protocol version 3 (the mode `auto` itself was the version's breaking change):
 * optional fields only, on `tool.finished` (what the check said about a call that went through
 * it) and on `PermissionRequest` (why the check sent the call to the person).
 *
 * Self-contained (zod only), so common.ts and events.ts can use it without a cycle.
 */
import { z } from "zod";

/** What auto mode's safety check said about one call. */
export const AutoModeCheckSchema = z.object({
  /**
   * allow: the check let the call run without asking. ask: it sent the call to the person (or,
   * where nobody can answer, the call was refused as any ask is).
   */
  decision: z.enum(["allow", "ask"]),
  /** One line: the check's own reason, or dawg's when the check gave no usable answer. */
  reason: z.string(),
  /**
   * False when the check gave no usable answer (it took too long, failed, or answered in a form
   * dawg could not read, or no model could take it), so dawg asked. `reason` then says which.
   */
  answered: z.boolean(),
});
export type AutoModeCheck = z.infer<typeof AutoModeCheckSchema>;
