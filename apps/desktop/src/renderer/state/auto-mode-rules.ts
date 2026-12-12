/**
 * Round 8: auto mode's rules on Settings → Permissions (Phase 5 spec, "Auto mode"), as
 * `dawg auto-mode` shows them in a terminal: the lists the check judges by and where each rule
 * comes from (`autoMode.inspect`), and the review of the person's own entries
 * (`autoMode.critique`), sent only when they ask. Read-only: the rules are edited in the files.
 * Every action answers `{ error }`, a sentence, when the engine refused or could not do it; none
 * of them throws.
 */
import type { MethodName, MethodParams, MethodResult, RequestOptions } from "@dawg/protocol";

/** What `autoMode.inspect` answered. */
export type AutoModeInspection = MethodResult<"autoMode.inspect">;
/** What `autoMode.critique` answered. */
export type AutoModeReview = MethodResult<"autoMode.critique">;

/** A request that did not go through, said as a sentence. */
export interface AutoModeRulesFailure {
  error: string;
}

export interface AutoModeRuleActions {
  /** Auto mode's effective rules for a project's sessions, or (null) only the person's files. */
  inspectAutoMode(projectDir: string | null): Promise<AutoModeInspection | AutoModeRulesFailure>;
  /**
   * Asks the helper model (else the model) to review the person's own entries. Round 9: aborting
   * `signal` cancels the request, which ends the side request in the engine.
   */
  critiqueAutoMode(signal?: AbortSignal): Promise<AutoModeReview | AutoModeRulesFailure>;
}

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
  options?: RequestOptions,
) => Promise<MethodResult<M>>;

/**
 * Round 9: how long the window waits for a review: longer than the engine's own limit on it
 * (`CRITIQUE_TIMEOUT_MS`, 2 minutes) and the settings files' reading, so the engine's answer, not
 * the connection's 30-second default, says when it took too long.
 */
export const CRITIQUE_REQUEST_TIMEOUT_MS = 150_000;

/** The actions on an engine connection; `sentence` words a failure. */
export function autoModeRuleActions(
  request: Request,
  sentence: (error: unknown) => string,
): AutoModeRuleActions {
  const attempt = async <T>(run: () => Promise<T>): Promise<T | AutoModeRulesFailure> => {
    try {
      return await run();
    } catch (error) {
      return { error: sentence(error) };
    }
  };
  return {
    inspectAutoMode: (projectDir) => attempt(() => request("autoMode.inspect", { projectDir })),
    critiqueAutoMode: (signal) =>
      attempt(() =>
        request(
          "autoMode.critique",
          {},
          {
            timeoutMs: CRITIQUE_REQUEST_TIMEOUT_MS,
            ...(signal === undefined ? {} : { signal }),
          },
        ),
      ),
  };
}
