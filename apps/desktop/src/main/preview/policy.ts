/**
 * The Preview pane's isolation, as functions over the session and page they apply to, so tests
 * can check every rule without Electron.
 *
 * Each project's pages get a session of their own: no cookies, storage or cache shared with the
 * app or other projects. Round 9: it is kept on disk under dawg's data folder
 * (`<data root>/preview/<hash>`), so a sign-in lasts from one launch to the next, unless the person
 * turned that off (Preview pane, ⋯, "Keep cookies after quitting"): then it lives only in memory
 * (a partition name without "persist:"). In it every permission is refused (camera, microphone, location, notifications,
 * clipboard, HID, serial, USB, MIDI…), downloads are cancelled, and a request that would put a
 * page or frame outside this Mac is cancelled at the network layer too, behind the navigation
 * events views.ts handles.
 *
 * A page shows no dialogs (security review, round 6): `alert`, `confirm` and `prompt` would show
 * as the app's own, over its window, even while the page is hidden. They return at once
 * (`confirm` false, `prompt` null), and the console says the page tried one.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import type { Session, WebPreferences } from "electron";
import {
  PREVIEW_CONSOLE_TEXT_LIMIT,
  type PreviewConsoleEntry,
  type PreviewConsoleLevel,
  previewNavigation,
} from "../../shared/preview.ts";

/** The project's partition: in memory only, one per project folder. */
export function partitionFor(projectDir: string): string {
  return `dawg-preview-${createHash("sha256").update(projectDir).digest("hex").slice(0, 24)}`;
}

/** Round 9: where a project's kept site data lives: one folder per project under dawg's data. */
export function partitionPath(storeRoot: string, projectDir: string): string {
  return path.join(storeRoot, partitionFor(projectDir));
}

/** Round 9: a request that failed, or was answered with 400 or over, for the console. */
export interface FailedRequest {
  method: string;
  url: string;
  webContentsId: number | null;
  /** Chromium's error ("net::ERR_CONNECTION_REFUSED"), or null when the server answered. */
  error: string | null;
  status: number | null;
}

export interface SessionHooks {
  /** A page or frame request outside this Mac was cancelled. */
  refused(url: string, reason: string, webContentsId: number | null): void;
  /** A download was cancelled. */
  downloadRefused(url: string, filename: string, webContentsId: number | null): void;
  /** Round 9: a request failed, for the console the agent reads (`PreviewConsole`). */
  failed?(request: FailedRequest): void;
  log(message: string): void;
}

type HardenedSession = Pick<
  Session,
  | "setPermissionRequestHandler"
  | "setPermissionCheckHandler"
  | "setDevicePermissionHandler"
  | "setDisplayMediaRequestHandler"
  | "on"
  | "webRequest"
>;

