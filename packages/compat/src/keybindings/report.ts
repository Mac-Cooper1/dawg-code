/**
 * The report's items for keybindings: one per file, saying whether it loads, what it skips and
 * which of its bindings dawg cannot apply.
 */
import type { CompatItem } from "@dawg/protocol";
import type { ReportContext } from "../report/types.ts";
import { loadKeybindings } from "./load.ts";
import { appSupport, cliSupport } from "./support.ts";

export async function keybindingsReportItems(context: ReportContext): Promise<CompatItem[]> {
  const resolved = await loadKeybindings({ homeDir: context.homeDir });
  const items: CompatItem[] = [];
  for (const file of resolved.files) {
    if (file.status === "missing") continue;
    const notes: string[] = [];
    const own = resolved.bindings.filter((b) => b.source.path === file.path);
    const replaced = resolved.overridden.filter((b) => b.source.path === file.path);
    if (file.status !== "invalid") {
      notes.push(own.length === 1 ? "1 binding in effect." : `${own.length} bindings in effect.`);
    }
    for (const binding of replaced) {
      notes.push(
        `${binding.keys} in ${binding.context}: ~/.dawg/keybindings.json binds it instead.`,
      );
    }
    for (const problem of resolved.problems.filter((p) => p.source.path === file.path)) {
      notes.push(
        problem.keys === null
          ? problem.message
          : `${problem.keys} in ${problem.context}: ${problem.message}`,
      );
    }
    let unsupported = 0;
    for (const binding of own) {
      const app = appSupport(binding);
      const cli = cliSupport(binding);
      if (!app.applied && !cli.applied) {
        unsupported += 1;
        notes.push(`${binding.keys} in ${binding.context}: ${app.reason}`);
      }
    }
    const status =
      file.status === "invalid"
        ? "invalid"
        : file.status === "partly-supported" || unsupported > 0
          ? "partly-supported"
          : "loaded";
    items.push({ kind: "other", name: "Keybindings", source: file.source, status, notes });
  }
  return items;
}
