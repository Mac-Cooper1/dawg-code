/**
 * Importing Claude Code's auto memory in the mock engine (round 4: `memory.importPreview` and
 * `memory.import`), answered as the real engine answers them (packages/engine/src/memory), and
 * the compatibility report's line about it.
 *
 * The setup it pretends to read: Claude Code keeps memory for `~/code/tally` only, a MEMORY.md
 * with two lines, testing.md, and deploys.md, which dawg's memory for the project has a different
 * file of (so the copy takes another name and both are kept). Other projects have none.
 *
 * No Node APIs (the mock runs in a browser tab too).
 */
import type { CompatItem, MemoryImportPlan, MemoryImportResult } from "@dawg/protocol";
import { ErrorCodes, RpcError } from "@dawg/protocol";

/** The report's name for it (compat's report/other.ts). */
const ITEM = "Claude Code's auto memory for this project";
const HOW = "/memory import, or Import in Settings → Project setup";

/** Claude Code's folder key and dawg's: every character but a letter or digit becomes "-". */
function key(projectDir: string): string {
  return projectDir.replace(/[^A-Za-z0-9]/g, "-");
}

/** A day in the computer's own time zone: "2026-12-04". */
function day(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

export class MockMemory {
  readonly #homeDir: string;
  readonly #now: () => number;
  /** When each project's memory was imported. */
  readonly #imported = new Map<string, number>();

  constructor(homeDir: string, now: () => number) {
    this.#homeDir = homeDir;
    this.#now = now;
  }

  #from(projectDir: string): string | null {
    return projectDir === `${this.#homeDir}/code/tally`
      ? `${this.#homeDir}/.claude/projects/${key(projectDir)}/memory`
      : null;
  }

  preview(projectDir: string): MemoryImportPlan {
    const from = this.#from(projectDir);
    const importedAt = this.#imported.get(projectDir) ?? null;
    const plan: MemoryImportPlan = {
      projectDir,
      from,
      to: `${this.#homeDir}/.dawg/projects/${key(projectDir)}/memory`,
      hash: null,
      files: [],
      indexLines: [],
      heading: `## Imported from Claude Code's memory (${day(this.#now())})`,
      importedAt,
    };
    if (from === null) return plan;
    if (importedAt !== null) {
      const before = "It was imported before.";
      return {
        ...plan,
        files: [
          {
            name: "MEMORY.md",
            bytes: 131,
            action: "skip",
            target: null,
            reason: "dawg's index has its lines already.",
          },
          { name: "deploys.md", bytes: 412, action: "skip", target: null, reason: before },
          { name: "testing.md", bytes: 268, action: "skip", target: null, reason: before },
        ],
      };
    }
    return {
      ...plan,
      hash: "mock-memory-1a2b",
      files: [
        { name: "MEMORY.md", bytes: 131, action: "merge", target: "MEMORY.md", reason: null },
        {
          name: "deploys.md",
          bytes: 412,
          action: "keep-both",
          target: "deploys.claude-code.md",
          reason:
            "dawg's memory has a different deploys.md, which stays as it is; the copy is named deploys.claude-code.md.",
        },
        { name: "testing.md", bytes: 268, action: "copy", target: "testing.md", reason: null },
      ],
      indexLines: [
        "- [Testing](testing.md) — run `pnpm test` before saying a change is done",
        "- [Deploys](deploys.claude-code.md) — staging first, then production on Fridays only",
      ],
    };
  }

  import(projectDir: string, hash: string): MemoryImportResult {
    const plan = this.preview(projectDir);
    if (plan.hash === null) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        "There is nothing of Claude Code's memory to import.",
      );
    }
    if (hash !== plan.hash) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        "Claude Code's memory or dawg's changed since it was shown. Look at the import again.",
      );
    }
    this.#imported.set(projectDir, this.#now());
    return { copied: 2, renamed: 1, indexLines: 2, path: plan.to };
  }

  /** The report's line about it for `projectDir`: available to import, then imported. */
  item(projectDir: string | null): CompatItem | null {
    const from = projectDir === null ? null : this.#from(projectDir);
    if (projectDir === null || from === null) return null;
    const importedAt = this.#imported.get(projectDir);
    return {
      kind: "other",
      name: ITEM,
      source: { path: from, origin: "claude", scope: "user" },
      status: importedAt === undefined ? "not-supported" : "loaded",
      notes: [
        importedAt === undefined
          ? `Available to import into dawg's memory for this project: ${HOW}. dawg never reads Claude Code's folder for a session.`
          : `Imported into dawg's memory for this project on ${day(importedAt)}. dawg never reads Claude Code's folder itself.`,
      ],
    };
  }
}
