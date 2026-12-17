/**
 * The person's limits on a dawg's runs (Phase 6, milestone 12; the spec's "Budgets"): defaults in
 * the Dawgs settings (`DawgSettings.budgets`), and a dawg's own in its record (`dawg.update`'s
 * `budgets`, `dawg.get`'s). A limit a dawg does not set is the default's.
 *
 * This file imports nothing of the protocol's own that uses common.ts, so dawgs.ts and
 * dawg-tab.ts can use it.
 */
import { z } from "zod";
import { DAWG_CHAIN_LIMITS } from "./dawg-handoffs.ts";

/** The person's limits on runs, as the Dawgs settings start (the spec's "Budgets"). */
export const DAWG_RUN_BUDGETS = {
  /** Minutes of work in one run. Time waiting for the model or the person does not count. */
  minutesPerRun: 30,
  /** Prompt tokens read plus tokens written in one run. Cached tokens are free. */
  tokensPerRun: 2_000_000,
  /** Minutes of work in one day, every run of the dawg's together. */
  minutesPerDay: 240,
  /** Runs started in one day. */
  runsPerDay: 48,
  /** What the dawg's home may hold on disk, measured before and after each run. */
  homeBytes: 10 * 1024 ** 3,
  /** How long an ask waits for the person before it is refused and the run goes on. */
  askWaitMinutes: DAWG_CHAIN_LIMITS.waitMinutes,
} as const;

/** What the person may set, per dawg and as the defaults (`DawgSettings.budgets`). */
const WEEK_MINUTES = 7 * 24 * 60;
const minutes = z.number().int().positive().max(WEEK_MINUTES);
const dayMinutes = z
  .number()
  .int()
  .positive()
  .max(24 * 60);
const tokens = z.number().int().positive().max(1e12);
const runs = z.number().int().positive().max(10_000);
const bytes = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const DawgRunBudgetsSchema = z.object({
  minutesPerRun: minutes.optional(),
  tokensPerRun: tokens.optional(),
  minutesPerDay: dayMinutes.optional(),
  runsPerDay: runs.optional(),
  homeBytes: bytes.optional(),
  askWaitMinutes: minutes.optional(),
});
export type DawgRunBudgets = z.infer<typeof DawgRunBudgetsSchema>;
export type DawgRunBudget = keyof typeof DAWG_RUN_BUDGETS;

/**
 * `dawg.update`'s `budgets`: the limits given are the dawg's own from then on; null puts one back
 * to the Dawgs settings' default.
 */
export const DawgRunBudgetsChangeSchema = z.object({
  minutesPerRun: minutes.nullable().optional(),
  tokensPerRun: tokens.nullable().optional(),
  minutesPerDay: dayMinutes.nullable().optional(),
  runsPerDay: runs.nullable().optional(),
  homeBytes: bytes.nullable().optional(),
  askWaitMinutes: minutes.nullable().optional(),
});
export type DawgRunBudgetsChange = z.infer<typeof DawgRunBudgetsChangeSchema>;
