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
  type AutoModeLists,
  DEFAULT_LISTS,
  DEFAULTS_MARKER,
  resolveAutoModeLists,
} from "./defaults.ts";
export { type EventView, personMessages, recentCalls } from "./input.ts";
export {
  type AutoModeJudge,
  type AutoModeJudgeOptions,
  autoModeJudge,
  type JudgedCall,
} from "./judge.ts";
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
export { autoModeRules, autoModeSetsAside, isBroadCommandPattern } from "./rules.ts";
export { parseVerdict, type Verdict } from "./verdict.ts";
