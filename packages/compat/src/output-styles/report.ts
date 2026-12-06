/**
 * The report's items for output styles: one per style file, saying whether it loads and what it
 * ignores, and one per settings file that sets `outputStyle`, saying which style sessions use.
 */
import type { CompatItem, CompatSource } from "@dawg/protocol";
import { readSettingsObjects } from "../internal/settings-json.ts";
import { displayPath } from "../report/files.ts";
import type { ReportContext } from "../report/types.ts";
import { loadOutputStyles } from "./loader.ts";
import { chooseOutputStyle, findOutputStyle, readOutputStyleSetting } from "./setting.ts";
import type { OutputStyleFolder } from "./types.ts";

function item(
  name: string,
  source: CompatSource,
  status: CompatItem["status"],
  notes: string[],
): CompatItem {
  return { kind: "other", name, source, status, notes };
}

/** The report's output style items. `extraFolders` are a plugin's (A, round 5). */
export async function outputStyleReportItems(
  context: ReportContext,
  extraFolders: readonly OutputStyleFolder[] = [],
): Promise<CompatItem[]> {
  const set = await loadOutputStyles({
    homeDir: context.homeDir,
    cwd: context.projectDir,
    extraFolders,
  });
  const items: CompatItem[] = [];
  for (const style of set.all) {
    const notes = [...style.notes];
    if (style.label !== null) notes.unshift(`From ${style.label}.`);
    if (style.overriddenBy !== null) {
      notes.push(
        `Not used: ${displayPath(style.overriddenBy, context)} defines “${style.name}” too and takes its place.`,
      );
    }
    if (style.status !== "invalid" && style.keepCodingInstructions) {
      notes.push("Keeps dawg's own instructions for software work beside the style.");
    }
    items.push(item(`Output style: ${style.name}`, style.source, style.status, notes));
  }

  const setting = await readOutputStyleSetting({
    projectDir: context.projectDir,
    homeDir: context.homeDir,
  });
  const chosen = chooseOutputStyle(setting, set);
  for (const file of await readSettingsObjects({
    projectDir: context.projectDir,
    homeDir: context.homeDir,
  })) {
    const raw = file.data?.outputStyle;
    if (raw === undefined) continue;
    if (typeof raw !== "string" || raw.trim() === "") {
      items.push(
        item("Output style setting", file.source, "invalid", [
          "outputStyle is not the name of a style, so it is ignored.",
        ]),
      );
      continue;
    }
    const value = raw.trim();
    const name = `Output style setting: ${value}`;
    if (setting.source?.path !== file.source.path) {
      const by =
        setting.source === null ? "another file" : displayPath(setting.source.path, context);
      items.push(item(name, file.source, "loaded", [`Not used: ${by} sets outputStyle too.`]));
      continue;
    }
    if (findOutputStyle(value, set) === null) {
      items.push(
        item(name, file.source, "invalid", [
          `No style is called “${value}”, so sessions use the default.`,
        ]),
      );
      continue;
    }
    const notes = chosen.forced
      ? [`Not used: the plugin style “${chosen.name}” sets force-for-plugin and takes its place.`]
      : [`Sessions use “${chosen.name}”. A change takes effect at the next session or compaction.`];
    items.push(item(name, file.source, "loaded", notes));
  }
  return items;
}
