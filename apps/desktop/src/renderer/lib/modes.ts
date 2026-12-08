/** Permission modes and effort levels as the UI names them. */
import type { PermissionMode } from "@dawg/protocol";

/** Colour family of the mode pill. */
export type ModeTone = "neutral" | "accent" | "blue" | "amber" | "red";

export interface ModeInfo {
  label: string;
  description: string;
  tone: ModeTone;
  /** Round 7: shown beside the label where the mode is chosen ("Experimental"). */
  badge?: string;
}

export const MODE_INFO: Record<PermissionMode, ModeInfo> = {
  default: {
    label: "Ask first",
    description: "Asks before every edit and command",
    tone: "neutral",
  },
  acceptEdits: {
    label: "Accept edits",
    description: "Edits apply; commands still ask",
    tone: "accent",
  },
  plan: { label: "Plan", description: "Reads and plans; changes nothing", tone: "blue" },
  // Round 7: a safety check on the model answers what would otherwise ask; needs the sandbox.
  auto: {
    label: "Auto",
    description: "A safety check lets calls you asked for run; the rest ask. Needs the sandbox",
    tone: "amber",
    badge: "Experimental",
  },
  dontAsk: {
    label: "Don’t ask",
    description: "Only what rules allow; the rest is refused",
    tone: "amber",
  },
  bypassPermissions: {
    label: "Bypass",
    description: "Everything runs without asking",
    tone: "red",
  },
};

/** Order in the mode menu. */
export const MODE_ORDER: readonly PermissionMode[] = [
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions",
];

/**
 * Shift+Tab cycles through these, as documented (code.claude.com/docs/en/permission-modes):
 * auto comes after plan. The other modes are reached from the menu only.
 */
export const MODE_CYCLE: readonly PermissionMode[] = ["default", "acceptEdits", "plan", "auto"];

/** The mode after `mode`; `skipAuto` passes over auto (it was just refused). */
export function nextMode(mode: PermissionMode, skipAuto = false): PermissionMode {
  const cycle = skipAuto ? MODE_CYCLE.filter((m) => m !== "auto") : MODE_CYCLE;
  const index = cycle.indexOf(mode);
  return cycle[(index + 1) % cycle.length] ?? "default";
}

/**
 * Round 7: the line the app shows wherever auto mode is chosen. Its accuracy comes from a run of
 * the labelled set on the reference Mac, which has not happened yet: no number until it has.
 */
export const AUTO_MODE_NOTE =
  "a safety check on your model decides the calls you would otherwise be asked about: it lets through what you asked for and asks you whenever it is unsure. It needs the sandbox on. Its accuracy is not measured yet.";

/** Descriptions for effort levels a model may report. Unknown levels show no description. */
export const EFFORT_INFO: Record<string, string> = {
  minimal: "Barely thinks; for trivial edits",
  low: "Quickest; for small, clear edits",
  medium: "Faster replies, still plans ahead",
  high: "Thinks it through; good default for real work",
  xhigh: "Thinks longest; best for hard bugs",
  max: "No limit on thinking",
};
