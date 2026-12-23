/**
 * Jobs that start on an event, in the mock engine (Phase 6, milestone 18): what a dawg asks for in a
 * chat when a message says "when something changes in ~/notes", "when a build fails" or "when the
 * checks on pull request 12 change", and the jobs of that kind the team "alone" starts with
 * (./dawg-jobs.ts keeps them with the others). Nothing is watched here: "Run now" stands in.
 */
import {
  type DawgJobTrigger,
  type DawgTrigger,
  dawgTriggerWords,
  type PermissionRequest,
} from "@dawg/protocol";
import { earlierToday } from "./earlier-today.ts";

/** What a dawg asks to be started by, with the job around it. */
export interface MockEvent {
  event: DawgTrigger;
  /** The event in words, as the engine says it. */
  schedule: string;
  name: string;
  prompt: string;
  /** What the call gave in place of `cron`. */
  input: Record<string, unknown>;
  /** What the dawg says before the card. */
  said: string;
}

const FOLDER: DawgTrigger = { kind: "folder", path: "/Users/you/notes", own: false };
const COMMAND: DawgTrigger = {
  kind: "command",
  command: "tail -n 0 -F tally/build.log | grep --line-buffered FAIL",
};
const CHECKS: DawgTrigger = {
  kind: "pull-request",
  host: "github.com",
  owner: "you",
  name: "tally",
  number: 12,
};
const words = (event: DawgTrigger) => dawgTriggerWords(event, "~/notes");

const ASKS: readonly (readonly [RegExp, MockEvent])[] = [
  [
    /\bwhen (the|its) checks\b|\bchecks (on|of) pull request\b/i,
    {
      event: CHECKS,
      schedule: words(CHECKS),
      name: "Checks before the release",
      prompt:
        "Say which checks ended and how. If one failed, read what it ran and say in two lines what is most likely wrong.",
      input: { pull_request: 12, repository: "tally" },
      said: "I can look at the checks as they end. Here is exactly which ones, and what I would do.",
    },
  ],
  [
    /\bwhen(ever)? (a|the) (build|line|log)\b/i,
    {
      event: COMMAND,
      schedule: words(COMMAND),
      name: "Failing builds",
      prompt: "Say which build failed, and the first thing in the log that went wrong.",
      input: { command: COMMAND.kind === "command" ? COMMAND.command : "" },
      said: "I can keep a command running that watches the log. Here is the whole command, and what I would do when it prints a line.",
    },
  ],
  [
    /\bwhen(ever)? (something|a file|anything)\b/i,
    {
      event: FOLDER,
      schedule: words(FOLDER),
      name: "New notes",
      prompt:
        "Read what is new in my notes. Say in three lines what matters, and what needs me this week.",
      input: { folder: "~/notes" },
      said: "I can do that as a job that starts by itself. Here is the folder I would watch, and what I would do.",
    },
  ],
];

/** What a message asks to be started by, or null when it names no event. */
export function askedEvent(text: string): MockEvent | null {
  return ASKS.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

/** Why the person is asked, in the engine's words. */
const REASONS: Readonly<Record<DawgTrigger["kind"], (name: string) => string>> = {
  folder: (name) =>
    `It runs as ${name}, in its own folder and under its own limits, with nobody watching, while Dawg Code is open. What changes there while Dawg Code is closed is not seen, nor what changes while a run of ${name}'s own may be writing there. Its report comes to Activity. You can pause or delete it in Jobs.`,
  command: (name) =>
    `Your yes keeps this command running, in ${name}'s sandbox and with nobody watching, while Dawg Code is open. It is started again when it ends, and it is for this command alone; a script it runs from ${name}'s own folder is one ${name} can change. Each run works as ${name}, under its own limits, and its report comes to Activity. You can pause or delete it in Jobs.`,
  "pull-request": (name) =>
    `Dawg Code looks at these checks every few minutes while it is open, signed in as you, and at no other repository or pull request. Each run works as ${name}, in its own folder and under its own limits, with nobody watching, and its report comes to Activity. You can pause or delete it in Jobs.`,
};

export function eventReason(
  event: DawgTrigger,
  name: string,
): NonNullable<PermissionRequest["reason"]> {
  return REASONS[event.kind](name);
}

/** How a trigger just made is watched. */
export function watchedNow(event: DawgTrigger): DawgJobTrigger {
  return { event, watching: true, why: null, held: null, lastFiredAt: null };
}

/** The team "alone": Biscuit's three, one of each kind, each in another state. */
export function seededEvents(now: number): {
  name: string;
  prompt: string;
  schedule: string;
  trigger: DawgJobTrigger;
  madeDaysAgo: number;
  answer: string | null;
}[] {
  const clock = (time: number) => {
    const at = new Date(time);
    const two = (value: number) => String(value).padStart(2, "0");
    return `${two(at.getHours())}:${two(at.getMinutes())}`;
  };
  const minutes = (count: number) => count * 60_000;
  return [
    {
      name: "New notes",
      prompt:
        "Read what is new in my notes. Put anything that belongs in the release notes into notes/release.md, in my voice, and say what you added.",
      schedule: words(FOLDER),
      trigger: {
        event: FOLDER,
        watching: true,
        why: null,
        held: null,
        lastFiredAt: earlierToday(now, minutes(95)),
      },
      madeDaysAgo: 6,
      answer: "Two notes were new. One line went into the release notes: CSV dates.",
    },
    {
      name: "Failing builds",
      prompt: "Say which build failed, and the first thing in the log that went wrong.",
      schedule: words(COMMAND),
      trigger: {
        event: COMMAND,
        watching: false,
        why: `The command keeps ending: it ended with exit code 1, 4 times in a row. It starts again at ${clock(now + minutes(12))}. It last said: tail: tally/build.log: No such file or directory`,
        held: null,
        lastFiredAt: null,
      },
      madeDaysAgo: 1,
      answer: null,
    },
    {
      name: "Checks before the release",
      prompt:
        "Say which checks ended and how. If one failed, read what it ran and say in two lines what is most likely wrong.",
      schedule: words(CHECKS),
      trigger: {
        event: CHECKS,
        watching: false,
        why: "The checks could not be read. gh is not signed in to github.com.",
        held: null,
        lastFiredAt: null,
      },
      madeDaysAgo: 3,
      answer: null,
    },
  ];
}
