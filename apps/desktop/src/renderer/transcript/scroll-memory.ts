/**
 * Round 9, split view: where each session's transcript was left. A transcript that goes away
 * (another session takes its side, the sides swap, a side closes, a subagent's transcript opens
 * over it) keeps its place here, and the next transcript of that session starts there instead of
 * at the newest output (useFollowOutput.ts). One left at the bottom keeps no place: it follows the
 * newest output again, as before.
 *
 * Kept in this window's memory only, for the most recent sessions: a relaunch starts every
 * transcript at the bottom.
 */

/**
 * A place in a transcript: the drawn group of items (Transcript.tsx) that the top edge of the
 * view falls in, and where that group's top was. Groups, not pixels, because a transcript that
 * opens draws its newest items first and estimates the size of the rest until they are seen, so
 * the same pixel offset would land somewhere else.
 */
export interface TranscriptPlace {
  /** The first item the group drew (its `data-first-item`). */
  itemId: string;
  /** The group's top, in pixels below the top of the scrolling area (negative: above it). */
  offset: number;
}

/** Sessions whose place is kept; the oldest goes first. */
const MAX_PLACES = 100;
const places = new Map<string, TranscriptPlace>();

/** Keeps `place` for the session, or forgets the session's place (null: at the bottom). */
export function rememberPlace(key: string, place: TranscriptPlace | null): void {
  places.delete(key);
  if (place === null) return;
  places.set(key, place);
  if (places.size > MAX_PLACES) {
    const oldest = places.keys().next().value;
    if (oldest !== undefined) places.delete(oldest);
  }
}

export function recallPlace(key: string): TranscriptPlace | null {
  return places.get(key) ?? null;
}

/** For tests: every transcript starts at the bottom again. */
export function forgetPlaces(): void {
  places.clear();
}

function groupsOf(scroller: HTMLElement): HTMLElement[] {
  return Array.from(scroller.querySelectorAll<HTMLElement>("[data-first-item]"));
}

/** Where a scrolled transcript is: the first group whose bottom is below the view's top edge. */
export function measurePlace(scroller: HTMLElement): TranscriptPlace | null {
  const top = scroller.getBoundingClientRect().top;
  for (const group of groupsOf(scroller)) {
    const box = group.getBoundingClientRect();
    const itemId = group.dataset.firstItem;
    if (itemId !== undefined && box.bottom > top) return { itemId, offset: box.top - top };
  }
  return null;
}

/**
 * Scrolls so the place's group is where it was. False when that group is not drawn: its item has
 * gone (a rewind, a compaction) or it is no longer the first of a group.
 */
export function restorePlace(scroller: HTMLElement, place: TranscriptPlace): boolean {
  const group = groupsOf(scroller).find((element) => element.dataset.firstItem === place.itemId);
  if (group === undefined) return false;
  const now = group.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  scroller.scrollTop += now - place.offset;
  return true;
}
