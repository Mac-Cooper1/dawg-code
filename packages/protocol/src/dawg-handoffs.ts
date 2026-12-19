/**
 * Handoffs that wait (Phase 6, milestone 6; the spec's "Handoffs"): a dawg hands part of the
 * person's work to a teammate, waits for its answer, and brings the answers together. Additive to
 * protocol version 3: no method or event of its own, only optional fields on existing ones.
 *
 * - The teammate's work is a run: a session of the teammate's own, kept in its folder, with its
 *   instructions, memory, home, mode, rules and grants. Its first turn carries
 *   `turn.started.dawgRun`: why it started and who sent the work.
 * - The sender's session lists each handoff as a subagent with `SubagentInfo.dawg`, so the row in
 *   its transcript, the Tasks pane and "Show work" (`session.replay` of the run's session) work as
 *   they do for a subagent. `subagent.stop` stops one.
 * - A run's permission requests are raised in the chat that started the chain, labelled with the
 *   teammate (`PermissionRequest.dawg`), and only the person answers them.
 * - The first handoff from one dawg to another raises a request with `PermissionRequest.dawgGrant`,
 *   which no rule, hook, mode or check answers. "Always" keeps the grant in the sender's record
 *   (`DawgGrants.dawgs`, `dawg.grant` with `{ kind: "dawg" }`).
 * - How far a chain reaches is the Dawgs settings' `hopsPerChain`.
 *
 * Pictures are not sent here: a client has them from the roster (`dawg.watch`), by id.
 *
 * This file imports nothing of the protocol's own that uses common.ts: common.ts uses it, and
 * dawgs.ts uses common.ts.
 */
import { z } from "zod";
import { visibleText } from "./visible-text.ts";

/** The same as dawgs.ts's `DAWG_ID_PATTERN`, which this file cannot import. */
const DawgIdField = z.string().regex(/^d-[0-9a-z]{8}$/);

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

/** The limits on one chain of handoffs: everything one turn of the person's sets off. */
export const DAWG_CHAIN_LIMITS = {
  /** A run started by a handoff cannot hand off again, unless the person raises this. */
  hops: 1,
  /** The most the person may raise it to, in the Dawgs settings. */
  maxHops: 4,
  /** Handoffs in one chain, wherever in it they are made. */
  handoffs: 8,
  /** Milestone 14 (review): the most a dawg's own limit of handoffs in a chain may be. */
  maxHandoffs: 1000,
  /** A handoff still in line after this long returns to its sender, saying so. */
  waitMinutes: 60,
  /** What was asked, as a field carries it. The run's transcript has all of it. */
  askedCharacters: 2000,
} as const;

/** Hops in a chain, as the person sets them. */
export const DawgHopsSchema = z.number().int().min(1).max(DAWG_CHAIN_LIMITS.maxHops);

// ---------------------------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------------------------

/**
 * A dawg as a field names it. Its picture is the roster's. Names need not be unique, so the
 * engine sends its handle too (review), which a client shows beside the name.
 */
export const DawgLabelSchema = z.object({
  id: DawgIdField,
  name: z.string(),
  handle: z.string().optional(),
});
export type DawgLabel = z.infer<typeof DawgLabelSchema>;

/**
 * Why a run started. Every cause runs will have is named now, since one added later would break
 * older clients: a teammate's handoff, a job's schedule (milestone 15), a trigger (milestone 18),
 * or a message sent from elsewhere (milestone 12).
 */
export const DawgRunCauseSchema = z.enum(["handoff", "job", "trigger", "send"]);
export type DawgRunCause = z.infer<typeof DawgRunCauseSchema>;

/**
 * `turn.started.dawgRun`: the turn is a run's, which nobody typed. Its prompt is the sender's
 * words, not the person's, and auto mode's check never reads them as the person's.
 */
