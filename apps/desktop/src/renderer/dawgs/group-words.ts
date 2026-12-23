/**
 * The words of group chats in the app (Phase 6, milestone 8): the roster's group chats, "New group
 * chat", the group chat's page, its transcript's lines and `@` in its composer. Held to the same
 * rule as ./words.ts by its test: a dawg is called by its name, and the app is "Dawg Code".
 */
import type { DawgGroupPause } from "@dawg/protocol";

/** "3 rounds", "8 member turns": which limit the rounds paused at. */
function pauseWords(pause: DawgGroupPause): string {
  const { limit, count } = pause;
  if (limit === "rounds") return count === 1 ? "1 round" : `${count} rounds`;
  return count === 1 ? "1 member turn" : `${count} member turns`;
}

export const GROUP_WORDS = {
  // The roster. ---------------------------------------------------------------------------------
  heading: "Group chats",
  newGroup: "New group chat",
  newGroupHint: "Two to six of them in one conversation",
  newGroupNeedsTwo: "Make a second dawg first: a group chat has two to six.",
  groupWord: "group chat",
  /** A group chat that cannot be read, where even its name cannot be told. */
  unnamed: "Unknown group chat",
  unreadable: "Cannot be used",
  paused: (pause: DawgGroupPause) => `Paused after ${pauseWords(pause)}`,
  pausedPlain: "Paused",
  speakingPlain: "Speaking",
  needsYou: "Needs you",
  readOnlyLine: "One member left: read only",

  // New group chat. -----------------------------------------------------------------------------
  name: "Name",
  namePlaceholder: "What it is about",
  who: "Who is in it",
  whoHint: "Pick two to six. The first you pick leads.",
  lead: "Lead",
  makeLead: "Make lead",
  makeLeadOf: (name: string) => `Make ${name} the lead`,
  answersLabel: "When you name nobody",
  leadAnswers: (name: string | null) => (name === null ? "The lead answers" : `${name} answers`),
  leadAnswersHint: "And brings in the others when it needs them",
  everyone: "Everyone answers, one after the other",
  everyoneHint: "Anyone with nothing to add passes",
  pauseAfter: "Pause after",
  roundsWithoutYou: "rounds without you",
  rounds: "Rounds",
  fewer: "Fewer rounds",
  more: "More rounds",
  start: (name: string) => (name === "" ? "Start the group chat" : `Start ${name}`),
  starting: (name: string) => (name === "" ? "Starting it…" : `Starting ${name}…`),
  cancel: "Cancel",

  // The group chat's page. -----------------------------------------------------------------------
  answersWhenNobody: (name: string | null) =>
    name === null
      ? "The lead answers when you name nobody"
      : `${name} answers when you name nobody`,
  everyoneWhenNobody: "Everyone answers when you name nobody",
  count: (count: number) => (count === 1 ? "1 dawg" : `${count} dawgs`),
  menuLabel: (name: string, count: number) =>
    `${name}: ${count === 1 ? "1 dawg" : `${count} dawgs`}, who leads, and when it pauses`,
  inThisGroup: "In this group",
  add: "Add",
  addOne: (name: string) => `Add ${name}`,
  takeOut: (name: string) => `Take ${name} out`,
  theLeadAnswers: "The lead answers",
  everyoneShort: "Everyone",
  pausesAfter: "Pauses after",
  deleteGroup: "Delete…",
  deleteTitle: (name: string) => `Delete ${name}?`,
  deleteText:
    "Its conversation is deleted for good. The dawgs in it stay, with what they remember.",
  deleteWorking: (name: string) => `${name} is talking now. That stops first.`,
  deleteConfirm: "Delete",
  ready: (name: string) => `${name} is ready`,
  readyLead: (name: string | null) =>
    `Say what it is about. ${name ?? "The lead"} answers first, or name someone with @.`,
  readyEveryone: "Say what it is about. Everyone answers in turn, or name someone with @.",
  opening: "Opening the conversation…",
  notOpened: (name: string) => `${name} could not be opened.`,
  again: "Try again",
  messageTo: (name: string) => `Message to ${name}`,
  message: "Message the group. @ to name who should answer",
  waiting: (name: string) => `Waiting on you. A message here says no, and tells ${name} why`,
  waitingAnswer: "Waiting on you. Answer the card above first",
  readOnly: (name: string) =>
    `${name} has one member left, so it can be read but not written to. Add a member from its menu to talk in it again.`,

  // The transcript. ------------------------------------------------------------------------------
  showWork: "Show work",
  showWorkOf: (name: string) => `Show ${name}’s work`,
  messageFrom: (name: string) => `${name} said`,
  speaking: (name: string) => `${name} is speaking`,
  speakingAt: (name: string, what: string) => `${name}: ${what}`,
  gettingReady: (name: string) => `${name} is getting ready`,
  passed: (name: string) => `${name} passed`,
  pausedOver: (name: string) => `${name} is paused, so it was passed over`,
  unavailableOver: (name: string) => `${name} could not be read just now, so it was passed over`,
  stopped: (name: string) => `${name} was stopped`,
  pause: (pause: DawgGroupPause) => `Paused after ${pauseWords(pause)}`,
  continue: "Continue",
  continueHint: "It goes on where it stopped, under the same limits.",
  continued: "You chose Continue",
  handedToYou: (name: string | null) =>
    name === null ? "It is yours to decide" : `${name} handed it to you`,
  pausedSay: (pause: DawgGroupPause) =>
    `Paused after ${pauseWords(pause)}. Continue goes on, or send a message.`,
  linesFrom: (group: string) => `From the group chat ${group}`,
  linesLabel: (group: string) => `What was said in ${group}`,

  // `@` in the composer. -------------------------------------------------------------------------
  whoAnswers: "Who should answer",
  everyoneName: "Everyone",
  leadsHere: "Leads here",
  youMeans: "A dawg writes @you to hand the decision to you.",

  // A member's work, opened from its message. -----------------------------------------------------
  workTitle: (name: string, group: string) => `${name}’s work in ${group}`,
  back: "Back to the group chat",

  // The panes beside a group chat. ---------------------------------------------------------------
  noFolder: "A group chat has no folder of its own. Each dawg works in its own.",

  // What went wrong, before the engine's own sentence. --------------------------------------------
  notChanged: (name: string) => `${name} was not changed`,
  notDeleted: (name: string) => `${name} was not deleted`,
  notContinued: (name: string) => `${name} did not go on`,
  deletedElsewhere: (name: string) => `${name} was deleted.`,

  // The palette. ---------------------------------------------------------------------------------
  commandNew: "New group chat…",
  commandOpen: (name: string) => `Open the group chat ${name}`,
} as const;
