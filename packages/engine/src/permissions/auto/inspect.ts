/**
 * What `dawg auto-mode` shows of auto mode's rules (code.claude.com/docs/en/auto-mode-config,
 * "Inspect the defaults and your effective config"): the four lists under the names settings
 * files give them, the entries the person wrote themselves, and rules picked by their label.
 * The rules are the ones the check judges by (defaults.ts); nothing here restates them.
 */
import type { AutoModeSettings } from "@dawg/compat";
import { type AutoModeLists, DEFAULTS_MARKER } from "./defaults.ts";

/**
 * Each list's name in settings files and the docs, and its field here, in the order the docs
 * print the lists.
 */
export const AUTO_MODE_LIST_KEYS = [
  ["allow", "allow"],
  ["soft_deny", "softDeny"],
  ["hard_deny", "hardDeny"],
  ["environment", "environment"],
] as const;

export type AutoModeListKey = (typeof AUTO_MODE_LIST_KEYS)[number][0];

/** The four lists as one object under their settings names: what `defaults` and `config` print. */
export type DocumentedAutoModeLists = Record<AutoModeListKey, string[]>;

export function autoModeListsAsDocumented(lists: AutoModeLists): DocumentedAutoModeLists {
  const out = {} as DocumentedAutoModeLists;
  for (const [key, field] of AUTO_MODE_LIST_KEYS) out[key] = [...lists[field]];
  return out;
}

/** One entry the person wrote, in one of their own settings files. */
export interface CustomAutoModeEntry {
  list: AutoModeListKey;
  /** Its place among the person's own entries in that list, from 1 (`"$defaults"` not counted). */
  n: number;
  text: string;
}

function isMarker(entry: string): boolean {
  return entry.trim() === DEFAULTS_MARKER;
}

/** The person's own entries, list by list, without `"$defaults"`. */
export function customAutoModeEntries(
  settings: AutoModeSettings | undefined,
): CustomAutoModeEntry[] {
  if (settings === undefined) return [];
  const out: CustomAutoModeEntry[] = [];
  for (const [key, field] of AUTO_MODE_LIST_KEYS) {
    let n = 0;
    for (const text of settings[field] ?? []) {
      if (isMarker(text) || text.trim() === "") continue;
      n += 1;
      out.push({ list: key, n, text });
    }
  }
  return out;
}

/**
 * The lists the person set without `"$defaults"`: each replaces dawg's own list, which the docs
 * warn loses the built-in rules it holds.
 */
export function autoModeListsWithoutDefaults(
  settings: AutoModeSettings | undefined,
): AutoModeListKey[] {
  if (settings === undefined) return [];
  return AUTO_MODE_LIST_KEYS.filter(([, field]) => {
    const own = settings[field];
    return own !== null && !own.some(isMarker);
  }).map(([key]) => key);
}

/**
 * A rule's label: the words before its first colon ("Destroying work"). A rule with no colon
 * near its start has no separate label, so its opening words stand for it.
 */
export function autoModeRuleLabel(rule: string): string {
  const text = rule.trim();
  const colon = text.indexOf(":");
  if (colon > 0 && colon <= 80) return text.slice(0, colon).trim();
  const words = text.split(/\s+/);
  if (words.length <= 6) return text;
  return `${words
    .slice(0, 6)
    .join(" ")
    .replace(/[,;.]+$/, "")}…`;
}

/**
 * The rules whose label starts with `prefix`, in any case, as `defaults --label` prints them:
 * every list is kept, empty where nothing matches. A rule is matched from its first character,
 * so any start of its label picks it, and so does a longer start running into its wording.
 */
export function matchAutoModeLabel(
  lists: DocumentedAutoModeLists,
  prefix: string,
): DocumentedAutoModeLists {
  const wanted = prefix.trim().toLowerCase();
  const out = {} as DocumentedAutoModeLists;
  for (const [key] of AUTO_MODE_LIST_KEYS) {
    out[key] =
      wanted === "" ? [] : lists[key].filter((r) => r.trim().toLowerCase().startsWith(wanted));
  }
  return out;
}
