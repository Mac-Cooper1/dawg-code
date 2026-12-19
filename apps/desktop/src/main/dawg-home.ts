/**
 * "Reveal in Finder" for a dawg's home (Phase 6, milestone 17). The window names the dawg by its
 * id, never a path: main works the folder out from its own data root, and shows it only when it is
 * a folder there, not a link a command put in its place. Finder selects it, and never opens it
 * (review): a folder the dawg writes could be made to look like an app, which opening would start.
 *
 * A test never opens Finder: with the end-to-end tests' model server set, or the mock engine
 * running, it is only said in the log.
 */
import { lstat } from "node:fs/promises";
import path from "node:path";

export interface DawgHomeOptions {
  dataRoot: string;
  env: Record<string, string | undefined>;
  /** `shell.showItemInFolder`: shows it selected in its folder, and opens nothing. */
  showItem(folder: string): void;
  log(message: string): void;
}

const DAWG_ID = /^d-[0-9a-z]{8}$/;

export function createRevealDawgHome(options: DawgHomeOptions) {
  const { dataRoot, env } = options;
  const testing = (env.DAWG_TEST_SERVER_URL ?? "") !== "" || env.DAWG_ENGINE === "mock";
  return async (dawgId: string): Promise<void> => {
    if (!DAWG_ID.test(dawgId)) throw new Error("There is no such dawg.");
    const home = path.join(dataRoot, "dawgs", dawgId, "home");
    const info = await lstat(home).catch(() => null);
    if (info === null || !info.isDirectory()) {
      throw new Error("Its folder is not there yet: it is made the first time it works.");
    }
    if (testing) {
      options.log(`Would show ${home} in Finder.`);
      return;
    }
    options.showItem(home);
  };
}
