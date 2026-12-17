/**
 * What holds for every dawg, `dawgs/settings.json`, version 1 (Phase 6, milestone 4):
 *
 *   { "v": 1, "order": ["d-7k2m9x4q", "d-00000000"] }
 *
 * Read as carefully as a record (./record.ts): bounded, no link followed, and a field this version
 * does not know is kept. One that is newer or broken is never written over: the defaults hold, and
 * whoever asks is told why.
 *
 * Not ./settings.ts, which gives a dawg's sessions their settings.
 *
 * `order` is the roster's, as the person dragged it. It may name dawgs that are gone (put back from
 * the Trash, one is where it was) and leave out ones made since.
 */
import { DAWG_ID_PATTERN, DAWG_ORDER_MAX, type DawgSettings } from "@dawg/protocol";
import { z } from "zod";
import { type FileRead, utf8 } from "./files.ts";
import { WORDS } from "./words.ts";

export const SETTINGS_FILE = "settings.json";
export const SETTINGS_VERSION = 1;
/** Far more than an order and a newer version's fields need. */
export const MAX_SETTINGS_BYTES = 64 * 1024;

const SettingsSchema = z.object({
  v: z.literal(SETTINGS_VERSION),
  order: z.array(z.string().regex(DAWG_ID_PATTERN)).max(DAWG_ORDER_MAX).default([]),
});

export interface StoredSettings {
  settings: DawgSettings;
  /** The file as it was read, to write a change over. Null when there is none to write over. */
  raw: Readonly<Record<string, unknown>> | null;
  /** For the person: why the file cannot be used. */
  problem: string | null;
}

const defaults = (): DawgSettings => ({ order: [] });

/** The settings in a file's bytes, or the defaults and what is wrong with it. */
export function parseSettings(read: FileRead): StoredSettings {
  const unusable = (problem: string) => ({ settings: defaults(), raw: null, problem });
  if (read.kind === "missing") return { settings: defaults(), raw: {}, problem: null };
  if (read.kind !== "ok") return unusable(WORDS.settingsBroken);
  let raw: unknown;
  try {
    const text = utf8(read.bytes);
    raw = text === null ? null : JSON.parse(text);
  } catch {
    raw = null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return unusable(WORDS.settingsBroken);
  }
  const { v } = raw as { v?: unknown };
  if (Number.isInteger(v) && (v as number) > SETTINGS_VERSION) return unusable(WORDS.settingsNewer);
  const parsed = SettingsSchema.safeParse(raw);
  if (!parsed.success) return unusable(WORDS.settingsBroken);
  const { order } = parsed.data;
  return {
    settings: { order: [...new Set(order)] },
    raw: raw as Record<string, unknown>,
    problem: null,
  };
}

/** The file's text with a change written over what was read. */
export function settingsText(
  raw: Readonly<Record<string, unknown>>,
  change: Partial<DawgSettings>,
): string {
  const order = change.order === undefined ? {} : { order: [...new Set(change.order)] };
  return `${JSON.stringify({ ...raw, v: SETTINGS_VERSION, ...order }, null, 2)}\n`;
}
