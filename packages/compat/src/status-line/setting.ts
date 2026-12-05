/**
 * The `statusLine` setting (code.claude.com/docs/en/statusline, "Manually configure a status
 * line"): `{ "type": "command", "command": "...", "padding": 2, "refreshInterval": 5,
 * "hideVimModeIndicator": true }` in any settings file. The highest-precedence file with a usable
 * one wins. `disableAllHooks: true`, read after precedence as for hooks, turns it off.
 */
import type { CompatSource } from "@dawg/protocol";
import { readSettingsObjects, type SettingsFolders } from "../internal/settings-json.ts";

/** The fields the docs list. */
export const STATUS_LINE_KEYS: readonly string[] = [
  "type",
  "command",
  "padding",
  "refreshInterval",
  "hideVimModeIndicator",
];

/**
 * The longest `refreshInterval` dawg keeps, in seconds: an hour. A larger number would pass a
 * timer's limit (about 24.8 days), and Node then fires it about every millisecond.
 */
export const STATUS_LINE_MAX_REFRESH_SECONDS = 3600;

/** One file's `statusLine`, read. */
export interface StatusLineConfig {
  /** The shell command; empty when it is invalid. */
  command: string;
  /** Extra spaces before the text, in characters (documented default 0). */
  padding: number;
  /** Seconds between runs on a timer as well as on events; null for events only. */
  refreshInterval: number | null;
  /** `hideVimModeIndicator` as written; dawg has no vim mode, so it changes nothing. */
  hideVimModeIndicator: boolean;
  source: CompatSource;
  status: "loaded" | "partly-supported" | "invalid";
  notes: string[];
}

export interface StatusLineSetting {
  /** The status line sessions run; null when none is set, all are invalid, or it is off. */
  active: StatusLineConfig | null;
  /** Every file's `statusLine`, highest precedence first. */
  all: StatusLineConfig[];
  /** The file whose `disableAllHooks: true` turns it off; null when it may run. */
  disabledBy: CompatSource | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads one `statusLine` value. Never throws; every fault becomes a note. */
export function parseStatusLine(value: unknown, source: CompatSource): StatusLineConfig {
  const config: StatusLineConfig = {
    command: "",
    padding: 0,
    refreshInterval: null,
    hideVimModeIndicator: false,
    source,
    status: "loaded",
    notes: [],
  };
  const invalid = (note: string): StatusLineConfig => ({
    ...config,
    command: "",
    status: "invalid",
    notes: [note],
  });
  if (!isPlainObject(value)) return invalid("statusLine is not an object, so it is ignored.");
  const notes: string[] = [];
  let partly = false;
  if (value.type === undefined) {
    notes.push('It has no type; it is run as type "command".');
    partly = true;
  } else if (value.type !== "command") {
    return invalid(
      `Its type is ${JSON.stringify(value.type)}; only "command" is documented, so it is ignored.`,
    );
  }
  if (typeof value.command !== "string" || value.command.trim() === "") {
    return invalid("It has no command, so there is nothing to run.");
  }
  config.command = value.command.trim();
  if (value.padding !== undefined) {
    if (typeof value.padding === "number" && Number.isFinite(value.padding) && value.padding >= 0) {
      config.padding = Math.min(Math.floor(value.padding), 40);
    } else {
      notes.push("padding is not a number of characters, so it is taken as 0.");
      partly = true;
    }
  }
  if (value.refreshInterval !== undefined && value.refreshInterval !== null) {
    const seconds = value.refreshInterval;
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      notes.push("refreshInterval is not a number of seconds, so it runs on events only.");
      partly = true;
    } else if (seconds < 1) {
      notes.push("refreshInterval is below the minimum of 1 second, so it is taken as 1.");
      config.refreshInterval = 1;
    } else if (seconds > STATUS_LINE_MAX_REFRESH_SECONDS) {
      notes.push(
        `refreshInterval is above dawg's maximum of ${STATUS_LINE_MAX_REFRESH_SECONDS} seconds, so it is taken as ${STATUS_LINE_MAX_REFRESH_SECONDS}.`,
      );
      config.refreshInterval = STATUS_LINE_MAX_REFRESH_SECONDS;
    } else {
      config.refreshInterval = seconds;
    }
  }
  if (value.hideVimModeIndicator !== undefined) {
    if (typeof value.hideVimModeIndicator === "boolean") {
      config.hideVimModeIndicator = value.hideVimModeIndicator;
      if (value.hideVimModeIndicator) {
        notes.push("hideVimModeIndicator changes nothing: dawg has no vim mode.");
      }
    } else {
      notes.push("hideVimModeIndicator is not true or false, so it is ignored.");
      partly = true;
    }
  }
  const unknown = Object.keys(value).filter((key) => !STATUS_LINE_KEYS.includes(key));
  if (unknown.length > 0) {
    notes.push(`Ignored fields: ${unknown.join(", ")}.`);
    partly = true;
  }
  return { ...config, status: partly ? "partly-supported" : "loaded", notes };
}

/** Reads `statusLine` and `disableAllHooks` from every settings file that applies. Never throws. */
export async function readStatusLineSetting(folders: SettingsFolders): Promise<StatusLineSetting> {
  const all: StatusLineConfig[] = [];
  let disabledBy: CompatSource | null = null;
  let decided = false;
  for (const file of await readSettingsObjects(folders)) {
    const data = file.data;
    if (data === null) continue;
    // The first file that sets disableAllHooks decides (hooks docs, "Disable or remove hooks").
    if (!decided && typeof data.disableAllHooks === "boolean") {
      decided = true;
      if (data.disableAllHooks) disabledBy = file.source;
    }
    if (data.statusLine !== undefined) all.push(parseStatusLine(data.statusLine, file.source));
  }
  const usable = all.find((config) => config.status !== "invalid") ?? null;
  return { active: disabledBy === null ? usable : null, all, disabledBy };
}