export const DawgRunSchema = z.object({
  cause: DawgRunCauseSchema,
  /** The dawg whose handoff it is, and the session that waits for the answer. Null for no dawg. */
  from: DawgLabelSchema.extend({ sessionId: z.string().min(1) }).nullable(),
  /**
   * Added (milestone 14, review): sent by a step of a Workflow in a coding session, that session:
   * with `cause` "send", told apart from the person's own "Send to a dawg…".
   */
  workflow: z.object({ sessionId: z.string().min(1) }).optional(),
  /**
   * Added (milestone 15, dawg-jobs.ts): for a job's run, the job: its id, its name as the person
   * approved it, and its schedule in dawg-code's words. Milestone 18: for a trigger's run, the
   * trigger, with its event in words as its `schedule`. Absent for any other cause.
   */
  job: z
    .object({ id: z.string().regex(/^[0-9a-f]{8}$/), name: z.string(), schedule: z.string() })
    .optional(),
});
export type DawgRun = z.infer<typeof DawgRunSchema>;

/**
 * `SubagentInfo.dawg`: this "subagent" is a handoff. `sessionId` is the teammate's run, which
 * `session.replay` reads while it works and after; `result` is its answer.
 */
export const SubagentDawgSchema = DawgLabelSchema.extend({
  handle: z.string(),
  /** The dawg that handed the work over: the session's own. */
  from: DawgLabelSchema,
  /** What it was asked, as the sender wrote it, cut at `askedCharacters`. */
  asked: z.string().max(DAWG_CHAIN_LIMITS.askedCharacters + 1),
  /**
   * Added (milestone 14): a handoff that did not wait (`SubagentInfo.background`): its run's id in
   * the teammate's inbox and activity, as `dawg.runs` and `dawg.run.updated` give it. `sessionId`
   * is the run's session as for any handoff, made when the run starts: while it waits in the
   * inbox (`status` queued) there is nothing to replay yet.
   */
  runId: z
    .string()
    .regex(/^r-[0-9a-z]{12}$/)
    .optional(),
  /** Added (milestone 14): while its run waits in the inbox, the runs ahead of it there. */
  ahead: z.number().int().nonnegative().optional(),
});
export type SubagentDawg = z.infer<typeof SubagentDawgSchema>;

/**
 * `PermissionRequest.dawgGrant`: "Let Rex hand work to Scout?" Answered allow once, allow always
 * (the grant is kept in the sender's record, and no rule is saved), or deny.
 */
export const DawgHandoffAskSchema = z.object({
  from: DawgLabelSchema,
  to: DawgLabelSchema,
  /** The message the sender wrote, cut at `askedCharacters`. */
  message: z.string().max(DAWG_CHAIN_LIMITS.askedCharacters + 1),
});
export type DawgHandoffAsk = z.infer<typeof DawgHandoffAskSchema>;

/**
 * Added (milestone 14, review): `PermissionRequest.dawgStep`: a Workflow of a coding session hands
 * a step to this dawg, with no yes for it yet in the session. Answered allow once (this step
 * alone), allow always (this dawg's steps until the session closes; no rule is saved) or deny; no
 * rule, hook, mode or check answers it.
 */
export const DawgStepAskSchema = z.object({
  to: DawgLabelSchema,
  /** The step's words, cut at `askedCharacters`. */
  message: z.string().max(DAWG_CHAIN_LIMITS.askedCharacters + 1),
});
export type DawgStepAsk = z.infer<typeof DawgStepAskSchema>;

/** The teammates a dawg may hand work to: every other dawg, or these, by id. */
export const DawgHandoffGrantSchema = z.union([z.literal("all"), z.array(DawgIdField)]);
export type DawgHandoffGrant = z.infer<typeof DawgHandoffGrantSchema>;

/** `dawg.grant` and `dawg.revoke`: a handoff, to one dawg or to every one. */
export const DawgHandoffGrantParamsSchema = z.object({
  kind: z.literal("dawg"),
  dawgId: z.union([DawgIdField, z.literal("all")]),
});

/**
 * What was asked as a field carries it: characters that hide or reorder text written out (review),
 * and cut, with an ellipsis where it was cut.
 */
export function askedText(text: string): string {
  const max = DAWG_CHAIN_LIMITS.askedCharacters;
  const trimmed = visibleText(text.trim());
  if (trimmed.length <= max) return trimmed;
  // Never half of a character written as two code units.
  const end = /[\uD800-\uDBFF]/.test(trimmed.charAt(max - 1)) ? max - 1 : max;
  return `${trimmed.slice(0, end)}…`;
}
