/**
 * Teams the mock engine can start with (Phase 6, milestone 4), so every screen of the Dawgs tab can
 * be seen and tested: the approved mockup's five, a full house of twenty, and one with a dawg
 * that cannot be read; milestone 13: the five while they work alone, their states from runs
 * (dawg-runs.ts `seed`). It starts with none otherwise.
 *
 * No Node APIs (the mock runs in a browser tab too).
 */
import type {
  Dawg,
  DawgDrawing,
  DawgGrants,
  DawgState,
  SubagentColor,
  UnreadableDawg,
} from "@dawg/protocol";

export const MOCK_TEAMS = ["five", "twenty", "unreadable", "alone"] as const;
export type MockTeamName = (typeof MOCK_TEAMS)[number];

export interface MockTeam {
  dawgs: { dawg: Dawg; instructions: string; shown: [DawgState, string] | null }[];
  unreadable: UnreadableDawg[];
}

type Doing = ["working" | "needs-you", string] | "paused";
type Member = [
  name: string,
  role: string,
  drawing: DawgDrawing,
  color: SubagentColor,
  description: string,
  doing?: Doing,
];

const FIVE: readonly Member[] = [
  [
    "Rex",
    "Lead",
    "shepherd",
    "orange",
    "Splits work among the others and brings the answers together.",
    ["working", "Reading what Scout found"],
  ],
  [
    "Scout",
    "Researcher",
    "hound",
    "blue",
    "Finds and reads sources, and says where each fact came from.",
    ["needs-you", "open a new site"],
  ],
  [
    "Biscuit",
    "Writer",
    "spaniel",
    "yellow",
    "Drafts and edits in your voice: release notes, posts, emails.",
    ["working", "Working for Rex"],
  ],
  [
    "Moose",
    "Builder",
    "bulldog",
    "green",
    "Writes and runs code in its own folder, and tests it before it reports.",
  ],
  [
    "Juniper",
    "Reviewer",
    "terrier",
    "purple",
    "Reads work and says what is wrong with it, the most serious first.",
    "paused",
  ],
];

const FIFTEEN_MORE: readonly Member[] = [
  [
    "Pepper",
    "Tester",
    "husky",
    "cyan",
    "Uses each build the way a stranger would, and writes down where it got stuck.",
  ],
  [
    "Hazel",
    "Planner",
    "poodle",
    "pink",
    "Turns a goal into steps, and keeps the list up to date.",
    ["working", "Moving Friday’s steps up a day"],
  ],
  [
    "Tank",
    "Backups",
    "bulldog",
    "red",
    "Checks that last night’s copies can be opened, not only that they exist.",
  ],
  [
    "Olive",
    "Proofreader",
    "dachshund",
    "green",
    "Finds the typo you stopped seeing. Changes nothing without asking.",
    ["needs-you", "pick a word"],
  ],
  [
    "Banjo",
    "Translator",
    "hound",
    "pink",
    "Puts the help pages into Spanish and keeps both in step.",
  ],
  [
    "Mabel",
    "Bookkeeper",
    "spaniel",
    "cyan",
    "Sorts receipts by month and says which ones are missing.",
    ["working", "Sorting November"],
  ],
  ["Ziggy", "Designer", "poodle", "blue", "Sketches screens in plain HTML, small changes first."],
  [
    "Domino",
    "Data cleaner",
    "terrier",
    "orange",
    "Finds the odd rows in a table and explains each one before fixing it.",
  ],
  [
    "Fern",
    "Meal planner",
    "dachshund",
    "yellow",
    "Plans the week’s dinners from what is in season and what is in the fridge.",
  ],
  [
    "Gus",
    "Trip planner",
    "husky",
    "purple",
    "Keeps one page per trip: where, when, what is booked and what is not.",
  ],
  [
    "Nacho",
    "Quiz master",
    "bulldog",
    "yellow",
    "Asks five questions a day about what you read last week.",
    "paused",
  ],
  [
    "Pickle",
    "Practice partner",
    "terrier",
    "green",
    "Talks Spanish with you and corrects one thing at a time.",
  ],
  [
    "Otis",
    "Archivist",
    "shepherd",
    "blue",
    "Files notes where you will look for them, and leaves a pointer behind.",
  ],
  [
    "Waffles",
    "Recipe keeper",
    "spaniel",
    "orange",
    "Rewrites recipes to the pans and the oven you have.",
  ],
  [
    "Clover",
    "Letter writer",
    "dachshund",
    "purple",
    "Drafts the letters you put off, polite and short.",
  ],
];

