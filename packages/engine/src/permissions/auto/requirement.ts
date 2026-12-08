/**
 * What auto mode needs before a session may enter it: the sandbox on and able to run here, and
 * no setting that turns auto mode off. The words are the person's: each says what to do.
 */
import type { Settings } from "@dawg/compat";

export interface SandboxAvailabilityLike {
  available: boolean;
  reason: string | null;
}

/** Null while the sandbox is on and can run; otherwise why not, as one or two sentences. */
export function autoModeSandboxProblem(
  settings: Pick<Settings, "sandbox">,
  availability: () => SandboxAvailabilityLike,
): string | null {
  if (settings.sandbox?.enabled !== true) return "The sandbox is off.";
  const a = availability();
  if (a.available) return null;
  const why = (a.reason ?? "it is not available").trim().replace(/\.$/, "");
  return `The sandbox cannot run here: ${why}.`;
}

/** Why a session cannot enter auto mode now; null when it can. */
export function autoModeRefusal(
  settings: Pick<Settings, "sandbox" | "autoMode">,
  availability: () => SandboxAvailabilityLike,
): string | null {
  if (settings.autoMode?.disabled === true) {
    return "Auto mode is turned off by permissions.disableAutoMode.";
  }
  const problem = autoModeSandboxProblem(settings, availability);
  if (problem === null) return null;
  return `Auto mode needs the sandbox on and working. ${problem} Turn the sandbox on (Settings → Permissions in the app, or "sandbox": { "enabled": true } in your settings), then choose auto mode again.`;
}
