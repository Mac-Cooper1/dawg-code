/**
 * Grants (Phase 6, milestone 3; the spec's "Confinement"): what a dawg may touch beside its own
 * folder. A dawg works in its home and reads its memory; everything else is the person's to give,
 * one grant at a time, and to take back. Additive to protocol version 3: two methods, and
 * `grants` on `dawg.get`'s answer (dawgs.ts).
 *
 * - A folder is granted for reading, or for reading and writing (`write`). It is kept by its real
 *   path. The engine refuses `/`, a whole home folder, `~/Library`, the folders that keep
 *   credentials, dawg-code's data folder, anything inside those, and anything that holds one.
 * - A host is a name or `*.name`, never an address on this Mac or a private network. Its commands
 *   may reach it through the sandbox, and WebFetch reaches it without asking.
 * - An MCP server is one the person set up for themselves (`~/.dawg/mcp.json`). It runs outside the
 *   sandbox with the person's own access, so granting it grants all it can do.
 * - Added (milestone 6): a handoff. The dawg may hand work to one teammate, or to every one
 *   (dawg-handoffs.ts). The first handoff with none asks the person on the spot.
 *
 * A refusal is an `InvalidParams` error whose message says why, for a person. Granting what is
 * granted already, or taking back what is not, changes nothing and is no error.
 */
import { z } from "zod";
import { DawgHandoffGrantParamsSchema } from "./dawg-handoffs.ts";
import { DawgGrantsSchema, DawgIdSchema } from "./dawgs.ts";

export const DawgGrantSchema = z.discriminatedUnion("kind", [
  /** Absolute. `write`: reading and writing; absent or false, reading only. */
  z.object({
    kind: z.literal("folder"),
    path: z.string().min(1).max(4096),
    write: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("host"), host: z.string().min(1).max(260) }),
  z.object({ kind: z.literal("mcp"), server: z.string().min(1).max(200) }),
  /** Added (milestone 6): it may hand work to this dawg, or to every one (`"all"`). */
  DawgHandoffGrantParamsSchema,
]);
export type DawgGrant = z.infer<typeof DawgGrantSchema>;

const GrantParamsSchema = z.object({ dawgId: DawgIdSchema, grant: DawgGrantSchema });
const GrantResultSchema = z.object({ grants: DawgGrantsSchema });

/** Gives a dawg one grant. A folder granted for reading and given again with `write` gains it. */
export const DawgGrantMethod = { params: GrantParamsSchema, result: GrantResultSchema };

/**
 * Takes one back, at once: its open chats stop using it from their next call. A folder with
 * `write` keeps reading and loses writing; without, it goes. A broken folder is named by the path
 * `grants` shows.
 */
export const DawgRevokeMethod = { params: GrantParamsSchema, result: GrantResultSchema };
