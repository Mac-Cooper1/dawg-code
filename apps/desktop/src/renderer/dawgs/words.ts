/**
 * Every word of the Dawgs tab (Phase 6, milestone 4), in one place, so one test (words.test.ts)
 * holds all of it to the rule: a dawg is called by its name, or "a dawg", and the app is
 * "dawg-code". What the engine refuses, and the starting roles, are the engine's words.
 */
import type { DawgDrawing, DawgMode, DawgState, SubagentColor } from "@dawg/protocol";

/** "Scout", "Scout and Olive", "Scout, Olive and Rex". */
export function listed(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const COUNTS = [
  "no",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
];

/** "four"; from thirteen on, the digits. */
export function counted(count: number): string {
  return COUNTS[count] ?? String(count);
}

export const DRAWING_NAMES: Readonly<Record<Exclude<DawgDrawing, "mark">, string>> = {
  bulldog: "Bulldog",
  hound: "Hound",
  shepherd: "Shepherd",
  terrier: "Terrier",
  poodle: "Poodle",
  spaniel: "Spaniel",
  husky: "Husky",
  dachshund: "Dachshund",
};

export const COLOR_NAMES: Readonly<Record<SubagentColor, string>> = {
  red: "Red",
  orange: "Orange",
  yellow: "Yellow",
  green: "Green",
  cyan: "Cyan",
  blue: "Blue",
  purple: "Purple",
  pink: "Pink",
};

/** A state as its mark is read out, and as the line under a name where nothing says more. */
export const STATE_NAMES: Readonly<Record<DawgState, string>> = {
  resting: "Resting",
  working: "Working",
  "needs-you": "Needs you",
  paused: "Paused",
  "waiting-for-model": "Waiting for the model",
  finished: "Finished",
  failed: "Could not finish",
};

/** What each mode means for a dawg. The labels are the app's own (lib/modes.ts). */
export const MODE_WORDS: Readonly<Record<DawgMode, string>> = {
  default: "Works in its own folder. Asks before anything else.",
  acceptEdits: "Also edits the folders you gave it. Asks before anything else.",
  plan: "Reads and plans; changes nothing",
  auto: "A safety check lets safe calls run; the rest ask",
  dontAsk: "Only what rules allow; the rest is refused",
};

export const TOOL_GROUP_NAMES = {
  read: "Read files",
  write: "Write files",
  run: "Run commands",
  search: "Search the web",
  open: "Open sites",
  // Milestone 6: handing part of the work to a teammate.
  hand: "Hand out work",
} as const;

export const WORDS = {
  // The switch and the roster. --------------------------------------------------------------------
  tab: "Dawgs",
  code: "Code",
  show: "Show",
  needYou: (count: number) => (count === 1 ? "1 needs you" : `${count} need you`),
  sidebar: "Dawgs",
  newDawg: "New dawg",
  search: "Search dawgs",
  all: "All dawgs",
  none: "No dawgs yet",
  noMatch: "Nobody by that name or role.",
  needs: (why: string | null) => (why === null ? "Needs you" : `Needs you: ${why}`),
  more: (name: string) => `More for ${name}`,
  /** A dawg that cannot be read, where even its name cannot be told. */
  unnamed: "Unknown dawg",
  unreadable: "Cannot be used",

  // A row's menu. ---------------------------------------------------------------------------------
  edit: "Edit",
  copy: "Make a copy",
  pause: "Pause",
  resume: "Resume",
  up: "Move up",
  down: "Move down",
  delete: "Delete…",
  moved: (name: string, place: number, of: number) => `${name} is now ${place} of ${of}`,

  // All dawgs. ------------------------------------------------------------------------------------
  everyone: "Everyone",
  open: (name: string) => `Open ${name}`,
  answer: "Answer",
  newCard: "Give it a name and a role",
  loading: "Looking for your dawgs…",
  notLoaded: "Your dawgs could not be read.",
  again: "Try again",

  // First visit. ----------------------------------------------------------------------------------
  first: "Who do you need first?",
  what: "A dawg is a helper with a name, a role and a memory of its own, and it picks up where you left off.",
  ownRole: "Start with a role of your own",

  // New dawg. -------------------------------------------------------------------------------------
  copyOf: (name: string) => `New dawg, from a copy of ${name}`,
  startRole: "Start from a role",
  changePicture: "Change the picture",
  name: "Name",
  namePlaceholder: "What you will call it",
  role: "Role",
  rolePlaceholder: "What it is for, in a word or two",
  description: "What it does",
  descriptionPlaceholder: "One sentence. The others read it to know when to ask.",
  moreOptions: "More options",
  picture: "Picture",
  color: "Colour",
  handle: "Handle",
  instructions: "Instructions",
  tools: "Tools",
  skills: "Skills",
  noSkills: "You have no skills yet.",
  startCopy: "Start from a copy of",
  make: (name: string) => (name === "" ? "Make a dawg" : `Make ${name}`),
  making: (name: string) => (name === "" ? "Making it…" : `Making ${name}…`),
  cancel: "Cancel",
  promise: "It works in its own folder, and asks before anything else.",

  // Pictures of the person's own. -----------------------------------------------------------------
  ownPicture: "Your picture",
  choosePicture: "Use a picture of your own…",
  chooseAnother: "Use another picture…",
  pictureKinds: "That file is not a picture dawg-code can use. Choose a PNG or a JPEG.",
  pictureTooLarge: "That picture is too large. Choose one under 20 MB.",
  pictureBroken: "That picture could not be opened. Choose another.",
  pictureTooWide: "That picture is more than 8,192 pixels on a side. Choose a smaller one.",
  pictureAfter: (name: string, why: string) =>
    `${name} is made, but your picture was not kept. ${why}`,

  // A dawg's page. --------------------------------------------------------------------------------
  pages: (name: string) => `${name}’s pages`,
  chat: "Chat",
  about: "About",
  pausedLine: "Paused. Takes no work from the others",
  modeHead: (name: string) => `What ${name} may do alone`,
  mode: (label: string) => `Mode: ${label}`,
  chats: (name: string) => `${name}’s chats`,
  mainChat: "Main chat",
  untitledChat: "New chat",
  newChat: "New chat",
  ready: (name: string) => `${name} is ready`,
  readyText: (name: string) =>
    `Say what you need, in your own words. What ${name} learns about you and the work, it keeps.`,
  readyOther: (name: string) => `A new chat with ${name}`,
  readyOtherText:
    "It remembers what it knows about you and the work. The main chat stays as you left it.",
  openingChat: "Opening the chat…",
  chatNotOpened: (name: string) => `The chat with ${name} could not be opened.`,
  chatGone: "This chat was deleted.",
  openMain: "Open the main chat",
  messageTo: (name: string) => `Message to ${name}`,
  message: (name: string) => `Message ${name}. / for commands, @ to mention a file`,
  waiting: {
    permission: (name: string) => `Waiting on you. A message here says no, and tells ${name} why`,
    question: () => "Waiting on you. A message here answers the question",
    plan: () => "Waiting on you. A message here keeps planning, with your feedback",
    elicitation: () => "Waiting on you. Answer the form above; a message here declines it",
  },

  // About. ----------------------------------------------------------------------------------------
  who: "Who it is",
  canUse: "What it can use",
  mayDo: "What it may do",
  change: "Change",
  alwaysOn: "Always on. It keeps its notes with them.",
  changed: (name: string) => `You changed ${name}.`,
  putBack: "Put it back",
  save: "Save changes",
  saving: "Saving…",
  deleteNamed: (name: string) => `Delete ${name}…`,

  // Deleting. -------------------------------------------------------------------------------------
  deleteTitle: (name: string) => `Delete ${name}?`,
  deleteText: "Its chats, its memory and its folder go to the Trash.",
  deleteWorking: (name: string) => `${name} is working. That stops first.`,
  deleteConfirm: "Delete",
  deletedElsewhere: (name: string) => `${name} was deleted.`,

  // What went wrong, before the engine's own sentence. --------------------------------------------
  notChanged: (name: string) => `${name} was not changed`,
  notDeleted: (name: string) => `${name} was not deleted`,
  // The panes beside a chat (confinement review): nothing of the app's runs in a dawg's folder.
  changesLater: "Not for dawgs yet",
  changesLaterText: (name: string) =>
    `What ${name} changes in its folder will show here in a later version of dawg-code.`,
  // About's grants (milestone 3's): what a dawg may touch beside its own folder.
  mcpServers: "MCP servers",
  mcpNone: "None set up. Add one in Settings → MCP servers.",
  mcpNote: "A server runs as you, outside its folder: granting one grants all it can do.",
  folders: "Folders besides its own",
  foldersNone: "None. It works in its own folder.",
  sites: "Sites it opens without asking",
  sitesNone: "None. It asks before it opens a new one.",
  add: "Add…",
  addFolder: (name: string) => `Add a folder for ${name}`,
  addSite: (name: string) => `Add a site for ${name}`,
  site: "Site",
  siteHint: "A name like example.com, or *.example.com for every name under it.",
  addIt: "Add",
  chooseFolder: (name: string) => `Choose a folder for ${name}`,
  readOnly: "Read only",
  canChange: "Can change",
  access: (folder: string) => `What it may do in ${folder}`,
  takeBack: (what: string) => `Take back ${what}`,
  takesBack: (name: string) => `Taking a grant back stops ${name}’s running commands at once.`,
  terminalLaterText: (name: string) =>
    `A terminal in ${name}’s folder will come in a later version of dawg-code.`,
  deleteUnanswered: (name: string) =>
    `There was no answer about deleting ${name}, and it is still here. Try again in a moment.`,
  deleteUnknown: (name: string) =>
    `There was no answer about deleting ${name}. Look for it in a moment before trying again.`,
  forGoodTitle: (name: string) => `Delete ${name} for good?`,
  forGoodText: (name: string) => `The Trash could not take ${name}, so nothing was deleted yet.`,
  forGoodGoes: "Its chats, its memory and its folder are removed, and cannot be put back.",
  forGoodConfirm: "Delete for good",
  notMoved: "The order was not saved",

  // A dawg suggests a dawg, or a change to itself (milestone 9). ---------------------------------
  suggests: (name: string) => `${name} suggests a new dawg`,
  suggestsChange: (name: string) => `${name} suggests a change to itself`,
  asksFor: "What it asks for",
  notNow: "Not now",
  laterHint: "You can change all of this later.",
  writtenOut:
    "Some of this held characters that hide or reorder text. Each is written out here, as \\u{…}, and kept that way unless you change it.",
  writtenOutHere: "Written out: it held characters that hide or reorder text.",
  namedTools: (names: string) => `Named: ${names}`,
  grantFolder: (path: string, write: boolean) =>
    write ? `Read and change the folder ${path}` : `Read the folder ${path}`,
  grantHost: (host: string) => `Open the site ${host}`,
  grantMcp: (server: string) => `Use the MCP server ${server}`,
  made: (name: string) => `You made ${name}`,
  openTheChat: "Open the chat",
  saidNotNow: "You said not now",
  saidNotNowNote: (note: string) => `You said not now · “${note}”`,
  now: "Now",
  suggested: "Suggested",
  changeIt: (name: string) => `Change ${name}`,
  appliesNext: (name: string) => `It applies from ${name}’s next chat. This one goes on as it is.`,
  changedFields: (name: string, fields: string) => `You changed ${name}’s ${fields}`,
  waitingProposal: (name: string) =>
    `Waiting on you. A message here means not now, and tells ${name} why`,

  // A dawg as files (milestone 9). ----------------------------------------------------------------
  newMenu: "New",
  newDawgHint: "One helper, with a name and a role",
  importDawg: "Import a dawg…",
  importHint: "From a folder someone exported",
  importTitle: "Import a dawg",
  importNoPicker: (why: string) => `The folder picker could not open. ${why}`,
  fromFolder: "A dawg from a folder",
  importFrom: (folder: string) => `From ${folder}`,
  importWarning:
    "Someone else wrote this. Read every word before you make it: it starts asking before it does anything, with nothing granted.",
  importReading: "Reading the folder…",
  importNotRead: "This folder could not be read as a dawg.",
  chooseAnotherFolder: "Choose another folder",
  export: "Export…",
  exportTitle: (name: string) => `Export ${name} to a folder`,
  exported: (name: string, folder: string) => `Exported ${name} to ${folder}`,
  exportFailed: (name: string, why: string) => `${name} was not exported. ${why}`,
  // Memory (milestone 5). ------------------------------------------------------------------------
  memory: "Memory",
  notes: "Notes",
  memoryPages: (name: string) => `${name}’s notes`,
  alwaysInMind: "Always in mind",
  dayByDay: "Day by day",
  aboutYou: "About you",
  everyDawgReads: "Every dawg reads this",
  indexSub: (name: string) => `${name} reads this page before every chat.`,
  noteSub: (name: string) => `${name} opens this page when the subject comes up.`,
  daySub: (name: string) => `What ${name} did that day. It looks here when it needs an old detail.`,
  aboutSub: "Every dawg reads this page. Only you change it.",
  bareIndex: (name: string) =>
    `Nothing yet. What ${name} learns about you and the work goes here, and you can correct it.`,
  bareAbout: "Nothing yet. Say who you are and how you like to work, and every dawg will know.",
  emptyNote: "This page is empty.",
  emptyDay: "Nothing was written that day.",
  readingNotes: "Reading the notes…",
  notesNotRead: (name: string) => `${name}’s notes could not be read.`,
  pageNotRead: "This page could not be read.",
  editNotes: "Edit",
  editPage: (title: string) => `Edit ${title}`,
  notesField: (title: string) => `The text of ${title}`,
  saveNotes: "Save the notes",
  savingNotes: "Saving…",
  changedSince:
    "This page changed since you opened it, so what you wrote was not saved. This is what it says now.",
  whatYouWrote: "What you wrote",
  recentChanges: "Recent changes",
  noChanges: "None yet.",
  newToday: "New today",
  changeKinds: { added: "Added", changed: "Changed", removed: "Removed" },
  inMainChat: "In the main chat",
  inChat: (title: string | null) => (title === null ? "In a chat" : `In the chat “${title}”`),
  byYou: "By you",
  elsewhere: "Elsewhere",
  undo: "Undo",
  undoLine: (line: string) => `Undo: ${line}`,
  putBackLine: (line: string) => `Put it back: ${line}`,
  remembered: "Remembered",
  forgot: "Forgot",
  rememberedAgain: "Remembered again",
  forgetAgain: "Forget it again",
  forgetAgainLine: (line: string) => `Forget it again: ${line}`,
  changedLine: "Changed",
  changedTo: "to",
  changedBack: "Changed back to",
  changeAgain: "Change it again",
  changeAgainLine: (line: string) => `Change it again: ${line}`,
  memoryWord: "Memory:",
  undoneWord: "Undone:",
  undoKept: "Undo what was kept",
  undoKeptLine: (line: string) => `Undo what was kept: ${line}`,
  showChange: "Show the change",
  hideChange: "Hide the change",
  showChangeOf: (line: string) => `Show the change: ${line}`,
  hideChangeOf: (line: string) => `Hide the change: ${line}`,
  outsideChat: "Outside a chat",
  hidesText:
    "This page holds characters that do not show. A dawg still reads them, so they are written out here as \\u{…}.",
  hidesTextEditing:
    "This page holds characters that do not show. They are here as they are, and saved as they are.",
  noteTooLong: "A note can hold at most 256 KB. Shorten it to save it.",
  aboutTooLong: "About you can hold at most 8 KB. Shorten it to save it.",
  forgotten: "Forgotten",
  rememberIt: "Remember it",
  rememberAgain: (line: string) => `Remember it again: ${line}`,
  today: "Today",
  yesterday: "Yesterday",

  // The palette, the shortcuts and the menu bar. --------------------------------------------------
  showCode: "Show Code",
  showDawgs: "Show Dawgs",
  commandNew: "New dawg…",
  commandImport: "Import a dawg…",
  commandOpen: (name: string) => `Open ${name}`,
  commandAll: "Show all dawgs",
  backToDawgs: "Back to Dawgs",
} as const;
