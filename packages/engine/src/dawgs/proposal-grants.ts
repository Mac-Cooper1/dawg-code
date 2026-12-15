/**
 * The one seam between a proposal's grant boxes and confinement's grants (Phase 6, milestone 9;
 * milestone 3 gives grants). A grant the person ticked on a card is given to the dawg just made as
 * if the person had given it with `dawg.grant`: through the same `giveGrant`, with the same checks,
 * which may still refuse one (a folder that holds the data root, a host that is an address). One
 * not ticked is never given, so a new dawg has nothing granted but what was ticked.
 */
import type { DawgGrant, DawgGrantAsk } from "@dawg/protocol";
import type { ProposalHost } from "./proposals.ts";
import { DawgError } from "./store.ts";

export interface TickedOutcome {
  given: DawgGrantAsk[];
  refused: { grant: DawgGrantAsk; why: string }[];
}

/** A grant as a card asks for it, as `dawg.grant` takes it. */
export function grantOf(asked: DawgGrantAsk): DawgGrant {
  switch (asked.kind) {
    case "folder":
      return { kind: "folder", path: asked.path, write: asked.write };
    case "host":
      return { kind: "host", host: asked.host };
    case "mcp":
      return { kind: "mcp", server: asked.server };
  }
}

/** Gives the dawg `dawgId` each grant ticked on its card, as far as confinement allows. */
export async function giveTicked(
  host: ProposalHost,
  dawgId: string,
  grants: readonly DawgGrantAsk[],
): Promise<TickedOutcome> {
  const outcome: TickedOutcome = { given: [], refused: [] };
  for (const grant of grants) {
    try {
      await host.grant(dawgId, grantOf(grant));
      outcome.given.push(grant);
    } catch (error) {
      if (!(error instanceof DawgError)) throw error;
      outcome.refused.push({ grant, why: error.message });
    }
  }
  return outcome;
}
