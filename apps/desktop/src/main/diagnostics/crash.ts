/**
 * Crash reports, kept on this Mac (Phase 5, Part A, "Diagnostics"): Electron's crash reporter
 * writes a minidump for main, the windows and the engine host into `<data root>/crashes`, and
 * uploads nothing. The folder is set before the reporter starts, so nothing goes to Electron's
 * default under Application Support. Export diagnostics offers the dumps (export.ts).
 *
 * Electron's own `logs` path is moved under the data root too (`<data root>/logs`), so nothing
 * that asks for it makes `~/Library/Logs/dawg-code`.
 */
import path from "node:path";
import type { CrashReporterStartOptions } from "electron";

export function crashDumpsDir(dataRoot: string): string {
  return path.join(dataRoot, "crashes");
}

export interface CrashReporterDeps {
  /** `app.setPath`. */
  setPath(name: "crashDumps", value: string): void;
  /** `app.setAppLogsPath`. */
  setAppLogsPath(value: string): void;
  /** `crashReporter.start`. */
  start(options: CrashReporterStartOptions): void;
}

/** What the reporter is started with: saved here, never sent. */
export const CRASH_REPORTER_OPTIONS: CrashReporterStartOptions = {
  productName: "dawg-code",
  uploadToServer: false,
};

/**
 * Points Electron's crash dumps and logs at the data root, then starts the reporter. Call it
 * before the app is ready, as early as main can. Never throws: the app runs without crash
 * reports rather than not at all.
 */
export function startLocalCrashReports(
  deps: CrashReporterDeps,
  dataRoot: string,
  logsDir: string,
  log: (message: string) => void,
): void {
  try {
    deps.setAppLogsPath(logsDir);
  } catch (error) {
    log(`Could not move Electron's logs folder: ${messageOf(error)}`);
  }
  try {
    deps.setPath("crashDumps", crashDumpsDir(dataRoot));
    deps.start(CRASH_REPORTER_OPTIONS);
  } catch (error) {
    log(`Crash reports are off: ${messageOf(error)}`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
