/**
 * Added (Phase 5, round 9): how a session's preview tools reach its page in the app (../preview).
 * The engine never touches the page: it asks the client whose window holds the session's preview
 * (`preview.requested`) and waits for its answer (`preview.respond`).
 */
import type { PreviewAction, PreviewActionResult } from "@dawg/protocol";

/** No window can act on the session's preview now: the model is told why, as the call's result. */
export class PreviewUnavailableError extends Error {
  override name = "PreviewUnavailableError";
}

/** What a session's preview tools are given: the session's own page, never another's. */
export interface PreviewAccess {
  /**
   * Asks the app to act on the page and resolves with its answer. Rejects with
   * `PreviewUnavailableError` when no window holds the session, when that window goes, or when it
   * does not answer in time; rejects with the signal's reason when `signal` aborts.
   */
  act(
    action: PreviewAction,
    call: { toolCallId: string },
    signal: AbortSignal,
  ): Promise<PreviewActionResult>;
  /**
   * Review (round 9): what an element was in the last snapshot that listed it, as the page names
   * it (`button "Save draft"`), for the person asked to approve acting on "e3". Null when no
   * snapshot of the session's page listed it.
   */
  element?(ref: string): string | null;
}
