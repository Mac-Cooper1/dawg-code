/**
 * A dawg as files, and back (Phase 6, milestone 9; the spec's "Export and import").
 *
 *   <folder>/
 *     dawg.json         {"v": 1, "export": "dawg", handle, name, role, description, picture,
 *                        tools, skills}
 *     INSTRUCTIONS.md   its instructions, as they are
 *
 * - An export holds what makes the dawg who it is, and nothing it has learned, done or been given:
 *   never its memory, chats, home, grants, rules, budgets, mode, model or picture of the person's
 *   own. Files are 0600 and the folder 0700, written new: nothing there is written over.
 * - An import is someone else's text. It is read as a record is (bounded, no link followed, checked
 *   against a schema) and becomes a proposal (./proposals.ts) for the person's card, written out.
 *   Nothing is made here: the person's yes makes it with `dawg.create`, in `default` mode, with no
 *   grant.
 */
import { lstat, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import {
  DAWG_DRAWINGS,
  DAWG_LIMITS,
  type DawgPictureInput,
  DawgPictureInputSchema,
  type DawgProposal,
  visibleLine,
} from "@dawg/protocol";
import { z } from "zod";
import { errorCode, readSmallFile, utf8, writeNewFile } from "./files.ts";
import { type GivenDawg, proposalOf } from "./proposals.ts";
import { DawgError, type DawgStore, INSTRUCTIONS_FILE, RECORD_FILE } from "./store.ts";
import { PROPOSALS, WORDS } from "./words.ts";

/** The version of the export's `dawg.json`. */
export const EXPORT_VERSION = 1;
/** Far more than an export needs. */
const MAX_EXPORT_BYTES = 64 * 1024;

const ListSchema = z.union([
  z.literal("all"),
  z.array(z.string().max(DAWG_LIMITS.listEntryCharacters)).max(DAWG_LIMITS.listEntries),
]);

/** What an export's `dawg.json` holds. A field this version does not know is left out. */
const ExportSchema = z.object({
  v: z.literal(EXPORT_VERSION),
  export: z.literal("dawg"),
  handle: z.string().max(4096).nullable().default(null),
  name: z.string().max(4096),
  role: z.string().max(4096),
  description: z.string().max(8192),
  picture: z.unknown().optional(),
  tools: ListSchema.default("all"),
  skills: ListSchema.default("all"),
});

const refused = (message: string) => new DawgError("InvalidParams", message);
const shown = (folder: string) => visibleLine(folder, 200);

/**
 * Writes a dawg into `folder` when that is missing or empty, else into a new folder of its handle
 * inside it. The folder written.
 */
export async function exportDawg(
  store: DawgStore,
  dawgId: string,
  folder: string,
): Promise<string> {
  if (!path.isAbsolute(folder)) throw refused(PROPOSALS.exportNotAbsolute);
  const { record } = await store.get(dawgId);
  const { text, problem } = await store.instructions(dawgId);
  if (problem !== null) throw new DawgError("InvalidState", problem);
  const target = await exportPlace(path.resolve(folder), record.handle);
  const picture: DawgPictureInput | null =
    record.picture.kind === "drawing" && DawgPictureInputSchema.safeParse(record.picture).success
      ? (record.picture as DawgPictureInput)
      : null;
  const exported = {
    v: EXPORT_VERSION,
    export: "dawg",
    handle: record.handle,
    name: record.name,
    role: record.role,
    description: record.description,
    picture,
    tools: record.tools,
    skills: record.skills,
  };
  await writeNewFile(path.join(target, RECORD_FILE), `${JSON.stringify(exported, null, 2)}\n`);
  await writeNewFile(path.join(target, INSTRUCTIONS_FILE), text);
  return target;
}

/** The folder to write into, made when it is not there. Never one that is a link. */
async function exportPlace(folder: string, handle: string): Promise<string> {
  const info = await lstat(folder).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (info === null) {
    // Its parent must be there: a mistyped path makes nothing.
    try {
      await mkdir(folder, { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw refused(PROPOSALS.exportNoParent(shown(folder)));
      throw error;
    }
    return folder;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw refused(PROPOSALS.exportNotFolder(shown(folder)));
  }
  if ((await readdir(folder)).length === 0) return folder;
  const inside = path.join(folder, handle);
  try {
    await mkdir(inside, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) === "EEXIST") throw refused(PROPOSALS.exportTaken(shown(folder)));
    throw error;
  }
  return inside;
}

/**
 * The dawg an export folder holds, as the card shows it: someone else's text, written out, with
 * what dawg-code would refuse at each field. Nothing is made.
 */
export async function importPreview(store: DawgStore, folder: string): Promise<DawgProposal> {
  const at = path.resolve(folder);
  const info = await lstat(at).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isDirectory()) {
    throw refused(PROPOSALS.importNoFolder(shown(folder)));
  }
  const read = await readSmallFile(path.join(at, RECORD_FILE), MAX_EXPORT_BYTES);
  if (read.kind !== "ok") throw refused(PROPOSALS.importRecord(read));
  let raw: unknown;
  try {
    raw = JSON.parse(utf8(read.bytes) ?? "");
  } catch {
    throw refused(PROPOSALS.importNotJson);
  }
  const version = (raw as { v?: unknown } | null)?.v;
  if (Number.isInteger(version) && (version as number) > EXPORT_VERSION) {
    throw refused(PROPOSALS.importNewer);
  }
  const parsed = ExportSchema.safeParse(raw);
  if (!parsed.success) {
    // The first field at fault, by the format's name, never text from the file.
    const field = parsed.error.issues[0]?.path[0];
    throw refused(PROPOSALS.importShape(typeof field === "string" ? field : null));
  }
  const instructions = await readInstructions(at);
  const exported = parsed.data;
  const picture = DawgPictureInputSchema.safeParse(exported.picture);
  const given: GivenDawg = {
    name: exported.name,
    handle: exported.handle,
    role: exported.role,
    description: exported.description,
    instructions,
    tools: exported.tools,
    skills: exported.skills,
    picture: picture.success && DAWG_DRAWINGS.includes(picture.data.drawing) ? picture.data : null,
    // An import is given nothing.
    grants: [],
  };
  const listing = await store.list();
  if (listing.dawgs.length + listing.unreadable.length >= DAWG_LIMITS.dawgs) {
    throw new DawgError("InvalidState", WORDS.full);
  }
  return proposalOf(given, listing, null);
}

/** Its instructions, at most what a dawg can have; none when the file is missing. */
async function readInstructions(folder: string): Promise<string> {
  const read = await readSmallFile(
    path.join(folder, INSTRUCTIONS_FILE),
    DAWG_LIMITS.instructionsBytes,
  );
  if (read.kind === "missing") return "";
  if (read.kind !== "ok") throw refused(PROPOSALS.importInstructions(read));
  const text = utf8(read.bytes);
  if (text === null || text.includes("\0")) throw refused(PROPOSALS.importNotText);
  return text;
}
