/**
 * Phase 6, milestone 16: every word about dawgs working while the person is away, in the approved
 * design's words: the menu bar item's menu (main), the Quit question, Settings → Dawgs's "Working
 * while you are away" and the offer made at the first job (the window). Shared by main and the
 * renderer; it imports nothing from Node.
 *
 * Dawg names are written out as notifications write them (`noticeName`): on one line, what hides or
 * reorders text shown, cut whole characters at a time.
 */
import { visibleLine } from "@dawg/protocol";
import { noticeName } from "./dawg-notices.ts";

const SMALL = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** A count as the design says it: words up to ten. */
function count(n: number): string {
  return SMALL[n] ?? n.toLocaleString("en-US");
}

/** "Rex", "Rex and Scout", "Rex, Scout and Moose". */
export function namesInWords(names: readonly string[]): string {
  const shown = names.map(noticeName);
  if (shown.length <= 1) return shown[0] ?? "";
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What waits until dawg-code is opened again: jobs, messages, or both. Null for nothing. */
function waitsInWords(ask: {
  waiting: readonly string[];
  messages: number;
  scheduled: readonly string[];
  jobs: number;
}): string | null {
  const until = "runs until you open Dawg Code again:";
  const waits = `${count(ask.messages)} ${ask.messages === 1 ? "message waits" : "messages wait"}, for ${namesInWords(ask.waiting)}.`;
  if (ask.scheduled.length === 0) {
    return ask.waiting.length === 0 ? null : `no message waiting in an inbox ${until} ${waits}`;
  }
  const set = `${ask.jobs === 1 ? "is" : "are"} set, for ${namesInWords(ask.scheduled)}`;
  if (ask.waiting.length === 0) return `no job ${until} ${count(ask.jobs)} ${set}.`;
  return `no job or waiting message ${until} ${count(ask.jobs)} ${ask.jobs === 1 ? "job" : "jobs"} ${set}, and ${waits}`;
}

export const AWAY_WORDS = {
  // The menu bar item. ---------------------------------------------------------------------------
  trayName: "Dawg Code",
  working: "Working",
  needsYou: "Needs you",
  nobodyWorking: "Nobody is working",
  pauseAll: "Pause all dawgs",
  resumeAll: "Resume all dawgs",
  openApp: "Open Dawg Code",
  quitCompletely: "Quit completely",

  // The Quit question. ---------------------------------------------------------------------------
  quitTitle: "Quit Dawg Code?",
  quitCompletelyTitle: "Quit Dawg Code completely?",
  /**
   * What stops, by name: runs at work stop where they are, and neither a job (milestone 15) nor a
   * message waiting in an inbox runs until dawg-code is opened again.
   */
  quitText: (ask: {
    completely: boolean;
    working: readonly string[];
    waiting: readonly string[];
    messages: number;
    scheduled: readonly string[];
    jobs: number;
    unsure: boolean;
  }): string => {
    // Review: the engine host is too busy to say who; that something stops is still true.
    if (ask.unsure) {
      return `Dawgs are working. ${ask.completely ? "They stop" : "If you quit, they stop"} where they are, and no job or waiting message runs until you open Dawg Code again.`;
    }
    const waits = waitsInWords(ask);
    if (ask.working.length === 0) return waits === null ? "" : capital(waits);
    const alone = ask.working.length === 1;
    const who = `${namesInWords(ask.working)} ${alone ? "is working on a run." : "are working on runs."}`;
    const stops = alone ? "it stops where it is" : "they stop where they are";
    const then = ask.completely ? capital(stops) : `If you quit, ${stops}`;
    return `${who} ${then}${waits === null ? "." : `, and ${waits}`}`;
  },
  /** "Keep them working" could not be saved, so it is not on: said in the question, which stays. */
  keepNotSaved: (why: string) =>
    `That could not be saved, so nothing changed: ${visibleLine(why, 300)}`,
  quit: "Quit",
  keepWorking: "Keep them working in the menu bar",
  cancel: "Cancel",
  keepHint:
    "Keeping them working turns on “Keep dawgs working after Dawg Code quits” in Settings → Dawgs.",

  // Settings → Dawgs. ------------------------------------------------------------------------------
  awayHeading: "Working while you are away",
  keepTitle: "Keep dawgs working after Dawg Code quits",
  keepText:
    "Quit closes the windows and leaves Dawg Code in the menu bar, with no Dock icon. “Quit completely” is in its menu.",
  loginTitle: "Open Dawg Code when you log in",
  loginText: "Hidden, in the menu bar, so jobs run though you have not opened it.",
  awakeTitle: "Keep the Mac awake while a run works",
  awakeText: "Only from idle sleep, and the display still sleeps. Closing the lid still sleeps it.",
  batteryTitle: "Pause on battery",
  batteryText:
    "Nothing starts by itself while the Mac runs on battery. It goes on when you plug in.",
  sleepNote:
    "Nothing runs while the Mac sleeps. A job that missed its time runs once when the Mac wakes, not once for each time it missed.",
  onBattery: "On battery: nothing starts by itself until the Mac is plugged in.",
  /** Which process runs the dawgs' work when dawg-code does not. */
  hostElsewhere: (who: string, pid: number, host: string, since: string, lock: string) =>
    `${who} runs your dawgs’ work now (process ${pid} on ${host}, since ${since}), so nothing starts here by itself. Dawg Code takes it over when that one stops. If no such process runs, delete ${lock}`,
  hostWho: (by: "app" | "terminal" | "other") =>
    by === "app"
      ? "Another Dawg Code"
      : by === "terminal"
        ? "dawg dawgs host in a terminal"
        : "Another process",
  notSaved: (why: string) => `The setting could not be saved. ${why}`,

  // The offer, the first time a job is approved. ------------------------------------------------
  offerLabel: "Your first job",
  offerTitle: "Your first job.",
  /** `off` when neither is on yet. */
  offerText: (off: boolean) =>
    `Jobs run while Dawg Code is open, even with no window. Two things you may want with them${off ? ", both off now" : ""}:`,
  offerKeepText: "Dawg Code stays in the menu bar, with no window and no Dock icon.",
  offerLoginText: "Hidden, in the menu bar, so the job runs even if you have not opened it.",
  offerDone: "Done",
  offerHint: "Asked once. Both are in Settings → Dawgs.",
} as const;
