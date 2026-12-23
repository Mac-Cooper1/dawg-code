/**
 * The words of reports in the app (Phase 6, milestone 13): the Activity view and its report card,
 * mute, "Pause all", and the limits in Settings → Dawgs and About. Beside words.ts, under the same
 * test (words.test.tsx): a dawg is called by its name, never a bot or an agent.
 *
 * What a report says is a model's words, shown written out; these are dawg-code's around them.
 */
import type { DawgRunBudget, DawgRunInfo, DawgRunOutcome } from "@dawg/protocol";

/** One of the limits on runs, as the person sets it. */
export interface LimitWords {
  label: string;
  unit: string;
}

export const LIMIT_WORDS: Readonly<Record<DawgRunBudget, LimitWords>> = {
  minutesPerRun: { label: "Minutes of work in a run", unit: "min" },
  tokensPerRun: { label: "Tokens in a run", unit: "tokens" },
  minutesPerDay: { label: "Minutes of work a day", unit: "min" },
  runsPerDay: { label: "Runs a day", unit: "runs" },
  homeBytes: { label: "Room in its home", unit: "GB" },
  askWaitMinutes: { label: "How long a question waits for you", unit: "min" },
};

export const OUTCOME_WORDS: Readonly<Record<DawgRunOutcome, string>> = {
  finished: "Finished",
  "needs-you": "Needs you",
  failed: "Could not finish",
  limit: "Stopped at a limit",
  stopped: "Stopped",
};

export const STATUS_WORDS: Readonly<Record<Exclude<DawgRunInfo["status"], "ended">, string>> = {
  queued: "In line",
  working: "Working",
  waiting: "Waiting on you",
};

