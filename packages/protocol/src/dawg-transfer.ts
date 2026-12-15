/**
 * A dawg as files (Phase 6, milestone 9; the spec's "Export and import"). Additive to protocol
 * version 3: two methods.
 *
 * An export is a folder with the record and the instructions: `dawg.json` and `INSTRUCTIONS.md`.
 * Never its memory, chats, home, grants, rules, budgets or mode. An import is someone else's text,
 * so it goes through the same card as a dawg's suggestion (dawg-proposals.ts): `dawg.importPreview`
 * reads the folder and answers with the proposal, written out, and only the person's yes makes it,
 * with `dawg.create` and the fields as they left them. It starts in `default` mode with nothing
 * granted.
 */
import { z } from "zod";
import { DawgProposalSchema } from "./dawg-proposals.ts";
import { DawgIdSchema } from "./dawgs.ts";

/** An absolute path on this Mac, as the person chose it. */
const FolderSchema = z.string().min(1).max(4096);

/**
 * Writes the dawg into `folder` when that is missing or empty; when it holds files already, into
 * a new folder inside it named after the dawg's handle. Answers with the folder written.
 */
export const DawgExportMethod = {
  params: z.object({ dawgId: DawgIdSchema, folder: FolderSchema }),
  result: z.object({ folder: z.string() }),
};

/**
 * Reads a folder `dawg.export` wrote, bounded and without following a link, and answers with the
 * dawg it holds as the card shows it. `by` is null and `grants` empty. Nothing is made.
 */
export const DawgImportPreviewMethod = {
  params: z.object({ folder: FolderSchema }),
  result: z.object({ proposal: DawgProposalSchema }),
};
