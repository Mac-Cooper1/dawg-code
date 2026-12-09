/**
 * The output schema of structured output (Agent SDK `outputFormat`, `dawg -p --json-schema`):
 * compiled once when a session opens, then used to check each answer the model gives.
 *
 * Built from code.claude.com/docs/en/agent-sdk/structured-outputs: a schema that does not compile
 * is refused before anything runs, and `format` is an annotation only. Answers are checked with
 * JSON Schema draft-07 unless `$schema` names another draft dawg checks with (round 8: draft-06,
 * which the draft-07 validator checks, 2019-09 and 2020-12, each with Ajv's own class); any other
 * `$schema`, draft-04 included, is refused, naming it. Ajv also honours OpenAPI's `nullable`
 * (with `type`, null is allowed too; without `type` the schema is refused): its own code does,
 * and no option turns that off, so the READMEs say so.
 *
 * The schema is the caller's; the answer is the model's, so it is handled as untrusted data:
 * - its size and nesting are bounded here, on the engine's thread, before anything walks it;
 * - compiling the schema and checking an answer happen in the checker's worker thread
 *   (round 8, ./checker.ts), under time limits (10 seconds to compile, a second per check, less
 *   when the turn's time for checks is running out: ./output.ts) and memory limits, so a pattern
 *   that backtracks without end, or a failing answer with a million problems, never holds the
 *   engine's thread or grows its heap;
 * - what comes back to the model is a bounded list of short lines.
 *
 * Compiling is bounded too (round 7 review fix): references are not inlined, compiling happens
 * once per schema with every problem listed, and the last few schemas compiled are kept, so
 * `dawg -p`'s early check and the session it opens share one compile.
 */
import { isPlainObject } from "../toolcall/values.ts";
import type { CheckJob } from "./check-worker.ts";
import { type JobOutcome, outputChecker } from "./checker.ts";
import {
  ASYNC_PROBLEM,
  CHECK_TIME_MS,
  COMPILE_TIME_MS,
  type Draft,
  MAX_ANSWER_CHARS,
  MAX_ANSWER_DEPTH,
  MAX_SCHEMA_CHARS,
  MAX_SCHEMA_DEPTH,
} from "./limits.ts";

export {
  CHECK_TIME_MS,
  COMPILE_TIME_MS,
  type Draft,
  MAX_ANSWER_CHARS,
  MAX_ANSWER_DEPTH,
  MAX_ISSUES,
  MAX_SCHEMA_CHARS,
  MAX_SCHEMA_DEPTH,
} from "./limits.ts";

/** Compiled schemas kept, by their draft and JSON. */
const KEPT_SCHEMAS = 4;

/** `$schema` as written for each draft taken, with "http:" and without "#" (see `normalDraft`). */
const DRAFTS: ReadonlyMap<string, Draft> = new Map([
  ["http://json-schema.org/draft-07/schema", "draft-07"],
  ["http://json-schema.org/draft-06/schema", "draft-06"],
  ["http://json-schema.org/draft/2019-09/schema", "2019-09"],
  ["http://json-schema.org/draft/2020-12/schema", "2020-12"],
]);

/** A schema ready to check answers. */
export interface OutputSchema {
  /** The schema as given (with `$schema` if it had one), for the model and for `/clear`. */
  readonly schema: Readonly<Record<string, unknown>>;
  /** The schema as indented JSON, for the tool's description. */
  readonly text: string;
  /** The draft answers are checked with. */
  readonly draft: Draft;
  /**
   * Checks one answer in at most `timeoutMs` (default CHECK_TIME_MS) of the checker's time.
   * Never throws.
   */
  check(answer: unknown, timeoutMs?: number): Promise<AnswerCheck>;
}

export type AnswerCheck = (
  | { ok: true; value: Record<string, unknown> }
  /** `problems` are short lines for the model, at most MAX_ISSUES (+1 saying how many more). */
  | { ok: false; problems: string[] }
) & {
  /** How long the checker worked on it, in ms; absent when it was refused before that. */
  ms?: number;
};

export type SchemaCompile = { ok: true; schema: OutputSchema } | { ok: false; problem: string };

