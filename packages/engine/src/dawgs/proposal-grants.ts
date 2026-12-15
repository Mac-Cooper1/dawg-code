/**
 * The one seam between a proposal's grant boxes and confinement's grants (Phase 6, milestone 9;
 * milestone 3 gives grants). A grant the person ticked on a card is given to the dawg just made as
 * if the person had given it with `dawg.grant`: through the same `giveGrant`, with the same checks,
 * which may still refuse one (a folder that holds the data root, a host that is an address). One
 * not ticked is never given, so a new dawg has nothing granted but what was ticked.
 *
 * Review (high): a folder box names exactly the folder that would be granted. Confinement keeps a
 * folder by where it really leads, so a dawg could plant a link in its own home and ask for it, and
 * the card would show one place while the grant went to another. So a folder asked for by a path
 * that is not whole, holds `.` or `..`, or leads elsewhere through a link, or lies in the data root
 * by either path, is refused at its box when the card is built. At the yes it is looked at again,
 * and once given, a grant that went anywhere but the folder shown is taken back.
 */
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { DawgGrant, DawgGrantAsk } from "@dawg/protocol";
import { within } from "../permissions/confined.ts";
import { DawgError } from "./store.ts";
import { PROPOSALS } from "./words.ts";

/** What the grants of a proposal need of the engine (./chats.ts). */
export interface GrantHost {
  /** The data root, which no dawg is ever granted. */
  dataRoot: string;
  /** Confinement's checks of a grant, as `dawg.grant` makes them. Throws a `DawgError`. */
  checkGrant(grant: DawgGrant): Promise<unknown>;
  /** Gives one as `dawg.grant` does; the folders the dawg has then, by the paths kept. */
  grant(dawgId: string, grant: DawgGrant): Promise<{ folders: readonly { path: string }[] }>;
  /** Takes one back as `dawg.revoke` does. */
  revoke(dawgId: string, grant: DawgGrant): Promise<unknown>;
}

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

/**
 * Why a folder asked for on a card cannot be given as the card shows it, in words for the person;
 * null when it can, as far as its path goes (confinement's own checks come after).
 */
export async function askedFolderProblem(asked: string, dataRoot: string): Promise<string | null> {
  if (!path.isAbsolute(asked)) return PROPOSALS.folderNotWhole;
  const plain = path.resolve(asked);
  if (plain !== asked) return PROPOSALS.folderNotPlain(plain);
  const roots = [dataRoot, await realpath(dataRoot).catch(() => dataRoot)];
  if (roots.some((root) => within(asked, root) || within(root, asked))) {
    return PROPOSALS.folderInDataRoot;
  }
  const real = await realpath(asked).catch(() => null);
  if (real === null) return PROPOSALS.folderMissing;
  if (real !== asked) return PROPOSALS.folderLeads(real);
  return null;
}

/** Why the grant at each place cannot be given, keyed `grants.N` as a card's problems are. */
export async function grantProblems(
  grants: readonly DawgGrantAsk[],
  host: Pick<GrantHost, "dataRoot" | "checkGrant">,
): Promise<Record<string, string>> {
  const problems: Record<string, string> = {};
  for (const [index, grant] of grants.entries()) {
    const problem = await grantProblem(grant, host);
    if (problem !== null) problems[`grants.${index}`] = problem;
  }
  return problems;
}

/** Why one grant cannot be given as shown, or null. */
export async function grantProblem(
  grant: DawgGrantAsk,
  host: Pick<GrantHost, "dataRoot" | "checkGrant">,
): Promise<string | null> {
  if (grant.kind === "folder") {
    const problem = await askedFolderProblem(grant.path, host.dataRoot);
    if (problem !== null) return problem;
  }
  try {
    await host.checkGrant(grantOf(grant));
    return null;
  } catch (error) {
    if (error instanceof DawgError) return error.message;
    throw error;
  }
}

/** Gives the dawg `dawgId` each grant ticked on its card, as far as confinement allows. */
export async function giveTicked(
  host: GrantHost,
  dawgId: string,
  grants: readonly DawgGrantAsk[],
): Promise<TickedOutcome> {
  const outcome: TickedOutcome = { given: [], refused: [] };
  /** The folders given so far, each where the card showed it. */
  const shown = new Set<string>();
  for (const grant of grants) {
    // Looked at again: a link may have been put in its way since the card.
    const problem = await grantProblem(grant, host);
    if (problem !== null) {
      outcome.refused.push({ grant, why: problem });
      continue;
    }
    try {
      const { folders } = await host.grant(dawgId, grantOf(grant));
      if (grant.kind === "folder") {
        shown.add(grant.path);
        // Swapped in the moment between the look and the grant: taken back at once.
        const elsewhere = folders.filter((folder) => !shown.has(folder.path));
        if (elsewhere.length > 0 || !folders.some((folder) => folder.path === grant.path)) {
          for (const folder of elsewhere) {
            await host.revoke(dawgId, { kind: "folder", path: folder.path });
          }
          shown.delete(grant.path);
          outcome.refused.push({ grant, why: PROPOSALS.folderMoved });
          continue;
        }
      }
      outcome.given.push(grant);
    } catch (error) {
      if (!(error instanceof DawgError)) throw error;
      outcome.refused.push({ grant, why: error.message });
    }
  }
  return outcome;
}
