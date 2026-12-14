/**
 * Structured output for one session (Phase 5 spec, "ACP adapter and library API", round 7
 * follow-up; code.claude.com/docs/en/agent-sdk/structured-outputs).
 *
 * A session opened with an `outputFormat` offers the model one more tool, `StructuredOutput` (the
 * name the docs give), and every turn of the session owes an answer through it:
 * - The model does its work with any tools, then calls `StructuredOutput` with the answer as the
 *   call's input. The tool checks it against the schema (./schema.ts): a match is recorded and
 *   ends the turn once that reply's calls have all run, as the model stopping does (Stop hooks
 *   run then, and may keep the turn going); a mismatch comes back as the call's error result,
 *   listing what is wrong, and the model tries again.
 * - A reply that ends without an accepted answer (no tool calls) gets a note asking for one, and
 *   the turn goes on.
 * - One answer is checked per reply; another call in the same reply is answered without a check.
 * - Each rejected or unchecked answer, and each reply that ends without one, counts. When they
 *   reach `MAX_STRUCTURED_OUTPUT_RETRIES` (the variable Workflows' `schema` reads, 5 by default,
 *   1 to 20) the turn ends in error, and `turn.finished` says the limit was reached. Checks
 *   share a second per attempt; once that time is used, answers are misses without a check.
 *
 * The schema is in the tool's description, and its parameters take any object, except that the
 * bundled runtime is sent the schema as the parameters when its grammar can take it, and the
 * call is forced when the turn asks again (round 8, ./decoding.ts); Ollama and LM Studio are
 * asked again with the schema as `response_format` (round 9); a server that refuses any of these
 * is sent the plain form for the rest of the session. The bounded check (./schema.ts) is the only
 * judge of an answer either way. Only the main conversation can give the answer:
 * subagents never get the tool, and a fork keeps it in its list only because it reuses the
 * parent's prompt prefix (its cache); calling it there is answered "not available".
 */
import type { Endpoint } from "@dawg/models";
import type { ErrorInfo, OutputFormat, TurnStructuredOutput } from "@dawg/protocol";
import type { JsonSchema, ModelClient } from "../contracts/model.ts";
import type { PermissionSubject } from "../contracts/permissions.ts";
import type { SystemNote } from "../contracts/prompt.ts";
import type { ToolContext, ToolDefinition, ToolOutput } from "../contracts/tools.ts";
import { errorInfo } from "../loop/errors.ts";
import type { ExecutedCall } from "../loop/executor.ts";
import type { StructuredTurn } from "../loop/turn.ts";
import { RETRIES_VARIABLE } from "../workflows/manager.ts";
import { constrains, OutputDecoding } from "./decoding.ts";
import { constrainedParameters } from "./grammar.ts";
import {
  type AnswerCheck,
  CHECK_TIME_MS,
  compileOutputSchema,
  type Draft,
  type OutputSchema,
} from "./schema.ts";

export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
/** Answers a turn may have rejected (or replies without one) before it fails. */
export const DEFAULT_OUTPUT_ATTEMPTS = 5;
const MAX_OUTPUT_ATTEMPTS = 20;

/** What the model is told when it ends a reply without an accepted answer. */
const ASK_AGAIN = `This turn is not finished: its answer has to come as a ${STRUCTURED_OUTPUT_TOOL} call. Call ${STRUCTURED_OUTPUT_TOOL} now, with the answer object that follows its schema as the call's input.`;

function describeTool(schemaText: string, draft: Draft): string {
  return `Gives the answer to the current request as structured data. This session needs every request answered with a JSON object that follows the schema below.

- Do the work first, with any other tools you need. Then call ${STRUCTURED_OUTPUT_TOOL} once, as your last step, with the answer object itself as the input: its fields are the schema's fields, with no wrapper around them.
- An answer that matches the schema is recorded and ends your turn. One that does not comes back as an error listing what is wrong: correct those points and call ${STRUCTURED_OUTPUT_TOOL} again with the whole answer.
- Writing the answer as text does not count: only this call does.

Schema (JSON Schema ${draft}):
${schemaText}`;
}

/** The session's structured output: its schema, its tool, and the turn its answers go to. */
export class StructuredOutput {
  /** As given, for a session `/clear` makes in its place. */
  readonly format: OutputFormat;
  readonly tool: ToolDefinition<Record<string, unknown>>;
  readonly #schema: OutputSchema;
  /** Round 8: whether the model server is still sent the constrained form (./decoding.ts). */
  readonly #decoding = new OutputDecoding();
  /** The running turn, which checks and keeps the answers. */
  #turn: OutputTurn | null = null;

  /** Compiles the schema; `problem` says why it cannot be used. */
  static async from(format: OutputFormat): Promise<StructuredOutput | { problem: string }> {
    if (format?.type !== "json_schema") {
      return { problem: 'the type must be "json_schema".' };
    }
    const compiled = await compileOutputSchema(format.schema);
    if (!compiled.ok) return { problem: compiled.problem };
    return new StructuredOutput(format, compiled.schema);
  }

