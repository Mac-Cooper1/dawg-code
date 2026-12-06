/**
 * How a session presents itself (Phase 5 spec, "Output styles, status line, keybindings"; added in
 * round 5). Additive to protocol version 2: two methods and one event, all new.
 *
 * - Output styles (code.claude.com/docs/en/output-styles): instructions that set the agent's
 *   tone and format for a whole session. `outputStyles.list` names the built-in and custom styles
 *   and the one the settings choose; `outputStyles.select` writes the choice to one of dawg's own
 *   settings files. A session keeps the style it opened with until its next compaction, so its
 *   prompt prefix stays the same bytes (PLAN.md section 7).
 * - The status line (code.claude.com/docs/en/statusline): a command from the settings that reads
 *   the session as JSON and prints a line. It runs in the engine, so every client shows the same
 *   text; `statusLine.updated` carries it. A snapshot carries the latest one.
 *
 * Keybindings need nothing from the engine: the app and the command line read the files.
 */
import { z } from "zod";
import { CompatSourceSchema, SessionIdSchema, TimestampSchema } from "./common.ts";

// ---------------------------------------------------------------------------------------------
// Output styles
// ---------------------------------------------------------------------------------------------

/** One output style a session can use. */
export const OutputStyleInfoSchema = z.object({
  /** The name `outputStyle` and `/output-style` use: "default", "Explanatory", "Diagrams first". */
  name: z.string().min(1),
  /** Its front matter's `description`, or the built-in's; null when it has none. */
  description: z.string().nullable(),
  /** One of dawg's own styles (Default and the documented built-ins). */
  builtIn: z.boolean(),
  /** The file it is read from; null for a built-in. */
  source: CompatSourceSchema.nullable(),
  /**
   * Where it comes from in words, for a style found in a folder the loader was given beside the
   * documented ones (a plugin's: "plugin formatter"); null otherwise.
   */
  label: z.string().nullable(),
  /** Its `keep-coding-instructions`: true keeps dawg's own way of working on code beside it. */
  keepCodingInstructions: z.boolean(),
  /**
   * - loaded: usable as written;
   * - partly-supported: usable, but some of its front matter is ignored (`notes` says what);
   * - overridden: another style of the same name takes its place (`overriddenBy`);
   * - invalid: the file could not be read.
   */
  status: z.enum(["loaded", "partly-supported", "overridden", "invalid"]),
  /** The file of the style that takes its place, when overridden; null otherwise. */
  overriddenBy: z.string().nullable(),
  notes: z.array(z.string()),
});
export type OutputStyleInfo = z.infer<typeof OutputStyleInfoSchema>;

/** The `outputStyle` setting in force, and the style it means. */
export const OutputStyleChoiceSchema = z.object({
  /** The value as written in the settings file that wins; null when no file sets one. */
  value: z.string().nullable(),
  /** The style it names, or "default" when it names none (names are case-sensitive, as documented). */
  name: z.string().min(1),
  /** The settings file it comes from; null when none sets it. */
  source: CompatSourceSchema.nullable(),
  /** True when `value` names no style, so the default is used. */
  unknown: z.boolean(),
});
export type OutputStyleChoice = z.infer<typeof OutputStyleChoiceSchema>;

export const OutputStylesListParamsSchema = z.object({
  /** The project (absolute), or null for only the person's own styles and settings. */
  projectDir: z.string().min(1).nullable(),
  /** An open session: `active` then names the style it uses now. */
  sessionId: SessionIdSchema.optional(),
});

export const OutputStylesListResultSchema = z.object({
  projectDir: z.string().nullable(),
  /** "default" first, then the other built-ins, then the custom styles by name. */
  styles: z.array(OutputStyleInfoSchema),
  /** What a new session of the project would use. */
  selected: OutputStyleChoiceSchema,
  /**
   * The style the session `sessionId` uses now. A new choice reaches it at its next compaction;
   * null without a session.
   */
  active: z.string().nullable(),
  /** The files `outputStyles.select` writes, by scope: `local` is null without a project. */
  files: z.object({ local: z.string().nullable(), user: z.string() }),
});

export const OutputStylesSelectParamsSchema = z.object({
  /** The project (absolute), or null to choose for every project. */
  projectDir: z.string().min(1).nullable(),
  /** A style's name, as listed ("default" for none). */
  name: z.string().min(1),
  /**
   * local: the project's `.dawg/settings.local.json` (the default with a project, as Claude Code's
   * `/output-style` writes the project's local file); user: `~/.dawg/settings.json`.
   */
  scope: z.enum(["local", "user"]).optional(),
});

export const OutputStylesSelectResultSchema = z.object({
  name: z.string(),
  /** The settings file written. */
  path: z.string(),
  /** What new sessions use now: the choice, unless a file that takes precedence sets another. */
  selected: OutputStyleChoiceSchema,
});

// ---------------------------------------------------------------------------------------------
// The status line
// ---------------------------------------------------------------------------------------------

/** A session's status line: the settings' command and what it printed last. */
export const StatusLineSchema = z.object({
  /** The `statusLine.command` in force, as written. */
  command: z.string().min(1),
  /** The settings file it comes from. */
  source: CompatSourceSchema,
  /** The setting's `padding`: extra columns before the text. */
  padding: z.number().int().nonnegative(),
  /**
   * What the command printed on its last good run, a line each, ANSI colour sequences kept.
   * Empty when there is nothing to show (no run yet, no output, or `problem`).
   */
  lines: z.array(z.string()),
  /** Why nothing shows, as a sentence (a failed run, waiting for consent); null otherwise. */
  problem: z.string().nullable(),
  /** True while the command waits for the person's consent (Settings → Project setup). */
  needsApproval: z.boolean(),
  /** When `lines` were printed; null before the first good run. */
  updatedAt: TimestampSchema.nullable(),
});
export type StatusLine = z.infer<typeof StatusLineSchema>;

/**
 * The session's status line changed: new output, a new command, or none any more. Not stored: a
 * replay leaves it out, and a snapshot carries the latest. The common fields are written out here
 * rather than taken from events.ts, which imports this file.
 */
export const StatusLineUpdatedEventSchema = z.object({
  sessionId: SessionIdSchema,
  seq: z.number().int().positive(),
  time: TimestampSchema,
  /** Null when the session has no status line (none set, or `disableAllHooks`). */
  statusLine: StatusLineSchema.nullable(),
});
