/**
 * Reports in the app (Phase 6, milestone 13; the spec's "Reporting back"): which of a dawg's
 * reports the person has read. Additive to protocol version 3: one method, and the optional
 * `DawgRunInfo.read` (dawg-runs.ts).
 *
 * - A run's report is unread from when it ends until the person opens it, in any window:
 *   `dawg.markRead` says they did. The engine keeps it beside the dawg's activity, so every window
 *   and every process agrees, and tells the roster's watchers `dawg.run.updated` with `read` set.
 * - A run the person watched, or ended themselves, is read from the start: a handoff that waited
 *   (its answer is in the sender's chat), one they stopped, one "Pause all" stopped.
 * - While a dawg rests with a report unread, the roster says so: `finished` (`failed` when the
 *   newest unread one could not finish), its line in dawg-code's words, never the report's.
 */
import { z } from "zod";
import { DAWG_RUN_LIMITS, DawgRunIdSchema } from "./dawg-runs.ts";
import { DawgIdSchema } from "./dawgs.ts";

/** The person opened these runs' reports. Runs that are not there, or not ended, are let be. */
export const DawgMarkReadMethod = {
  params: z.object({
    dawgId: DawgIdSchema,
    runIds: z.array(DawgRunIdSchema).min(1).max(DAWG_RUN_LIMITS.listed),
  }),
  result: z.object({}),
};
