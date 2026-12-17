/**
 * Group chats (Phase 6, milestone 7; the spec's "Group chats"): one conversation between the
 * person and two to six dawgs, with a lead. Additive to protocol version 3: six methods, two roster
 * events, and the fields of dawg-group-fields.ts.
 *
 * - Only the person makes, changes, continues or deletes one, with these methods. No dawg can: no
 *   tool does any of it, and the record (`group.json`) is a protected path.
 * - `dawg.group.open` answers as `session.resume` does: from then on the group chat is a session
 *   open on the connection, `session.prompt` sends the person's message, `session.interrupt` is
 *   Stop, and a member's asks are answered with `permission.respond`, `question.respond` and
 *   `plan.respond` there. Only those, `session.replay`, `subagent.stop` and `schedules.hold` work
 *   on it; the others answer `InvalidState`.
 * - At a limit the rounds pause; `dawg.group.continue` goes on from there, under the same limits.
 * - The roster's events carry a `groupId` in place of a `sessionId` or a `dawgId`, and go to a
 *   connection that called `dawg.watch`, whose answer lists the group chats too.
 *
 * This file imports dawgs.ts nothing: dawgs.ts uses it for `dawg.watch`.
 */
import { z } from "zod";
import { SessionIdSchema, TimestampSchema } from "./common.ts";
import { DawgGroupIdSchema, DawgGroupPauseSchema } from "./dawg-group-fields.ts";

/** The same as dawgs.ts's `DAWG_ID_PATTERN`, which this file cannot import. */
const DawgIdField = z.string().regex(/^d-[0-9a-z]{8}$/);

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

/** Every limit on a group chat, for the engine, the command line and the app alike. */
export const DAWG_GROUP_LIMITS = {
  /** Group chats in one data root, those that cannot be read included. */
  groups: 24,
  /** One model serves every member, one at a time. */
  members: 6,
  /** Fewer, and the group chat can be read but not written to. */
  minMembers: 2,
  /** Characters as a person counts them (`checkDawgLine`). */
  nameCharacters: 64,
  /** Rounds after one message: the lead, the teammates it names, and the lead closing. */
  rounds: 3,
  maxRounds: 12,
  /** Member turns after one message: every member once, and two more. */
  turns: 8,
  maxTurns: 48,
  /** The lines a member added later starts from, after the group's note. */
  newMemberLines: 12,
} as const;

// ---------------------------------------------------------------------------------------------
// The group chat
// ---------------------------------------------------------------------------------------------

/** Who answers a message that names nobody: the lead, or every member in turn. */
export const DawgGroupAnswersSchema = z.enum(["lead", "everyone"]);
export type DawgGroupAnswers = z.infer<typeof DawgGroupAnswersSchema>;

/** The limits of one group chat. */
export const DawgGroupLimitsSchema = z.object({
  rounds: z.number().int().min(1).max(DAWG_GROUP_LIMITS.maxRounds),
  turns: z.number().int().min(1).max(DAWG_GROUP_LIMITS.maxTurns),
});
export type DawgGroupLimits = z.infer<typeof DawgGroupLimitsSchema>;

/**
 * What a group chat is doing. Every state the roster will show is named now:
 * - working: a member is speaking;
 * - needs-you: a member asks the person, or handed the decision to them;
 * - paused: the rounds stopped at a limit, and wait for Continue.
 */
export const DawgGroupStateSchema = z.enum(["resting", "working", "needs-you", "paused"]);
export type DawgGroupState = z.infer<typeof DawgGroupStateSchema>;

