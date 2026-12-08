/**
 * The output schema of structured output (Agent SDK `outputFormat`, `dawg -p --json-schema`):
 * compiled once when a session opens, then used to check each answer the model gives.
 *
 * Built from code.claude.com/docs/en/agent-sdk/structured-outputs: answers are checked with JSON
 * Schema draft-07, a schema declaring another draft is refused, a schema that does not compile is
 * refused before anything runs, and `format` is an annotation only. Ajv also honours OpenAPI's
 * `nullable` (with `type`, null is allowed too; without `type` the schema is refused): its own
 * code does, and no option turns that off, so the READMEs say so.
 *
 * The schema is the caller's; the answer is the model's, so it is handled as untrusted data:
 * - its size and nesting are bounded before anything walks it;
 * - checking it runs under a time limit (`node:vm`'s, which stops a pattern that backtracks
 *   without end, or `uniqueItems` over a long array, wherever it is in the validator), and the
 *   caller sets that limit lower when the turn's time for checks is running out
 *   (./output.ts);
 * - what goes back to the model is a bounded list of short lines, and the validator's own list
 *   of errors is let go as soon as they are read.
 *
 * Compiling is bounded too (review fix): references are not inlined (Ajv's default copies a
 * definition into every place that refers to it, which a short schema can turn into minutes of
 * work and gigabytes), compiling runs under its own time limit, it happens once per schema (the
 * validator lists every problem; a first-problem validator nests its code once per property
 * and overflows the stack on large schemas), and the last few schemas compiled are kept, so
 * `dawg -p`'s early check and the session it opens share one compile.
 */
import vm from "node:vm";
import { Ajv, type ErrorObject, type Options, type ValidateFunction } from "ajv/dist/ajv.js";
import { isPlainObject } from "../toolcall/values.ts";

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
/** Compiled schemas kept, by their JSON. */
const KEPT_SCHEMAS = 4;

const DRAFT_07 = "http://json-schema.org/draft-07/schema";

const AJV_OPTIONS: Options = {
  // Unknown keywords are allowed by the JSON Schema spec and ignored; strict mode would refuse
  // schemas that tools such as Pydantic write.
  strict: false,
  // Documented: `format` is an annotation, not checked.
  validateFormats: false,
  logger: false,
  // Review fix: a reference is a call, never a copy (see the file's notes).
  inlineRefs: false,
  // Every problem, so the model can correct them all at once (at most MAX_ISSUES are told).
  allErrors: true,
};

/** A schema ready to check answers. */
export interface OutputSchema {
  /** The schema as given (with `$schema` if it had one), for the model and for `/clear`. */
  readonly schema: Readonly<Record<string, unknown>>;
  /** The schema as indented JSON, for the tool's description. */
  readonly text: string;
  /** Checks one answer in at most `timeoutMs` (default CHECK_TIME_MS). Never throws. */
  check(answer: unknown, timeoutMs?: number): AnswerCheck;
}

export type AnswerCheck =
  | { ok: true; value: Record<string, unknown> }
  /** `problems` are short lines for the model, at most MAX_ISSUES (+1 saying how many more). */
  | { ok: false; problems: string[] };

export type SchemaCompile = { ok: true; schema: OutputSchema } | { ok: false; problem: string };

/** The last schemas compiled, by compact JSON, the most recent last. */
const kept = new Map<string, OutputSchema>();
/** Every check and compile is synchronous, so one context serves them all. */
let shared: TimedRunner | null = null;

/**
 * Compiles an output schema. `problem` says what is wrong in a sentence that reads after
 * "is not a valid JSON Schema: ".
 */
export function compileOutputSchema(schema: unknown): SchemaCompile {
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
  const known = kept.get(compact);
  if (known !== undefined) {
    kept.delete(compact);
    kept.set(compact, known);
    return { ok: true, schema: known };
  }
  const declared = schema.$schema;
  if (declared !== undefined) {
    if (typeof declared !== "string" || normalDraft(declared) !== DRAFT_07) {
      return {
        ok: false,
        problem: `$schema names ${JSON.stringify(declared).slice(0, 200)}, but answers are checked with JSON Schema draft-07: leave $schema out, or name ${DRAFT_07}#.`,
      };
    }
  }
  // Review fix: Ajv's `$async` makes a validator that answers later, which nothing here waits
  // for; draft-07 has no such keyword.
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
  // `$schema` is checked above; the instance's own meta-schema is draft-07 already, and the
  // version given may differ in spelling (https, no "#").
  const { $schema: _declared, ...body } = schema;
  shared ??= new TimedRunner();
  const runner = shared;
  const compiled = runner.run(() => new Ajv(AJV_OPTIONS).compile(body), COMPILE_TIME_MS);
  if (compiled === "timeout") {
    return {
      ok: false,
      problem: `it takes more than ${COMPILE_TIME_MS / 1000} seconds to compile.`,
    };
  }
  if (compiled instanceof Error) {
    return { ok: false, problem: `${oneLine(compiled.message, 1_000)}.` };
  }
  const validate = compiled.value as ValidateFunction;
  if ((validate as { $async?: unknown }).$async === true) {
    return { ok: false, problem: ASYNC_PROBLEM };
  }
  const given = schema as Readonly<Record<string, unknown>>;
  const output: OutputSchema = {
    schema: given,
    text: JSON.stringify(given, null, 2),
    check: (answer, timeoutMs) => checkAnswer(answer, validate, timeoutMs),
  };
  kept.set(compact, output);
  if (kept.size > KEPT_SCHEMAS) kept.delete(kept.keys().next().value as string);
  return { ok: true, schema: output };
}

