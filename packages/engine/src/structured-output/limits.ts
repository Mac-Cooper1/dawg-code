/**
 * Structured output's limits and drafts, shared by the engine's side (./schema.ts) and the
 * checker's worker (./check-worker.ts), which imports nothing else from the engine.
 */

/** The longest schema taken, as compact JSON: it goes to the model with every request. */
export const MAX_SCHEMA_CHARS = 100_000;
/** How deeply a schema may nest objects and arrays. */
export const MAX_SCHEMA_DEPTH = 100;
/** The longest answer taken, as compact JSON. */
export const MAX_ANSWER_CHARS = 500_000;
/** How deeply an answer may nest objects and arrays. */
export const MAX_ANSWER_DEPTH = 64;
/** How long checking one answer may take, at most. */
export const CHECK_TIME_MS = 1_000;
/**
 * How long compiling a schema may take: a backstop, generous since it happens once per schema,
 * when a session opens (a 98,000-character schema of references takes about 0.3 s).
 */
export const COMPILE_TIME_MS = 10_000;
/** Problems listed for the model at most. */
export const MAX_ISSUES = 20;

/**
 * The JSON Schema drafts answers can be checked with, as `$schema` names them. Draft-06 is
 * checked by the draft-07 validator: draft-07 only added keywords (`if`/`then`/`else`,
 * `readOnly`, `writeOnly`, `$comment`, `contentMediaType`, `contentEncoding`), so a draft-06
 * schema means the same under it unless it used one of those names for something of its own.
 */
export type Draft = "draft-07" | "draft-06" | "2019-09" | "2020-12";

/** The worker's first message: it has loaded and takes jobs. */
export const READY = "dawg-structured-output-checker-ready";
/** Set in the worker's `workerData`, so the script answers only when it is the checker. */
export const CHECKER_MARK = "dawgStructuredOutputChecker";

/** Ajv's `$async` makes a validator that answers later, which nothing waits for. */
export const ASYNC_PROBLEM =
  "it sets $async, which JSON Schema does not have: answers are checked at once. Leave $async out.";
