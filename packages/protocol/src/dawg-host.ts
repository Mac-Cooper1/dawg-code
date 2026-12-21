/**
 * Which process runs the dawgs' work with nobody there (Phase 6, milestone 16; the spec's "Working
 * with no window"), and what holds it back besides "Pause all". Additive to protocol version 3: an
 * optional field of `dawg.settings`'s answer (dawg-tab.ts), absent from an older engine.
 *
 * - **One host.** Only the process holding `dawgs/host.lock` walks the inboxes and starts runs: the
 *   app, or `dawg dawgs host` in a terminal. Any process may still open a chat or leave a message.
 * - **On battery.** With "Pause on battery" on (a setting of the app's), nothing starts by itself
 *   while the Mac runs on battery. A run already at work goes on, and the person's own chats are
 *   untouched. It is a hold of its own, never "Pause all".
 */
import { z } from "zod";

/** What kind of process holds the lock, as it said when it took it. */
export const DawgHostKindSchema = z.enum(["app", "terminal", "other"]);
export type DawgHostKind = z.infer<typeof DawgHostKindSchema>;

/** Another live process that runs the dawgs' work with nobody there. */
export const DawgHostHolderSchema = z.object({
  pid: z.number().int().nonnegative(),
  /** The Mac's name, as the lock says it: someone else's words to a client, written out there. */
  host: z.string().max(256),
  /** When it took the lock, as an ISO time. */
  since: z.string().max(64),
  by: DawgHostKindSchema,
  /**
   * The lock file, for the person to delete when no such process runs: its process id was reused,
   * or the Mac was renamed since it died, and nothing takes the lock over by itself then.
   */
  lock: z.string().min(1).max(4096),
});
export type DawgHostHolder = z.infer<typeof DawgHostHolderSchema>;

export const DawgHostSchema = z.object({
  /** This engine runs the dawgs' work with nobody there: it holds `dawgs/host.lock`. */
  here: z.boolean(),
  /** The live process that does, when another does; null when none does, or this one. */
  holder: DawgHostHolderSchema.nullable(),
  /**
   * For a person: why no process can hold the lock, when something other than a lock is in its
   * place; no run starts by itself meanwhile. Null otherwise.
   */
  problem: z.string().max(5000).nullable(),
  /** The Mac runs on battery and "Pause on battery" is on: no run starts by itself. */
  onBattery: z.boolean(),
});
export type DawgHost = z.infer<typeof DawgHostSchema>;
