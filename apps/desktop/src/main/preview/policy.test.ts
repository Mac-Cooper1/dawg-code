/** The preview page's settings and its dialog line (security review, round 6). */
import type { Session } from "electron";
import { describe, expect, it } from "vitest";
import { PREVIEW_CONSOLE_TEXT_LIMIT } from "../../shared/preview.ts";
import {
  dialogConsoleEntry,
  failedRequestEntry,
  hardenPreviewSession,
  partitionFor,
  partitionPath,
  previewWebPreferences,
} from "./policy.ts";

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

describe("kept site data (round 9)", () => {
  it("keeps each project's in its own folder under the given root", () => {
    const a = partitionPath("/data/preview", "/Users/me/code/a");
    expect(a).toBe(`/data/preview/${partitionFor("/Users/me/code/a")}`);
    expect(a).not.toBe(partitionPath("/data/preview", "/Users/me/code/b"));
    expect(partitionFor("/Users/me/code/a")).toMatch(/^dawg-preview-[0-9a-f]{24}$/);
  });
});

describe("failed requests (round 9)", () => {
  it("are console errors from the network, bounded", () => {
    expect(
      failedRequestEntry(
        {
          method: "GET",
          url: "http://localhost:3000/api",
          webContentsId: 3,
          error: null,
          status: 500,
        },
        9,
      ),
    ).toEqual({
      kind: "message",
      level: "error",
      text: "GET http://localhost:3000/api answered 500",
      source: "network",
      line: 0,
      at: 9,
    });
    const long = failedRequestEntry(
      {
        method: "POST",
        url: `http://localhost:3000/${"x".repeat(5000)}`,
        webContentsId: null,
        error: "net::ERR_CONNECTION_REFUSED",
        status: null,
      },
      1,
    );
    expect(long.text.length).toBeLessThanOrEqual(PREVIEW_CONSOLE_TEXT_LIMIT);
    expect(long.text).toMatch(/… failed: net::ERR_CONNECTION_REFUSED$/);
  });

  it("are reported from the session's requests, leaving out cancelled ones and successes", () => {
    const listeners: Record<string, (details: Record<string, unknown>) => void> = {};
    const target = {
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      setDevicePermissionHandler: () => {},
      setDisplayMediaRequestHandler: () => {},
      on: () => {},
      webRequest: {
        onBeforeRequest: () => {},
        onErrorOccurred: (
          _filter: unknown,
          listener: (details: Record<string, unknown>) => void,
        ) => {
          listeners.error = listener;
        },
        onCompleted: (_filter: unknown, listener: (details: Record<string, unknown>) => void) => {
          listeners.completed = listener;
        },
      },
    } as unknown as Parameters<typeof hardenPreviewSession>[0];
    const failed: unknown[] = [];
    hardenPreviewSession(target, {
      refused: () => {},
      downloadRefused: () => {},
      failed: (request) => failed.push(request),
      log: () => {},
    });
    const base = { method: "GET", url: "http://localhost:3000/a.js", webContentsId: 4 };
    listeners.error?.({ ...base, error: "net::ERR_ABORTED" });
    listeners.error?.({ ...base, error: "net::ERR_BLOCKED_BY_CLIENT" });
    listeners.error?.({ ...base, error: "net::ERR_CONNECTION_REFUSED" });
    listeners.completed?.({ ...base, statusCode: 200 });
    listeners.completed?.({ ...base, statusCode: 404 });
    expect(failed).toEqual([
      { ...base, error: "net::ERR_CONNECTION_REFUSED", status: null },
      { ...base, error: null, status: 404 },
    ]);
  });
});
