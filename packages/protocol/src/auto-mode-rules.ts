/**
 * Added (Phase 5, round 8): auto mode's rules for Settings → Permissions, as `dawg auto-mode`
 * shows them (code.claude.com/docs/en/auto-mode-config, "Inspect the defaults and your effective
 * config").
 *
 * - `autoMode.inspect`: what `dawg auto-mode config` prints, for a project folder or none: the
 *   four lists the check judges by, each rule marked as dawg's default or as one of the person's
 *   own with its file, where `"$defaults"` was spliced, `classifyAllShell`, the problems in the
 *   person's files, and the project's files whose `autoMode` was not used, with why. dawg's
 *   defaults alone come with it (`dawg auto-mode defaults`). The settings are read as a session
 *   reads them; nothing starts.
 * - `autoMode.critique`: the review `dawg auto-mode critique` asks for, of the entries the person
 *   wrote, on the helper model when there is one. One side request, sent only when the person
 *   asks; none when they wrote no entries.
 *
 * Both are read-only: the rules are edited in the files, as Claude Code's docs have it. Text from
 * settings files and the model's review are data: a client shows them as plain text.
 *
 * Additive to protocol version 3: two new methods, with schemas of their own. Round 9 adds an
 * optional field to `autoMode.inspect`'s result: the model `CLAUDE_CODE_AUTO_MODE_MODEL` names.
 */
import { z } from "zod";

/** The four lists, under the names settings files and the docs give them, in the docs' order. */
export const AUTO_MODE_LIST_NAMES = ["allow", "soft_deny", "hard_deny", "environment"] as const;
export const AutoModeListNameSchema = z.enum(AUTO_MODE_LIST_NAMES);
export type AutoModeListName = z.infer<typeof AutoModeListNameSchema>;

/** How much `autoMode.inspect` sends: settings files can hold anything. */
export const AUTO_MODE_INSPECT_LIMITS = {
  /** Rules of one list; the rest are counted in `omitted`. */
  rules: 500,
  /** Characters of one rule; a longer one is cut and marked `cut`. */
  ruleChars: 4_000,
  /** Problems of one file; the rest are counted in the last one. */
  problems: 50,
  /** Characters of one problem or reason. */
  problemChars: 1_000,
  /** Project files named as not used. */
  ignored: 20,
} as const;

/** One rule of an effective list. */
export const AutoModeRuleSchema = z.object({
  /** The rule's text as the check gets it (cut at `ruleChars`, see `cut`). */
  text: z.string(),
  /** default: one of dawg's built-in rules. own: an entry the person wrote. */
  from: z.enum(["default", "own"]),
  /** The person's file an own entry is written in; null for a default. */
  path: z.string().nullable(),
  /** The text was longer than `AUTO_MODE_INSPECT_LIMITS.ruleChars` and is cut here, not in use. */
  cut: z.boolean(),
});
export type AutoModeRule = z.infer<typeof AutoModeRuleSchema>;

/** One effective list, and how it came to be. */
export const AutoModeEffectiveListSchema = z.object({
  /** In the order the check reads them. */
  rules: z.array(AutoModeRuleSchema),
  /**
   * kept: no file of the person's sets this list, so it is dawg's defaults. spliced: a file sets
   * it with `"$defaults"`, so dawg's defaults stand where that is written. replaced: a file sets
   * it without `"$defaults"`, so dawg's defaults for it are not used at all.
   */
  defaults: z.enum(["kept", "spliced", "replaced"]),
  /** Where `"$defaults"` was spliced: the index in `rules` of the first default; null otherwise. */
  splicedAt: z.number().int().nonnegative().nullable(),
  /** The person's files that set this list, first file's entries first. */
  setBy: z.array(z.string()),
  /** Rules past `AUTO_MODE_INSPECT_LIMITS.rules`, counted and not sent. */
  omitted: z.number().int().nonnegative(),
});
export type AutoModeEffectiveList = z.infer<typeof AutoModeEffectiveListSchema>;

