/**
 * Shift+Tab at the prompt of interactive `dawg` (Phase 5, round 7): it cycles the permission
 * mode, as documented (code.claude.com/docs/en/permission-modes): default, acceptEdits, plan,
 * then auto, then back to default. Bypass is never in the cycle; a session in it, or in dontAsk,
 * goes to default. Auto mode needs the sandbox on and working: when the session refuses it, the
 * person is told why, the mode stays, and the next press goes on past auto.
 */
import type { PermissionMode } from "@dawg/protocol";

export const MODE_CYCLE: readonly PermissionMode[] = ["default", "acceptEdits", "plan", "auto"];

/** The mode after `mode`; `skipAuto` passes over auto (it was just refused). */
export function nextCliMode(mode: PermissionMode, skipAuto = false): PermissionMode {
  const cycle = skipAuto ? MODE_CYCLE.filter((m) => m !== "auto") : MODE_CYCLE;
  const at = cycle.indexOf(mode);
  if (at === -1) return "default";
  return cycle[(at + 1) % cycle.length] as PermissionMode;
}

/** Said when a session enters auto mode. */
export const AUTO_MODE_NOTE =
  "(auto mode is experimental: a safety check on your model decides calls you would otherwise be asked about, and asks you whenever it is unsure. Its accuracy is not measured yet. Shift+Tab to leave it.)";

/** Cycles a session's mode; returns what to say, or null when the mode changed. */
export async function cycleMode(input: {
  mode: PermissionMode;
  skipAuto: boolean;
  setMode(mode: PermissionMode): Promise<unknown>;
}): Promise<{ next: PermissionMode; refused: string | null }> {
  const next = nextCliMode(input.mode, input.skipAuto);
  try {
    await input.setMode(next);
    return { next, refused: null };
  } catch (error) {
    return { next, refused: error instanceof Error ? error.message : String(error) };
  }
}
