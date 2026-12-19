/**
 * The words of jobs in the app (Phase 6, milestone 15): a dawg's Jobs view, the card on which the
 * person makes a job a dawg asks for, and the line it leaves in the chat. Beside words.ts and
 * report-words.ts, under the same test (words.test.tsx): a dawg is called by its name, never a bot
 * or an agent.
 *
 * A job's name, schedule and prompt are shown written out; these are dawg-code's words around them.
 */

export const JOB_WORDS = {
  // The tab and the view. ------------------------------------------------------------------------
  jobs: "Jobs",
  heading: (name: string) => `${name}’s jobs`,
  lead: (name: string) =>
    `Each one runs on its schedule, or when what it waits for happens, while dawg-code is open, even with no window. To make one, ask ${name} in a chat: you approve each job, and see all it will do.`,
  none: (name: string) =>
    `No jobs yet. Ask ${name} in a chat for something it should do on a schedule, or when something happens.`,
  reading: "Reading its jobs…",
  notRead: "Its jobs could not be read.",
  again: "Try again",
  paused: "Paused",

  // A job's buttons. -----------------------------------------------------------------------------
  runNow: "Run now",
  inLine: "In line",
  pause: "Pause",
  resume: "Resume",
  changeSchedule: "Change the schedule",
  delete: "Delete…",
  showPrompt: "Show the whole prompt",
  showLess: "Show less",

  // What it shows. -------------------------------------------------------------------------------
  next: "Next",
  last: "Last",
  mode: "Mode",
  notWhilePaused: "Not while it is paused",
  onceAllResumed: (when: string) => `${when}, once you resume all dawgs`,
  onceResumed: (when: string, name: string) => `${when}, once you resume ${name}`,
  oncePluggedIn: (when: string) => `${when}, once the Mac is plugged in`,
  notRunYet: "Not run yet",
  askedNow: (time: string) => `Asked to run now, ${time}`,
  inLineSince: (time: string) => `In line since ${time}`,
  openReport: "Open the report",
  openRun: "Open the run",
  caughtUp: (missed: number, at: string) =>
    `It was due ${missed} times while dawg-code was closed, the Mac asleep or on battery, or the dawgs paused; it ran once, ${at}.`,
  approved: (day: string, chat: string) => `You approved it ${day}, ${chat}.`,
  approvedNoChat: (day: string) => `You approved it ${day}.`,
  inMainChat: "in the main chat",
  inChat: (title: string) => `in the chat “${title}”`,
  inAChat: "in a chat",

  // Milestone 18: one that starts on an event. ---------------------------------------------------
  watching: "Watching",
  watches: "Yes",
  watchesNot: "Not now",
  onlyAllResumed: "Once you resume all dawgs",
  onlyResumed: (name: string) => `Once you resume ${name}`,
  onlyPluggedIn: "Once the Mac is plugged in",
  lastEvent: "Started by itself",
  noEventYet: "Not yet",
  /** A run of it waits at one of its dawg's limits, in the engine's words. */
  held: (why: string) => `${why}. What happens meanwhile is gathered for the run after.`,
  notSeenClosed: "What changes while dawg-code is closed is not seen.",
  changeEvent: (name: string) => `To change what starts it, ask ${name} in a chat.`,
  showCommand: "Show the whole command",
  pullRequest: (number: number) => `Pull request ${number}`,
  eventIs: {
    folder: "The folder it watches",
    command: "The command it keeps running",
    "pull-request": "The pull request it looks at",
  },

  // Changing the schedule. -----------------------------------------------------------------------
  every: "Every",
  everyDay: "Every day",
  day: "Day",
  at: "at",
  time: "Time",
  cron: "Schedule",
  cronHint: "Five fields, in local time: minute, hour, day of the month, month, day of the week.",
  saveSchedule: "Save the schedule",
  cancel: "Cancel",
  onlyTime: (name: string) =>
    `Only the time changes. What it does stays as you approved it; to change that, ask ${name} in a chat, and it asks you again.`,
  badTime: "Write the time as hours and minutes, like 09:00.",
  noCron: "Write the five fields of a schedule.",

  // Deleting one. --------------------------------------------------------------------------------
  deleteTitle: (job: string) => `Delete the job ${job}?`,
  deleteText:
    "It does not run again, and a run of it still waiting goes too. What it did stays in Activity.",
  deleteConfirm: "Delete",

  // What failed. ---------------------------------------------------------------------------------
  notChanged: (job: string) => `The job ${job} was not changed`,
  notRun: (job: string) => `The job ${job} was not run`,
  notDeleted: (job: string) => `The job ${job} was not deleted`,

  // The roster. ----------------------------------------------------------------------------------
  nextShort: (when: string) => `Next: ${when}`,
  nextRun: (when: string) => `Next run ${when}`,
  restingNext: (when: string) => `Resting. Next run ${when}`,

  // The card in a chat. --------------------------------------------------------------------------
  permission: "Permission needed",
  name: "Name",
  nameNote: "Notifications use this name, never the prompt.",
  schedule: (words: string) => `Schedule: ${words}`,
  prompt: "The prompt each run is given",
  /** Milestone 18: what starts it, in words, where a schedule is. */
  event: (words: string) => `It runs ${words}`,
  now: "Now",
  nowJob: (name: string, schedule: string) => `Now: ${name}, ${schedule}`,
  /** Review: the mode its runs work in, on the card; a change that makes it stricter says so. */
  runsIn: (mode: string) => `It runs in ${mode} mode, or in its dawg’s mode when that is stricter.`,
  stricterNow: (mode: string, was: string) =>
    `It runs in ${mode} mode from now on, not ${was}: a change never makes it freer.`,
  make: "Make the job",
  change: "Change the job",
  no: "No…",
  tellWhy: (name: string) => `Tell ${name} why, or what to do instead (optional)`,
  sayNo: "Say no",
  back: "Back",
  hint: "Every job is asked for like this, once. No rule, mode or setting makes one.",
  needsName: "Give the job a name.",

  // The line it leaves. --------------------------------------------------------------------------
  made: (job: string, schedule: string) => `You made the job ${job}, ${schedule}`,
  changed: (job: string, schedule: string) => `You changed the job ${job}, ${schedule}`,
  saidNo: (note: string) => (note === "" ? "You said no" : `You said no: “${note}”`),
  openJobs: "Open Jobs",

  // Where a run came from. -----------------------------------------------------------------------
  fromJob: (job: string, schedule: string) => `From the job ${job}, ${schedule}`,
  jobFirst: "This is a job’s prompt, not typed in a chat",
  /** Milestone 18: over what happened, before the prompt of a run it started. */
  happened: "What happened",
  happenedMore: (more: string) => `${more} more came before, not shown here`,
} as const;
