/**
 * The protocol's memory methods, for the host (../host/host.ts): importing Claude Code's auto
 * memory for a project (`memory.importPreview`, `memory.import`, round 4; ./import.ts), and the
 * compatibility report's line about it.
 */
import path from "node:path";
import type { CompatItem, Handlers } from "@dawg/protocol";
import { isHome } from "../dawgs/folders.ts";
import type { Engine } from "../runtime/engine.ts";
import { RuntimeError } from "../runtime/errors.ts";
import { claudeMemoryOffer, importMemory, localDate, planMemoryImport } from "./import.ts";

type MemoryHandlers = Pick<Handlers, "memory.importPreview" | "memory.import">;

/** The compatibility report's name for Claude Code's memory (compat's report/other.ts). */
export const CLAUDE_MEMORY_ITEM = "Claude Code's auto memory for this project";

function absolute(value: string): string {
  if (!path.isAbsolute(value)) {
    throw new RuntimeError("InvalidParams", "projectDir must be an absolute path.");
  }
  return value;
}

export function memoryHandlers(engine: Engine, homeDir: string): MemoryHandlers {
  return {
    "memory.importPreview": async (params) =>
      planMemoryImport({
        homeDir,
        storeRoot: engine.storeRoot,
        projectDir: absolute(params.projectDir),
      }),
    "memory.import": async (params) =>
      importMemory({
        homeDir,
        storeRoot: engine.storeRoot,
        projectDir: absolute(params.projectDir),
        hash: params.hash,
      }),
  };
}

/**
 * The report with its line about Claude Code's memory for the project as the import sees it:
 * available to import until it has been, then imported (compat cannot tell; it does not know
 * dawg's data). Found from the project's main working tree, as dawg's own memory is.
 */
export async function withClaudeMemory(
  items: CompatItem[],
  input: { engine: Engine; homeDir: string; projectDir: string | null },
): Promise<CompatItem[]> {
  const rest = items.filter((item) => !(item.kind === "other" && item.name === CLAUDE_MEMORY_ITEM));
  // Phase 6: a dawg's home is no project, so there is nothing of Claude Code's to bring there.
  if (input.projectDir === null || isHome(input.engine.storeRoot, input.projectDir)) return rest;
  const offer = await claudeMemoryOffer({
    homeDir: input.homeDir,
    storeRoot: input.engine.storeRoot,
    projectDir: input.projectDir,
  }).catch(() => null);
  if (offer === null) return rest;
  const imported = offer.importedAt === null ? null : localDate(new Date(offer.importedAt));
  const how = "/memory import, or Import in Settings → Project setup";
  const item: CompatItem = {
    kind: "other",
    name: CLAUDE_MEMORY_ITEM,
    source: { path: offer.from, origin: "claude", scope: "user" },
    status: offer.pending === 0 ? "loaded" : "not-supported",
    notes: [
      offer.pending === 0
        ? imported === null
          ? "dawg's memory for this project has all of it already. dawg never reads Claude Code's folder itself."
          : `Imported into dawg's memory for this project on ${imported}. dawg never reads Claude Code's folder itself.`
        : imported === null
          ? `Available to import into dawg's memory for this project: ${how}. dawg never reads Claude Code's folder for a session.`
          : `Imported on ${imported}; Claude Code has added to it since. Available to import again: ${how}.`,
    ],
  };
  // In the place compat listed it, else at the end.
  const at = items.findIndex((i) => i.kind === "other" && i.name === CLAUDE_MEMORY_ITEM);
  if (at < 0) return [...rest, item];
  const before = items.slice(0, at).filter((i) => rest.includes(i)).length;
  return [...rest.slice(0, before), item, ...rest.slice(before)];
}
