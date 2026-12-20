/**
 * Every word of the Dawgs tab (Phase 6, milestone 4), in one place, so one test (words.test.ts)
 * holds all of it to the rule: a dawg is called by its name, or "a dawg", and the app is
 * "dawg-code". What the engine refuses, and the starting roles, are the engine's words.
 */
import type { DawgDrawing, DawgMode, DawgState, SubagentColor } from "@dawg/protocol";

/**
 * Milestone 17: a size on disk as the engine says it, in the units a run's limit is set in:
 * "2.4 GB", "512 KB".
 */
export function sizeInWords(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = unit === 0 || value >= 10 ? Math.round(value).toString() : value.toFixed(1);
  return `${shown} ${units[unit]}`;
}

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
  workspace: "Workspace",

  // Milestone 17: the Workspace view. -------------------------------------------------------------
  itsHome: "Its home",
  /** Milestone 20: `givenMore` once it may change a folder of the person's too. */
  homeHint: (name: string, givenMore: boolean) =>
    givenMore === true
      ? `The folder ${name} works in. Outside it, its commands can change only the folders you let it change.`
      : `The folder ${name} works in. Its commands can change nothing outside it.`,
  homeHintShort: (name: string) => `The folder ${name} works in.`,
  reveal: "Reveal in Finder",
  measureAgain: "Measure again",
  measuring: "Measuring…",
  roomUsed: "Room used in its home",
  ofItsLimit: (limit: string) => `of its ${limit}`,
  measuredAt: (time: string) => `Measured at ${time}, and before and after each run`,
  overLimit: (name: string) =>
    `More than its limit: no run of ${name}’s starts until there is room, or you raise the limit.`,
  notWhole:
    "More files than dawg-code counts in one look, so it counts as over its limit until there are fewer.",
  workspaceFailed: (name: string) => `${name}’s workspace could not be read`,
  files: "Files",
  filesNone: "Nothing in it yet.",
  filesMore: (count: number) => `and ${count} more`,
  aLink: "link",
  foldersGiven: "You give folders in",
  copyCard: "A copy of one of your repositories",
  copyHint: (name: string) =>
    `${name} works on its own copy, on branches, with git in its sandbox. Your repository is not touched until you bring a branch in.`,
  makeCopy: "Make a copy of a repository…",
  chooseRepository: (name: string) => `Choose a repository to copy for ${name}`,
  copyTitle: (folder: string) => `Make a copy of ${folder}?`,
  copyText: (name: string, folder: string) =>
    `${name} gets its own copy in its folder, and may read ${folder} from now on, to fetch newer work. It cannot change it, and nothing in it is written.`,
  copyConfirm: "Make the copy",
  copying: (folder: string) => `Making a copy of ${folder}…`,
  noCopy: "No copy was made",
  dismiss: "Dismiss",
  copyMadeFrom: (name: string, folder: string, when: string) =>
    `${name}’s own copy of ${folder}, made ${when}. Your repository is not touched until you bring a branch in.`,
  notYourFolder: (name: string) =>
    `Do not run git in its folder yourself, or open it in a terminal, an editor or a coding session: git there would run what ${name} wrote in its settings, as you. dawg-code opens no session there.`,
  leftOutTitle: "Code in this copy does not run",
  leftOutText: (name: string) =>
    `What would run code is left out of ${name}’s copy: it stays in the repository, on every branch, and none of it runs in its chats or runs.`,
  leftOutMcp: "MCP servers from a repository do not run in a dawg’s sandbox yet.",
  showWhich: "Show which",
  hideWhich: "Hide",
  leftOutMore: (count: number) => `and ${count} more`,
  codeKinds: {
    settings: "Settings",
    mcp: "MCP servers",
    skills: "Skills",
    commands: "Commands",
    agents: "Subagents",
    hooks: "Hooks",
    editor: "Editor",
    shell: "Shell",
    submodules: "Submodules",
    githooks: "Git hooks",
    attributes: "Git attributes",
    environment: "Environment",
    workflows: "CI workflow",
    scripts: "Package scripts",
  },
  branches: "Branches",
  asCopied: "As copied",
  commits: (count: number) => `${count} commit${count === 1 ? "" : "s"}`,
  checkedOut: "checked out",
  readingBranch: "Reading the branch…",
  changesOn: "Changes on this branch",
  nothingNew: "Nothing on this branch that your repository does not have.",
  changesMore: (count: number) => `and ${count} more files`,
  newFile: "New",
  goneFile: "Removed",
  notText: "not text",
  runsCode: (kind: string) => `Runs code: ${kind}`,
  /** `files`: the first few, written out as a list; `count`: how many there are. */
  branchRunsCode: (files: string, count: number) =>
    `This branch changes ${count === 1 ? "a file that runs" : "files that run"} code once you check it out, open or build it: ${files}${count > 5 ? `, and ${count - 5} more` : ""}. Look at ${count === 1 ? "it" : "them"} first. Other files can run code too, a test or a build script: none flagged does not mean none.`,
  readingChanges: "Reading its changes…",
  diffCut: "The rest is not shown.",
  uncommitted: (name: string, count: number) =>
    `${count} file${count === 1 ? "" : "s"} changed in ${name}’s copy and not committed: ${count === 1 ? "it stays" : "they stay"} there.`,
  bring: "Bring the branch into my repository",
  bringHint: (as: string) =>
    `It arrives as ${as}, beside your branches. Nothing switches, your files stay as they are, and nothing from the copy runs.`,
  bringTitle: (branch: string, folder: string) => `Bring ${branch} into ${folder}?`,
  bringText: (name: string, as: string) =>
    `dawg-code fetches it from ${name}’s copy into your repository, as ${as}. Your current branch, your files and your hooks are not touched, and nothing from the copy runs. Checking it out, building or testing it runs its code: look at its changes first.`,
  bringConfirm: "Bring the branch",
  bringing: "Bringing it in…",
  notBrought: "Not brought in",
  broughtAs: "In your repository as",
  broughtRest: "Your branch and your files are as they were.",
  broughtBefore: (as: string) => `Brought in before as ${as}. It has more since.`,
  lookAtIt: "To look at it:",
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
  // Milestone 17: its changes are in its copies of repositories, shown in its Workspace.
  changesInWorkspace: "In its Workspace",
  changesInWorkspaceText: (name: string) =>
    `${name} works on its own copies of your repositories. Their branches and changes show in its Workspace, where you bring a branch into your repository.`,
  openWorkspace: "Open its Workspace",
  // About's grants (milestone 3's): what a dawg may touch beside its own folder.
  mcpServers: "MCP servers",
  mcpNone: "None set up. Add one in Settings → MCP servers.",
  mcpNote: "A server runs as you, outside its folder: granting one grants all it can do.",
  folders: "Folders besides its own",
  foldersNone: "None. It works in its own folder.",
  sites: "Sites it opens without asking",
  sitesNone: "None. It asks before it opens a new one, and its commands reach no site.",
  add: "Add…",
  addFolder: (name: string) => `Add a folder for ${name}`,
  addSite: (name: string) => `Add a site for ${name}`,
  site: "Site",
  siteHint:
    "A name like example.com, or *.example.com for every name under it. Its commands can reach it too.",
  addIt: "Add",
  chooseFolder: (name: string) => `Choose a folder for ${name}`,
  readOnly: "Read only",
  canChange: "Can change",
  /** Milestone 20: what letting it change a folder does to its commands, said where it is given. */
  canChangeHint: (name: string) =>
    `${name}’s commands then ask you first, unless its mode or your rules allow them.`,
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
    write
      ? `Read and change the folder ${path}. Its commands then ask you first, unless its mode or your rules allow them.`
      : `Read the folder ${path}`,
  grantHost: (host: string) => `Open the site ${host}, and let its commands reach it`,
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

  // Code in its own folder that waits for the person's yes (trust/TrustDialog.tsx; milestone 20). -
  itsFolder: (name: string) => `${name}’s folder`,
  /** When the dawg of the folder cannot be named just now. */
  aDawgsFolder: "a dawg’s folder",
  readingItsFolder: (folder: string) => `Reading what is set up in ${folder}…`,
  itsCodeWaits: (code: string, folder: string) =>
    `The ${code} in ${folder} run in the same sandbox as its commands. dawg-code keeps them off until you approve them. Approving covers exactly what is listed; if any of it changes, dawg-code asks again.`,
  /** Under an item that never runs for a dawg: an MCP server, a language server, a preview... */
  itsCodeNever: "A dawg never uses this from its own folder, so approving it changes nothing.",
  itsCodeAllNever: (folder: string) =>
    `Nothing listed here runs for a dawg. It is only said to be in ${folder}.`,
  /** In place of "the project's files" in what the engine says of an item. */
  itsFiles: (folder: string) => `the files in ${folder}`,
  itsFile: (whose: string, folder: string) => `${whose}, in ${folder}`,
  itsCodeMayRun: (code: string) =>
    `These ${code} may run. dawg-code asks again if any of them changes.`,
  itsFolderHasNone: (folder: string) => `Nothing in ${folder} needs your consent.`,

  // The palette, the shortcuts and the menu bar. --------------------------------------------------
  showCode: "Show Code",
  showDawgs: "Show Dawgs",
  commandNew: "New dawg…",
  commandImport: "Import a dawg…",
  commandOpen: (name: string) => `Open ${name}`,
  commandAll: "Show all dawgs",
  backToDawgs: "Back to Dawgs",
} as const;
