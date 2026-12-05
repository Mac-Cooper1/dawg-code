/**
 * Added (Phase 4, round 4): the InstructionsLoaded hook calls for instruction files that went
 * into the model's context (code.claude.com/docs/en/hooks, "InstructionsLoaded"), one per file
 * and one per file it imports.
 */
import type { InstructionFile, InstructionKind } from "@dawg/compat";
import type { HookInstructionFile } from "./session-hooks.ts";

const MEMORY_TYPES: Readonly<Record<InstructionKind, HookInstructionFile["memoryType"] | null>> = {
  user: "User",
  "user-rule": "User",
  project: "Project",
  "project-rule": "Project",
  local: "Local",
  // "This event doesn't fire when Claude reads AGENTS.md directly."
  agents: null,
};

/**
 * The loads `files` make, in order: each file, then each file it imports (`include`, with the
 * file as its parent; a nested import names the top file). A lazy load (`trigger` set) of a rule
 * limited by `paths:` is a `path_glob_match`, any other a `nested_traversal`.
 */
export function instructionLoads(
  files: readonly InstructionFile[],
  reason: "session_start" | "compact" | "lazy",
  context: { turnId: string | null; trigger?: string },
): HookInstructionFile[] {
  const out: HookInstructionFile[] = [];
  for (const file of files) {
    const memoryType = MEMORY_TYPES[file.kind];
    if (memoryType === null) continue;
    const loadReason =
      reason !== "lazy" ? reason : file.paths !== null ? "path_glob_match" : "nested_traversal";
    out.push({
      filePath: file.path,
      memoryType,
      loadReason,
      ...(loadReason === "path_glob_match" && file.paths !== null ? { globs: file.paths } : {}),
      ...(reason === "lazy" && context.trigger !== undefined
        ? { triggerFilePath: context.trigger }
        : {}),
      turnId: context.turnId,
    });
    for (const imported of new Set(file.imports)) {
      if (imported === file.path) continue;
      out.push({
        filePath: imported,
        memoryType,
        loadReason: "include",
        parentFilePath: file.path,
        turnId: context.turnId,
      });
    }
  }
  return out;
}
