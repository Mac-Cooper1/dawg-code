/**
 * The compatibility report the diagnostics export includes, read from the app's own data root.
 * The report finds the plugins dawg installed under that root; without it, compat falls back to
 * `~/.dawg`, so with DAWG_HOME set the export listed the plugins of the person's real profile
 * instead of the ones this app uses.
 */
import type { CompatItem } from "@dawg/protocol";

export function compatReportSource(paths: {
  homeDir: string;
  /** `$DAWG_HOME`, else `~/.dawg` (paths.ts). */
  dataRoot: string;
}): (projectDir: string | null) => Promise<{ items: CompatItem[] }> {
  return async (projectDir) =>
    (await import("@dawg/compat")).buildCompatReport({
      projectDir,
      homeDir: paths.homeDir,
      storeRoot: paths.dataRoot,
    });
}