/** One of the person's own settings files, the only ones `autoMode` is read from. */
export const AutoModeSettingsFileSchema = z.object({
  path: z.string(),
  /** dawg: `~/.dawg/settings.json`. claude: Claude Code's `~/.claude/settings.json`. */
  origin: z.enum(["dawg", "claude"]),
  exists: z.boolean(),
  /**
   * The `autoMode` keys the file sets (`allow`, `soft_deny`, `hard_deny`, `environment`,
   * `classifyAllShell`), or null when it has no `autoMode`.
   */
  sets: z.array(z.string()).nullable(),
  /** What is wrong with the file, or inside its `autoMode`, as sentences. */
  problems: z.array(z.string()),
});
export type AutoModeSettingsFile = z.infer<typeof AutoModeSettingsFileSchema>;

/** A project's settings file whose `autoMode` was not used. */
export const AutoModeIgnoredFileSchema = z.object({
  path: z.string(),
  /** Why, as a sentence. */
  reason: z.string(),
});
export type AutoModeIgnoredFile = z.infer<typeof AutoModeIgnoredFileSchema>;

const ListsSchema = <T extends z.ZodType>(item: T) =>
  z.object({ allow: item, soft_deny: item, hard_deny: item, environment: item });

/** Added (round 9): what `CLAUDE_CODE_AUTO_MODE_MODEL` asks for. */
export const AutoModeModelAskedSchema = z.object({
  asked: z.string(),
  from: z.string().nullable(),
});
export type AutoModeModelAsked = z.infer<typeof AutoModeModelAskedSchema>;

export const AutoModeInspectParamsSchema = z.object({
  /** The project whose sessions' rules to show (absolute), or null for only the person's files. */
  projectDir: z.string().min(1).nullable(),
});

export const AutoModeInspectResultSchema = z.object({
  projectDir: z.string().nullable(),
  /** The lists the check judges by, as `dawg auto-mode config` prints them. */
  lists: ListsSchema(AutoModeEffectiveListSchema),
  /** dawg's built-in rules alone, as `dawg auto-mode defaults` prints them. */
  defaults: ListsSchema(z.array(z.string())),
  /** The person's own files, highest precedence first: `~/.dawg/settings.json`, then Claude Code's. */
  files: z.array(AutoModeSettingsFileSchema),
  /** The project's files that have `autoMode`, which is never read from a project. */
  ignored: z.array(AutoModeIgnoredFileSchema),
  /** `autoMode.classifyAllShell`: in auto mode every shell command goes to the check. */
  classifyAllShell: z.boolean(),
  /** `permissions.disableAutoMode` is set in a file that applies, so no session uses auto mode. */
  disabled: z.boolean(),
  /**
   * Added (round 9): the model `CLAUDE_CODE_AUTO_MODE_MODEL` asks the check to run on, cut at 200
   * characters, and where it is set: one of the person's own files, or null for the engine's
   * environment. Null when nothing sets it. Mapped, not obeyed: the check runs on the helper model
   * when there is one, else on the session's own model. Older engines do not send it.
   */
  model: AutoModeModelAskedSchema.nullable().optional(),
});

export const AutoModeCritiqueParamsSchema = z.object({});

export const AutoModeCritiqueResultSchema = z.discriminatedUnion("kind", [
  /** The person wrote no entries of their own: nothing was sent. */
  z.object({
    kind: z.literal("nothing"),
    /** dawg's own notes on lists that replace its defaults, as sentences. */
    notes: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("reviewed"),
    /** The model's review: untrusted text, cleaned of controls and cut at 12,000 characters. */
    text: z.string(),
    /** The model that wrote it. */
    model: z.string(),
    /** Entries sent. */
    sent: z.number().int().nonnegative(),
    /** Of those, entries cut short. */
    cut: z.number().int().nonnegative(),
    /** Entries past the limits, not sent. */
    leftOut: z.number().int().nonnegative(),
    /** The review stopped at its length limit. */
    truncated: z.boolean(),
    notes: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("failed"),
    /** One sentence for the person. */
    reason: z.string(),
  }),
]);
export type AutoModeCritiqueResult = z.infer<typeof AutoModeCritiqueResultSchema>;

export const AutoModeInspectMethod = {
  params: AutoModeInspectParamsSchema,
  result: AutoModeInspectResultSchema,
};

export const AutoModeCritiqueMethod = {
  params: AutoModeCritiqueParamsSchema,
  result: AutoModeCritiqueResultSchema,
};
