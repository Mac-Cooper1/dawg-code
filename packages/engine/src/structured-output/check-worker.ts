/**
 * The structured output checker's worker thread (Phase 5, round 8): compiles output schemas and
 * checks answers against them, so that work never runs on the engine's thread (./checker.ts
 * starts it, bounds its time and memory, and stops it when a job runs over).
 *
 * The schema is the caller's and the answer is the model's: a pattern that backtracks without
 * end, `uniqueItems` over a long array, or a failing answer with a million problems all happen
 * here, under the worker's resource limits, and only a short list of lines goes back.
 *
 * It imports Ajv and the shared limits only: the app builds it as a file of its own
 * (apps/desktop/electron.vite.config.ts), and the less it loads the sooner it is ready.
 * ./worker-quiet.ts comes first, so nothing the rest writes leaves the worker as output.
 */
import "./worker-quiet.ts";
import { parentPort, workerData } from "node:worker_threads";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Ajv, type ErrorObject, type Options, type ValidateFunction } from "ajv/dist/ajv.js";
import { ASYNC_PROBLEM, CHECKER_MARK, type Draft, MAX_ISSUES, READY } from "./limits.ts";

/** What the engine asks (./checker.ts sends these). */
export type CheckJob =
  | { op: "compile"; id: number; draft: Draft; schema: Record<string, unknown> }
  /** `answer` is the answer as JSON text, already bounded in size and nesting. */
  | { op: "check"; id: number; answer: string };

/** What the worker answers, with the job's `seq`. */
export type CheckReply =
  | { ok: true }
  /** A schema that does not compile: a sentence that reads after "is not a valid JSON Schema: ". */
  | { ok: false; problem: string }
  /** An answer that does not match: short lines for the model. */
  | { ok: false; problems: string[] }
  /** The schema is not compiled here (the worker is new, or it was let go): compile it again. */
  | { missing: true };

/** Validators kept, by the engine's id for the schema; the least recently used goes first. */
const KEPT_VALIDATORS = 8;

const AJV_OPTIONS: Options = {
  // Unknown keywords are allowed by the JSON Schema spec and ignored; strict mode would refuse
  // schemas that tools such as Pydantic write.
  strict: false,
  // Documented: `format` is an annotation, not checked.
  validateFormats: false,
  logger: false,
  // Review fix (round 7): a reference is a call, never a copy. Ajv's default copies a
  // definition into every place that refers to it, which a short schema can turn into minutes of
  // work and gigabytes.
  inlineRefs: false,
  // Every problem, so the model can correct them all at once (at most MAX_ISSUES are told).
  allErrors: true,
};

const validators = new Map<number, ValidateFunction>();

function compile(job: Extract<CheckJob, { op: "compile" }>): CheckReply {
  let validate: ValidateFunction;
  try {
    validate = validatorClass(job.draft).compile(job.schema);
  } catch (error) {
    return { ok: false, problem: `${oneLine(messageOf(error), 1_000)}.` };
  }
  if ((validate as { $async?: unknown }).$async === true) {
    return { ok: false, problem: ASYNC_PROBLEM };
  }
  validators.delete(job.id);
  validators.set(job.id, validate);
  if (validators.size > KEPT_VALIDATORS)
    validators.delete(validators.keys().next().value as number);
  return { ok: true };
}

function validatorClass(draft: Draft): Ajv {
  switch (draft) {
    case "2019-09":
      return new Ajv2019(AJV_OPTIONS);
    case "2020-12":
      return new Ajv2020(AJV_OPTIONS);
    default:
      return new Ajv(AJV_OPTIONS);
  }
}

function check(job: Extract<CheckJob, { op: "check" }>): CheckReply {
  const validate = validators.get(job.id);
  if (validate === undefined) return { missing: true };
  validators.delete(job.id);
  validators.set(job.id, validate);
  let answer: unknown;
  try {
    answer = JSON.parse(job.answer);
  } catch (error) {
    return { ok: false, problems: [`The answer could not be checked (${messageOf(error)}).`] };
  }
  try {
    const result = validate(answer);
    // Review fix (round 7): only `true` passes. A promise (an asynchronous keyword) is refused,
    // and its failure is caught here, so it can never surface as an unhandled rejection.
    if (isThenable(result)) {
      void Promise.resolve(result).catch(() => {});
      return {
        ok: false,
        problems: ["The answer could not be checked (the schema's check does not answer at once)."],
      };
    }
    if (result === true) return { ok: true };
    return { ok: false, problems: describe(validate.errors ?? []) };
  } catch (error) {
    return {
      ok: false,
      problems: [`The answer could not be checked (${oneLine(messageOf(error), 200)}).`],
    };
  } finally {
    // A long list of errors is not kept past this answer.
    validate.errors = null;
  }
}

/** Ajv's errors as lines for the model: where, and what is wrong. */
function describe(errors: readonly ErrorObject[]): string[] {
  const lines: string[] = [];
  for (const error of errors.slice(0, MAX_ISSUES)) {
    const where = error.instancePath === "" ? "the answer" : oneLine(error.instancePath, 200);
    let what = error.message ?? `fails "${error.keyword}"`;
    const params = error.params as Record<string, unknown>;
    if (error.keyword === "additionalProperties" && typeof params.additionalProperty === "string") {
      what += ` (${JSON.stringify(oneLine(params.additionalProperty, 100))})`;
    } else if (
      error.keyword === "unevaluatedProperties" &&
      typeof params.unevaluatedProperty === "string"
    ) {
      what += ` (${JSON.stringify(oneLine(params.unevaluatedProperty, 100))})`;
    } else if (error.keyword === "enum" && Array.isArray(params.allowedValues)) {
      what += `: ${oneLine(JSON.stringify(params.allowedValues), 300)}`;
    } else if (error.keyword === "const" && "allowedValue" in params) {
      what += `: ${oneLine(JSON.stringify(params.allowedValue) ?? "", 300)}`;
    }
    lines.push(`${where}: ${oneLine(what, 400)}`);
  }
  if (errors.length > MAX_ISSUES) {
    lines.push(`... and ${(errors.length - MAX_ISSUES).toLocaleString("en-US")} more.`);
  }
  return lines.length > 0 ? lines : ["The answer does not match the schema."];
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Only as the checker's worker: imported anywhere else (a test runner's own worker thread), it
// does nothing.
const port = parentPort;
if (port !== null && (workerData as Record<string, unknown> | null)?.[CHECKER_MARK] === true) {
  port.on("message", (message: { seq: number; job: CheckJob }) => {
    const { seq, job } = message;
    const reply = job.op === "compile" ? compile(job) : check(job);
    port.postMessage({ seq, reply });
  });
  port.postMessage(READY);
}
