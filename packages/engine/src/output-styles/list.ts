/**
 * What `outputStyles.list`, `/output-style` and Settings show: every style with where it comes
 * from, the one the settings choose, and the one a session uses now.
 */
import {
  BUILT_IN_OUTPUT_STYLES,
  chooseOutputStyle,
  DEFAULT_OUTPUT_STYLE,
  dawgSettingsPath,
  type OutputStyleSet,
  readOutputStyleSetting,
} from "@dawg/compat";
import type { OutputStyleChoice, OutputStyleInfo } from "@dawg/protocol";
import { loadSessionStyle, type StyleFolders } from "./session-style.ts";

export interface OutputStyleListing {
  styles: OutputStyleInfo[];
  selected: OutputStyleChoice;
  files: { local: string | null; user: string };
  set: OutputStyleSet;
}

function compareNames(a: string, b: string): number {
  return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0;
}

/** The built-in styles, then every custom style file by name (those overridden included). */
export function styleInfos(set: OutputStyleSet): OutputStyleInfo[] {
  const builtIns = BUILT_IN_OUTPUT_STYLES.map(
    (style): OutputStyleInfo => ({
      name: style.name,
      description: style.description,
      builtIn: true,
      source: null,
      label: null,
      keepCodingInstructions: true,
      // A custom style of the same name takes the built-in's place.
      status: set.styles.some((s) => s.name === style.name) ? "overridden" : "loaded",
      overriddenBy: set.styles.find((s) => s.name === style.name)?.path ?? null,
      notes: [],
    }),
  );
  const custom = [...set.all]
    .sort((a, b) => compareNames(a.name, b.name))
    .map(
      (style): OutputStyleInfo => ({
        name: style.name,
        description: style.description,
        builtIn: false,
        source: style.source,
        label: style.label,
        keepCodingInstructions: style.keepCodingInstructions,
        status: style.overriddenBy !== null ? "overridden" : style.status,
        overriddenBy: style.overriddenBy,
        notes: style.notes,
      }),
    );
  return [...builtIns, ...custom];
}

export async function listOutputStyles(folders: StyleFolders): Promise<OutputStyleListing> {
  const { set } = await loadSessionStyle(folders);
  const setting = await readOutputStyleSetting({
    projectDir: folders.projectDir,
    homeDir: folders.homeDir,
  });
  const chosen = chooseOutputStyle(setting, set);
  return {
    styles: styleInfos(set),
    selected: {
      value: setting.value,
      name: chosen.name,
      source: chosen.forced ? chosen.source : setting.source,
      unknown: chosen.unknown,
    },
    files: {
      local:
        folders.projectDir === null
          ? null
          : dawgSettingsPath("local", { projectDir: folders.projectDir, homeDir: folders.homeDir }),
      user: dawgSettingsPath("user", { projectDir: null, homeDir: folders.homeDir }),
    },
    set,
  };
}

export { DEFAULT_OUTPUT_STYLE };
