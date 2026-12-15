/**
 * The permission engine: decides whether a tool call is allowed, asked about or denied.
 * See docs/specs/phase-2-engine-core.md, "Permissions".
 */
// Added (round 7 follow-up): what `dawg auto-mode` shows and sends (./auto/inspect.ts,
// ./auto/critique.ts), and the rules it shows.
export {
  AUTO_MODE_LIST_KEYS,
  type AutoModeCritique,
  type AutoModeListKey,
  type AutoModeLists,
  autoModeListsAsDocumented,
  autoModeListsWithoutDefaults,
  // Round 9: the model the check is asked to run on, mapped (./auto/model.ts).
  autoModeModelAsked,
  autoModeModelNote,
  autoModeRuleLabel,
  type ClassifierTarget,
  CRITIQUE_LIMITS,
  CRITIQUE_TIMEOUT_MS,
  type CustomAutoModeEntry,
  critiqueAutoMode,
  customAutoModeEntries,
  DEFAULT_LISTS,
  DEFAULTS_MARKER,
  type DocumentedAutoModeLists,
  matchAutoModeLabel,
  resolveAutoModeLists,
} from "./auto/index.ts";
export {
  confinedReadOf,
  createPermissionEngine,
  decidePermission,
  type PermissionEngineOptions,
  readDeniedBy,
} from "./decide.ts";
export { type FsProbe, nodeFsProbe, type ProtectedKind, protectedKind } from "./paths.ts";
export {
  commandPatternMatches,
  type ParsedRule,
  parseRuleText,
  type RuleList,
  type RuleParseResult,
  type RuleProblem,
  validatePermissionRules,
} from "./rules.ts";
export {
  type AnalyzeOptions,
  analyzeCommand,
  type CommandAnalysis,
  type CommandPart,
  type FileTarget,
  isReadOnlyCommand,
} from "./shell/analyze.ts";
export { type ParsedCommand, type ParseResult, parseShell } from "./shell/parse.ts";
export { escapeGitignore } from "./suggest.ts";
export {
  denialMessage,
  describePermissionRequest,
  describeReason,
  displayPath,
  type WordingContext,
} from "./wording.ts";
