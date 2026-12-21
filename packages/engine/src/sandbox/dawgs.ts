/**
 * What keeps sandboxed commands from the dawgs' records (Phase 6, milestone 1), in every session:
 * the same files the permission check protects (../permissions/dawgs.ts), closed to writing here
 * even where the session's folders or settings would open them.
 *
 * A session that works elsewhere has nothing to write in `<data root>/dawgs`, so the whole folder is
 * closed: a file-by-file list could not stop a command from building a dawg in a folder of its own
 * and moving it into place. A session that works inside a dawg's folder (its home) must write
 * there, so each dawg's files are closed one by one, and with them the moving of the folders they
 * are in. Such a session is given its home to write in, and not the folder all the dawgs are in.
 */
import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";

const IN_A_DAWG = [
  "dawg.json",
  "INSTRUCTIONS.md",
  "jobs.json",
  // Milestone 15: the lock the jobs are written under.
  "jobs.json.lock",
  "picture.png",
  "activity.jsonl",
  // Milestone 13: which reports the person has read.
  "activity-read.json",
  // Milestone 17: where its copies came from, and so where a branch is brought.
  "clones.json",
];
/**
 * Milestone 5: what changed in its memory, kept so the dawg cannot forge, hide or undo it.
 * Milestone 12: and its inbox, so it cannot leave itself work that runs with nobody watching.
 */
const KEPT_FOLDERS = ["memory-changes", "inbox"];
// Milestone 18: and which watch commands run, so none can hide what it leaves running.
const BESIDE_THEM = [
  "ABOUT.md",
  "host.lock",
  "settings.json",
  "watching.json",
  "watching.json.lock",
];
/** Milestone 14 (second look): the records of chains of handoffs, which no dawg may give more. */
const CHAINS = "chains";
/** Far more dawgs and group chats than there can be. */
const MAX_FOLDERS = 200;

function realOr(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

function folders(dir: string): string[] {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries
      .flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))
      .slice(0, MAX_FOLDERS);
  } catch {
    return [];
  }
}

/** The write denies for the dawgs of a data root, given where the session's commands may write. */
export function dawgWriteEntries(
  dataRoot: string,
  workingDirectories: readonly string[],
): (string | { path: string; literal: true })[] {
  const dir = path.join(realOr(dataRoot), "dawgs");
  const literal = (p: string) => ({ path: p, literal: true }) as const;
  const inside = workingDirectories.some((working) => realOr(working).startsWith(`${dir}/`));
  if (!inside) return [literal(dir)];
  const groups = path.join(dir, "groups");
  const chains = path.join(dir, CHAINS);
  return [
    ...BESIDE_THEM.map((name) => literal(path.join(dir, name))),
    literal(chains),
    path.join(chains, "**"),
    ...folders(dir)
      .filter((id) => id !== "groups" && id !== CHAINS)
      .flatMap((id) => IN_A_DAWG.map((name) => literal(path.join(dir, id, name)))),
    ...folders(dir)
      .filter((id) => id !== "groups" && id !== CHAINS)
      .flatMap((id) =>
        KEPT_FOLDERS.flatMap((name) => {
          const kept = path.join(dir, id, name);
          return [literal(kept), path.join(kept, "**")];
        }),
      ),
    ...folders(groups).map((id) => literal(path.join(groups, id, "group.json"))),
  ];
}
