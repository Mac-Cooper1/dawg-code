/**
 * Whether this copy of dawg-code may check for updates at all. Squirrel.Mac checks a downloaded
 * update's code signature against the running app's, so it refuses an unsigned app; and nothing
 * in a checkout, a test or an unsigned build should ever reach the network for an update. The
 * updater starts only when every answer here is yes:
 *
 * 1. macOS, and a packaged app (`app.isPackaged`);
 * 2. not started by a test: Playwright launches Electron with a remote-debugging switch, and the
 *    end-to-end specs set `DAWG_TEST_SERVER_URL` or `DAWG_ENGINE` (packaged.spec.ts sets both);
 * 3. signed with a Developer ID: `codesign --verify --strict` accepts the bundle, and
 *    `codesign --display` names a team (an ad-hoc or linker signature has none);
 * 4. in an Applications folder, where it can replace itself (not a disk image or a download
 *    folder macOS runs it from a copy of).
 *
 * The codesign checks run only after the cheap ones pass, each with a time limit, with argv lists
 * and the bundle's absolute path from Electron, never a shell.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import type { UpdateUnsupported } from "../../shared/updates.ts";

export interface CodesignResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface SupportInput {
  /** `process.platform`. */
  platform: string;
  /** `app.isPackaged`. */
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
  /** `app.commandLine.hasSwitch`. */
  hasSwitch(name: string): boolean;
  /** `app.isInApplicationsFolder()`. */
  inApplicationsFolder(): boolean;
  /** The running .app bundle (from `app.getPath("exe")`, see `bundleOf`). */
  bundlePath: string;
  /** Runs /usr/bin/codesign with these arguments. Default: `runCodesign`. */
  codesign?(args: string[]): Promise<CodesignResult>;
}

/** Switches Playwright (and Chromium's own tooling) launch Electron with. */
export const AUTOMATION_SWITCHES = ["remote-debugging-port", "remote-debugging-pipe", "inspect"];

/** Variables only the end-to-end tests set; a packaged app ignores them otherwise. */
export const TEST_VARIABLES = ["DAWG_TEST_SERVER_URL", "DAWG_ENGINE"];

const CODESIGN = "/usr/bin/codesign";
const CODESIGN_TIMEOUT_MS = 30_000;

/** The .app bundle an executable at `Contents/MacOS/<name>` belongs to. */
export function bundleOf(executable: string): string {
  return path.resolve(executable, "..", "..", "..");
}

/** Runs codesign with an argv list, a time limit and bounded output. */
export function runCodesign(args: string[]): Promise<CodesignResult> {
  return new Promise((resolve) => {
    execFile(
      CODESIGN,
      args,
      { timeout: CODESIGN_TIMEOUT_MS, maxBuffer: 256 * 1024, env: { LC_ALL: "C" } },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : typeof error.code === "number"
              ? error.code
              : (null as number | null);
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/**
 * The team a signature names, from `codesign --display --verbose=2` (which prints to standard
 * error): null for an unsigned, ad-hoc or linker-signed bundle.
 */
export function teamIdentifier(display: string): string | null {
  const team = /^TeamIdentifier=(.+)$/m.exec(display)?.[1]?.trim() ?? "";
  if (team === "" || team === "not set") return null;
  return /^[A-Z0-9]{10}$/.test(team) ? team : null;
}

/** Whether the bundle carries a valid Developer ID signature. */
export async function hasDeveloperIdSignature(
  bundlePath: string,
  codesign: (args: string[]) => Promise<CodesignResult> = runCodesign,
): Promise<boolean> {
  if (!path.isAbsolute(bundlePath) || !bundlePath.endsWith(".app")) return false;
  const verify = await codesign(["--verify", "--strict", bundlePath]);
  if (verify.code !== 0) return false;
  const display = await codesign(["--display", "--verbose=2", bundlePath]);
  if (display.code !== 0) return false;
  const text = `${display.stderr}\n${display.stdout}`;
  return teamIdentifier(text) !== null && /^Authority=Developer ID Application: /m.test(text);
}

/** Null when this copy may check for updates; otherwise why not. */
export async function updateSupport(input: SupportInput): Promise<UpdateUnsupported | null> {
  if (input.platform !== "darwin") return "platform";
  if (!input.isPackaged) return "development";
  if (AUTOMATION_SWITCHES.some((name) => input.hasSwitch(name))) return "test";
  if (TEST_VARIABLES.some((name) => (input.env[name] ?? "") !== "")) return "test";
  if (!(await hasDeveloperIdSignature(input.bundlePath, input.codesign ?? runCodesign))) {
    return "unsigned";
  }
  if (!input.inApplicationsFolder()) return "not-in-applications";
  return null;
}
