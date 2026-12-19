/**
 * A dawg's record, `dawg.json`, version 1 (Phase 6, milestone 1; the spec's "What a dawg is").
 *
 *   {
 *     "v": 1, "id": "d-7k2m9x4q", "handle": "rex", "name": "Rex",
 *     "role": "Researcher", "description": "Finds and reads sources.",
 *     "picture": { "kind": "drawing", "drawing": "mark", "color": "blue" },
 *     "mode": "default", "tools": "all", "skills": "all", "mcp": [],
 *     "grants": { "folders": [], "hosts": [], "dawgs": [] },
 *     "rules": { "allow": [], "ask": [], "deny": [] },
 *     "budgets": {}, "model": null, "effort": null, "paused": false,
 *     "createdBy": { "kind": "person" }, "createdAt": 0, "updatedAt": 0
 *   }
 *
 * - Every field of the format is here, with its default, so the format is settled once. `mcp`,
 *   `grants`, `rules` and `budgets` have their shape; what changes them comes later.
 * - A field added later is optional and needs no new `v`. So a field this version does not know is
 *   not an error, and it is kept, at every level: `StoredDawg.raw` is the record as it was read,
 *   and a change is written over that (`changedRecord`), never from what was parsed.
 * - `v` goes up only when an older dawg-code would misread a record. One above 1 is "newer"; a
 *   record that is not valid is "broken". Neither is ever written over.
 * - Review: a field added later may hold only numbers JSON and JavaScript both keep exactly:
 *   integers within 2^53 and decimals of ordinary size. A version that does not know the field
 *   writes others back as it reads them: 12345678901234567890 as 12345678901234567000, and 1e400
 *   as null. Text, booleans, null, lists and objects come back as they were.
 */
import {
  checkDawgLine,
  DAWG_CHAIN_LIMITS,
  DAWG_HANDLE_PATTERN,
  DAWG_ID_PATTERN,
  DAWG_LIMITS,
  type Dawg,
  DawgModeSchema,
  DawgPictureSchema,
  dawgHandleProblem,
  EffortSchema,
  hiddenCharacter,
  type UnreadableDawg,
} from "@dawg/protocol";
import { z } from "zod";
import { type FileProblem, utf8 } from "./files.ts";
import { WORDS } from "./words.ts";

export const RECORD_VERSION = 1;
/** Far more than a record needs, its rules and a newer version's fields included. */
export const MAX_RECORD_BYTES = 256 * 1024;
/** The last time a `Date` can hold. */
export const MAX_TIME = 8.64e15;

const line = (max: number) =>
  z.string().refine((text) => {
    const checked = checkDawgLine(text, max);
    return checked.ok && checked.line === text;
  });
/** A name in a list: short, one line, nothing hidden. */
const entry = z
  .string()
  .min(1)
  .max(DAWG_LIMITS.listEntryCharacters)
  .refine((text) => hiddenCharacter(text, { oneLine: true }) === null);
const narrowing = z.union([z.literal("all"), z.array(entry).max(DAWG_LIMITS.listEntries)]);
const time = z.number().int().nonnegative().max(MAX_TIME);
const rule = z.string().min(1).max(4096);
const rules = z.array(rule).max(1000).default([]);
const limit = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional();

const GrantsSchema = z.object({
  /** Folders beside its home. */
  folders: z
    .array(
      z.object({
        path: z.string().startsWith("/").max(4096),
        access: z.enum(["read", "write"]),
      }),
    )
    .max(100)
    .default([]),
  /** Hosts its commands may reach. */
  hosts: z.array(entry).max(200).default([]),
  /** The teammates it may hand work to, by id. */
  dawgs: z
    .union([z.literal("all"), z.array(z.string().regex(DAWG_ID_PATTERN)).max(100)])
    .default([]),
});

const RulesSchema = z.object({ allow: rules, ask: rules, deny: rules });

/** Absent: the default from the Dawgs settings. */
const BudgetsSchema = z.object({
  requestsPerRun: limit,
  hopsPerChain: limit,
  // Milestone 14 (review): within what a chain carried in an inbox holds.
  handoffsPerChain: z.number().int().positive().max(DAWG_CHAIN_LIMITS.maxHandoffs).optional(),
  askWaitMinutes: limit,
  minutesPerRun: limit,
  tokensPerRun: limit,
  minutesPerDay: limit,
  runsPerDay: limit,
  homeBytes: limit,
});

/** Who made it: the person, or the dawg that proposed it and the name it had then. */
export const CreatedBySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("person") }),
  z.object({
    kind: z.literal("dawg"),
    id: z.string().regex(DAWG_ID_PATTERN),
    name: line(DAWG_LIMITS.nameCharacters),
  }),
]);

export type CreatedBy = z.infer<typeof CreatedBySchema>;

export const DawgRecordSchema = z.object({
  v: z.literal(RECORD_VERSION),
  id: z.string().regex(DAWG_ID_PATTERN),
  handle: z.string().refine((handle) => dawgHandleProblem(handle) === null),
  name: line(DAWG_LIMITS.nameCharacters),
  role: line(DAWG_LIMITS.roleCharacters),
  description: line(DAWG_LIMITS.descriptionCharacters),
  picture: DawgPictureSchema,
  mode: DawgModeSchema.default("default"),
  tools: narrowing.default("all"),
  skills: narrowing.default("all"),
  /** The person's MCP servers it may use, by name. */
  mcp: z.array(entry).max(200).default([]),
  grants: GrantsSchema.prefault({}),
  rules: RulesSchema.prefault({}),
  budgets: BudgetsSchema.prefault({}),
  model: entry.nullable().default(null),
  effort: EffortSchema.and(entry).nullable().default(null),
  paused: z.boolean().default(false),
  createdBy: CreatedBySchema.default({ kind: "person" }),
  /** Milestone 2: its main chat, by session id. One that cannot be an id is as good as none. */
  mainChat: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
    .optional()
    .catch(undefined),
  createdAt: time,
  updatedAt: time,
});
export type DawgRecord = z.infer<typeof DawgRecordSchema>;

