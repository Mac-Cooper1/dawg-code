import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  measurePlace,
  recallPlace,
  rememberPlace,
  restorePlace,
  type TranscriptPlace,
} from "./scroll-memory.ts";

/** Within this many pixels of the bottom counts as "at the bottom". */
export const BOTTOM_SLACK_PX = 32;

export function isAtBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_SLACK_PX;
}

/**
 * Keeps a scrolling transcript pinned to its newest output until the person scrolls up, then
 * offers a way back. Works from scroll positions alone (`scrollTop`, `scrollHeight`), so it
 * behaves the same in tests with mocked sizes.
 *
 * - After every render, and whenever the content's size changes (a card opens, an image loads),
 *   the view jumps to the bottom while following.
 * - Scrolling up stops following; scrolling back to the bottom resumes it.
 * - `jumpToLatest` scrolls down (smoothly unless reduced motion is on) and resumes following.
 * - Round 9: a session shown again (a side reopened or swapped, another session and back) starts
 *   where it was left, unless that was the bottom (scroll-memory.ts). `keptItemId` is the item
 *   the transcript must draw for that until the place is back. The place is then held, as
 *   following holds the bottom, while the rest is drawn and measured (groups the browser has not
 *   laid out yet have estimated sizes), until the person scrolls.
 */
export function useFollowOutput(
  scroller: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
  options: {
    reducedMotion: boolean;
    resetKey: string;
    /** The items are there (the transcript has loaded): a kept place can be found. */
    ready: boolean;
  },
) {
  const following = useRef(true);
  /** A smooth scroll is on its way down: positions above the bottom are not the person's. */
  const jumping = useRef(false);
  const [showJump, setShowJump] = useState(false);
  /** The kept place to go back to, until the transcript has drawn it. */
  const pending = useRef<{ key: string; place: TranscriptPlace } | null>(null);
  const key = useRef(options.resetKey);
  const [kept, setKept] = useState<{ key: string; itemId: string } | null>(null);
  const keptItemId = kept !== null && kept.key === options.resetKey ? kept.itemId : null;
  /** The place gone back to, and where holding it last put the view. */
  const held = useRef<{ place: TranscriptPlace; top: number } | null>(null);

  const scrollToEnd = useCallback(() => {
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [scroller]);

  /** Puts the view back at `place` and holds it there; false (and nothing held) if not drawn. */
  const holdPlace = useCallback(
    (place: TranscriptPlace): boolean => {
      const element = scroller.current;
      if (!element || !restorePlace(element, place)) {
        held.current = null;
        return false;
      }
      held.current = { place, top: element.scrollTop };
      return true;
    },
    [scroller],
  );

  // A different session starts at its newest output, or where it was left. The place is read
  // here, after the commit, since the transcript that kept it may have gone in this same commit
  // (swapping the sides).
  useLayoutEffect(() => {
    const resetKey = options.resetKey;
    key.current = resetKey;
    const place = recallPlace(resetKey);
    pending.current = place === null ? null : { key: resetKey, place };
    following.current = place === null;
    jumping.current = false;
    held.current = null;
    setShowJump(false);
    setKept(place === null ? null : { key: resetKey, itemId: place.itemId });
    // Another session takes this transcript's place: its own place is not measured any more.
    return () => rememberPlace(resetKey, null);
  }, [options.resetKey]);

  // Going away: keep the place for the next transcript of this session. Runs after the reset's
  // clean-up above, while the elements are still on the page.
  useLayoutEffect(() => {
    const element = scroller.current;
    return () => {
      const waiting = pending.current;
      if (waiting !== null) rememberPlace(waiting.key, waiting.place);
      else if (element) {
        rememberPlace(key.current, following.current ? null : measurePlace(element));
      }
    };
  }, [scroller]);

  // After every render of the transcript.
  useLayoutEffect(() => {
    const waiting = pending.current;
    if (waiting === null) {
      if (held.current !== null) holdPlace(held.current.place);
      else if (following.current) scrollToEnd();
      return;
    }
    if (!options.ready || !scroller.current) return;
    if (holdPlace(waiting.place)) {
      // Never the bottom: a transcript left there keeps no place.
      pending.current = null;
      following.current = false;
      setShowJump(true);
      setKept(null);
    } else if (keptItemId !== null) {
      // Drawn from the kept item down, and still not there: that item has gone (a rewind, a
      // compaction). The newest output, as for a session opened afresh.
      pending.current = null;
      following.current = true;
      scrollToEnd();
      setKept(null);
    }
    // Else the transcript has not been asked to draw the kept item yet: it is, on the next render.
  });

  // Size changes that happen inside memoised items, without a render of the transcript.
  useEffect(() => {
    const element = content.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (held.current !== null) holdPlace(held.current.place);
      else if (following.current && !jumping.current) scrollToEnd();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [content, scrollToEnd, holdPlace]);

  const onScroll = useCallback(() => {
    const element = scroller.current;
    if (!element || pending.current !== null) return;
    const hold = held.current;
    if (hold !== null) {
      // Only a scroll to somewhere else lets go of the place: the person's.
      if (Math.abs(element.scrollTop - hold.top) < 1) return;
      held.current = null;
    }
    const bottom = isAtBottom(element);
    if (jumping.current) {
      if (!bottom) return;
      jumping.current = false;
    }
    following.current = bottom;
    setShowJump(!bottom);
  }, [scroller]);

  /**
   * Scrolling up with the wheel stops following at once, before the scroll event arrives; any
   * wheel lets go of a kept place.
   */
  const onWheel = useCallback((event: { deltaY: number }) => {
    if (event.deltaY !== 0) held.current = null;
    if (event.deltaY < 0) {
      jumping.current = false;
      following.current = false;
    }
  }, []);

  const jumpToLatest = useCallback(() => {
    held.current = null;
    following.current = true;
    setShowJump(false);
    const element = scroller.current;
    if (!element) return;
    if (options.reducedMotion || typeof element.scrollTo !== "function") {
      element.scrollTop = element.scrollHeight;
      return;
    }
    jumping.current = true;
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }, [scroller, options.reducedMotion]);

  return { showJump, onScroll, onWheel, jumpToLatest, keptItemId };
}