/** The last schemas compiled, by draft and compact JSON, the most recent last. */
const kept = new Map<string, OutputSchema>();
/** The checker's name for each schema compiled in this process. */
let lastId = 0;

/**
 * Compiles an output schema. `problem` says what is wrong in a sentence that reads after
 * "is not a valid JSON Schema: ".
 */
export async function compileOutputSchema(schema: unknown): Promise<SchemaCompile> {
  if (!isPlainObject(schema)) {
    return { ok: false, problem: "the schema must be a JSON object." };
  }
  if (deeperThan(schema, MAX_SCHEMA_DEPTH)) {
    return { ok: false, problem: `it is nested more than ${MAX_SCHEMA_DEPTH} levels deep.` };
  }
  let compact: string;
  try {
    compact = JSON.stringify(schema);
  } catch (error) {
    return { ok: false, problem: `it cannot be written as JSON (${messageOf(error)}).` };
  }
  if (compact.length > MAX_SCHEMA_CHARS) {
    return {
      ok: false,
      problem: `it is ${count(compact.length)} characters as JSON, over the limit of ${count(MAX_SCHEMA_CHARS)}.`,
    };
  }
  const declared = schema.$schema;
  const draft =
    declared === undefined
      ? "draft-07"
      : typeof declared === "string"
        ? DRAFTS.get(normalDraft(declared))
        : undefined;
  if (draft === undefined) {
    return {
      ok: false,
      problem: `$schema names ${JSON.stringify(declared).slice(0, 200)}, which is not a draft answers can be checked with: leave $schema out for draft-07, or name ${DRAFT_NAMES}.`,
    };
  }
  const key = `${draft}\u0000${compact}`;
  const known = kept.get(key);
  if (known !== undefined) {
    kept.delete(key);
    kept.set(key, known);
    return { ok: true, schema: known };
  }
  // Review fix (round 7): a validator that answers later is never waited for.
  if (schema.$async !== undefined && schema.$async !== false) {
    return { ok: false, problem: ASYNC_PROBLEM };
  }
  // The answer is a tool call's input, which is always an object.
  const type = schema.type;
  if (
    type !== undefined &&
    type !== "object" &&
    !(Array.isArray(type) && type.includes("object"))
  ) {
    return {
      ok: false,
      problem:
        'its root must describe a JSON object (type "object"): the answer is given as a tool call\'s input, which is an object.',
    };
  }
  // `$schema` is checked above, and the validator's own meta-schema is that draft's already; the
  // version given may differ in spelling (https, no "#").
  const { $schema: _declared, ...body } = schema;
  const compile: CheckJob = { op: "compile", id: ++lastId, draft, schema: body };
  const problem = compileProblem(await outputChecker().run(compile, COMPILE_TIME_MS));
  if (problem !== null) return { ok: false, problem };
  const given = schema as Readonly<Record<string, unknown>>;
  const output: OutputSchema = {
    schema: given,
    text: JSON.stringify(given, null, 2),
    draft,
    check: (answer, timeoutMs) => checkAnswer(answer, compile, timeoutMs),
  };
  kept.set(key, output);
  if (kept.size > KEPT_SCHEMAS) kept.delete(kept.keys().next().value as string);
  return { ok: true, schema: output };
}

const DRAFT_NAMES =
  "http://json-schema.org/draft-07/schema#, http://json-schema.org/draft-06/schema#, https://json-schema.org/draft/2019-09/schema or https://json-schema.org/draft/2020-12/schema";

/** What a compile job's outcome means: null when the schema compiled. */
function compileProblem(outcome: JobOutcome): string | null {
  if ("failure" in outcome) {
    switch (outcome.failure) {
      case "timeout":
        return `it takes more than ${COMPILE_TIME_MS / 1000} seconds to compile.`;
      case "memory":
        return "compiling it needs more memory than the checker is allowed.";
      case "stopped":
        return `it could not be compiled: the checker stopped (${oneLine(outcome.detail, 300)}).`;
    }
  }
  const reply = outcome.reply;
  if ("missing" in reply) return "it could not be compiled.";
  if (reply.ok) return null;
  return "problem" in reply ? reply.problem : "it could not be compiled.";
}

