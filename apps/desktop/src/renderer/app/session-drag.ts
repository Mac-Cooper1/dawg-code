/**
 * Round 6: dragging a session from the sidebar onto one half of the main column opens it there,
 * in a split view. Only a drag that started in this window's sidebar counts: the drop reads the
 * session from here, never from the drag's data, so nothing dragged in from elsewhere (another
 * window, a page, Finder) can choose what opens.
 */
import type { SessionId } from "@dawg/protocol";
import type { DragEvent } from "react";

/** The drag's own data type. No text type, so the message field never takes the drop as text. */
export const SESSION_DRAG_TYPE = "application/x-dawg-session";

let dragged: SessionId | null = null;

/** A sidebar row starts being dragged. */
export function startSessionDrag(event: DragEvent, id: SessionId): void {
  dragged = id;
  event.dataTransfer.setData(SESSION_DRAG_TYPE, id);
  event.dataTransfer.effectAllowed = "copy";
}

/** The drag ended: dropped anywhere, or cancelled with esc. */
export function endSessionDrag(): void {
  dragged = null;
}

/** The session being dragged from this window's sidebar, if one is. */
export function draggedSession(): SessionId | null {
  return dragged;
}
