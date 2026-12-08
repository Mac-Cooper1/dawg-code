/**
 * The `outputStyle` setting (code.claude.com/docs/en/settings-reference) and which style it
 * means. Any settings file may set it; the highest-precedence file that does wins. Choosing a
 * style writes it to dawg's own files only: the project's `.dawg/settings.local.json`, where
 * Claude Code saves its own choice for a project, or `~/.dawg/settings.json` without a project.
 */
import type { CompatSource } from "@dawg/protocol";
import { readSettingsObjects, type SettingsFolders } from "../internal/settings-json.ts";
import { dawgSettingsPath, editDawgSettingsFile } from "../settings/write.ts";
import { BUILT_IN_OUTPUT_STYLES, DEFAULT_OUTPUT_STYLE } from "./builtins.ts";
import type { OutputStyleDefinition, OutputStyleSet } from "./types.ts";

export interface OutputStyleSetting {
  /** The style named by the highest-precedence file that sets one; null when none does. */
  value: string | null;
  /** That file. */
  source: CompatSource | null;
  /** Files whose `outputStyle` is not text, each with why. */
  problems: { source: CompatSource; message: string }[];
}

/** Reads `outputStyle` from every settings file that applies. Never throws. */
export async function readOutputStyleSetting(
  folders: SettingsFolders,
): Promise<OutputStyleSetting> {
  const setting: OutputStyleSetting = { value: null, source: null, problems: [] };
  for (const file of await readSettingsObjects(folders)) {
    const raw = file.data?.outputStyle;
    if (raw === undefined) continue;
    if (typeof raw !== "string" || raw.trim() === "") {
      setting.problems.push({
        source: file.source,
        message: "outputStyle is not the name of a style, so it is ignored.",
      });
      continue;
    }
    if (setting.value === null) {
      setting.value = raw.trim();
      setting.source = file.source;
    }
  }
  return setting;
}

/** The style a session uses. */
export interface ChosenOutputStyle {
  /** The style's name; `default` for none. */
  name: string;
  builtIn: boolean;
  /** The custom style's file, when it is one. */
  custom: OutputStyleDefinition | null;
  /** True when dawg's own instructions for software work stay in the prompt beside the style. */
  keepCodingInstructions: boolean;
  /** What the setting asked for; null when nothing set one. */
  requested: string | null;
  /** True when the setting names no style there is, so the default is used. */
  unknown: boolean;
  /** True when a plugin's style with `force-for-plugin` took the place of the setting. */
  forced: boolean;
  /** Where the choice comes from: the settings file, or the forcing plugin's style. */
  source: CompatSource | null;
}

/** The style with this name: a custom one first (exact, then any case), then a built-in. */
export function findOutputStyle(
  name: string,
  set: OutputStyleSet,
): { builtIn: boolean; custom: OutputStyleDefinition | null; name: string } | null {
  const exact = set.styles.find((style) => style.name === name);
  if (exact !== undefined) return { builtIn: false, custom: exact, name: exact.name };
  const builtIn = BUILT_IN_OUTPUT_STYLES.find((style) => style.name === name);
  if (builtIn !== undefined) return { builtIn: true, custom: null, name: builtIn.name };
  const lower = name.toLowerCase();
  const custom = set.styles.find((style) => style.name.toLowerCase() === lower);
  if (custom !== undefined) return { builtIn: false, custom, name: custom.name };
  const loose = BUILT_IN_OUTPUT_STYLES.find((style) => style.name.toLowerCase() === lower);
  if (loose !== undefined) return { builtIn: true, custom: null, name: loose.name };
  return null;
}

/**
 * Settles the style a session uses: a plugin's style that forces itself first (the first one by
 * precedence, when several do), then the setting, then the default. A built-in style other than
 * the default keeps dawg's coding instructions; a custom one keeps them only when it says so.
 */
export function chooseOutputStyle(
  setting: OutputStyleSetting,
  set: OutputStyleSet,
): ChosenOutputStyle {
  const forced = set.styles.find((style) => style.forceForPlugin);
  if (forced !== undefined) {
    return {
      name: forced.name,
      builtIn: false,
      custom: forced,
      keepCodingInstructions: forced.keepCodingInstructions,
      requested: setting.value,
      unknown: false,
      forced: true,
      source: forced.source,
    };
  }
  const requested = setting.value;
  const found = requested === null ? null : findOutputStyle(requested, set);
  if (found === null || (found.builtIn && found.name === DEFAULT_OUTPUT_STYLE)) {
    return {
      name: DEFAULT_OUTPUT_STYLE,
      builtIn: true,
      custom: null,
      keepCodingInstructions: true,
      requested,
      unknown: requested !== null && found === null,
      forced: false,
      source: setting.source,
    };
  }
  return {
    name: found.name,
    builtIn: found.builtIn,
    custom: found.custom,
    keepCodingInstructions: found.builtIn ? true : (found.custom?.keepCodingInstructions ?? false),
    requested,
    unknown: false,
    forced: false,
    source: setting.source,
  };
}

/** Where choosing a style writes: the project's personal file, or the person's own. */
export function outputStyleSettingsPath(
  scope: "local" | "user",
  dirs: { projectDir: string | null; homeDir: string },
): string {
  return dawgSettingsPath(dirs.projectDir === null ? "user" : scope, dirs);
}

/**
 * Saves the choice in one of dawg's settings files (never a `.claude` one). The default style is
 * written as `default` rather than removed, so it still wins over a Claude Code file that names
 * another style.
 */
export async function writeOutputStyleSetting(
  name: string,
  scope: "local" | "user",
  dirs: { projectDir: string | null; homeDir: string },
): Promise<{ path: string; changed: boolean }> {
  const path = outputStyleSettingsPath(scope, dirs);
  return editDawgSettingsFile(
    path,
    (data) => {
      data.outputStyle = name;
    },
    { homeDir: dirs.homeDir },
  );
}