  private constructor(format: OutputFormat, schema: OutputSchema) {
    this.format = format;
    this.#schema = schema;
    const turnOf = () => this.#turn;
    const decoding = this.#decoding;
    const constrained = constrainedParameters(schema.schema, schema.draft);
    this.tool = {
      name: STRUCTURED_OUTPUT_TOOL,
      description: describeTool(schema.text, schema.draft),
      // Any object: the schema above is the judge (see the file's notes).
      inputSchema: {
        type: "object",
        description: "The answer: an object that follows the schema in the tool's description.",
        additionalProperties: true,
      },
      // Round 8: the schema itself, for the bundled runtime's grammar, until it is refused.
      get requestSchema(): JsonSchema | undefined {
        return constrained === null || decoding.fellBack ? undefined : constrained;
      },
      readOnly: true,
      permission(): PermissionSubject {
        return { kind: "none" };
      },
      async execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
        const turn = turnOf();
        if (turn === null) return refusal("No answer is expected now.");
        return await turn.answer(input, ctx.toolCallId);
      },
    };
  }

  /**
   * Round 8: the `tool_choice` for a turn's next request: "required" when the turn asked again
   * for the answer, to an endpoint known to hold the answer to the schema (./decoding.ts, which
   * sends Ollama and LM Studio `response_format` in its place, round 9).
   */
  toolChoice(turn: OutputTurn | null, endpoint: Endpoint): "required" | undefined {
    if (turn === null || !turn.forcing || this.#decoding.fellBack) return undefined;
    return constrains(endpoint) ? "required" : undefined;
  }

  /**
   * Round 8: the session's client, sending the plain form again when the server refuses the
   * constrained one; `onFallback` drops it from the session's prefix and writes the notice.
   */
  guard(client: ModelClient, onFallback: (notice: string) => void): ModelClient {
    return this.#decoding.guard(client, onFallback);
  }

  /**
   * The bookkeeping of one turn. `env` is where `MAX_STRUCTURED_OUTPUT_RETRIES` is read, as
   * Workflows read it; `problem` is set when its value was not usable.
   */
  startTurn(env: Readonly<Record<string, string | undefined>>): {
    turn: OutputTurn;
    problem: string | null;
  } {
    const { attempts, problem } = attemptsFrom(env);
    this.#turn = new OutputTurn(attempts, this.#schema);
    return { turn: this.#turn, problem };
  }
}

/**
 * One turn's answers: the tool's checks, what the loop asks (./loop/turn.ts) and what
 * `turn.finished` says.
 *
 * Review fix (round 7): a turn bounds its checks: one answer is checked per reply (any other
 * call in that reply is a miss, answered without a check), and the turn has CHECK_TIME_MS per
 * attempt allowed to spend on checks in all, so the attempts bound the whole turn's checking.
 * (Round 8: checks run in the checker's worker, so they no longer hold the engine's thread; the
 * bounds stay, for the time a turn can spend on them.)
 */
export class OutputTurn implements StructuredTurn {
  readonly #limit: number;
  readonly #schema: OutputSchema;
  /** Time left for checks in this turn, in ms. */
  #timeLeft: number;
  /** Whether this reply's one answer has been checked. */
  #checkedThisReply = false;
  /** What became of each answer, by call id, until the loop takes it after the batch. */
  readonly #answers = new Map<string, Answer>();
  #output: Record<string, unknown> | undefined;
  #rejected = 0;
  #limitReached = false;
  #ended = false;
  /** What was wrong with the last rejected answer, for the error. */
  #lastProblem: string | null = null;
  /** Round 8: the turn asked again for the answer, and no reply has called a tool since. */
  #forcing = false;

  constructor(limit: number, schema: OutputSchema) {
    this.#limit = limit;
    this.#schema = schema;
    this.#timeLeft = limit * CHECK_TIME_MS;
  }

  /** Round 8: whether the next request should force a call (the turn asked again). */
  get forcing(): boolean {
    return this.#forcing && !this.#ended;
  }

  /** The tool's work: checks one answer, or says why it was not checked. */
  async answer(input: Record<string, unknown>, toolCallId: string): Promise<ToolOutput> {
    if (this.#ended) return refusal("No answer is expected now.");
    if (this.#checkedThisReply) {
      this.#answers.set(toolCallId, { kind: "extra" });
      return refusal(
        `Only one ${STRUCTURED_OUTPUT_TOOL} call is checked per reply, and this reply's was checked already, so this one was not. Give one answer per reply.`,
      );
    }
    // Set before the check is awaited, so another call of the same reply is the extra one.
    this.#checkedThisReply = true;
    const checked = await this.#schema.check(input, this.#timeLeft);
    // The checker's working time, not time spent waiting behind another session's job.
    this.#timeLeft -= checked.ms ?? 0;
    if (this.#ended) return refusal("No answer is expected now.");
    this.#answers.set(toolCallId, { kind: "checked", checked });
    if (!checked.ok) {
      const lines = checked.problems.map((p) => `- ${p}`).join("\n");
      return refusal(
        `The answer does not match the schema, so it was not recorded:\n${lines}\nCorrect these and call ${STRUCTURED_OUTPUT_TOOL} again with the whole answer.`,
      );
    }
    return {
      content: [
        {
          type: "text",
          text: "The answer matches the schema and is recorded. Nothing more is needed for this request.",
        },
      ],
    };
  }

  afterBatch(executed: readonly ExecutedCall[]): { error: ErrorInfo | null } | null {
    // The next reply gets its own check, and the model is free to call what it needs.
    this.#checkedThisReply = false;
    this.#forcing = false;
    let answer: Record<string, unknown> | undefined;
    for (const e of executed) {
      if (e.call.name !== STRUCTURED_OUTPUT_TOOL) continue;
      const taken = this.#answers.get(e.call.id);
      this.#answers.delete(e.call.id);
      if (e.outcome === "success") {
        // A reply's first accepted answer is the one kept.
        if (taken?.kind === "checked" && taken.checked.ok) answer ??= taken.checked.value;
      } else if (e.outcome !== "interrupted") {
        // Rejected by the schema, not checked, unreadable, or refused (a deny rule, a hook).
        this.#rejected += 1;
        if (taken?.kind === "checked" && !taken.checked.ok) {
          this.#lastProblem = brief(taken.checked.problems.join("; "));
        } else if (taken?.kind !== "extra" || this.#lastProblem === null) {
          this.#lastProblem = brief(textOf(e.result.content));
        }
      }
    }
    if (answer !== undefined) {
      // A later reply's answer replaces an earlier one: a Stop hook kept the turn going.
      this.#output = answer;
      return { error: null };
    }
    // Once an answer is in, later misses do not fail the turn. (When the time for checks is
    // gone, each answer is a miss without a check, so the attempts end the turn.)
    if (this.#output === undefined && this.#rejected >= this.#limit) {
      return { error: this.#failed() };
    }
    return null;
  }

  missing(): { note: SystemNote } | { error: ErrorInfo } | null {
    // An answer came earlier in the turn (a Stop hook kept it going): the turn may end.
    if (this.#output !== undefined) return null;
    this.#rejected += 1;
    this.#lastProblem = "The reply ended without calling it.";
    if (this.#rejected >= this.#limit) return { error: this.#failed() };
    this.#forcing = true;
    return { note: { type: "text", text: ASK_AGAIN } };
  }

  /** For `turn.finished`. After it, the turn takes no more answers. */
  outcome(): TurnStructuredOutput {
    this.#ended = true;
    this.#answers.clear();
    return {
      ...(this.#output === undefined ? {} : { output: this.#output }),
      rejected: this.#rejected,
      limitReached: this.#limitReached,
    };
  }

  #failed(): ErrorInfo {
    this.#limitReached = true;
    const n = this.#limit;
    return errorInfo(
      "invalid_model_output",
      `The model gave no answer that matches the output schema in ${n} ${n === 1 ? "attempt" : "attempts"} (${RETRIES_VARIABLE}).`,
      this.#lastProblem === null ? null : `Last attempt: ${this.#lastProblem}`,
      true,
    );
  }
}

type Answer = { kind: "checked"; checked: AnswerCheck } | { kind: "extra" };

function refusal(text: string): ToolOutput {
  return { isError: true, content: [{ type: "text", text }] };
}

/** `MAX_STRUCTURED_OUTPUT_RETRIES`, read as Workflows read it: a whole number from 1 to 20. */
export function attemptsFrom(env: Readonly<Record<string, string | undefined>>): {
  attempts: number;
  problem: string | null;
} {
  const raw = (env[RETRIES_VARIABLE] ?? "").trim();
  if (raw === "") return { attempts: DEFAULT_OUTPUT_ATTEMPTS, problem: null };
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1 && n <= MAX_OUTPUT_ATTEMPTS)
    return { attempts: n, problem: null };
  return {
    attempts: DEFAULT_OUTPUT_ATTEMPTS,
    problem: `${RETRIES_VARIABLE} must be a whole number from 1 to ${MAX_OUTPUT_ATTEMPTS}, so "${raw.slice(0, 20)}" was ignored and ${DEFAULT_OUTPUT_ATTEMPTS} attempts are allowed.`,
  };
}

function textOf(content: readonly { type: string; text?: string }[]): string {
  return content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join(" ");
}

/** One line of at most 500 characters, for the error's detail. */
function brief(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 500 ? `${line.slice(0, 499)}…` : line;
}