/** Applies every rule above to a preview session. Call once per session. */
export function hardenPreviewSession(target: HardenedSession, hooks: SessionHooks): void {
  target.setPermissionRequestHandler((_contents, permission, callback) => {
    hooks.log(`Refused the "${permission}" permission in the preview`);
    callback(false);
  });
  target.setPermissionCheckHandler(() => false);
  target.setDevicePermissionHandler(() => false);
  target.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  target.on("select-hid-device", (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  target.on("select-serial-port", (event, _ports, _contents, callback) => {
    event.preventDefault();
    callback("");
  });
  target.on("select-usb-device", (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  target.on("will-download", (event, item, contents) => {
    event.preventDefault();
    hooks.downloadRefused(item.getURL(), item.getFilename(), contents?.id ?? null);
  });
  // Pages and frames only on this Mac, also after a redirect the navigation events missed.
  target.webRequest.onBeforeRequest({ urls: ["<all_urls>"] }, (details, callback) => {
    const decision = requestDecision(details.url, details.resourceType);
    if (decision.cancel) {
      hooks.refused(details.url, decision.reason, details.webContentsId ?? null);
    }
    callback({ cancel: decision.cancel });
  });
  const failed = hooks.failed;
  if (failed === undefined) return;
  target.webRequest.onErrorOccurred({ urls: ["<all_urls>"] }, (details) => {
    // A request the page or this file stopped (a navigation away, the rule above) is no failure.
    if (details.error === "net::ERR_ABORTED" || details.error === "net::ERR_BLOCKED_BY_CLIENT") {
      return;
    }
    failed({
      method: details.method,
      url: details.url,
      webContentsId: details.webContentsId ?? null,
      error: details.error,
      status: null,
    });
  });
  target.webRequest.onCompleted({ urls: ["<all_urls>"] }, (details) => {
    if (details.statusCode < 400) return;
    failed({
      method: details.method,
      url: details.url,
      webContentsId: details.webContentsId ?? null,
      error: null,
      status: details.statusCode,
    });
  });
}

/** Round 9: the console's line for a failed request. */
export function failedRequestEntry(
  request: FailedRequest,
  at: number,
): Omit<PreviewConsoleEntry, "id"> {
  const what =
    request.status !== null
      ? `answered ${request.status}`
      : `failed: ${request.error ?? "unknown"}`;
  const url = request.url.length > 1000 ? `${request.url.slice(0, 1000)}…` : request.url;
  return {
    kind: "message",
    level: "error",
    text: `${request.method} ${url} ${what}`.slice(0, PREVIEW_CONSOLE_TEXT_LIMIT),
    source: "network",
    line: 0,
    at,
  };
}

/**
 * Whether a request is cancelled: a page or frame outside this Mac is; everything a loopback page
 * loads for itself (scripts, styles, fonts, fetches) is not.
 */
export function requestDecision(
  url: string,
  resourceType: string,
): { cancel: false } | { cancel: true; reason: string } {
  if (resourceType !== "mainFrame" && resourceType !== "subFrame") return { cancel: false };
  const verdict = previewNavigation(url, resourceType === "mainFrame" ? "main" : "frame");
  return verdict.allowed ? { cancel: false } : { cancel: true, reason: verdict.reason };
}

/** A preview page's settings: isolated, sandboxed, without Node, a preload, webviews or dialogs. */
export function previewWebPreferences(session: Session): WebPreferences {
  return {
    session,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    webviewTag: false,
    devTools: true,
    disableDialogs: true,
    spellcheck: false,
    navigateOnDragDrop: false,
  };
}

/**
 * The console's line for a dialog the page tried to show, from what Electron reports of it
 * (`dialogType`, `messageText`), so the developer knows why `confirm` came back false.
 */
export function dialogConsoleEntry(info: unknown, at: number): Omit<PreviewConsoleEntry, "id"> {
  const details =
    typeof info === "object" && info !== null ? (info as Record<string, unknown>) : {};
  const kind =
    details.dialogType === "confirm" || details.dialogType === "prompt"
      ? details.dialogType
      : "alert";
  const message = typeof details.messageText === "string" ? details.messageText : "";
  const answer =
    kind === "confirm"
      ? "confirm() returned false"
      : kind === "prompt"
        ? "prompt() returned null"
        : "alert() returned at once";
  const said = message.replace(/\s+/g, " ").trim();
  const text = `The page tried to show a dialog (${kind}${said === "" ? "" : `: “${said}”`}). The preview shows no dialogs, so ${answer}.`;
  return {
    kind: "message",
    level: "warning",
    text:
      text.length > PREVIEW_CONSOLE_TEXT_LIMIT
        ? `${text.slice(0, PREVIEW_CONSOLE_TEXT_LIMIT - 1)}…`
        : text,
    source: "",
    line: 0,
    at,
  };
}

/** Electron's console-message levels as the pane names them. */
export function consoleLevel(level: string): PreviewConsoleLevel {
  if (level === "warning" || level === "error" || level === "debug") return level;
  return "info";
}

/** A console message (or page error) as the pane lists it, its text cut to the limit. */
export function consoleEntry(
  id: number,
  details: { message: string; level: string; lineNumber: number; sourceId: string },
  at: number,
): PreviewConsoleEntry {
  const text =
    details.message.length > PREVIEW_CONSOLE_TEXT_LIMIT
      ? `${details.message.slice(0, PREVIEW_CONSOLE_TEXT_LIMIT - 1)}…`
      : details.message;
  return {
    id,
    kind: "message",
    level: consoleLevel(details.level),
    text,
    source: details.sourceId.slice(0, 2048),
    line: Number.isInteger(details.lineNumber) && details.lineNumber > 0 ? details.lineNumber : 0,
    at,
  };
}

/** What the pane says when a page did not load, by Chromium's error code. */
export function loadFailureText(url: string, code: number, description: string): string {
  if (code === -102 || code === -7 || code === -118) {
    return `Nothing answered at ${url}. Is the server running?`;
  }
  if (code <= -200 && code > -300) {
    return `${url} has a certificate the preview does not accept (${description}).`;
  }
  return `${url} did not load (${description || `error ${code}`}).`;
}
