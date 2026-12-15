/**
 * Moves a deleted dawg's folder to the Trash (Phase 6, milestone 4). The engine runs in a process
 * of its own and has no Trash, so it asks main (shared/engine-host-messages.ts, `dawg-trash`).
 *
 * It asks by the dawg's id, never by a path: main works the folder out from its own data root and
 * moves nothing else. The folder goes whole and under its own name, so Finder's "Put Back" brings
 * the dawg back with its chats and its memory.
 *
 * A test never reaches the person's Trash: with the end-to-end tests' model server set, or the
 * mock engine running, the folder goes to `trash/` in the test's own data root. `DAWG_ENGINE=real`
 * (the default spelled out) is the person's own app, and their Trash.
 */
import { lstat, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { HostToMainSchema, type MainToHost } from "../shared/engine-host-messages.ts";

export interface DawgTrashOptions {
  dataRoot: string;
  env: Record<string, string | undefined>;
  /** `shell.trashItem`. */
  trashItem(file: string): Promise<void>;
  log(message: string): void;
}

/** Answers the engine host's `dawg-trash`; null for every other message. */
export function createDawgTrash(options: DawgTrashOptions) {
  const { dataRoot, env } = options;
  const testing = (env.DAWG_TEST_SERVER_URL ?? "") !== "" || env.DAWG_ENGINE === "mock";
  const take = async (file: string): Promise<void> => {
    if (!testing) return options.trashItem(file);
    const trash = path.join(dataRoot, "trash");
    await mkdir(trash, { recursive: true, mode: 0o700 });
    await rename(file, path.join(trash, path.basename(file)));
  };

  return async (raw: unknown): Promise<MainToHost | null> => {
    const parsed = HostToMainSchema.safeParse(raw);
    if (!parsed.success || parsed.data.type !== "dawg-trash") return null;
    const { requestId, dawgId } = parsed.data;
    try {
      const folder = path.join(dataRoot, "dawgs", dawgId);
      if (!(await lstat(folder)).isDirectory()) throw new Error("it is not a folder");
      await take(folder);
      return { type: "dawg-trashed", requestId, ok: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      options.log(`Could not move the dawg ${dawgId} to the Trash: ${reason}`);
      return { type: "dawg-trashed", requestId, ok: false };
    }
  };
}
