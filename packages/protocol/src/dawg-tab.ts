/**
 * What the Dawgs tab needs beyond the dawgs themselves (Phase 6, milestone 4): the roster's
 * order, pictures the person chose, the colour a new dawg gets, and the field a refusal is about.
 * Additive to protocol version 3, beside dawgs.ts.
 *
 * - The order is the person's, for every window: ids in the order the roster shows them. A dawg
 *   that is not in it (made since, perhaps in a terminal) comes after those that are.
 * - A picture is sent as a PNG the app has drawn afresh. The engine checks it, keeps only what
 *   makes up the image, and gives back that copy; the file the person chose never reaches it.
 */
import { z } from "zod";
import { DawgRunBudgetsSchema } from "./dawg-budgets.ts";
import { DawgHopsSchema } from "./dawg-handoffs.ts";
import { DawgHostSchema } from "./dawg-host.ts";
import { DawgIdSchema, DawgSchema } from "./dawgs.ts";
import type { SubagentColor } from "./subagents.ts";

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

/** More than there can be dawgs, so an order never needs cutting. */
export const DAWG_ORDER_MAX = 100;

export const DawgSettingsSchema = z.object({
  /** The roster's order. May name dawgs that are gone, and may leave some out. */
  order: z.array(DawgIdSchema).max(DAWG_ORDER_MAX),
  /**
   * Added (milestone 6): how far a chain of handoffs reaches. 1: a run started by a handoff cannot
   * hand off again. At most 4. Absent from an older engine, which has no handoffs.
   */
  hopsPerChain: DawgHopsSchema.optional(),
  /**
   * Added (milestone 12): "Pause all". True: no run starts, for any dawg; messages stay in the
   * inboxes. Milestone 13: turning it on stops a run at work, which ends `stopped`; one that waits
   * on the person keeps its ask open. Absent from an older engine, which runs nothing by itself.
   */
  pauseAll: z.boolean().optional(),
  /**
   * Added (milestone 12): the limits on runs for every dawg that sets none of its own
   * (dawg-budgets.ts). A limit left out is dawg-code's (`DAWG_RUN_BUDGETS`).
   */
  budgets: DawgRunBudgetsSchema.optional(),
});
export type DawgSettings = z.infer<typeof DawgSettingsSchema>;

const DawgSettingsResultSchema = z.object({
  settings: DawgSettingsSchema,
  /** For a person: why the saved settings cannot be read. The defaults hold meanwhile. */
  problem: z.string().nullable(),
  /**
   * Added (milestone 16, dawg-host.ts): which process runs the dawgs' work with nobody there, and
   * whether the Mac's battery holds it back. Absent from an older engine.
   */
  host: DawgHostSchema.optional(),
});

export const DawgSettingsMethod = { params: z.object({}), result: DawgSettingsResultSchema };

/** Changes the settings given and leaves the others as they are. */
export const DawgSetSettingsMethod = {
  params: DawgSettingsSchema.partial(),
  result: DawgSettingsResultSchema,
};

// ---------------------------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------------------------

/** A picture the person chose is a square PNG this many pixels wide. */
export const DAWG_IMAGE_PIXELS = 256;
/** The PNG's size in bytes: more than those pixels can take. */
export const DAWG_IMAGE_MAX_BYTES = 512 * 1024;

/** A PNG in base64, bounded before it is looked at. */
const ImageSchema = z
  .string()
  .min(1)
  .max(Math.ceil(DAWG_IMAGE_MAX_BYTES / 3) * 4)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);

/** Puts an image in place of a dawg's picture. `dawg.update` puts a drawing back. */
export const DawgSetPictureMethod = {
  params: z.object({ dawgId: DawgIdSchema, image: ImageSchema }),
  result: z.object({ dawg: DawgSchema }),
};

/** The image a dawg has, for one whose picture is of the kind `image`. */
export const DawgPictureMethod = {
  params: z.object({ dawgId: DawgIdSchema }),
  /** Null when it has none, or when its file is not one the engine would have written. */
  result: z.object({ image: ImageSchema.nullable() }),
};

/** Among colours as many dawgs have, the first here is taken. */
const COLORS: readonly SubagentColor[] = [
  "blue",
  "green",
  "purple",
  "orange",
  "cyan",
  "pink",
  "yellow",
  "red",
];

/**
 * The colour a new dawg gets: the wanted one while no dawg has it, else the one fewest have. Red
 * comes last, being the colour of something that failed.
 */
export function freeDawgColor(
  used: readonly SubagentColor[],
  wanted?: SubagentColor | null,
): SubagentColor {
  if (wanted != null && !used.includes(wanted)) return wanted;
  const count = (color: SubagentColor) => used.filter((other) => other === color).length;
  const [color = "blue"] = [...COLORS].sort((a, b) => count(a) - count(b));
  return color;
}

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

/** The fields of a dawg a refusal can be about. */
export const DawgFieldSchema = z.enum([
  "name",
  "role",
  "description",
  "handle",
  "picture",
  "instructions",
  "tools",
  "skills",
]);
export type DawgField = z.infer<typeof DawgFieldSchema>;

/**
 * The field a refused `dawg.*` request is about, from the error's `data`, so a form can say it
 * there. Null when it is about no field, or one this version does not know.
 */
/**
 * True when a refused `dawg.delete` says the Trash could not take the dawg's folder, so nothing was
 * deleted and `forGood` may be offered. Its error's `data` is `{ notTrashed: true }`.
 */
export function dawgNotTrashed(data: unknown): boolean {
  return (data as { notTrashed?: unknown } | null | undefined)?.notTrashed === true;
}

export function refusedDawgField(data: unknown): DawgField | null {
  const field = (data as { field?: unknown } | null | undefined)?.field;
  const parsed = DawgFieldSchema.safeParse(field);
  return parsed.success ? parsed.data : null;
}
