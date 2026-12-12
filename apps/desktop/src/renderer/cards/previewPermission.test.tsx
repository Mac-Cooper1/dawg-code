/**
 * Review (round 9): a preview call names its element by reference, which says nothing to the
 * person asked; the card shows what the last snapshot said it is, in the page's own words.
 */
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { makeEnv, permissionItem, permissionRequest } from "../transcript/testing.ts";
import { PermissionCard } from "./PermissionCard.tsx";

describe.each(THEMES)("PermissionCard for a preview call (%s)", (theme) => {
  function card(previewElements?: { ref: string; element: string | null }[]) {
    renderInTheme(
      <PermissionCard
        item={permissionItem({
          request: permissionRequest({
            toolName: "PreviewClick",
            input: { ref: "e1" },
            title: "Use PreviewClick",
            suggestions: ["PreviewClick"],
            ...(previewElements === undefined ? {} : { previewElements }),
          }),
        })}
        shownAgain={false}
        autoFocus={false}
        env={makeEnv()}
      />,
      theme,
    );
    return screen.getByRole("region", { name: "Permission needed: Use PreviewClick" });
  }

  it("says what the reference names, with hidden characters shown", () => {
    const shown = card([
      { ref: "e1", element: 'button "Delete all\u202e drafts"' },
      { ref: "e7", element: null },
    ]);
    expect(shown).toHaveTextContent("On the page, as the page names it");
    expect(shown.textContent).toContain('e1: button "Delete all\\u{202e} drafts"');
    expect(shown.textContent).toContain("e7: not in a snapshot dawg has of this page");
    // The call's own input stays.
    expect(shown.textContent).toContain('"ref": "e1"');
  });

  it("shows only the input when nothing is known", () => {
    const shown = card();
    expect(shown).not.toHaveTextContent("as the page names it");
    expect(shown.textContent).toContain('"ref": "e1"');
  });
});
