import { type RefObject, useLayoutEffect } from "react";

/**
 * Where keyboard focus goes when the control that had it goes away: an answered decision card,
 * a dismissed notice, a step of first run that has been replaced. Without this, focus falls to
 * the page itself and the next Tab starts again from the top of the window.
 */

/** The composer's message field. */
export const MESSAGE_FIELD_SELECTOR =
  ':is(textarea[data-composer-input], textarea[aria-label="Message to dawg"])';

/** True when nothing in particular has focus (it fell to the page when its control went). */
export function focusIsLost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active === document.documentElement;
}

/**
 * Round 6: in a split view each side has a composer. The focused side carries this attribute,
 * and "the" message field is the one inside it.
 */
export const FOCUSED_SIDE_ATTRIBUTE = "data-split-focused";

/** The message field of the session the window shows: in a split view, the focused side's. */
export function findMessageField(): HTMLTextAreaElement | null {
  return (
    document.querySelector<HTMLTextAreaElement>(
      `[${FOCUSED_SIDE_ATTRIBUTE}] ${MESSAGE_FIELD_SELECTOR}`,
    ) ?? document.querySelector<HTMLTextAreaElement>(MESSAGE_FIELD_SELECTOR)
  );
}

/** Names a split view side's region: `data-split-side="left"`. */
export const SPLIT_SIDE_ATTRIBUTE = "data-split-side";

/**
 * Where focus lands on a decision card that waits for an answer (DecisionFrame marks them): the
 * button ⏎ presses (Allow once, Approve), else its first control (a question's first option, a
 * form's first field), as when the card appears.
 */
const PENDING_CARD_CONTROLS = [
  "[data-pending-card] [aria-keyshortcuts='Enter']:not(:disabled)",
  "[data-pending-card] :is(button, input, textarea, select):not(:disabled)",
];

/**
 * Puts focus in one side of a split view, as showing a session would: on a card that waits for
 * an answer while the side's message field is empty (so ⏎ and esc answer it), else in the field.
 */
export function focusSplitSide(side: "left" | "right"): boolean {
  const region = document.querySelector<HTMLElement>(`[${SPLIT_SIDE_ATTRIBUTE}="${side}"]`);
  if (!region) return false;
  const field = region.querySelector<HTMLTextAreaElement>(MESSAGE_FIELD_SELECTOR);
  const card =
    field === null || field.value === ""
      ? (PENDING_CARD_CONTROLS.map((selector) => region.querySelector<HTMLElement>(selector)).find(
          (found) => found !== null,
        ) ?? null)
      : null;
  const target = card ?? (field?.disabled ? null : field);
  if (!target) return false;
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

/** Focuses the message field, if there is one and it can take focus. */
export function focusMessageField(): boolean {
  const field = findMessageField();
  if (!field || field.disabled) return false;
  field.focus({ preventScroll: true });
  return document.activeElement === field;
}

/**
 * Runs `move` once the current key press or click has finished, if focus is then lost or still
 * inside `within` (the control that is going away). Waiting matters: moving focus during a
 * keydown would let the same key type into the newly focused field.
 */
export function moveFocusSoon(move: () => void, within?: Element | null): void {
  setTimeout(() => {
    const active = document.activeElement;
    const stillInside = within != null && active !== null && within.contains(active);
    if (focusIsLost() || stillInside) move();
  }, 0);
}

/**
 * When the part `ref` points at leaves the page while focus is inside it (the pane dock or the
 * sidebar closed with a shortcut, a card answered), focus moves to `fallback`: by default the
 * message field. A layout effect, so it runs while the part is still on the page.
 */
export function useFocusFallback(
  ref: RefObject<HTMLElement | null>,
  fallback: () => unknown = focusMessageField,
): void {
  useLayoutEffect(() => {
    const element = ref.current;
    return () => {
      if (element?.contains(document.activeElement)) moveFocusSoon(fallback);
    };
  }, [ref, fallback]);
}
