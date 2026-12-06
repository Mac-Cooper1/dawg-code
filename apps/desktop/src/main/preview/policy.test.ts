/** The preview page's settings and its dialog line (security review, round 6). */
import type { Session } from "electron";
import { describe, expect, it } from "vitest";
import { PREVIEW_CONSOLE_TEXT_LIMIT } from "../../shared/preview.ts";
import { dialogConsoleEntry, previewWebPreferences } from "./policy.ts";

describe("previewWebPreferences", () => {
  it("isolates the page and turns its dialogs off", () => {
    const session = {} as Session;
    expect(previewWebPreferences(session)).toMatchObject({
      session,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      disableDialogs: true,
    });
    expect(previewWebPreferences(session).preload).toBeUndefined();
  });
});

describe("dialogConsoleEntry", () => {
  it("says which dialog the page tried and what it got back", () => {
    expect(dialogConsoleEntry({ dialogType: "confirm", messageText: "Delete\nit?" }, 5)).toEqual({
      kind: "message",
      level: "warning",
      text: "The page tried to show a dialog (confirm: “Delete it?”). The preview shows no dialogs, so confirm() returned false.",
      source: "",
      line: 0,
      at: 5,
    });
    expect(dialogConsoleEntry({ dialogType: "prompt", messageText: "" }, 0).text).toBe(
      "The page tried to show a dialog (prompt). The preview shows no dialogs, so prompt() returned null.",
    );
    expect(dialogConsoleEntry(null, 0).text).toMatch(/\(alert\).*alert\(\) returned at once/);
    const long = dialogConsoleEntry({ dialogType: "alert", messageText: "x".repeat(9000) }, 0);
    expect(long.text).toHaveLength(PREVIEW_CONSOLE_TEXT_LIMIT);
  });
});
