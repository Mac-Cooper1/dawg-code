/**
 * The copies of the person's repositories a dawg has (Phase 6, milestone 17): `<id>/clones.json`,
 * beside its record. It says where each copy came from, which is where a branch is brought, and
 * what the person brought in. So only dawg-code writes it: it is outside what a dawg's commands
 * write, and a protected path to every session (../permissions/dawgs.ts, ../sandbox/dawgs.ts).
 *
 *   {"v":1,"clones":[{"name":"tally","source":"/Users/me/code/tally","sourceBranch":"main",
 *    "base":"…","madeAt":…,"brought":[{"branch":"fix","as":"dawg/rex/fix","commit":"…","at":…}]}]}
 *
 * Read bounded, without following a link, against its schema; written whole and renamed into
 * place, private to the person. A file that cannot be read, or one a newer dawg-code wrote, is
 * left alone: no copy is made or brought in until it reads again.
 */
import path from "node:path";
import {
  BranchNameSchema,
  CloneNameSchema,
  CommitIdSchema,
  DAWG_WORKSPACE_LIMITS,
  type DawgBrought,
  DawgBroughtSchema,
} from "@dawg/protocol";
import { z } from "zod";
import { folded } from "../permissions/confined.ts";
import { readSmallFile, replaceFile } from "./files.ts";
import { WORKSPACE } from "./words.ts";

export const CLONES_FILE = "clones.json";
const VERSION = 1;
/** Far more than eight copies and their bringing in hold. */
const MAX_BYTES = 512 * 1024;
/** Times a copy's branches were brought in, kept for each copy; the oldest go first. */
const MAX_BROUGHT = 200;

const time = z.number().int().nonnegative().max(8.64e15);

const CloneRecordSchema = z.object({
  name: CloneNameSchema,
  source: z
    .string()
    .min(2)
    .max(4096)
    .refine((p) => path.isAbsolute(p) && path.resolve(p) === p),
  sourceBranch: BranchNameSchema.nullable(),
  base: CommitIdSchema,
  madeAt: time,
  brought: z.array(DawgBroughtSchema).max(MAX_BROUGHT),
});
export type CloneRecord = z.infer<typeof CloneRecordSchema>;

const FileSchema = z.object({
  v: z.number().int(),
  clones: z.array(CloneRecordSchema).max(DAWG_WORKSPACE_LIMITS.clones),
});

/** The copies as the file holds them, or why it cannot be used. */
export type ClonesRead = { clones: CloneRecord[]; problem: null } | { clones: []; problem: string };

export async function readClones(folder: string): Promise<ClonesRead> {
  const read = await readSmallFile(path.join(folder, CLONES_FILE), MAX_BYTES);
  if (read.kind === "missing") return { clones: [], problem: null };
  if (read.kind !== "ok") return { clones: [], problem: WORKSPACE.clonesUnreadable };
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.bytes.toString("utf8"));
  } catch {
    return { clones: [], problem: WORKSPACE.clonesUnreadable };
  }
  const version = (parsed as { v?: unknown } | null)?.v;
  if (typeof version === "number" && version > VERSION) {
    return { clones: [], problem: WORKSPACE.clonesNewer };
  }
  const checked = FileSchema.safeParse(parsed);
  if (!checked.success || checked.data.v !== VERSION) {
    return { clones: [], problem: WORKSPACE.clonesUnreadable };
  }
  // One name twice is no file dawg-code wrote.
  const names = new Set(checked.data.clones.map((clone) => clone.name));
  if (names.size !== checked.data.clones.length) {
    return { clones: [], problem: WORKSPACE.clonesUnreadable };
  }
  return { clones: checked.data.clones, problem: null };
}

export async function writeClones(folder: string, clones: readonly CloneRecord[]): Promise<void> {
  const checked = FileSchema.parse({ v: VERSION, clones });
  await replaceFile(path.join(folder, CLONES_FILE), `${JSON.stringify(checked)}\n`);
}

/** One more time a branch was brought in, the oldest let go past the limit. */
export function withBrought(clone: CloneRecord, brought: DawgBrought): CloneRecord {
  return { ...clone, brought: [...clone.brought, brought].slice(-MAX_BROUGHT) };
}

/**
 * The name a branch arrives as in the person's repository: `dawg/<handle>/<branch>`, or with `-2`,
 * `-3`… after it when that name was brought in before, so a second bringing never meets the first.
 * A branch the person made of that name meanwhile is not written over: bringing then refuses.
 */
export function bringName(handle: string, branch: string, clone: CloneRecord): string {
  // Review: compared as a Mac's disk compares names, so `FIX` is never brought where `fix` was.
  const used = new Set(clone.brought.map((b) => folded(b.as)));
  const first = `dawg/${handle}/${branch}`;
  if (!used.has(folded(first))) return first;
  for (let n = 2; ; n += 1) {
    const next = `${first}-${n}`;
    if (!used.has(folded(next))) return next;
  }
}

/** The last time this branch was brought in, or null. */
export function lastBrought(clone: CloneRecord, branch: string): DawgBrought | null {
  for (let i = clone.brought.length - 1; i >= 0; i -= 1) {
    const brought = clone.brought[i] as DawgBrought;
    if (brought.branch === branch) return brought;
  }
  return null;
}