const ASYNC_PROBLEM =
  "it sets $async, which JSON Schema draft-07 does not have: answers are checked at once. Leave $async out.";

/** An OutputSchema's check, with its validator given (exported for tests). */
export function checkAnswer(
  answer: unknown,
  validate: ValidateFunction,
  timeoutMs: number = CHECK_TIME_MS,
): AnswerCheck {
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
  const size = JSON.stringify(answer).length;
  if (size > MAX_ANSWER_CHARS) {
    return {
      ok: false,
      problems: [
        `The answer is ${count(size)} characters as JSON, over the limit of ${count(MAX_ANSWER_CHARS)}.`,
      ],
    };
  }
  if (timeoutMs <= 0) return { ok: false, problems: [NO_TIME] };
  const limit = Math.min(timeoutMs, CHECK_TIME_MS);
  shared ??= new TimedRunner();
  const outcome = shared.run(() => validate(answer), limit);
  try {
    if (outcome === "timeout") {
      return {
        ok: false,
        problems: [
          limit < CHECK_TIME_MS
            ? NO_TIME
            : `Checking the answer against the schema took longer than ${CHECK_TIME_MS / 1000} second, so it was not accepted. The schema's patterns may be slow on some of its strings: keep strings short and plain.`,
        ],
      };
    }
    if (outcome instanceof Error) {
      return {
        ok: false,
        problems: [`The answer could not be checked (${oneLine(outcome.message, 200)}).`],
      };
    }
    // Review fix: only `true` passes. A promise (an asynchronous keyword) is refused, and its
    // failure is caught here, so it can never surface as an unhandled rejection.
    const result = outcome.value;
    if (isThenable(result)) {
      void Promise.resolve(result).catch(() => {});
      return {
        ok: false,
        problems: ["The answer could not be checked (the schema's check does not answer at once)."],
      };
    }
    if (result === true) return { ok: true, value: answer };
    return { ok: false, problems: describe(validate.errors ?? []) };
  } finally {
    // A long list of errors is not kept past this answer.
    validate.errors = null;
  }
}

const NO_TIME = "No time is left in this turn for checking answers, so this one was not checked.";

/** Ajv's errors as lines for the model: where, and what is wrong. */
function describe(errors: readonly ErrorObject[]): string[] {
  const lines: string[] = [];
  for (const error of errors.slice(0, MAX_ISSUES)) {
    const where = error.instancePath === "" ? "the answer" : oneLine(error.instancePath, 200);
    let what = error.message ?? `fails "${error.keyword}"`;
    const params = error.params as Record<string, unknown>;
    if (error.keyword === "additionalProperties" && typeof params.additionalProperty === "string") {
      what += ` (${JSON.stringify(oneLine(params.additionalProperty, 100))})`;
    } else if (error.keyword === "enum" && Array.isArray(params.allowedValues)) {
      what += `: ${oneLine(JSON.stringify(params.allowedValues), 300)}`;
    } else if (error.keyword === "const" && "allowedValue" in params) {
      what += `: ${oneLine(JSON.stringify(params.allowedValue) ?? "", 300)}`;
    }
    lines.push(`${where}: ${oneLine(what, 400)}`);
  }
  if (errors.length > MAX_ISSUES) lines.push(`... and ${count(errors.length - MAX_ISSUES)} more.`);
  return lines.length > 0 ? lines : ["The answer does not match the schema."];
}

/**
 * Runs a job under a time limit. `node:vm`'s timeout stops whatever JavaScript runs inside it,
 * a regular expression's backtracking or Ajv's compiler included, so one slow schema or answer
 * cannot hold the engine.
 */
class TimedRunner {
  readonly #script = new vm.Script("job()", { filename: "structured-output-check" });
  #context: vm.Context | null = null;

  run(job: () => unknown, timeoutMs: number): { value: unknown } | "timeout" | Error {
    this.#context ??= vm.createContext({ job: null });
    const context = this.#context as { job: unknown };
    context.job = job;
    try {
      return { value: this.#script.runInContext(this.#context, { timeout: Math.ceil(timeoutMs) }) };
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        return "timeout";
      }
      return error instanceof Error ? error : new Error(String(error));
    } finally {
      context.job = null;
    }
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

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

/** `http(s)://json-schema.org/draft-07/schema` with or without "#". */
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
