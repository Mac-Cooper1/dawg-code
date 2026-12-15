/**
 * The one seam between a proposal's grant boxes and confinement's grants (Phase 6, milestone 9;
 * milestone 3 gives grants). A grant the person ticked on a card is given to the dawg just made
 * as if the person had given it in About: checked by confinement's rules, which may still refuse
 * one (a folder that holds the data root, a host that is an address).
 *
 * Milestone 9, until milestone 3 is merged: no grant can be given yet, so each ticked one is
 * refused, said so to the model and in the result, and the dawg is made without it.
 */
import type { DawgGrantAsk } from "@dawg/protocol";
import type { ProposalHost } from "./proposals.ts";

export interface TickedOutcome {
  given: DawgGrantAsk[];
  refused: { grant: DawgGrantAsk; why: string }[];
}

/** Gives the dawg `dawgId` each grant ticked on its card, as far as confinement allows. */
export async function giveTicked(
  _host: ProposalHost,
  _dawgId: string,
  grants: readonly DawgGrantAsk[],
): Promise<TickedOutcome> {
  return {
    given: [],
    refused: grants.map((grant) => ({ grant, why: "dawg-code cannot give grants yet" })),
  };
}
