/**
 * What a group chat keeps beside its conversation (Phase 6, milestone 7): `rounds.json` in its
 * session's side folder, written by dawg-code alone, whole and renamed into place.
 *
 *   { "v": 1,
 *     "members": { "<dawg id>": { "sessionId": "...", "seen": 4, "logged": "2026-12-15" } },
 *     "paused": { ...where the rounds stopped... } | null,
 *     "pause": { "limit": "rounds", "count": 3 } | null,
 *     "needsYou": false }
 *
 * - `members`: each member's session for this group chat, how many of the group chat's lines it
 *   has seen, and the last day its work log said it spoke here. A member that has none joined after
 *   the group chat began, and starts from its last lines.
 * - `paused`: the rounds stopped at a limit; Continue goes on from there. Only the person can.
 * - `needsYou`: a member handed the decision to the person, until the person writes again.
 *
 * Read bounded and against a schema. One that cannot be read is started again: the members then
 * hear everything once more, within its bound, which is safe.
 */
import { lstat } from "node:fs/promises";
import path from "node:path";
import { DawgGroupPauseSchema } from "@dawg/protocol";
import { z } from "zod";
import { readSmallFile, replaceFile, utf8 } from "./files.ts";

export const ROUNDS_FILE = "rounds.json";
const MAX_BYTES = 256 * 1024;

const IdsSchema = z.array(z.string().regex(/^d-[0-9a-z]{8}$/)).max(48);

const RoundsStateSchema = z.object({
  round: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  current: IdsSchema,
  next: IdsSchema,
  leadSpoke: z.boolean(),
  afterLead: z.boolean(),
  closing: z.boolean(),
});

const MemberStateSchema = z.object({
  sessionId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
    .nullable(),
  seen: z.number().int().nonnegative(),
  logged: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  /** It was added after the group chat began, and has not spoken yet. */
  joined: z.boolean().optional(),
  /** False while its session has had no turn begin with the group's note. Absent: it has. */
  noted: z.boolean().optional(),
});
export type MemberState = z.infer<typeof MemberStateSchema>;

const GroupStateSchema = z.object({
  v: z.literal(1),
  members: z.record(z.string().regex(/^d-[0-9a-z]{8}$/), MemberStateSchema),
  paused: RoundsStateSchema.nullable(),
  pause: DawgGroupPauseSchema.nullable(),
  needsYou: z.boolean(),
});
export type GroupState = z.infer<typeof GroupStateSchema>;

/** A new group chat's: its first members have seen everything there is, nothing. */
export function newGroupState(members: readonly string[]): GroupState {
  return {
    v: 1,
    members: Object.fromEntries(
      members.map((id) => [id, { sessionId: null, seen: 0, logged: null }]),
    ),
    paused: null,
    pause: null,
    needsYou: false,
  };
}

export async function readGroupState(dir: string): Promise<GroupState | null> {
  const read = await readSmallFile(path.join(dir, ROUNDS_FILE), MAX_BYTES);
  if (read.kind !== "ok") return null;
  try {
    const parsed = GroupStateSchema.safeParse(JSON.parse(utf8(read.bytes) ?? ""));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function writeGroupState(dir: string, state: GroupState): Promise<void> {
  await replaceFile(path.join(dir, ROUNDS_FILE), `${JSON.stringify(state)}\n`);
}

/** A stamp of the file, for the roster's look: it changes when the file does. */
export async function groupStateStamp(dir: string): Promise<string> {
  const info = await lstat(path.join(dir, ROUNDS_FILE)).catch(() => null);
  return info === null ? "none" : `${info.ino}:${info.size}:${info.mtimeMs}`;
}
