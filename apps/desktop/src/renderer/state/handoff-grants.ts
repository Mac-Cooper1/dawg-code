/**
 * Phase 6, milestone 6: whom a dawg may hand work to without the person's yes, as About shows and
 * changes it (`dawg.get`'s `grants.dawgs`, `dawg.grant` and `dawg.revoke` with `{ kind: "dawg" }`).
 * A change is the person's grant and is made at once, as the mode is. Each action answers
 * `{ error }`, a sentence, when the engine refused or could not do it; none of them throws.
 */
import type { DawgHandoffGrant, MethodName, MethodParams, MethodResult } from "@dawg/protocol";

export type HandoffGrantRead = { dawgs: DawgHandoffGrant } | { error: string };

export interface HandoffGrantActions {
  readHandoffGrant(dawgId: string): Promise<HandoffGrantRead>;
  /** Lets it hand work to one teammate, or to every one (`"all"`), or takes that back. */
  setHandoffGrant(dawgId: string, to: string, on: boolean): Promise<HandoffGrantRead>;
}

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

export function handoffGrantActions(
  request: Request,
  sentence: (error: unknown) => string,
): HandoffGrantActions {
  const attempt = async (work: () => Promise<DawgHandoffGrant>): Promise<HandoffGrantRead> => {
    try {
      return { dawgs: await work() };
    } catch (error) {
      return { error: sentence(error) };
    }
  };
  return {
    readHandoffGrant: (dawgId) =>
      attempt(async () => (await request("dawg.get", { dawgId })).grants?.dawgs ?? []),
    setHandoffGrant: (dawgId, to, on) =>
      attempt(async () => {
        const grant = { kind: "dawg" as const, dawgId: to };
        const { grants } = await request(on ? "dawg.grant" : "dawg.revoke", { dawgId, grant });
        return grants.dawgs ?? [];
      }),
  };
}
