/**
 * Round 8: Esc in the empty composer, while nothing runs, cancels a self-paced loop's waiting run
 * (as Esc at an empty `dawg` prompt does), says so, and leaves Esc's other jobs alone.
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { sampleComposer, TEST_MODELS } from "../app/testing.tsx";
import type { ComposerView, ImageAttachment } from "../state/types.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { Composer } from "./Composer.tsx";

function setup(
  theme: "dark" | "light",
  options: {
    view?: Partial<ComposerView>;
    pendingWakeup?: string | null;
    cancelled?: boolean;
    attachments?: ImageAttachment[];
  } = {},
) {
  const onRewind = vi.fn();
  const onInterrupt = vi.fn();
  const onCancelWakeup = vi.fn(async (_id: string) => options.cancelled ?? true);
  renderInTheme(
    <Composer
      view={sampleComposer({ draft: "", ...options.view })}
      models={TEST_MODELS}
      canSend
      attachments={options.attachments ?? []}
      mentionPaths={[]}
      onDraftChange={vi.fn()}
      onSubmit={vi.fn()}
      onFindFiles={vi.fn(async () => ({ matches: [], truncated: false }))}
      onAddAttachments={vi.fn()}
      onRemoveAttachment={vi.fn()}
      onRememberMention={vi.fn()}
      onInterrupt={onInterrupt}
      onSetMode={vi.fn()}
      onCycleMode={vi.fn()}
      onSetModel={vi.fn()}
      onSetEffort={vi.fn()}
      onCompact={vi.fn()}
      onSendQueuedNow={vi.fn()}
      onRemoveQueued={vi.fn()}
      onManageModels={vi.fn()}
      onRewind={onRewind}
      pendingWakeup={options.pendingWakeup === undefined ? "a1b2c3d4" : options.pendingWakeup}
      onCancelWakeup={onCancelWakeup}
    />,
    theme,
  );
  const field = screen.getByRole("textbox", { name: "Message to dawg" });
  const esc = async () => {
    let event: boolean | undefined;
    await act(async () => {
      event = fireEvent.keyDown(field, { key: "Escape" });
    });
    // fireEvent answers false when the handler called preventDefault.
    return event === false;
  };
  return { onRewind, onInterrupt, onCancelWakeup, esc };
}

const NOTICE = "Pending wakeup cancelled: the self-paced loop a1b2c3d4 will not run again.";

describe.each(THEMES)("Esc and a self-paced loop's waiting run (%s)", (theme) => {
  it("cancels the waiting run, says so, and leaves rewind for the next presses", async () => {
    const { onRewind, onCancelWakeup, esc } = setup(theme);
    expect(await esc()).toBe(true);
    expect(onCancelWakeup).toHaveBeenCalledWith("a1b2c3d4");
    expect(await screen.findByRole("status")).toHaveTextContent(NOTICE);
    expect(onRewind).not.toHaveBeenCalled();
    // The update has not arrived yet, so the id is still passed: Esc moves on to rewind.
    await esc();
    await esc();
    expect(onCancelWakeup).toHaveBeenCalledTimes(1);
    expect(onRewind).toHaveBeenCalledTimes(1);
  });

  it("does nothing to the loop with text in the field", async () => {
    const { onCancelWakeup, esc } = setup(theme, { view: { draft: "half a thought" } });
    await esc();
    expect(onCancelWakeup).not.toHaveBeenCalled();
  });

  it("does nothing to the loop with an image attached", async () => {
    const image: ImageAttachment = {
      id: "image-1",
      name: "shot.png",
      mediaType: "image/png",
      data: "AAAA",
      width: 1,
      height: 1,
    };
    const { onCancelWakeup, esc } = setup(theme, { attachments: [image] });
    await esc();
    expect(onCancelWakeup).not.toHaveBeenCalled();
  });

  it("leaves Esc to stop dawg while it works", async () => {
    const { onCancelWakeup, esc } = setup(theme, { view: { status: "working", working: true } });
    expect(await esc()).toBe(false);
    expect(onCancelWakeup).not.toHaveBeenCalled();
  });

  it("is plain Esc with no loop waiting", async () => {
    const { onCancelWakeup, esc } = setup(theme, { pendingWakeup: null });
    expect(await esc()).toBe(false);
    expect(onCancelWakeup).not.toHaveBeenCalled();
  });

  it("says nothing when the engine did not cancel it, and tries again on the next Esc", async () => {
    const { onCancelWakeup, esc } = setup(theme, { cancelled: false });
    await esc();
    expect(screen.queryByText(NOTICE)).toBeNull();
    await esc();
    expect(onCancelWakeup).toHaveBeenCalledTimes(2);
  });
});
