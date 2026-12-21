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
    "Each dawg works in a sandbox on your own macOS account. It is a fence, not a separate computer: the MCP servers you give a dawg run outside it. A hook's command runs inside it.",
  loading: "Loading…",
} as const;

/** The start of a text, cut after a word, with an ellipsis where it was cut. */
function shortened(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, "")}…`;
}

const clock = (time: number) => {
  const at = new Date(time);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
};

/**
 * Milestone 14: work handed over without waiting, from the approved mockup: the row of a handoff
 * that did not wait, the line a report wakes, and "Send to a dawg…" in a coding session.
 */
export const NO_WAIT_WORDS = {
  // The row in a dawg's chat. ------------------------------------------------------------------------
  withoutWaiting: ", without waiting",
  sentAt: (time: number) => `Sent ${clock(time)}`,
  reportAt: (time: number) => `Report at ${clock(time)}`,
  inInbox: "In its inbox",
  inboxLine: (name: string, ahead: number) =>
    ahead === 0
      ? `In ${name}’s inbox. It starts when the model has room.`
      : `In ${name}’s inbox, behind ${ahead === 1 ? "one message" : `${ahead} messages`}. It starts when ${name} is free.`,
  /** The line of the turn a report woke, in the chat of the dawg that handed the work over. */
  woke: (name: string, time: number, sender: string) =>
    `${name}’s report came at ${clock(time)}, and ${sender} was told.`,

  // "Send to a dawg…" in a coding session. ---------------------------------------------------------
  command: "Send to a dawg…",
  more: "More ways to send",
  heading: "Send to a dawg",
  which: "Which dawg",
  says: (name: string) =>
    `${name} gets these words as a message from you, and nothing else of this session. It works on them alone, in its own folder, and this session does not wait. The report comes to ${name}’s Activity.`,
  paused: (name: string) =>
    `${name} is paused. The message waits in its inbox until you resume it.`,
  allPaused: "All dawgs are paused. The message waits in the inbox until you resume them.",
  send: (name: string) => `Send to ${name}`,
  sendNone: "Send",
  cancel: "Cancel",
  noDawgs: "There are no dawgs yet. Make one on the Dawgs side.",
  nothingToSend: "Write the message first: the composer is empty.",
  /** A dawg whose messages wait for tomorrow, at a day's limit. */
  atDayLimit: "Tomorrow",
  /** The line in the coding session once it is sent. */
  sent: (name: string, text: string) =>
    `You sent this to ${name}: “${shortened(text, 70)}” It works on it alone; the report comes to its Activity.`,
  open: (name: string) => `Open ${name}`,

  // The card for a coding session's Workflow step to a dawg (second look). ---------------------
  stepHeading: "A workflow's step",
  stepAllowOne: "Allow this step",
  stepAllowSession: "Allow for this session",
  stepNo: "Say no",
  stepHint: (name: string) =>
    `Allow this step lets ${name} do this one. Allow for this session lets this session's workflows hand ${name} steps until the session closes, and saves nothing.`,
} as const;
