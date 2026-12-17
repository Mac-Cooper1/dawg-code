/**
 * Phase 6, milestone 13 (the spec's "Reporting back"): what the person is told of a dawg while
 * no window says it: a notification, raised by main from the engine host's word, and the dawgs
 * that need the person, on the Dock badge.
 *
 * - The texts are dawg-code's own, around the dawg's name: "Rex finished: …", "Rex needs you",
 *   "Rex failed". Never the prompt, the report's answer, or a line of the roster's (which may name
 *   a model's tool call): a notification can show on a locked screen, and a model's words are
 *   not to be read there as if dawg-code said them.
 * - What a run was is said by where it came from ("a message sent from elsewhere"), never by what
 *   it was asked. A job's run is said by the job's name (milestone 15), which the person approved
 *   on the card that made it, and never by its prompt.
 *
 * Shared by the engine host, which decides, and main, which shows; it imports nothing from Node.
 */
import { visibleText } from "@dawg/protocol";
import { z } from "zod";

export const DAWG_NOTICE_WORDS = {
  finished: (name: string, what: string) => `${name} finished: ${what}`,
  needsYou: (name: string) => `${name} needs you`,
  failed: (name: string) => `${name} failed`,
  report: "Its report is in Activity.",
  leftSomething: (name: string) =>
    `A run of ${name}’s left something for you. Its report is in Activity.`,
  atLimit: (name: string) => `A run of ${name}’s stopped at a limit. Its report is in Activity.`,
  waits: (name: string) => `A run of ${name}’s waits for you. Answer it in Activity.`,
  chatWaits: (name: string) => `${name} waits for you.`,
  why: "Its report says why, in Activity.",
  /** What a run was, by where it came from. */
  sent: "a message sent from elsewhere",
  handedOver: (from: string) => `work from ${from}`,
  job: "a job",
  /**
   * Milestone 15: a job's name, written out on one line and cut to a dawg's name's length, so what
   * a file holds cannot pass for dawg-code's words or push them off a notification.
   */
  jobNamed: (name: string) => {
    const line = visibleText(name.trim()).replace(/[\t\r\n]+/g, " ");
    return line === "" ? "a job" : line.length > 64 ? `${line.slice(0, 63)}…` : line;
  },
  trigger: "a trigger",
} as const;

/** Why main is asked to tell the person of a dawg. */
export const DawgNoticeReasonSchema = z.enum(["finished", "needs-you", "failed"]);
export type DawgNoticeReason = z.infer<typeof DawgNoticeReasonSchema>;

/** One notification about a dawg, as the engine host asks main for it. */
export const DawgNoticeSchema = z.object({
  /** `DAWG_ID_PATTERN` in @dawg/protocol. */
  dawgId: z.string().regex(/^d-[0-9a-z]{8}$/),
  /** The run a click opens in Activity; null opens the dawg. */
  runId: z
    .string()
    .regex(/^r-[0-9a-z]{12}$/)
    .nullable(),
  reason: DawgNoticeReasonSchema,
  title: z.string().min(1).max(300),
  body: z.string().max(500),
});
export type DawgNotice = z.infer<typeof DawgNoticeSchema>;
