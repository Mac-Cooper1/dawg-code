/**
 * Split view (Phase 5, "Browser preview, split view, PR status"): two sessions side by side in
 * one window. Pure functions over the layout, so every rule is unit-tested.
 *
 * While the window is split, `layout.selectedSessionId` is always the focused side's session.
 * Everything that follows "the session the window shows" (the side panes, the palette and menus,
 * the title bar's pane buttons, Settings' project, the trust check) therefore follows the
 * focused side without knowing about the split.
 */
import type { SessionId } from "@dawg/protocol";
import type { SavedSplit } from "../../shared/bridge.ts";
import { shownChat, sideShown } from "./dawgs.ts";
import type { Layout } from "./types.ts";

export type SplitSide = "left" | "right";

export interface SplitLayout {
  left: SessionId;
  right: SessionId;
  /** The side with focus: its session is `layout.selectedSessionId`. */
  focused: SplitSide;
  /** The left side's share of the main column's width. */
  ratio: number;
}

/** The divider's limits, as the left side's share of the main column. */
export const SPLIT_RATIO = { min: 0.25, max: 0.75, default: 0.5 } as const;

export function otherSide(side: SplitSide): SplitSide {
  return side === "left" ? "right" : "left";
}

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_RATIO.default;
  return Math.min(SPLIT_RATIO.max, Math.max(SPLIT_RATIO.min, ratio));
}

/** Which side shows `id`, if either does. */
export function sideOf(split: SplitLayout | null, id: SessionId): SplitSide | null {
  if (split === null) return null;
  if (split.left === id) return "left";
  if (split.right === id) return "right";
  return null;
}

/** The sessions the sessions side shows: both sides of a split, else the selected one. */
export function codingSessionIds(layout: Pick<Layout, "split" | "selectedSessionId">): SessionId[] {
  if (layout.split) return [layout.split.left, layout.split.right];
  return layout.selectedSessionId === null ? [] : [layout.selectedSessionId];
}

/** The sessions on screen: the sessions side's or, phase 6, on the Dawgs side the chat there. */
export function visibleSessionIds(
  layout: Pick<Layout, "split" | "selectedSessionId" | "view" | "back" | "dawgs">,
): SessionId[] {
  if (sideShown(layout) !== "dawgs") return codingSessionIds(layout);
  const chat = shownChat(layout);
  return chat === null ? [] : [chat];
}

function withSplit(layout: Layout, split: SplitLayout): Layout {
  return { ...layout, split, selectedSessionId: split[split.focused] };
}

/**
 * Opens `id` beside the session the window shows, on `side` (default: right of it, or the side
 * without focus when the window is already split), and gives it focus, as the last session opened
 * has focus. A session already on one side moves to `side`, swapping with the other. Without a
 * session showing, it is simply selected; beside itself, nothing changes.
 */
export function openBeside(layout: Layout, id: SessionId, side?: SplitSide): Layout {
  const split = layout.split;
  if (split === null) {
    const current = layout.selectedSessionId;
    if (current === null) return { ...layout, selectedSessionId: id };
    if (current === id) return layout;
    const target = side ?? "right";
    return withSplit(layout, {
      left: target === "left" ? id : current,
      right: target === "left" ? current : id,
      focused: target,
      ratio: SPLIT_RATIO.default,
    });
  }
  const target = side ?? otherSide(split.focused);
  const at = sideOf(split, id);
  if (at === target) return withSplit(layout, { ...split, focused: target });
  if (at !== null) return focusSide(swapSides(layout), target);
  return withSplit(layout, { ...split, [target]: id, focused: target });
}

/** Closes one side (default the focused one); the other becomes the window's only session. */
export function closeSide(layout: Layout, side?: SplitSide): Layout {
  const split = layout.split;
  if (split === null) return layout;
  const closing = side ?? split.focused;
  return { ...layout, split: null, selectedSessionId: split[otherSide(closing)] };
}

/** Swaps the two sessions. Focus stays with its session, so it moves to the other side. */
export function swapSides(layout: Layout): Layout {
  const split = layout.split;
  if (split === null) return layout;
  return withSplit(layout, {
    ...split,
    left: split.right,
    right: split.left,
    focused: otherSide(split.focused),
    ratio: clampRatio(1 - split.ratio),
  });
}

export function focusSide(layout: Layout, side: SplitSide): Layout {
  const split = layout.split;
  if (split === null || split.focused === side) return layout;
  return withSplit(layout, { ...split, focused: side });
}

export function setRatio(layout: Layout, ratio: number): Layout {
  const split = layout.split;
  if (split === null) return layout;
  const next = clampRatio(ratio);
  return next === split.ratio ? layout : { ...layout, split: { ...split, ratio: next } };
}

/**
 * Selecting a session (the sidebar, the palette, a notification): in a split window, a session
 * on either side takes focus; any other replaces the focused side's session.
 */
export function selectInLayout(layout: Layout, id: SessionId | null): Layout {
  const split = layout.split;
  if (split === null) return { ...layout, selectedSessionId: id };
  if (id === null) return { ...layout, split: null, selectedSessionId: null };
  const at = sideOf(split, id);
  if (at !== null) return withSplit(layout, { ...split, focused: at });
  return withSplit(layout, { ...split, [split.focused]: id });
}

/**
 * Closes the side of every session that is no longer shown (deleted, archived, or gone from the
 * engine's list). With both gone the split closes and the selection is left to the caller. The
 * same object when nothing changes.
 */
export function pruneSplit(layout: Layout, isShown: (id: SessionId) => boolean): Layout {
  const split = layout.split;
  if (split === null) return layout;
  const left = isShown(split.left);
  const right = isShown(split.right);
  if (left && right) return layout;
  if (!left && !right) return { ...layout, split: null };
  return closeSide(layout, left ? "right" : "left");
}

/** The split a saved window state brings back, or null when it is not one that can be shown. */
export function restoreSplit(saved: SavedSplit | null | undefined): SplitLayout | null {
  if (!saved || saved.left === saved.right) return null;
  return {
    left: saved.left,
    right: saved.right,
    focused: saved.focused,
    ratio: clampRatio(saved.ratio),
  };
}

/** What window state keeps of a split. */
export function savedSplitOf(split: SplitLayout | null): SavedSplit | null {
  return split === null
    ? null
    : { left: split.left, right: split.right, focused: split.focused, ratio: split.ratio };
}
