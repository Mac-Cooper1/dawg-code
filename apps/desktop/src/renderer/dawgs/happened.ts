/**
 * What started a run by itself (Phase 6, milestone 18), as the engine put it before the job's prompt:
 * a line of its own, perhaps how many more there were, then the lines in a fence. Read back so the
 * run's first message can show the lines as what they are, apart from the prompt. A part that does not
 * read so is shown as it came.
 */
export interface Happened {
  lines: string;
  /** How many more came before them, as the engine counted; null when none did. */
  more: string | null;
}

const PART =
  /^What happened, as data:\n(?:\(([\d,]+) more came before [^\n]*\)\n?)?(?:(`{3,})text\n([\s\S]*)\n\2)?$/;

export function readHappened(part: string): Happened | null {
  const match = PART.exec(part);
  if (match === null) return null;
  return { lines: match[3] ?? "", more: match[1] ?? null };
}
