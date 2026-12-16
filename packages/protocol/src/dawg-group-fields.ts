/**
 * Group chats (Phase 6, milestone 7; the spec's "Group chats"): the fields they add to existing
 * shapes. The record, the methods and the roster's events are in dawg-groups.ts.
 *
 * A group chat is a session: its transcript, events and `seq` are a session's, and a client opens
 * it with `dawg.group.open` and talks in it with `session.prompt`. Its turns are run by dawg-code,
 * which calls no model itself: each member speaks in a session of its own (a member session, in
 * the member's folder), and its last message joins the group chat under its name.
 *
 * - `message.started.dawg`: the member whose message it is, and its member session, which
 *   `session.replay` reads ("Show work").
 * - `subagent.updated` with `agent.member`: a member's turn, while it works and once it ended; a
 *   pass, or a paused member passed over, is one with `member.passed` and no message.
 * - `turn.started.group`: in a member session, the turn is its turn in that group chat; in the
 *   group chat itself, a turn the person started with Continue.
 * - `turn.finished.group`: how the rounds after a message ended, and where they paused.
 * - `SessionSummary.group`: the session is that group chat, paused or not.
 * - A member's asks are raised in the group chat with `askedBy` naming it: permission requests,
 *   questions and plans.
 *
 * This file imports nothing of the protocol's own that uses common.ts: common.ts uses it.
 */
import { z } from "zod";
import { DawgLabelSchema } from "./dawg-handoffs.ts";

/** "g-" and eight characters: never a dawg's id, so `groups/` is never taken for a dawg's folder. */
export const DAWG_GROUP_ID_PATTERN = /^g-[0-9a-z]{8}$/;
export const DawgGroupIdSchema = z.string().regex(DAWG_GROUP_ID_PATTERN);

/** The limits a group chat stops at after one message: rounds, and member turns. */
export const DawgGroupLimitSchema = z.enum(["rounds", "turns"]);
export type DawgGroupLimit = z.infer<typeof DawgGroupLimitSchema>;

/** Where the rounds paused: which limit, and the number it stood at. Only the person continues. */
export const DawgGroupPauseSchema = z.object({
  limit: DawgGroupLimitSchema,
  count: z.number().int().positive(),
});
export type DawgGroupPause = z.infer<typeof DawgGroupPauseSchema>;

/** `SessionSummary.group`: the session is this group chat. */
export const SessionGroupSchema = z.object({
  id: DawgGroupIdSchema,
  /** Paused at a limit, waiting for Continue; null otherwise. */
  pause: DawgGroupPauseSchema.nullable(),
});
export type SessionGroup = z.infer<typeof SessionGroupSchema>;

/**
 * `message.started.dawg`: the member speaking. Its work is in its member session (`sessionId`),
 * which `session.replay` reads, and in the `subagent.updated` of `agentId`.
 */
export const MessageDawgSchema = DawgLabelSchema.extend({
  handle: z.string(),
  agentId: z.string().min(1),
  sessionId: z.string().min(1),
});
export type MessageDawg = z.infer<typeof MessageDawgSchema>;

/**
 * `turn.started.group`. In a member session: the turn is that member's turn in the group chat, and
 * its prompt is dawg-code's, holding the lines said since it last spoke, each labelled with who said
 * it. The person's lines are the person's word; a teammate's are not, and auto mode's check never
 * reads the prompt as the person's. In the group chat itself: `continued`, a turn the person started
 * with Continue, whose prompt is dawg-code's word.
 */
export const TurnGroupSchema = z.object({
  id: DawgGroupIdSchema,
  name: z.string(),
  continued: z.boolean().optional(),
});
export type TurnGroup = z.infer<typeof TurnGroupSchema>;

/**
 * `turn.finished.group`: how the rounds ended.
 * - done: nobody was left to speak;
 * - you: a member handed the decision to the person (`@you`);
 * - limit: they paused at a limit (`pause`), and go on with Continue;
 * - stopped: the person pressed Stop, or the group chat closed;
 * - failed: dawg-code could not go on (a member session could not be opened or written).
 */
export const DawgGroupEndSchema = z.object({
  ended: z.enum(["done", "you", "limit", "stopped", "failed"]),
  pause: DawgGroupPauseSchema.nullable(),
});
export type DawgGroupEnd = z.infer<typeof DawgGroupEndSchema>;

/**
 * `SubagentInfo.member`: this "subagent" is a member's turn in the group chat. Its `sessionId` is
 * the member session; `result` is its message.
 * - `passed`: "pass", its whole message was the word; "paused", the dawg is paused and was passed
 *   over; "unavailable", its record cannot be read just now. Null when it spoke.
 * - `closing`: the lead's turn at the end, bringing its teammates' answers together.
 */
export const SubagentMemberSchema = DawgLabelSchema.extend({
  handle: z.string(),
  round: z.number().int().positive(),
  closing: z.boolean(),
  passed: z.enum(["pass", "paused", "unavailable"]).nullable(),
});
export type SubagentMember = z.infer<typeof SubagentMemberSchema>;