const FILES = ["Read", "Write", "Edit", "Glob", "Grep"];

function member([name, role, drawing, color, description, doing]: Member, at: number) {
  const handle = name.toLowerCase();
  const paused = doing === "paused";
  const shown = doing === undefined || doing === "paused" ? null : doing;
  const dawg: Dawg = {
    id: `d-${handle.padEnd(8, "0")}`,
    handle,
    name,
    role,
    description,
    picture: { kind: "drawing", drawing, color },
    state: shown?.[0] ?? (paused ? "paused" : "resting"),
    stateDetail: shown?.[1] ?? null,
    mode: "default",
    tools:
      role === "Lead" || role === "Builder"
        ? "all"
        : [...FILES, ...(role === "Reviewer" ? ["Bash"] : ["WebFetch", "WebSearch"])],
    skills: "all",
    model: null,
    effort: null,
    paused,
    createdAt: at,
    updatedAt: at,
  };
  return { dawg, instructions: `${description}\n`, shown };
}

/** Milestone 13: the ids of the team "alone", whose runs `MockDawgRuns.seed` makes. */
export const ALONE_IDS = {
  rex: "d-rex00000",
  scout: "d-scout000",
  biscuit: "d-biscuit0",
  moose: "d-moose000",
} as const;

/** The team by its name, made one after another up to `now`. */
export function mockTeam(name: MockTeamName, now: number): MockTeam {
  const members =
    name === "twenty"
      ? [...FIVE, ...FIFTEEN_MORE]
      : // Milestone 13: alone, what each does comes from its runs; Juniper stays paused.
        name === "alone"
        ? FIVE.map(
            ([n, r, d, c, text, doing]): Member => [
              n,
              r,
              d,
              c,
              text,
              doing === "paused" ? doing : undefined,
            ],
          )
        : FIVE;
  return {
    dawgs: members.map((one, index) => member(one, now - (members.length - index) * 60_000)),
    unreadable:
      name === "unreadable"
        ? [
            {
              id: "d-pepper00",
              problem: "newer",
              message: "Pepper was made by a newer dawg-code. Update dawg-code to use it.",
              name: "Pepper",
              handle: "pepper",
            },
          ]
        : [],
  };
}

/** DAWG_MOCK_DAWGS: one of the teams. Anything else is reported, and there are no dawgs. */
export function parseMockTeam(
  raw: string | undefined,
  log: (message: string) => void,
): MockTeamName | null {
  const value = raw?.trim() ?? "";
  if (value === "") return null;
  const name = MOCK_TEAMS.find((team) => team === value);
  if (name === undefined) {
    log(`Ignoring DAWG_MOCK_DAWGS="${raw}": it must be one of ${MOCK_TEAMS.join(", ")}.`);
  }
  return name ?? null;
}

/**
 * Phase 6, milestone 4: what the mockup's team may touch beside their own folders, for About's
 * grants. Rex reads a project and uses the person's GitHub server; Scout opens two sites without
 * asking; Biscuit may change a folder of notes.
 */
export function mockTeamGrants(homeDir: string): Readonly<Record<string, DawgGrants>> {
  return {
    "d-rex00000": {
      folders: [{ path: `${homeDir}/code/tally`, access: "read", broken: null }],
      hosts: [],
      mcp: ["github"],
    },
    "d-scout000": { folders: [], hosts: ["docs.python.org", "*.wikipedia.org"], mcp: [] },
    "d-biscuit0": {
      folders: [{ path: `${homeDir}/Documents/notes`, access: "write", broken: null }],
      hosts: [],
      mcp: [],
    },
  };
}
