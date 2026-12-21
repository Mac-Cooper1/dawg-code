/**
 * Phase 6, milestone 16 (the spec's "Working with no window"): what main, the engine host and the
 * window say to one another about dawgs that work while the person is away.
 *
 * - **Unattended work** is a run at work, a message waiting in a dawg's inbox (a run waiting on the
 *   person included: its message stays there until its report), or a job that is set (milestone
 *   15). Main asks the engine host for it when the person quits and when the menu bar item is
 *   clicked (`AwayStateSchema`).
 * - **The Quit question** is asked in a window (`QuitAskSchema`), and answered "quit", "keep" (turn
 *   "Keep dawgs working" on and go to the menu bar) or "cancel" (`QuitAnswerSchema`).
 *
 * Names are the dawgs' own, as the engine has them; whoever shows one writes it out
 * (`noticeName`, shared/dawg-notices.ts). Imports nothing from Node.
 */
import { z } from "zod";

const DawgId = z.string().regex(/^d-[0-9a-z]{8}$/);
const RunId = z.string().regex(/^r-[0-9a-z]{12}$/);
/**
 * A dawg's name as the engine has it: at most 64 characters as a person counts them, each of at most
 * 16 code points, so this many units.
 */
const Name = z
  .string()
  .min(1)
  .max(64 * 16 * 2);
/** At most 24 dawgs, and group chats are not dawgs: more than there can be. */
const MAX_DAWGS = 100;

const AwayNameSchema = z.object({ dawgId: DawgId, name: Name });

/** A dawg at work or that needs the person, for the menu bar item's menu. */
export const AwayDawgSchema = AwayNameSchema.extend({
  /** The roster's line: what it is doing, or why it needs the person. Null when it says none. */
  line: z.string().max(2000).nullable(),
  /** Its run at work, or the one that waits on the person, which a click opens; null for none. */
  runId: RunId.nullable(),
});
export type AwayDawg = z.infer<typeof AwayDawgSchema>;

/** Unattended work, as the engine host sees it now. */
export const AwayStateSchema = z.object({
  /** Dawgs at work, in a run or a chat, for the menu. */
  working: z.array(AwayDawgSchema).max(MAX_DAWGS),
  /** Dawgs that need the person. */
  needs: z.array(AwayDawgSchema).max(MAX_DAWGS),
  /**
   * What quitting stops: dawgs with a run at work in this dawg-code, whoever holds the host lock,
   * and those with messages waiting in their inbox, none while another process runs the dawgs'
   * work: that one goes on with them.
   */
  running: z.array(AwayNameSchema).max(MAX_DAWGS),
  waiting: z
    .array(AwayNameSchema.extend({ count: z.number().int().min(1).max(1000) }))
    .max(MAX_DAWGS),
  /**
   * Dawgs with jobs that would run while dawg-code is open, at a time or (milestone 18) on an
   * event, and how many each has. Not a paused job, nor one of a paused dawg's or under "Pause
   * all": quitting stops none of those. None while another process runs the dawgs' work: it fires
   * them.
   */
  jobs: z.array(AwayNameSchema.extend({ count: z.number().int().min(1).max(1000) })).max(MAX_DAWGS),
  /** "Pause all" is on. */
  pauseAll: z.boolean(),
});
export type AwayState = z.infer<typeof AwayStateSchema>;

export const NO_AWAY_STATE: AwayState = {
  working: [],
  needs: [],
  running: [],
  waiting: [],
  jobs: [],
  pauseAll: false,
};

/** Whether quitting now stops unattended work: a run at work, a message waiting, or a job set. */
export function workStops(state: AwayState): boolean {
  return state.running.length > 0 || state.waiting.length > 0 || state.jobs.length > 0;
}

/** The Quit question, as main asks a window to show it. */
export const QuitAskSchema = z.object({
  /** "Quit completely", from the menu bar item: the question says so. */
  completely: z.boolean(),
  /** "Keep them working in the menu bar" is offered: "Keep dawgs working" is off. */
  canKeep: z.boolean(),
  /** Names of the dawgs with a run at work, which stops where it is. */
  working: z.array(Name).max(MAX_DAWGS),
  /** Names of the dawgs whose messages wait, and how many messages in all. */
  waiting: z.array(Name).max(MAX_DAWGS),
  messages: z.number().int().min(0).max(100_000),
  /** Names of the dawgs with jobs set, and how many jobs in all. */
  scheduled: z.array(Name).max(MAX_DAWGS),
  jobs: z.number().int().min(0).max(100_000),
  /**
   * Main knows that a run works, and the engine host did not say more in time: the question names
   * no one.
   */
  unsure: z.boolean(),
});
export type QuitAsk = z.infer<typeof QuitAskSchema>;

export const QuitAnswerSchema = z.enum(["quit", "keep", "cancel"]);
export type QuitAnswer = z.infer<typeof QuitAnswerSchema>;

/** The question for this state of the work. */
export function quitAsk(state: AwayState, completely: boolean, keepWorking: boolean): QuitAsk {
  return {
    completely,
    canKeep: !completely && !keepWorking,
    working: state.running.map(({ name }) => name),
    waiting: state.waiting.map(({ name }) => name),
    messages: state.waiting.reduce((sum, { count }) => sum + count, 0),
    scheduled: state.jobs.map(({ name }) => name),
    jobs: state.jobs.reduce((sum, { count }) => sum + count, 0),
    unsure: false,
  };
}

/** The question when the engine host does not say what works, and main knows something does. */
export function quitAskUnsure(completely: boolean, keepWorking: boolean): QuitAsk {
  return { ...quitAsk(NO_AWAY_STATE, completely, keepWorking), unsure: true };
}
