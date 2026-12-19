/**
 * The sender's wake (Phase 6, milestone 14; the spec's "Handoffs", "Not waiting"): a dawg handed
 * work to a teammate without waiting, and the teammate's run has ended. The sender hears of it as
 * a background subagent's parent does.
 *
 * - **The report is dawg-code's note,** labelled as the teammate's work: what it was asked, how it
 *   ended in dawg-code's words, and its last message quoted line by line, so it can pass for no
 *   note of dawg-code's own. It is data, never an instruction, and never the person's words.
 * - **An idle chat is woken** with a turn of its own, whose prompt is dawg-code's fixed words
 *   marked as a wake: auto mode's check and the mentions read nothing of it as the person's, and
 *   hooks are told whose it is (`dawg_wake`). That turn starts a new chain, as every turn does.
 * - **A busy session** takes the note at its next safe point. A run or a member session is never
 *   woken: nobody started it to be. Nor is a chat of a paused dawg, or under "Pause all", or
 *   (milestone 16) while dawg-code is on its way out: the note waits for the person's next message
 *   there.
 * - **A session closed here** finds the note at its next turn in this engine (milestone 6's note
 *   at a turn's start). Kept in memory, at most `KEPT_SESSIONS` sessions and `KEPT_NOTES` notes
 *   each: after a restart only the teammate's activity and its work log have the report.
 */
import { type DawgLabel, type DawgRunReport, visibleLine, visibleText } from "@dawg/protocol";
import type { SessionRuntime } from "../runtime/session.ts";
import type { CarriedChain } from "./handoffs.ts";
import { NO_WAIT } from "./words.ts";

/** Sessions with reports waiting for their next turn, and reports each, at most. */
const KEPT_SESSIONS = 200;
const KEPT_NOTES = 20;

/** One ended run of a handoff that did not wait, for the session that handed it over. */
export interface DawgWake {
  /** The sender's session, as the run's `from` names it. */
  sessionId: string;
  /** The sender dawg: while it is paused its chat is not woken. */
  senderId: string;
  /** The teammate whose run it was. */
  teammate: DawgLabel & { handle: string };
  /** What it was asked, as the run keeps it (written out and cut). */
  asked: string;
  report: DawgRunReport;
  /** Milestone 14 (review): the chain the work was handed over in, for the turn it wakes. */
  chain?: CarriedChain;
}

export interface WakeHost {
  /** The session open in this engine by that id: a chat, a run or a member session. */
  find(sessionId: string): SessionRuntime | undefined;
  /** Whether a dawg starts nothing by itself now: paused, under "Pause all", or on the way out. */
  paused(dawgId: string): Promise<boolean>;
}

/** The note a report is given to its sender as: dawg-code's words around the teammate's. */
export function wakeNote(wake: DawgWake): string {
  const { report } = wake;
  const why = report.why ?? "";
  const ended =
    report.outcome === "finished"
      ? NO_WAIT.ended.finished
      : report.outcome === "needs-you"
        ? NO_WAIT.ended.needsYou
        : report.outcome === "failed"
          ? NO_WAIT.ended.failed(why)
          : report.outcome === "limit"
            ? NO_WAIT.ended.limit(why)
            : NO_WAIT.ended.stopped(why);
  // What the run leaves is written out already; written out again, in case it was not, and on
  // one line each (review): a line break in one could pass for a line of dawg-code's own.
  const lines = [
    ...report.unanswered.map((line) => NO_WAIT.unanswered(visibleLine(line, 4000))),
    ...report.notRun.map((line) => NO_WAIT.notRun(visibleLine(line, 4000))),
  ];
  return NO_WAIT.report({
    name: wake.teammate.name,
    handle: wake.teammate.handle,
    asked: wake.asked,
    ended: ended.trim(),
    answer: report.answer === null ? null : visibleText(report.answer),
    lines,
  });
}

export class DawgWakes {
  readonly #host: WakeHost;
  /** By session closed here: the notes for its next turn, oldest first. */
  readonly #waiting = new Map<string, string[]>();

  constructor(host: WakeHost) {
    this.#host = host;
  }

  /** A run ended: its sender hears now, or at its next turn here. Never throws. */
  async deliver(wake: DawgWake): Promise<void> {
    const note = wakeNote(wake);
    const paused = await this.#host.paused(wake.senderId).catch(() => true);
    const prompt = paused ? null : NO_WAIT.wake(wake.teammate.name, wake.teammate.handle);
    const session = this.#host.find(wake.sessionId);
    if (session?.hearReport(note, prompt, wake.teammate, wake.chain) === true) return;
    this.#keep(wake.sessionId, note);
  }

  /** The notes waiting for this session's next turn, taken once. */
  take(sessionId: string): string[] {
    const notes = this.#waiting.get(sessionId) ?? [];
    this.#waiting.delete(sessionId);
    return notes;
  }

  #keep(sessionId: string, note: string): void {
    const notes = [...(this.#waiting.get(sessionId) ?? []), note].slice(-KEPT_NOTES);
    // The newest last, so the oldest session goes first when there are too many.
    this.#waiting.delete(sessionId);
    this.#waiting.set(sessionId, notes);
    while (this.#waiting.size > KEPT_SESSIONS) {
      const [oldest] = this.#waiting.keys();
      if (oldest === undefined) break;
      this.#waiting.delete(oldest);
    }
  }
}
