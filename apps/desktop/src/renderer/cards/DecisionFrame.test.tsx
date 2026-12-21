/**
 * Where the focus goes once a card is answered: to the message field, after the key press or click
 * has finished; but a card whose answer is refused before then waits again, and keeps the focus on
 * what is wrong (a name that is too long, say), which the message field must not take from it.
 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TextField } from "../dawgs/Fields.tsx";
import { DecisionFrame } from "./DecisionFrame.tsx";

const shortcuts = { primary: () => {}, secondary: () => {}, escape: () => {} };

function Card(props: { busy: boolean; problem: string | null }) {
  return (
    <>
      <DecisionFrame
        icon="clock"
        heading="Permission needed"
        label="A card"
        shortcuts={props.busy ? null : shortcuts}
      >
        <TextField label="Name" value="x" onChange={() => {}} problem={props.problem} />
        <button type="button" disabled={props.busy}>
          Make the job
        </button>
      </DecisionFrame>
      <textarea data-composer-input="" aria-label="Message to Rex" />
    </>
  );
}

const button = () => screen.getByRole("button", { name: "Make the job" });
const field = () => screen.getByRole("textbox", { name: "Name" });
const message = () => screen.getByRole("textbox", { name: "Message to Rex" });

describe("the focus after a card is answered", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("goes to the message field, and to what is wrong when a refusal comes after", () => {
    const view = render(<Card busy={false} problem={null} />);
    button().focus();
    view.rerender(<Card busy problem={null} />);
    act(() => vi.runAllTimers());
    expect(message()).toHaveFocus();
    view.rerender(<Card busy={false} problem="The name is too long." />);
    expect(field()).toHaveFocus();
    act(() => vi.runAllTimers());
    expect(field()).toHaveFocus();
  });

  it("stays on what is wrong when the refusal comes first, as on a busy Mac", () => {
    const view = render(<Card busy={false} problem={null} />);
    button().focus();
    view.rerender(<Card busy problem={null} />);
    view.rerender(<Card busy={false} problem="The name is too long." />);
    expect(field()).toHaveFocus();
    act(() => vi.runAllTimers());
    expect(field()).toHaveFocus();
  });

  it("is not lost when a refusal names no field", () => {
    const view = render(<Card busy={false} problem={null} />);
    button().focus();
    view.rerender(<Card busy problem={null} />);
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    view.rerender(<Card busy={false} problem={null} />);
    act(() => vi.runAllTimers());
    expect(message()).toHaveFocus();
  });
});