export const REPORT_WORDS = {
  // The tab and the list. ------------------------------------------------------------------------
  activity: "Activity",
  toRead: (count: number) => (count === 1 ? "1 report to read" : `${count} reports to read`),
  runsOf: (name: string) => `${name}’s runs`,
  none: (name: string) =>
    `Nothing yet. When ${name} works with nobody watching, each run shows here, with what it left you.`,
  listing: "Reading its runs…",
  notListed: "Its runs could not be read.",
  again: "Try again",
  notRead: "Not read yet",
  today: "Today",
  yesterday: "Yesterday",
  inbox: "In its inbox",

  // Where a run came from. -----------------------------------------------------------------------
  sent: "Sent from elsewhere",
  sentLong: "Sent from elsewhere: the command line, a program, or a coding session",
  sentFirst: "This was sent from elsewhere, not typed in a chat",
  /** Review: a run's first message by what started it, never as typed in a chat. */
  sentBy: (cause: DawgRunInfo["run"]["cause"]) =>
    cause === "job"
      ? "From a job"
      : cause === "trigger"
        ? "From a trigger"
        : cause === "handoff"
          ? "Handed over by a teammate"
          : "Sent from elsewhere",
  sentFirstBy: (cause: DawgRunInfo["run"]["cause"]) =>
    cause === "job"
      ? "This came from a job, not typed in a chat"
      : cause === "trigger"
        ? "This came from a trigger, not typed in a chat"
        : cause === "handoff"
          ? "This was handed over by a teammate, not typed in a chat"
          : "This was sent from elsewhere, not typed in a chat",
  fromDawg: (name: string) => `From ${name}`,
  handedOver: (name: string) => `Handed over by ${name}`,
  job: "Job",
  trigger: "Trigger",

  // The run that shows. --------------------------------------------------------------------------
  ran: (day: string, from: string, to: string) => `${day}, ${from} to ${to}`,
  workDone: (minutes: string) => `${minutes} of work`,
  tokens: (count: string) => `${count} tokens`,
  /** Review (the approved design): against its limits, "6 min of work, of its 30". */
  workOf: (minutes: string, limit: number) => `${minutes} of work, of its ${limit}`,
  tokensOf: (count: string, limit: string) => `${count} tokens, of ${limit}`,
  limitOf: (limit: number) => `its limit is ${limit} min of work`,
  continueInChat: "Continue in chat",
  /** The words put in a new chat's message field, for the person to go on from. */
  /** Second look: a report attached to a new chat, in its block above the message field. */
  quoteLabel: (day: string, time: string) =>
    `The report of the run of ${String(day).toLowerCase()} at ${time}`,
  quoteRemove: "Take the report off this message",
  quoteGoes: "It goes with your message, as the report's own words, not yours.",
  /** The text that goes, attached: the report's answer, quoted. */
  quoteText: (day: string, time: string, title: string, answer: string | null) => {
    const about = `The report of the run of ${String(day).toLowerCase()} at ${time}, “${title}”`;
    if (answer === null) return `${about}. It left no answer.`;
    const quoted = String(answer)
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    return `${about}:\n\n${quoted}`;
  },
  undo: "Undo",
  rememberAgain: "Remember it",
  undoLine: (line: string) => `Undo: ${line}`,
  rememberLine: (line: string) => `Remember it again: ${line}`,
  /** Review (the approved design): what would let it through from now on, from the card. */
  offerDawg: (from: string, to: string) => `Let ${from} hand work to ${to} from now on`,
  offerHost: (name: string, host: string) =>
    `Let ${name} and its commands open ${host} from now on`,
  givenDawg: (from: string, to: string) => `${from} may hand work to ${to} now.`,
  givenHost: (name: string, host: string) => `${name} and its commands may open ${host} now.`,
  notGiven: (why: string) => `Not given: ${why}`,
  workingSince: (time: string) => `Working since ${time}`,
  waiting: "Waiting on you. Time waiting does not count.",
  inLine: (time: string, name: string) =>
    `In its inbox since ${time}. It starts when ${name} is free and the model has room.`,
  notStarted: "It has not started.",
  stop: "Stop",
  stopRun: (name: string) => `Stop ${name}’s run`,
  takeOut: "Take it out of the inbox",
  takeOutRun: "Take the message out of the inbox",
  report: (word: string) => `Report: ${word}`,
  needsYouSay: "It finished, and left something for you.",
  stoppedSay: "It was stopped.",
  files: "Changed in its home",
  remembered: "Remembered",
  unanswered: "Nobody answered",
  notRun: "Held back for you",
  nothing: "Nothing",
  notMeasured: "Not measured",
  moreFiles: (count: number) => `and ${count} more`,
  noAnswer: "It left no answer.",
  itsRun: "Its run",
  readingRun: "Reading the run…",
  runNotRead: "The run could not be read.",

  // A run that waits, from its chat. -------------------------------------------------------------
  strip: (name: string, why: string | null) =>
    why === null
      ? `A run of ${name}’s waits for you.`
      : `A run of ${name}’s waits for you: ${why}.`,
  openRun: "Open the run",

  // Mute. -----------------------------------------------------------------------------------------
  mute: "Mute notifications",
  unmute: "Unmute notifications",
  muted: "Notifications muted",

  // Pause all. ------------------------------------------------------------------------------------
  /** Review: said in a notice, wherever it was asked from. */
  pauseFailed: (why: string) => `“Pause all” could not be changed. ${why}`,
  /** Review: the Dawgs settings cannot be read, so the engine runs nothing alone. */
  settingsProblem: "Nothing runs with nobody watching",
  settingsProblemShort: "The Dawgs settings cannot be read",
  pauseAll: "Pause all",
  resumeAll: "Resume all",
  pauseAllDawgs: "Pause all dawgs",
  resumeAllDawgs: "Resume all dawgs",
  allPaused: "All dawgs are paused",
  allPausedText:
    "Nothing starts by itself until you resume them. Their messages wait, and none is lost.",
  questionStays: (names: string) => `${names}’s question stays open.`,
  questionsStay: (names: string) => `${names}’s questions stay open.`,
  dawgsSettings: "Dawgs settings",
  readReport: "Read the report",
  hasReport: "has a report to read",
  haveReports: "have reports to read",

  // Settings → Dawgs. ----------------------------------------------------------------------------
  settingsLead:
    "What every dawg may use when it works with nobody watching, and what Dawg Code does while you are away.",
  pauseHeading: "Pause all",
  pauseTitle: "Pause all dawgs",
  pauseText:
    "Nothing starts by itself until you resume them, and a run at work stops where it is. Their messages wait, and none is lost.",
  limitsHeading: "Limits for each dawg",
  limitsText:
    "A run stops at its limit, and says so in its report. At a day’s limit its messages wait until tomorrow. A dawg’s own limits, in its About, come first.",
  limitsNote:
    "Time waiting for the model or for you does not count, and tokens the model already holds are free.",
  limitProblem: (why: string) => `Not saved: ${why}`,
  loading: "Reading the settings…",

  // About. ----------------------------------------------------------------------------------------
  aboutLimits: "Limits",
  aboutLimitsText:
    "When it works with nobody watching. Time waiting for the model or for you does not count.",
  theDefault: "The default",
  ownLimit: (value: string) => `Its own. The default is ${value}.`,
  useDefault: "Use the default",
  defaultFor: (label: string) => `Use the default for ${label.toLowerCase()}`,
  defaultsIn: "The defaults are in",
  settingsDawgs: "Settings → Dawgs",
} as const;
