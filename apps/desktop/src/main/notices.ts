/**
 * dawg-code → "Third-party notices": the licences of everything the app ships, the file
 * scripts/generate-notices.ts writes when the app is packaged. Opened with the system's viewer
 * for text (TextEdit unless the person chose another), never from the network.
 *
 * The viewer gets a read-only copy in the temporary folder, not the file inside the app: a text
 * editor that saves (TextEdit saves on its own) would otherwise change the app's bundle and
 * break its signature.
 *
 * Kept free of Electron so it is unit-tested; index.ts passes `shell.openPath` and a dialog.
 */
import { chmod, copyFile, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** The menu item's id (menu.ts). It works with no window open. */
export const THIRD_PARTY_NOTICES_ACTION = "app.thirdPartyNotices";

export const NOTICES_FILE_NAME = "THIRD-PARTY-NOTICES.txt";

/**
 * Where the notices are: beside app.asar when packaged, and in a checkout where
 * `pnpm --filter @dawg/desktop notices` (and packaging) writes them, apps/desktop/dist/stage
 * (main runs from out/main).
 */
export function noticesFile(isPackaged: boolean, resourcesDir: string, mainDir: string): string {
  return isPackaged
    ? path.join(resourcesDir, NOTICES_FILE_NAME)
    : path.resolve(mainDir, "..", "..", "dist", "stage", NOTICES_FILE_NAME);
}

export interface ShowNoticesDeps {
  /** From `noticesFile`. */
  file: string;
  isPackaged: boolean;
  /**
   * Where the read-only copy goes. Defaults to the temporary folder, as Node finds it (TMPDIR,
   * which macOS sets for every app; Electron's own "temp" path ignores it).
   */
  tempDir?: string;
  /** `shell.openPath`: an empty string when the file opened, else what went wrong. */
  openPath(file: string): Promise<string>;
  /** Tells the person why nothing opened. */
  showMessage(message: string, detail: string): void;
}

/** Opens a read-only copy of the notices; answers the copy's path, or null when none opened. */
export async function showThirdPartyNotices(deps: ShowNoticesDeps): Promise<string | null> {
  try {
    await stat(deps.file);
  } catch {
    deps.showMessage(
      "The third-party notices are not here.",
      deps.isPackaged
        ? `${deps.file} is missing, so this copy of dawg-code is incomplete. Download it again.`
        : "They are written when the app is packaged. To write them for this checkout, run " +
            "`pnpm --filter @dawg/desktop notices` from the repository.",
    );
    return null;
  }
  try {
    const dir = path.join(deps.tempDir ?? tmpdir(), "dawg-code-notices");
    await mkdir(dir, { recursive: true });
    const copy = path.join(dir, NOTICES_FILE_NAME);
    // The last copy is read-only: remove it rather than write through it.
    await rm(copy, { force: true });
    await copyFile(deps.file, copy);
    await chmod(copy, 0o444);
    const problem = await deps.openPath(copy);
    if (problem !== "") {
      deps.showMessage("The third-party notices could not be opened.", problem);
      return null;
    }
    return copy;
  } catch (error) {
    deps.showMessage(
      "The third-party notices could not be opened.",
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}
