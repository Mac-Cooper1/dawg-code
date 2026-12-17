/**
 * Phase 6, milestone 4: a dawg's picture of the person's own that the browser cannot show is the
 * app's drawing instead, in both themes.
 */
import { fireEvent } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import { imageKey } from "../state/dawgs.ts";
import { THEMES } from "../test/render.tsx";
import { DawgPicture } from "./DawgPicture.tsx";

const DAWG = "d-rex00000";
const PICTURE = "0123456789abcdef";

describe.each(THEMES)("a dawg's picture (%s)", (theme) => {
  it("shows the image it has, and the drawing when the image cannot be shown", () => {
    const { store } = createTestStore((state) => ({
      dawgs: { ...state.dawgs, images: { [imageKey(DAWG, PICTURE)]: "bm90IGEgcGljdHVyZQ==" } },
    }));
    const { container } = renderWithStore(
      <DawgPicture picture={{ kind: "image", id: PICTURE }} size={40} dawgId={DAWG} />,
      { theme, store },
    );
    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    fireEvent.error(image as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });

  it("draws the drawing while the image is on its way, or when there is none", () => {
    const { store } = createTestStore((state) => ({
      dawgs: { ...state.dawgs, images: { [imageKey(DAWG, PICTURE)]: "" } },
    }));
    const { container } = renderWithStore(
      <DawgPicture picture={{ kind: "image", id: PICTURE }} size={40} dawgId={DAWG} />,
      { theme, store },
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });
});
