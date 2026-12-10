/**
 * Added (Phase 5, round 7 follow-up): structured output, for `@dawg/sdk`'s `outputFormat` and
 * `dawg -p --json-schema` (./output.ts says how a turn gives its answer). Round 8: constrained
 * decoding (./decoding.ts) and the checker's worker thread (./checker.ts).
 */
export { outputCheckWorkerEntry, setOutputCheckWorker } from "./checker.ts";
export { plainPrefix } from "./decoding.ts";
export { constrainedParameters, MAX_CONSTRAINED_CHARS } from "./grammar.ts";
export {
  attemptsFrom,
  DEFAULT_OUTPUT_ATTEMPTS,
  OutputTurn,
  STRUCTURED_OUTPUT_TOOL,
  StructuredOutput,
} from "./output.ts";
export {
  type AnswerCheck,
  CHECK_TIME_MS,
  COMPILE_TIME_MS,
  compileOutputSchema,
  type Draft,
  MAX_ANSWER_CHARS,
  MAX_ANSWER_DEPTH,
  MAX_SCHEMA_CHARS,
  MAX_SCHEMA_DEPTH,
  type OutputSchema,
  type SchemaCompile,
} from "./schema.ts";
