/**
 * A dawg's trigger as `jobs.json` keeps it (Phase 6, milestone 18): a job with an event in place of
 * its schedule, in a list of its own (`triggers`) beside the jobs by time (`tasks`), which stay
 * exactly as they were. The file, its lock and how it is read and written are ./durable-store.ts's;
 * what a trigger does is ../dawgs/triggers.ts's.
 *
 *   { "id", "event", "prompt", "createdAt", "sessionId", "mode", "job": { "name", "paused",
 *     "lastRunId" }, "lastFiredAt", "fireCount", "seen", "pending" }
 *
 * - `event` is a folder, a command or a pull request (`DawgTrigger`). A folder in the dawg's home is
 *   kept by its path in it, "" for the home itself, so the data root can move; any other by its whole
 *   path.
 * - `seen` is how each check stood when a pull request's were last read, so a restart compares with
 *   that. Null for the other kinds, and before the first look.
 * - `pending` is what happened and started no run yet: kept when the watching stops (dawg-code
 *   closes, the dawg is paused), and with each change of `seen`.
 *
 * Checked strictly: a field it should not have, or a value dawg-code would not write, and the whole
 * file is not used.
 */
import path from "node:path";
import {
  DAWG_TRIGGER_LIMITS,
  DawgTriggerPullRequestSchema,
  PermissionModeSchema,
} from "@dawg/protocol";
import { z } from "zod";
import { MAX_PROMPT_CHARS } from "./scheduler.ts";

const time = z.number().int().nonnegative().max(8.64e15);

/** A path as `path.normalize` leaves it, with no NUL: nothing in it leads up. */
const settled = (text: string) =>
  path.normalize(text) === text && !text.includes("\0") && !text.split("/").includes("..");

const EventSchema = z.union([
  z.strictObject({
    kind: z.literal("folder"),
    own: z.literal(true),
    /** In the home; "" for the home itself. */
    path: z
      .string()
      .max(4096)
      .refine((text) => text === "" || (settled(text) && !text.startsWith("/") && text !== ".")),
  }),
  z.strictObject({
    kind: z.literal("folder"),
    own: z.literal(false),
    path: z
      .string()
      .max(4096)
      .refine((text) => settled(text) && path.isAbsolute(text)),
  }),
  z.strictObject({
    kind: z.literal("command"),
    command: z.string().min(1).max(DAWG_TRIGGER_LIMITS.commandCharacters),
  }),
  DawgTriggerPullRequestSchema.strict(),
]);
export type StoredTriggerEvent = z.infer<typeof EventSchema>;

/** The most checks of a pull request that are kept as seen. */
export const MAX_SEEN_CHECKS = 300;

const SeenSchema = z.strictObject({
  checks: z
    .array(
      z.strictObject({
        id: z.string().regex(/^check:[0-9a-f]{16}$/),
        name: z.string().max(200),
        status: z.enum(["pending", "passing", "failing", "cancelled", "skipped"]),
      }),
    )
    .max(MAX_SEEN_CHECKS),
});
export type SeenChecks = z.infer<typeof SeenSchema>;

/**
 * What happened, as a run is told it: the newest lines, oldest of them first, how many more there
 * were, and when the last came. Text from outside: data, wherever it goes.
 */
export const HappenedSchema = z.strictObject({
  lines: z.array(z.string().max(DAWG_TRIGGER_LIMITS.lineCharacters)).max(DAWG_TRIGGER_LIMITS.lines),
  more: z.number().int().nonnegative().max(1e12),
  at: time,
});
export type Happened = z.infer<typeof HappenedSchema>;

export const TriggerRecordSchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{8}$/),
  event: EventSchema,
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
  createdAt: time,
  sessionId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
    .nullable(),
  mode: PermissionModeSchema,
  job: z.strictObject({
    name: z.string().min(1).max(1024),
    paused: z.boolean(),
    lastRunId: z
      .string()
      .regex(/^r-[0-9a-z]{12}$/)
      .nullable(),
  }),
  lastFiredAt: time.nullable(),
  fireCount: z.number().int().nonnegative().max(1e9),
  seen: SeenSchema.nullable(),
  pending: HappenedSchema.nullable(),
});
export type TriggerRecord = z.infer<typeof TriggerRecordSchema>;
