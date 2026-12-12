/**
 * Auto mode (Phase 5 spec, "Auto mode"; code.claude.com/docs/en/permission-modes, "auto"): calls
 * only the mode would ask about go to a classifier on a local model, which answers allow or ask.
 */
export { isCiConfigPath } from "./ci.ts";
export {
  type AutoVerdict,
  CLASSIFIER_TIMEOUT_MS,
  type ClassifierTarget,
  type ClassifyOptions,
  classify,
} from "./classifier.ts";
export {
  type AutoModeCritique,
  CRITIQUE_LIMITS,
  CRITIQUE_TIMEOUT_MS,
  type CritiqueOptions,
  cleanReviewText,
  critiqueAutoMode,
  critiqueData,
  critiqueSystemText,
  critiqueUserText,
} from "./critique.ts";
export {
  type AutoModeLists,
  DEFAULT_LISTS,
  DEFAULTS_MARKER,
  resolveAutoModeLists,
} from "./defaults.ts";
export { type EventView, personMessages, recentCalls } from "./input.ts";
export {
  AUTO_MODE_LIST_KEYS,
  type AutoModeListKey,
  autoModeListsAsDocumented,
  autoModeListsWithoutDefaults,
  autoModeRuleLabel,
  type CustomAutoModeEntry,
  customAutoModeEntries,
  type DocumentedAutoModeLists,
  matchAutoModeLabel,
} from "./inspect.ts";
export {
  type AutoModeJudge,
  type AutoModeJudgeOptions,
  autoModeJudge,
  type JudgedCall,
} from "./judge.ts";
export {
  boundedMemory,
  MEMORY_LIMITS,
  type MemoryFileView,
  memoryCheckUserText,
  memoryFilesForCheck,
} from "./memory.ts";
export {
  AUTO_MODE_MODEL_VARIABLE,
  type AutoModeModelAsked,
  autoModeModelAsked,
  autoModeModelNote,
} from "./model.ts";
export {
  boundedData,
  type CallView,
  type ClassifierInput,
  classifierSystemText,
  classifierUserText,
  INPUT_LIMITS,
  VERDICT_SCHEMA,
} from "./prompt.ts";
export {
  autoModeRefusal,
  autoModeSandboxProblem,
  type SandboxAvailabilityLike,
} from "./requirement.ts";
export {
  autoModeRules,
  autoModeSetsAside,
  grantedFrom,
  isBroadCommandPattern,
} from "./rules.ts";
export { parseVerdict, type Verdict } from "./verdict.ts";
