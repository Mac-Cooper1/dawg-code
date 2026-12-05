/** Output styles (code.claude.com/docs/en/output-styles): Markdown files that set a session's tone. */
import type { CompatSource } from "@dawg/protocol";

/** One custom style file, read. */
export interface OutputStyleDefinition {
  /** Its front matter's `name`, else the file name without `.md`. */
  name: string;
  description: string | null;
  /** `keep-coding-instructions`: keep dawg's own way of working on code beside the style. */
  keepCodingInstructions: boolean;
  /** `force-for-plugin`, honoured only for a plugin's style (`OutputStyleFolder.plugin`). */
  forceForPlugin: boolean;
  /** The instructions: the file's text after the front matter, trimmed. */
  prompt: string;
  path: string;
  source: CompatSource;
  /** The label of the extra folder it was found in ("plugin formatter"); null otherwise. */
  label: string | null;
  /**
   * loaded: usable as written; partly-supported: usable, with front matter ignored (`notes`);
   * invalid: the file could not be read, so it is not offered.
   */
  status: "loaded" | "partly-supported" | "invalid";
  notes: string[];
  /** The file of the style that takes its place; null when this one is used. */
  overriddenBy: string | null;
}

/**
 * A folder of styles beside the documented ones (A, round 5: an enabled plugin's
 * `output-styles/`). Its styles rank below the person's and the project's.
 */
export interface OutputStyleFolder {
  /** The folder holding `*.md` style files (absolute). */
  dir: string;
  /** Where it comes from, in words: "plugin formatter". */
  label: string;
  /** The origin and scope each style found there is reported with. */
  origin: CompatSource["origin"];
  scope: CompatSource["scope"];
  /** True for a plugin's folder: its styles may set `force-for-plugin`. */
  plugin?: boolean;
  /** The plugin as `name@marketplace`, reported as each style's `source.plugin`. */
  pluginId?: string;
}

export interface LoadOutputStylesOptions {
  homeDir: string;
  /**
   * The session's working directory (absolute): the project's styles are read from every
   * `.dawg` and `.claude` folder from there up to the repository root. Null for only the
   * person's own.
   */
  cwd: string | null;
  /** More folders, lowest precedence, in the order given. */
  extraFolders?: readonly OutputStyleFolder[];
}

export interface OutputStyleSet {
  /** Every style file found, highest precedence first: those used and those overridden. */
  all: OutputStyleDefinition[];
  /** The style each name means (overridden and invalid files left out), highest first. */
  styles: OutputStyleDefinition[];
}
