/**
 * Round 9: which server handles a file type when more than one claims it. Claude Code's docs
 * (code.claude.com/docs/en/plugins/components, "LSP servers") say that when two servers claim the
 * same extension, the first registered handles those files and the other is not used for them,
 * whether they come from one plugin or two. dawg follows that across all of a project's servers:
 * its plugins' servers in the order the plugins load, then the well-known ones its languages call
 * for (./manager.ts). A server that is not installed claims nothing, so one that is takes its
 * types.
 *
 * One server per file type means one report of a file's problems and one answer to the LSP tool:
 * nothing is merged.
 */
import type { ServerCandidate } from "./manager.ts";

/** Another server's types: which, and the server that handles them. */
export interface ExtensionOwner {
  extensions: string[];
  owner: string;
}

/** The installed candidate that handles a file type, or undefined. */
export function ownerOf(
  candidates: readonly ServerCandidate[],
  extension: string,
): ServerCandidate | undefined {
  return candidates.find(
    (candidate) => candidate.command !== null && Object.hasOwn(candidate.languages, extension),
  );
}

/**
 * The installed servers that do not handle some of the types they claim, by name, with the types
 * and who handles them instead.
 */
export function notUsedFor(candidates: readonly ServerCandidate[]): Map<string, ExtensionOwner[]> {
  const out = new Map<string, ExtensionOwner[]>();
  for (const candidate of candidates) {
    if (candidate.command === null) continue;
    const byOwner = new Map<string, string[]>();
    for (const extension of Object.keys(candidate.languages)) {
      const owner = ownerOf(candidates, extension);
      if (owner === undefined || owner === candidate) continue;
      byOwner.set(owner.name, [...(byOwner.get(owner.name) ?? []), extension]);
    }
    if (byOwner.size === 0) continue;
    out.set(candidate.name, [
      ...(out.get(candidate.name) ?? []),
      ...[...byOwner].map(([owner, extensions]) => ({ owner, extensions })),
    ]);
  }
  return out;
}
