/**
 * Phase 6, milestone 6: what Settings → Dawgs reads and changes (`dawg.settings`,
 * `dawg.setSettings`): how far a chain of handoffs reaches; milestone 13: the default limits on
 * runs ("Pause all" is the store's, which the roster shows). Each action answers `{ error }`, a
 * sentence, when the engine refused or could not do it; none of them throws.
 */
import type { DawgRunBudgets, MethodName, MethodParams, MethodResult } from "@dawg/protocol";

export type DawgSettingsRead = MethodResult<"dawg.settings">;

/** A request that did not go through, said as a sentence. */
export interface DawgSettingsFailure {
  error: string;
}

export interface DawgSettingsActions {
  readDawgSettings(): Promise<DawgSettingsRead | DawgSettingsFailure>;
  /** Sets how far a chain of handoffs reaches, 1 to 4. */
  setDawgHops(hops: number): Promise<DawgSettingsRead | DawgSettingsFailure>;
  /** Milestone 13: the default limits on runs, given whole; a limit left out is dawg-code's. */
  setDawgDefaults(budgets: DawgRunBudgets): Promise<DawgSettingsRead | DawgSettingsFailure>;
}

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

export function dawgSettingsActions(
  request: Request,
  sentence: (error: unknown) => string,
): DawgSettingsActions {
  const attempt = async <T>(work: () => Promise<T>): Promise<T | DawgSettingsFailure> => {
    try {
      return await work();
    } catch (error) {
      return { error: sentence(error) };
    }
  };
  return {
    readDawgSettings: () => attempt(() => request("dawg.settings", {})),
    setDawgHops: (hops) => attempt(() => request("dawg.setSettings", { hopsPerChain: hops })),
    setDawgDefaults: (budgets) => attempt(() => request("dawg.setSettings", { budgets })),
  };
}
