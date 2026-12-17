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
 *
 * Milestone 6: `hopsPerChain`, how far a chain of handoffs reaches (1 to 4, 1 when absent). One
 * that is not a number in that range is as good as absent; the rest of the file still counts.
 *
 * Milestone 12: `pauseAll` ("Pause all": no run starts) and `budgets` (the default limits on runs,
 * ../dawgs/budgets.ts), under the same rule.
 */
import {
  DAWG_CHAIN_LIMITS,
  DAWG_ID_PATTERN,
  DAWG_ORDER_MAX,
  DawgHopsSchema,
  DawgRunBudgetsSchema,
  type DawgSettings,
} from "@dawg/protocol";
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
  hopsPerChain: DawgHopsSchema.optional().catch(undefined),
  // Milestone 12: one that is not what dawg-code writes is as good as absent, as the hops are.
  pauseAll: z.boolean().optional().catch(undefined),
  budgets: DawgRunBudgetsSchema.optional().catch(undefined),
});

export interface StoredSettings {
  settings: DawgSettings;
  /** The file as it was read, to write a change over. Null when there is none to write over. */
  raw: Readonly<Record<string, unknown>> | null;
  /** For the person: why the file cannot be used. */
  problem: string | null;
}

const defaults = (): DawgSettings => ({ order: [], hopsPerChain: DAWG_CHAIN_LIMITS.hops });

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
  const { order, hopsPerChain, pauseAll, budgets } = parsed.data;
  // Review: what holds runs back fails closed. One that is there but not what dawg-code writes is a
  // problem, which starts no run, though the order and the hops still count.
  const record = raw as Record<string, unknown>;
  const runsBroken =
    (record.pauseAll !== undefined && pauseAll === undefined) ||
    (record.budgets !== undefined && budgets === undefined);
  return {
    settings: {
      order: [...new Set(order)],
      hopsPerChain: hopsPerChain ?? DAWG_CHAIN_LIMITS.hops,
      // Milestone 12: absent while the file has none, which is "not paused" and no defaults.
      ...(pauseAll === undefined ? {} : { pauseAll }),
      ...(budgets === undefined ? {} : { budgets }),
    },
    raw: record,
    problem: runsBroken ? WORDS.settingsRunsBroken : null,
  };
}

/** The file's text with a change written over what was read. */
export function settingsText(
  raw: Readonly<Record<string, unknown>>,
  change: Partial<DawgSettings>,
): string {
  const order = change.order === undefined ? {} : { order: [...new Set(change.order)] };
  const hops = change.hopsPerChain === undefined ? {} : { hopsPerChain: change.hopsPerChain };
  // Milestone 12: "Pause all", and the default limits on runs, each given whole.
  const paused = change.pauseAll === undefined ? {} : { pauseAll: change.pauseAll };
  const budgets = change.budgets === undefined ? {} : { budgets: change.budgets };
  return `${JSON.stringify({ ...raw, v: SETTINGS_VERSION, ...order, ...hops, ...paused, ...budgets }, null, 2)}\n`;
}
