/**
 * The words of handoffs in the app (Phase 6, milestone 6): the row in a chat, the first-handoff
 * card, the Tasks pane and the Dawgs settings page. Held to the same rule as ./words.ts by its
 * test: a dawg is called by its name, and the app is "dawg-code".
 */
/** A dawg as the person is shown it: its name, and its handle where there is one. */
type Named = { name: string; handle?: string | undefined };
const named = (dawg: Named) =>
  dawg.handle === undefined ? dawg.name : `${dawg.name} (@${dawg.handle})`;

export const HANDOFF_WORDS = {
  // The row in the transcript. ---------------------------------------------------------------------
  handedWorkTo: "handed work to",
  asked: (from: string) => `${from} asked:`,
  starting: "Starting…",
  workingNow: "Working",
  workingOn: "Working on it",
  done: "Done",
  stepsOf: (name: string) => `What ${name} is doing`,
  inLine: "Waiting for its turn",
  waitingForModel: "Waiting for the model",
  doneIn: (time: string) => `Done in ${time}`,
  failed: (why: string) => `Could not finish: ${why.replace(/\.$/, "")}`,
  stopped: "Stopped before it finished",
  noAnswer: "It finished without an answer.",
  showAll: "Show the whole answer",
  showLess: "Show less",
  showWork: "Show work",
  showWorkOf: (name: string) => `Show ${name}’s work`,
  rowLabel: (name: string, state: string) => `${name}: ${state}`,

  // The run, opened from the row. --------------------------------------------------------------------
  messageFrom: (name: string) => `Message from ${name}`,
  askedLine: "asked",
  workTitle: (name: string, from: string) => `${name}’s work for ${from}`,
  loadingWork: (name: string) => `Loading ${name}’s work…`,
  back: "Back to the chat",

  // The first handoff to a teammate. -----------------------------------------------------------------
  // Names need not be unique, so the handles say which dawgs these are (review).
  cardTitle: (from: Named, to: Named) => `Let ${named(from)} hand work to ${named(to)}?`,
  cardWhy: (from: string, to: string) =>
    `${to} works in its own folder, under its own limits. It sees what ${from} wrote here, and nothing else of this chat.`,
  cardHint: (from: string, to: string) =>
    `Always allow lets ${from} hand work to ${to} from now on. You can take it back in About.`,
  allowOnce: "Allow once",
  always: "Always allow",
  no: "No…",
  sayNo: "Say no",
  noteBack: "Back",
  why: (from: string) => `Tell ${from} why, or what to do instead (optional)`,
  once: (from: string, to: string) => `You let ${from} hand work to ${to}, this once`,
  fromNow: (from: string, to: string) => `You let ${from} hand work to ${to} from now on`,
  saidNo: (note: string) => (note === "" ? "You said no" : `You said no: “${note}”`),

  // A teammate's own ask, in the chat that started it. ------------------------------------------------
  askedBy: (dawg: Named) => `Asked by ${named(dawg)}`,
  workingFor: (name: string, from: string | null) =>
    from === null ? name : `${name}, working for ${from}`,

  // About: whom it may hand work to. -------------------------------------------------------------------
  mayHandTo: "May hand work to",
  everyDawg: "Every dawg",
  everyOneChosen: "Every dawg is chosen",
  noTeammates: "There are no other dawgs yet.",
  handTip: (name: string) =>
    `${name} asks you the first time it hands work to one that is not chosen here. Each does the work in its own folder, under its own limits.`,

  // The Tasks pane. ------------------------------------------------------------------------------------
  tasksHeading: "Handed to teammates",
  open: "Open",
  stop: "Stop",
  stopTitle: (name: string) => `Stop ${name}’s work?`,
  stopConfirm: "Stop it",
  stopText: (name: string, from: string) =>
    `${name} ends its work where it is. ${from} hears that it was stopped, and what ${name} did so far stays in its run.`,

  // The Dawgs settings page. -----------------------------------------------------------------------------
  settingsTitle: "Dawgs",
  hopsHeading: "Handing work on",
  hopsLabel: "How far a handoff goes",
  hops: (count: number) =>
    count === 1
      ? "One step: a teammate does the work itself"
      : `${count} steps: a teammate may hand it on ${count === 2 ? "once" : `${count - 1} times`}`,
  hopsText:
    "When one dawg hands work to a teammate, the teammate does it in its own folder, under its own limits. With more than one step, the teammate may hand part of it on, as far as you allow here. Each step needs your yes the first time.",
  hopsSaved: "Saved",
  hopsProblem: (why: string) => `The setting could not be saved. ${why}`,
  fenceHeading: "What a dawg's folder is",
  fence:
    "Each dawg works in a sandbox on your own macOS account. It is a fence, not a separate computer: your MCP servers and hooks run outside it.",
  loading: "Loading…",
} as const;