/** A record as it was read: what this version understands of it, and all of it. */
export interface StoredDawg {
  record: DawgRecord;
  raw: Readonly<Record<string, unknown>>;
}

export type RecordRead =
  | { kind: "ok"; dawg: StoredDawg }
  | { kind: "unreadable"; dawg: UnreadableDawg };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What can still be told of a record that cannot be used, for a person to know it by. */
function knownBy(raw: unknown): { name: string | null; handle: string | null } {
  if (!isObject(raw)) return { name: null, handle: null };
  const name =
    typeof raw.name === "string" ? checkDawgLine(raw.name, DAWG_LIMITS.nameCharacters) : null;
  const handle =
    typeof raw.handle === "string" && DAWG_HANDLE_PATTERN.test(raw.handle) ? raw.handle : null;
  return { name: name?.ok === true ? name.line : null, handle };
}

/** A folder's dawg that cannot be used, because `why`. */
export function broken(id: string, why: string, raw?: unknown): RecordRead {
  const { name, handle } = knownBy(raw);
  return {
    kind: "unreadable",
    dawg: { id, problem: "broken", message: WORDS.broken(name, id, why), name, handle },
  };
}

/** Reads the record of the folder `id` from its file's bytes, or says what is wrong with it. */
export function parseRecord(id: string, read: { kind: "ok"; bytes: Uint8Array } | FileProblem) {
  if (read.kind !== "ok") return broken(id, WORDS.recordFile(read));
  let raw: unknown;
  try {
    const text = utf8(read.bytes);
    if (text === null) return broken(id, WORDS.recordNotJson);
    raw = JSON.parse(text);
  } catch {
    return broken(id, WORDS.recordNotJson);
  }
  if (!isObject(raw)) return broken(id, WORDS.recordShape(null), raw);
  // Checked first: nothing else in a newer record can be relied on.
  if (Number.isInteger(raw.v) && (raw.v as number) > RECORD_VERSION) {
    const { name, handle } = knownBy(raw);
    const dawg: UnreadableDawg = {
      id,
      problem: "newer",
      message: WORDS.newer(name, id),
      name,
      handle,
    };
    return { kind: "unreadable", dawg } satisfies RecordRead;
  }
  const parsed = DawgRecordSchema.safeParse(raw);
  if (!parsed.success) {
    // The first field at fault. Its name is the format's, never text from the file.
    const field = parsed.error.issues[0]?.path[0];
    return broken(id, WORDS.recordShape(field === undefined ? null : String(field)), raw);
  }
  if (parsed.data.id !== id) return broken(id, WORDS.recordOfAnother, raw);
  return { kind: "ok", dawg: { record: parsed.data, raw } } satisfies RecordRead;
}

/** The fields a change may set; `null` is a value (the default), absent is "leave it". */
export type DawgChange = Partial<
  Pick<
    DawgRecord,
    | "handle"
    | "name"
    | "role"
    | "description"
    | "picture"
    | "mode"
    | "tools"
    | "skills"
    | "model"
    | "effort"
    | "paused"
    | "budgets"
  >
>;

/**
 * A record with a change written over it, and everything else in it as it was read. Null when the
 * change changes nothing, unless something beside the record did (`touched`).
 */
export function changedRecord(
  stored: StoredDawg,
  change: DawgChange,
  now: number,
  touched: boolean,
): StoredDawg | null {
  const given = Object.entries(change).filter(([, value]) => value !== undefined);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const record: Record<string, unknown> = stored.record;
  const next: Record<string, unknown> = {};
  for (const [field, value] of given) if (!same(record[field], value)) next[field] = value;
  if (Object.keys(next).length === 0 && !touched) return null;
  // A field of the picture this version does not know stays, while it is the same kind.
  const before = stored.raw.picture;
  if (isObject(next.picture) && isObject(before) && before.kind === next.picture.kind) {
    next.picture = { ...before, ...next.picture };
  }
  const raw = { ...stored.raw, ...next, updatedAt: now };
  return { record: DawgRecordSchema.parse(raw), raw };
}

/** The file's text, or null when it would be more than a reader takes. */
export function recordText(raw: Readonly<Record<string, unknown>>): string | null {
  try {
    const text = `${JSON.stringify(raw, null, 2)}\n`;
    return Buffer.byteLength(text, "utf8") > MAX_RECORD_BYTES ? null : text;
  } catch {
    // A field this version does not know, nested too deep to write.
    return null;
  }
}

/** A dawg as the protocol gives it. Until dawgs can work, its state is in the record. */
export function toDawg({ record }: StoredDawg): Dawg {
  return {
    id: record.id,
    handle: record.handle,
    name: record.name,
    role: record.role,
    description: record.description,
    picture: record.picture,
    state: record.paused ? "paused" : "resting",
    stateDetail: null,
    mode: record.mode,
    tools: record.tools,
    skills: record.skills,
    model: record.model,
    effort: record.effort,
    paused: record.paused,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}
