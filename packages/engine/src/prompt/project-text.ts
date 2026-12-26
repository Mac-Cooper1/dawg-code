/**
 * A project's own text, and where a session has it. The text is the instruction files (the
 * person's and the project's), the memory folder with what its index held, and the memory of an
 * agent the session runs as. There are two places for it:
 *
 *   start   in the system message, with the rest of what every request starts with;
 *   note    in the session's first note, after the session context.
 *
 * With `note` the system message and the tools are the same in every project, so a server that has
 * read them once, or saved them, need not read them again for the next project.
 *
 * As a note the text must stay true, so the model's newest copy is always the current one. A
 * session that opens with another copy in its conversation, or with none, is given the text again
 * in a note of its own (`project_text`), which replaces the earlier ones; a compaction puts it in
 * the first note in place of the old copy. What the model has been given is read back from its view
 * (`knownProjectText`), so an open session and the same session resumed agree.
 *
 * The place is chosen once, when a session opens, as its prompt set is (./sets.ts), and only for
 * main coding sessions. See docs/specs/phase-2-engine-core.md, "Where a project's text goes".
 */
import type { Message, UserMessage } from "../contracts/messages.ts";
import { type MemoryIndex, renderMemoryFolder } from "../memory/memory.ts";
import { chooseByVariable } from "./choice.ts";
import {
  NOTE_CLOSE,
  NOTE_OPEN,
  PROJECT_TEXT_GONE,
  PROJECT_TEXT_REPLACED,
  quoteNoteMarkers,
  SESSION_CONTEXT_OPENING,
} from "./notes.ts";

/** Every place, in a fixed order. */
export const PROJECT_TEXT_PLACEMENTS = ["start", "note"] as const;

export type ProjectTextPlacement = (typeof PROJECT_TEXT_PLACEMENTS)[number];

export function isProjectTextPlacement(value: unknown): value is ProjectTextPlacement {
  return PROJECT_TEXT_PLACEMENTS.some((placement) => placement === value);
}

/** Names the place, or `auto` for the model's own. In the environment or the settings' `env`. */
export const PROJECT_TEXT_VARIABLE = "DAWG_PROJECT_TEXT";

/** The place a session opens with, from the option, `DAWG_PROJECT_TEXT` and the model (./choice.ts). */
export function chooseProjectText(input: {
  option: ProjectTextPlacement | undefined;
  environments: readonly Readonly<Record<string, string | undefined>>[];
  profile: ProjectTextPlacement;
}): { id: ProjectTextPlacement; problem: string | null } {
  return chooseByVariable({
    variable: PROJECT_TEXT_VARIABLE,
    values: PROJECT_TEXT_PLACEMENTS,
    ...input,
  });
}

/** The text of a session that has it in its notes. */
export interface NotedProjectText {
  /** As it is now, from `renderProjectText`. */
  now: string;
  /** What it is with these rendered instruction files; its memory stays as the session opened. */
  from(instructions: string): string;
}

const HEADING = "# Instructions and memory for this project";

const FILES_COUNT =
  "The instruction files below come from the user and their project. They are part of your instructions, as if they stood in the system message: where they conflict with the defaults there, follow the files.";

/**
 * The text as a note holds it, note markers in it quoted; "" when there is none. It depends only on
 * what is given, so the same files always give the same bytes.
 */
export function renderProjectText(input: {
  /** The rendered instruction files; "" when there are none. */
  instructions: string;
  /** The project's memory as the session opened; null when it has none. */
  memory: MemoryIndex | null;
  /** The memory prompt of the agent the session runs as; "" when it has none. */
  agentMemory: string;
}): string {
  const instructions = input.instructions.trimEnd();
  const parts = [
    ...(instructions === "" ? [] : [FILES_COUNT, instructions]),
    ...(input.memory === null ? [] : [renderMemoryFolder(input.memory)]),
    ...(input.agentMemory === "" ? [] : [input.agentMemory]),
  ];
  return parts.length === 0 ? "" : quoteNoteMarkers([HEADING, ...parts].join("\n\n"));
}

/** The words of a note that is one text; null for any other message. */
function noteWords(message: Message | undefined): string | null {
  if (message?.role !== "user" || message.kind !== "note" || message.content.length !== 1) {
    return null;
  }
  const [part] = message.content;
  if (part?.type !== "text") return null;
  const [open, close] = [`${NOTE_OPEN}\n`, `\n${NOTE_CLOSE}`];
  if (!part.text.startsWith(open) || !part.text.endsWith(close)) return null;
  return part.text.slice(open.length, -close.length);
}

/** A session-context note in its two parts; null for any other message. */
function contextParts(message: Message | undefined): { context: string; text: string } | null {
  const words = noteWords(message);
  if (words === null || !words.startsWith(`${SESSION_CONTEXT_OPENING}\n`)) return null;
  // The context before it is facts in single lines; the first such heading is dawg's own.
  const at = words.indexOf(`\n\n${HEADING}\n`);
  return at === -1
    ? { context: words, text: "" }
    : { context: words.slice(0, at), text: words.slice(at + 2) };
}

/**
 * The copy of the project's text a message gives: null when it gives none, "" when it says that
 * there is none any more.
 */
export function projectTextIn(message: Message): string | null {
  const first = contextParts(message);
  if (first !== null) return first.text === "" ? null : first.text;
  const words = noteWords(message);
  if (words === PROJECT_TEXT_GONE) return "";
  const opening = `${PROJECT_TEXT_REPLACED}\n\n`;
  return words?.startsWith(opening) === true ? words.slice(opening.length) : null;
}

/** The copy the model goes by, the newest in its view; "" when it has none. */
export function knownProjectText(view: readonly Message[]): string {
  for (let i = view.length - 1; i >= 0; i--) {
    const text = projectTextIn(view[i] as Message);
    if (text !== null) return text;
  }
  return "";
}

/**
 * A view that a compaction rebuilt from its first message, with `text` (from `renderProjectText`)
 * in that message and no other copy after it. Null when the view does not begin with a session's
 * context, so there is no place for it.
 */
export function withProjectText(view: readonly Message[], text: string): Message[] | null {
  const first = contextParts(view[0]);
  if (first === null) return null;
  const words = text === "" ? first.context : `${first.context}\n\n${text}`;
  const renewed: UserMessage = {
    ...(view[0] as UserMessage),
    content: [{ type: "text", text: `${NOTE_OPEN}\n${words}\n${NOTE_CLOSE}` }],
  };
  return [renewed, ...view.slice(1).filter((message) => projectTextIn(message) === null)];
}

/**
 * The history a compaction takes its recent turns from: a copy given again in a later note is put
 * in the first message, which a compaction keeps, so it is no part of those turns and takes none
 * of their room. Without such a note, the history as it is.
 */
export function withProjectTextFirst(history: readonly Message[]): readonly Message[] {
  const again = history.slice(1).some((message) => projectTextIn(message) !== null);
  return (again ? withProjectText(history, knownProjectText(history)) : null) ?? history;
}
