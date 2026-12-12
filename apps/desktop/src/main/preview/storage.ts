/**
 * Round 9: where the preview keeps each project's cookies and storage between launches
 * (`<data root>/preview/<hash>`, one folder per project, policy.ts), under the person's
 * "Keep cookies after quitting" (Preview pane, ⋯). The choice holds for the whole run, since a
 * page's session cannot move between disk and memory once it is open; when it is off at launch,
 * what earlier runs kept is removed before any page opens.
 */
import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { partitionPath } from "./policy.ts";

export interface PreviewStorage {
  /** At launch, before any page opens: reads the choice, and clears kept data when it is off. */
  prepare(): Promise<void>;
  /** The project's folder for `session.fromPath` (made, private), or null for memory only. */
  pathFor(projectDir: string): string | null;
}

export function createPreviewStorage(options: {
  root: string;
  keep(): Promise<boolean>;
  log(message: string): void;
}): PreviewStorage {
  let keep = true;
  return {
    async prepare() {
      keep = await options.keep().catch(() => true);
      if (keep) return;
      await rm(options.root, { recursive: true, force: true }).catch((error: unknown) => {
        options.log(
          `Could not remove the preview's kept site data: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    },
    pathFor(projectDir) {
      if (!keep) return null;
      const folder = partitionPath(options.root, projectDir);
      // Chromium makes its folders inside, not this one or its parents.
      try {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
      } catch (error) {
        options.log(
          `Could not make the preview's site data folder, so it is kept in memory: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      }
      return folder;
    },
  };
}
