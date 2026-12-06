/**
 * Settings → General's output style (Phase 5, Part B, "Output styles"): the styles a project's
 * sessions can use, with where each comes from, and the choice, saved in one of dawg's own
 * settings files. A new choice takes effect at the next session or compaction, so a session's
 * prompt stays the same bytes until then. Every action answers `{ error }`, a sentence, when the
 * engine refused or could not do it; none of them throws.
 */
import type { MethodName, MethodParams, MethodResult } from "@dawg/protocol";

/** What `outputStyles.list` answered. */
export type OutputStylesListing = MethodResult<"outputStyles.list">;
export type OutputStyleSelected = MethodResult<"outputStyles.select">;

/** Where a choice is saved: the project's `.dawg/settings.local.json`, or the person's own. */
export type OutputStyleScope = "local" | "user";

/** A request that did not go through, said as a sentence. */
export interface OutputStyleFailure {
  error: string;
}

export interface OutputStyleActions {
  /**
   * The styles for a project's sessions, or (null) only the person's own, with the one chosen
   * and the one `sessionId`'s session uses (`outputStyles.list`).
   */
  listOutputStyles(
    projectDir: string | null,
    sessionId?: string,
  ): Promise<OutputStylesListing | OutputStyleFailure>;
  /** Saves the choice in a `.dawg` settings file (`outputStyles.select`). */
  selectOutputStyle(
    projectDir: string | null,
    name: string,
    scope?: OutputStyleScope,
  ): Promise<OutputStyleSelected | OutputStyleFailure>;
}

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

/** The output style actions on an engine connection; `sentence` words a failure. */
export function outputStyleActions(
  request: Request,
  sentence: (error: unknown) => string,
): OutputStyleActions {
  const attempt = async <T>(run: () => Promise<T>): Promise<T | OutputStyleFailure> => {
    try {
      return await run();
    } catch (error) {
      return { error: sentence(error) };
    }
  };
  return {
    listOutputStyles: (projectDir, sessionId) =>
      attempt(() =>
        request("outputStyles.list", {
          projectDir,
          ...(sessionId === undefined ? {} : { sessionId }),
        }),
      ),
    selectOutputStyle: (projectDir, name, scope) =>
      attempt(() =>
        request("outputStyles.select", {
          projectDir,
          name,
          ...(scope === undefined ? {} : { scope }),
        }),
      ),
  };
}

/** The sentence shown with the picker: when a new choice is used. */
export const STYLE_TAKES_EFFECT =
  "A new style takes effect at the next session or compaction, so a session's prompt stays the same until then.";