export const DawgGroupSchema = z.object({
  id: DawgGroupIdSchema,
  name: z.string(),
  /** The members, by id, in the order they speak after the lead. */
  members: z.array(DawgIdField),
  /** The member that answers when nobody is named, and closes. Null with no member left. */
  lead: DawgIdField.nullable(),
  answers: DawgGroupAnswersSchema,
  limits: DawgGroupLimitsSchema,
  /** The group chat's session, which `dawg.group.open` opens. */
  sessionId: SessionIdSchema,
  state: DawgGroupStateSchema,
  /** One line for the roster: who is speaking and what it is doing, or why it needs the person. */
  stateDetail: z.string().nullable(),
  /** Where the rounds paused, while they wait for Continue; null otherwise. */
  pause: DawgGroupPauseSchema.nullable(),
  /**
   * Added (milestone 8): while it waits on the person's answer to an ask, the dawg whose ask it
   * is (a member, or a teammate a member handed work to), so that dawg's own row on the roster
   * can open the group chat. Null otherwise; absent from an older engine.
   */
  asking: z.object({ id: DawgIdField, name: z.string() }).nullable().optional(),
  /** Fewer than two members are left: it can be read, not written to. */
  readOnly: z.boolean(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type DawgGroup = z.infer<typeof DawgGroupSchema>;

/** A group chat whose record this engine cannot use. Only deleting it touches it. */
export const UnreadableDawgGroupSchema = z.object({
  id: DawgGroupIdSchema,
  problem: z.enum(["newer", "broken"]),
  /** For a person, in full. */
  message: z.string(),
  name: z.string().nullable(),
});
export type UnreadableDawgGroup = z.infer<typeof UnreadableDawgGroupSchema>;

/** Every group chat, in the order they were made, and the records that cannot be read. */
export const DawgGroupListResultSchema = z.object({
  groups: z.array(DawgGroupSchema),
  unreadable: z.array(UnreadableDawgGroupSchema),
});
export type DawgGroupListResult = z.infer<typeof DawgGroupListResultSchema>;

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

const GroupIdParamsSchema = z.object({ groupId: DawgGroupIdSchema });
const GroupResultSchema = z.object({ group: DawgGroupSchema });

export const DawgGroupListMethod = { params: z.object({}), result: DawgGroupListResultSchema };

/** Makes a group chat. The lead is the first member unless one is named. */
export const DawgGroupCreateMethod = {
  params: z.object({
    name: z.string(),
    members: z.array(DawgIdField).max(DAWG_GROUP_LIMITS.members * 4),
    lead: DawgIdField.optional(),
    answers: DawgGroupAnswersSchema.optional(),
    limits: DawgGroupLimitsSchema.partial().optional(),
  }),
  result: GroupResultSchema,
};

/**
 * Changes what is given: the name, the members (the whole list, in order), the lead, who answers,
 * the limits. A member added starts from the group's note and the last lines. One removed keeps its
 * messages, under its name.
 */
export const DawgGroupUpdateMethod = {
  params: GroupIdParamsSchema.extend({
    name: z.string().optional(),
    members: z
      .array(DawgIdField)
      .max(DAWG_GROUP_LIMITS.members * 4)
      .optional(),
    lead: DawgIdField.optional(),
    answers: DawgGroupAnswersSchema.optional(),
    limits: DawgGroupLimitsSchema.partial().optional(),
  }),
  result: GroupResultSchema,
};

/** Deletes a group chat and its transcript. The members' own sessions stay theirs. */
export const DawgGroupDeleteMethod = { params: GroupIdParamsSchema, result: z.object({}) };

/** Goes on from where the rounds paused at a limit, under the same limits. Only the person can. */
export const DawgGroupContinueMethod = {
  params: GroupIdParamsSchema,
  result: z.object({ turnId: z.string().min(1) }),
};

/** `dawg.group.open`: its params. It answers with a session snapshot (methods.ts). */
export const DawgGroupOpenParamsSchema = GroupIdParamsSchema;

// ---------------------------------------------------------------------------------------------
// The roster's events
// ---------------------------------------------------------------------------------------------

/** Fields every event about a group chat carries, in place of a session's or a dawg's. */
export const DawgGroupEventBaseSchema = z.object({
  groupId: DawgGroupIdSchema,
  /** Grows by one per event of this group chat while the engine runs. Not kept across restarts. */
  seq: z.number().int().positive(),
  time: TimestampSchema,
});

/** A group chat was made, or anything about it changed. Exactly one of the two is set. */
export const DawgGroupUpdatedEventSchema = DawgGroupEventBaseSchema.extend({
  group: DawgGroupSchema.nullable(),
  unreadable: UnreadableDawgGroupSchema.nullable(),
});

/** A group chat is gone. */
export const DawgGroupRemovedEventSchema = DawgGroupEventBaseSchema.extend({});
