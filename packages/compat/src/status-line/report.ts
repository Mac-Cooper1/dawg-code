/**
 * The report's items for the status line: one per settings file that sets `statusLine`, saying
 * what it runs, what it ignores, and whether it is the one sessions use. Consent is the engine's
 * to add (a project's command, or one in Claude Code's own user settings, waits for approval).
 */
import type { CompatItem } from "@dawg/protocol";
import { displayPath } from "../report/files.ts";
import type { ReportContext } from "../report/types.ts";
import { readStatusLineSetting } from "./setting.ts";

/** The report's name for every status line item, which consent matches on. */
export const STATUS_LINE_ITEM_NAME = "Status line";

export async function statusLineReportItems(context: ReportContext): Promise<CompatItem[]> {
  const setting = await readStatusLineSetting({
    projectDir: context.projectDir,
    homeDir: context.homeDir,
  });
  return setting.all.map((config): CompatItem => {
    const notes = [...config.notes];
    if (config.status !== "invalid") {
      notes.unshift(`Runs ${config.command}.`);
      if (setting.disabledBy !== null) {
        notes.push(
          `Turned off with every hook by disableAllHooks in ${displayPath(setting.disabledBy.path, context)}.`,
        );
      } else if (setting.active !== null && setting.active.source.path !== config.source.path) {
        notes.push(
          `Not used: ${displayPath(setting.active.source.path, context)} sets statusLine too.`,
        );
      }
    }
    return {
      kind: "other",
      name: STATUS_LINE_ITEM_NAME,
      source: config.source,
      status: config.status,
      notes,
    };
  });
}
