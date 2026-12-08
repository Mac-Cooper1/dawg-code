/**
 * A project's saved workflows as code waiting for consent (Phase 4 spec, principle 3). A saved
 * workflow in the project's files is a script someone else may have written: it starts subagents
 * with tasks of its own, and with a permission rule or mode that lets workflows start unasked,
 * it would run without the person ever reading it. So it runs only once the person has approved
 * it with the project's other code; the whole script is in its hash, so any change asks again.
 *
 * Review (round 7): Claude Code's own folder in the person's home (`~/.claude/workflows`) holds
 * scripts dawg did not write, so each is approved once, for every project, as Claude Code's own
 * user hooks are (scope "user"). dawg's own `~/.dawg/workflows` need no approval.
 */
import path from "node:path";
import type { CompatSource } from "@dawg/protocol";
import type { FileDefinitions } from "../trust/definitions.ts";
import { canonicalJson, sha256, type TrustDefinition } from "../trust/definitions.ts";
import { savedWorkflowItemName } from "./report.ts";
import { loadSavedWorkflows, readSavedWorkflow, type SavedWorkflow } from "./saved.ts";

/**
 * The file as it is hashed: from its `.claude` or `.dawg` folder on, so a worktree's copy is the
 * same; the person's own files start with `~/`, so they never share a project file's identity.
 */
function label(file: string, scope: CompatSource["scope"] | undefined): string {
  const parts = file.split(path.sep);
  const tail = parts.slice(Math.max(0, parts.length - 3)).join("/");
  return scope === "user" ? `~/${tail}` : tail;
}

/** A saved workflow's identity: its file and its whole script. */
export function workflowId(
  saved: Pick<SavedWorkflow, "path" | "script"> & { source?: Pick<CompatSource, "scope"> },
): string {
  return sha256(
    canonicalJson({
      kind: "workflow",
      file: label(saved.path, saved.source?.scope),
      script: saved.script ?? "",
    }),
  );
}

/** Whether a saved workflow runs only with the person's consent: all but `~/.dawg`'s. */
export function workflowNeedsConsent(source: Pick<CompatSource, "scope" | "origin">): boolean {
  return !(source.scope === "user" && source.origin === "dawg");
}

function definition(saved: SavedWorkflow): TrustDefinition | null {
  if (!workflowNeedsConsent(saved.source) || saved.script === null || saved.parsed === null)
    return null;
  const phases = saved.parsed.meta.phases.map((p) => p.title);
  const home = saved.source.scope === "user";
  return {
    hash: workflowId(saved),
    scope: home ? "user" : "project",
    item: {
      kind: "other",
      // The same name as its item in the report (./report.ts), which consent then marks.
      name: savedWorkflowItemName(saved.name),
      source: saved.source,
      status: "needs-approval",
      notes: [
        `A saved workflow from ${home ? "Claude Code's workflows folder in your home" : "the project's files"}: a script that starts subagents with tasks it writes${phases.length === 0 ? "" : `, in phases ${phases.join(", ")}`}.`,
        home
          ? "Approving it covers every project; the model may then run it by name, and each run still asks first as your permission mode says."
          : "Once approved, the model may run it by name; each run still asks first as your permission mode says.",
      ],
    },
  };
}

/** The saved workflows that wait for consent, each as a definition. Never throws. */
export async function workflowDefinitions(options: {
  projectDir: string | null;
  homeDir: string;
}): Promise<TrustDefinition[]> {
  // Without a project, only the person's own (Claude Code's folder in their home).
  const set = await loadSavedWorkflows({
    homeDir: options.homeDir,
    cwd: options.projectDir,
    projectDir: options.projectDir,
  }).catch(() => null);
  if (set === null) return [];
  return set.all.flatMap((saved) => {
    if (saved.shadowedBy !== null) return [];
    const found = definition(saved);
    return found === null ? [] : [found];
  });
}

/** One saved workflow file's definitions now, read as a run reads it. */
export async function workflowIdsIn(source: SavedWorkflow["source"]): Promise<FileDefinitions> {
  const saved = await readSavedWorkflow(source.path, source);
  if (saved.script === null) return { readable: false, hashes: new Set() };
  const found = definition(saved);
  return { readable: true, hashes: new Set(found === null ? [] : [found.hash]) };
}