/** An OutputSchema's check: bounded here, then the checker's. */
async function checkAnswer(
  answer: unknown,
  compile: Extract<CheckJob, { op: "compile" }>,
  timeoutMs: number = CHECK_TIME_MS,
): Promise<AnswerCheck> {
  if (!isPlainObject(answer)) {
    return {
      ok: false,
      problems: ["The answer must be a JSON object, given as the call's input."],
    };
  }
  if (deeperThan(answer, MAX_ANSWER_DEPTH)) {
    return {
      ok: false,
      problems: [`The answer is nested more than ${MAX_ANSWER_DEPTH} levels deep.`],
    };
  }
  // Safe to write out now: its depth is bounded.
  const text = JSON.stringify(answer);
  if (text.length > MAX_ANSWER_CHARS) {
    return {
      ok: false,
      problems: [
        `The answer is ${count(text.length)} characters as JSON, over the limit of ${count(MAX_ANSWER_CHARS)}.`,
      ],
    };
  }
  if (timeoutMs <= 0) return { ok: false, problems: [NO_TIME] };
  const limit = Math.min(timeoutMs, CHECK_TIME_MS);
  const checker = outputChecker();
  const job: CheckJob = { op: "check", id: compile.id, answer: text };
  let outcome = await checker.run(job, limit);
  if (!("failure" in outcome) && "missing" in outcome.reply) {
    // A new worker (the last one was stopped, or let go while idle), or one that let this
    // schema go for others: compiled again, on the engine's account rather than the turn's.
    const problem = compileProblem(await checker.run(compile, COMPILE_TIME_MS));
    if (problem !== null) {
      return {
        ok: false,
        problems: [
          `The answer could not be checked, because its schema could not be compiled again: ${oneLine(problem, 300)}`,
        ],
      };
    }
    outcome = await checker.run(job, limit);
  }
  const ms = outcome.ms;
  if ("failure" in outcome) {
    switch (outcome.failure) {
      case "timeout":
        return {
          ok: false,
          problems: [
            limit < CHECK_TIME_MS
              ? NO_TIME
              : `Checking the answer against the schema took longer than ${CHECK_TIME_MS / 1000} second, so it was not accepted. The schema's patterns may be slow on some of its strings: keep strings short and plain.`,
          ],
          ms,
        };
      case "memory":
        return {
          ok: false,
          problems: [
            "The answer could not be checked: checking it needed more memory than the checker is allowed. Give a smaller answer, or one with fewer problems.",
          ],
          ms,
        };
      case "stopped":
        return {
          ok: false,
          problems: [
            `The answer could not be checked (the checker stopped: ${oneLine(outcome.detail, 200)}).`,
          ],
          ms,
        };
    }
  }
  const reply = outcome.reply;
  if ("missing" in reply) {
    return { ok: false, problems: ["The answer could not be checked."], ms };
  }
  if (reply.ok) return { ok: true, value: answer, ms };
  if ("problems" in reply) return { ok: false, problems: reply.problems, ms };
  return { ok: false, problems: ["The answer could not be checked."], ms };
}

const NO_TIME = "No time is left in this turn for checking answers, so this one was not checked.";

/** Whether objects and arrays in `value` nest deeper than `limit`, found without recursion. */
function deeperThan(value: unknown, limit: number): boolean {
  const stack: { node: unknown; depth: number }[] = [{ node: value, depth: 1 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop() as { node: unknown; depth: number };
    if (node === null || typeof node !== "object") continue;
    if (depth > limit) return true;
    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      if (child !== null && typeof child === "object")
        stack.push({ node: child, depth: depth + 1 });
    }
  }
  return false;
}

/** A `$schema` URI as DRAFTS has it: "http:" for "https:", without a trailing "#". */
function normalDraft(uri: string): string {
  return uri
    .trim()
    .replace(/^https:/, "http:")
    .replace(/#$/, "");
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function count(n: number): string {
  return n.toLocaleString("en-US");
}
