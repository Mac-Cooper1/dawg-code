/**
 * Added (Phase 5, round 7 follow-up): structured output, as the Agent SDK's `outputFormat` and
 * `dawg -p --json-schema` ask for it (code.claude.com/docs/en/agent-sdk/structured-outputs).
 *
 * A session opened with an `outputFormat` offers the model a `StructuredOutput` tool, and each of
 * its turns ends once the model calls it with an answer that matches the schema (JSON Schema
 * draft-07, or since round 8 the draft its `$schema` names). `turn.finished` then carries the
 * answer.
 */
import { z } from "zod";

/** `session.create` / `session.resume` `outputFormat`: the answer every turn must give. */
export const OutputFormatSchema = z.object({
  type: z.literal("json_schema"),
  /**
   * A JSON Schema, checked with draft-07, or (round 8) with the draft its `$schema` names:
   * 2019-09, 2020-12 or draft-06; a `$schema` naming any other draft is refused. Its root
   * describes an object (the answer is a tool call's input). `format` is not enforced. A schema
   * that does not compile, is over 100,000 characters as JSON or nests over 100 levels is
   * InvalidParams.
   */
  schema: z.record(z.string(), z.unknown()),
});
export type OutputFormat = z.infer<typeof OutputFormatSchema>;

/** `turn.finished` `structuredOutput`: how a turn's answer went. */
export const TurnStructuredOutputSchema = z.object({
  /** The answer, valid against the schema. Absent when the turn ended without one. */
  output: z.record(z.string(), z.unknown()).optional(),
  /** Answers the schema did not take, and replies that ended without one, in this turn. */
  rejected: z.number().int().nonnegative(),
  /**
   * True when the turn ended because `rejected` reached the limit (`MAX_STRUCTURED_OUTPUT_RETRIES`,
   * 5 by default); the turn's stop reason is then "error".
   */
  limitReached: z.boolean(),
});
export type TurnStructuredOutput = z.infer<typeof TurnStructuredOutputSchema>;
