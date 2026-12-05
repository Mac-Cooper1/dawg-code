/**
 * The output style a session uses, settled when it opens and again at each compaction, so its
 * prompt prefix stays the same bytes in between (PLAN.md section 7). A new choice therefore
 * reaches an open session at its next compaction, and every new session at once.
 *
 * As documented (code.claude.com/docs/en/output-styles, "How output styles work"), a style adds
 * its instructions to the end of the system prompt, and a custom style leaves out the
 * instructions for software work unless it sets `keep-coding-instructions`.
 */
import {
  type ChosenOutputStyle,
  chooseOutputStyle,
  DEFAULT_OUTPUT_STYLE,
  loadOutputStyles,
  type OutputStyleFolder,
  type OutputStyleSet,
  readOutputStyleSetting,
} from "@dawg/compat";
import { builtInStylePrompt } from "./builtins.ts";

/** What the prompt assembler needs of a style. */
export interface PromptStyle {
  name: string;
  prompt: string;
  keepCodingInstructions: boolean;
}

export interface SessionOutputStyle {
  name: string;
  builtIn: boolean;
  /** For the prefix; null for the default style, which adds nothing. */
  prompt: PromptStyle | null;
  chosen: ChosenOutputStyle;
}

export const DEFAULT_SESSION_STYLE: SessionOutputStyle = {
  name: DEFAULT_OUTPUT_STYLE,
  builtIn: true,
  prompt: null,
  chosen: {
    name: DEFAULT_OUTPUT_STYLE,
    builtIn: true,
    custom: null,
    keepCodingInstructions: true,
    requested: null,
    unknown: false,
    forced: false,
    source: null,
  },
};

export interface StyleFolders {
  homeDir: string;
  /** The session's working directory: project styles are read up from here. */
  cwd: string | null;
  /** The project, for its settings files (a worktree's main project for the personal ones). */
  projectDir: string | null;
  /** A plugin's style folders (A, round 5). */
  extraFolders?: readonly OutputStyleFolder[];
}

/** What a session uses, from a chosen style. */
export function sessionStyle(chosen: ChosenOutputStyle): SessionOutputStyle {
  if (chosen.builtIn) {
    const prompt = builtInStylePrompt(chosen.name);
    return {
      name: chosen.name,
      builtIn: true,
      prompt: prompt === null ? null : { name: chosen.name, prompt, keepCodingInstructions: true },
      chosen,
    };
  }
  const custom = chosen.custom;
  return {
    name: chosen.name,
    builtIn: false,
    prompt:
      custom === null
        ? null
        : {
            name: custom.name,
            prompt: custom.prompt,
            keepCodingInstructions: custom.keepCodingInstructions,
          },
    chosen,
  };
}

/** Reads the styles and the setting, and settles the style. Never throws: the default on error. */
export async function loadSessionStyle(
  folders: StyleFolders,
): Promise<{ style: SessionOutputStyle; set: OutputStyleSet }> {
  try {
    const set = await loadOutputStyles({
      homeDir: folders.homeDir,
      cwd: folders.cwd,
      ...(folders.extraFolders === undefined ? {} : { extraFolders: folders.extraFolders }),
    });
    const setting = await readOutputStyleSetting({
      projectDir: folders.projectDir,
      homeDir: folders.homeDir,
    });
    return { style: sessionStyle(chooseOutputStyle(setting, set)), set };
  } catch {
    return { style: DEFAULT_SESSION_STYLE, set: { all: [], styles: [] } };
  }
}

/** The assembler's `style` input: nothing for the default style. */
export function stylePrefixInput(style: SessionOutputStyle | null): { style?: PromptStyle } {
  return style?.prompt == null ? {} : { style: style.prompt };
}
