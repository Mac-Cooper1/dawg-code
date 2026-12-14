/**
 * The Preview pane's pages: one `WebContentsView` per session and window (round 9; per project
 * before), owned here and laid over the pane's page area. The window reports that rectangle (or
 * null when the pane is hidden or something covers it) and the view follows; nothing else ever
 * shows it. A session's page is its own, so the agent's preview tools, which act on the calling
 * session's page (`act`), never reach another session's.
 *
 * Each view is sandboxed, isolated from Node, without a preload, in its project's own session
 * (policy.ts): its cookies and storage are the project's, kept between launches unless the person
 * turned that off. It goes only to http(s) pages on this Mac: a link, redirect, frame or
 * `window.open` elsewhere is refused, and the pane says so with "Open in browser", which only the
 * person's click acts on. `window.open` to a page on this Mac opens in the same view. Developer
 * tools open only when asked, in a window of their own.
 *
 * A window keeps at most `MAX_VIEWS` sessions' pages; the one used longest ago goes first, never the
 * one on show (review, round 9), and its window is told it closed.
 */
import { randomBytes } from "node:crypto";
import {
  PREVIEW_LIMITS,
  type PreviewAction,
  type PreviewActionResult,
  type PreviewSize,
} from "@dawg/protocol";
import {
  type BrowserWindow,
  session as electronSession,
  type Session,
  type WebContents,
  WebContentsView,
} from "electron";
import {
  PREVIEW_CONSOLE_LIMIT,
  PREVIEW_SIZES,
  type PreviewConsoleEntry,
  type PreviewConsoleEvent,
  type PreviewNotice,
  type PreviewPage,
  type PreviewRect,
  type PreviewState,
  previewNavigation,
  previewViewBounds,
  type ViewBounds,
} from "../../shared/preview.ts";
import { type PageAnswer, type PageOperation, pageCall, readPageAnswer } from "./page-script.ts";
import {
  consoleEntry,
  dialogConsoleEntry,
  failedRequestEntry,
  hardenPreviewSession,
  loadFailureText,
  partitionFor,
  previewWebPreferences,
} from "./policy.ts";

export const MAX_VIEWS = 4;
const CONSOLE_BATCH_MS = 100;
/** A page that has never been shown is laid out at this size, so it can be read and captured. */
const HIDDEN_SIZE = { width: 1280, height: 800 };
/** How long the page script may take, a navigation is waited for, and a capture may take. */
const SCRIPT_MS = 10_000;
const LOAD_MS = 15_000;
const CAPTURE_MS = 10_000;
/** How long a click, a key or typing may keep the page loading before the answer goes. */
const AFTER_ACTION_MS = 10_000;
/** How long a resize may keep the page loading before the answer goes. */
const AFTER_RESIZE_MS = 3_000;
/**
 * Review (round 9): the longest each page action waits here, all told. Each stays well under the
 * engine's limit for it (packages/engine/src/preview/router.ts), so the engine never gives up on
 * an answer main is still going to send; views.test.ts checks that.
 */
export const PAGE_WAIT_MS: Readonly<Record<PageAction["kind"], number>> = {
  navigate: LOAD_MS,
  history: LOAD_MS,
  snapshot: SCRIPT_MS,
  screenshot: CAPTURE_MS,
  click: SCRIPT_MS + AFTER_ACTION_MS,
  type: SCRIPT_MS + AFTER_ACTION_MS,
  fill: SCRIPT_MS + AFTER_ACTION_MS,
  press: SCRIPT_MS + AFTER_ACTION_MS,
  console: 0,
  resize: AFTER_RESIZE_MS,
};
/**
 * The isolated world the page script runs in (page-script.ts): any id but the page's own (0) and
 * Electron's preload world (999). It shares the page's DOM, not its JavaScript.
 */
export const PAGE_SCRIPT_WORLD = 1077;
/** A screenshot's width at most, in pixels. */
const SHOT_WIDTH = 1280;

/** The page actions; servers and the status are the agent's (agent.ts). */
export type PageAction = Extract<
  PreviewAction,
  {
    kind:
      | "navigate"
      | "history"
      | "snapshot"
      | "screenshot"
      | "click"
      | "type"
      | "fill"
      | "press"
      | "console"
      | "resize";
  }
>;

export interface PreviewViewsOptions {
  /** The window a page belongs to. */
  windowOf(owner: WebContents): BrowserWindow | null;
  sendState(owner: WebContents, state: PreviewState): void;
  sendConsole(owner: WebContents, event: PreviewConsoleEvent): void;
  /**
   * Round 9: the folder a project's site data is kept in between launches, or null to keep it in
   * memory only. Asked once per project, when its first page opens.
   */
  storagePath?(projectDir: string): string | null;
  log(message: string): void;
  now?: () => number;
}

interface Entry {
  owner: WebContents;
  window: BrowserWindow;
  sessionId: string;
  projectDir: string;
  view: WebContentsView;
  rect: PreviewRect | null;
  /** Where the view was last laid out, kept while it hides. */
  bounds: ViewBounds;
  title: string;
  notice: PreviewNotice | null;
  console: PreviewConsoleEntry[];
  pending: PreviewConsoleEntry[];
  consoleTimer: NodeJS.Timeout | null;
  nextId: number;
  lastUsed: number;
  size: PreviewSize;
  /** The name the page script keeps its references under on its world's `window`. */
  refKey: string;
}

export interface PreviewViews {
  state(owner: WebContents, page: PreviewPage): PreviewState;
  setBounds(owner: WebContents, page: PreviewPage, rect: PreviewRect | null): void;
  navigate(owner: WebContents, page: PreviewPage, url: string): PreviewState;
  reload(owner: WebContents, page: PreviewPage): void;
  back(owner: WebContents, page: PreviewPage): void;
  forward(owner: WebContents, page: PreviewPage): void;
  showDevtools(owner: WebContents, page: PreviewPage): void;
  dismissNotice(owner: WebContents, page: PreviewPage): void;
  console(owner: WebContents, page: PreviewPage): PreviewConsoleEntry[];
  clearConsole(owner: WebContents, page: PreviewPage): void;
  /** Round 9: a still image of the page as a data URL, for while something covers it. */
  still(owner: WebContents, page: PreviewPage): Promise<string | null>;
  /** Round 9: the project's site data cleared, and its open pages reloaded. */
  clearData(owner: WebContents, page: PreviewPage): Promise<void>;
  setSize(owner: WebContents, page: PreviewPage, size: PreviewSize): PreviewState;
  /** Round 9: what the agent's preview tool asked of the session's page. Never rejects. */
  act(owner: WebContents, page: PreviewPage, action: PageAction): Promise<PreviewActionResult>;
  /** Whether `contents` is a preview page (the app-wide navigation rules leave it to this file). */
  isPreview(contents: WebContents): boolean;
  dispose(): void;
}

const LATE = Symbol("late");

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function createPreviewViews(options: PreviewViewsOptions): PreviewViews {
  const { log } = options;
  const now = options.now ?? Date.now;
  const byOwner = new Map<number, Map<string, Entry>>();
  const previewIds = new Set<number>();
  const hardened = new WeakSet<object>();
  const sessions = new Map<string, Session>();
  /** Which entry a preview page belongs to, for the session-wide hooks. */
  const entryOfContents = new Map<number, Entry>();
  /**
   * Review (round 9): the number a session's next new reference gets, kept across its page's
   * documents and after the page closes, so a reference never names an element of a later page.
   */
  const refFloors = new Map<string, number>();
  /** The session whose page each window showed last. */
  const shownLast = new Map<number, string>();

  function emptyState(page: PreviewPage): PreviewState {
    return {
      sessionId: page.sessionId,
      projectDir: page.projectDir,
      url: null,
      title: "",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      notice: null,
      size: "desktop",
    };
  }

  function urlOf(entry: Entry): string | null {
    const contents = entry.view.webContents;
    if (contents.isDestroyed()) return null;
    const url = contents.getURL();
    return url === "" || url === "about:blank" ? null : url;
  }

  function stateOf(entry: Entry): PreviewState {
    const contents = entry.view.webContents;
    if (contents.isDestroyed()) return emptyState(entry);
    return {
      sessionId: entry.sessionId,
      projectDir: entry.projectDir,
      url: urlOf(entry),
      title: entry.title,
      loading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      notice: entry.notice,
      size: entry.size,
    };
  }

  function emit(entry: Entry): void {
    if (entry.owner.isDestroyed()) return;
    options.sendState(entry.owner, stateOf(entry));
  }

  function setNotice(entry: Entry, notice: PreviewNotice | null): void {
    entry.notice = notice;
    emit(entry);
  }

  function refuse(entry: Entry, url: string, reason: string): void {
    log(`Refused ${url} in the preview`);
    setNotice(entry, { kind: "refused", url, text: reason });
  }

  function pushConsole(entry: Entry, item: Omit<PreviewConsoleEntry, "id">): void {
    const full = { ...item, id: entry.nextId++ };
    entry.console.push(full);
    if (entry.console.length > PREVIEW_CONSOLE_LIMIT) {
      entry.console.splice(0, entry.console.length - PREVIEW_CONSOLE_LIMIT);
    }
    entry.pending.push(full);
    if (entry.pending.length > PREVIEW_CONSOLE_LIMIT) {
      entry.pending.splice(0, entry.pending.length - PREVIEW_CONSOLE_LIMIT);
    }
    entry.consoleTimer ??= setTimeout(() => flushConsole(entry), CONSOLE_BATCH_MS);
  }

  function flushConsole(entry: Entry): void {
    if (entry.consoleTimer !== null) clearTimeout(entry.consoleTimer);
    entry.consoleTimer = null;
    if (entry.pending.length === 0 || entry.owner.isDestroyed()) return;
    const entries = entry.pending;
    entry.pending = [];
    options.sendConsole(entry.owner, {
      sessionId: entry.sessionId,
      projectDir: entry.projectDir,
      reset: false,
      entries,
    });
  }

  /** Shows a phone's or tablet's size inside the view, scaled down to fit; or the view's own. */
  function emulate(entry: Entry): void {
    const contents = entry.view.webContents;
    if (contents.isDestroyed()) return;
    if (entry.size === "desktop") {
      contents.disableDeviceEmulation();
      return;
    }
    const preset = PREVIEW_SIZES[entry.size];
    const { width, height } = entry.bounds;
    const scale = Math.min(1, width / preset.width, height / preset.height);
    contents.enableDeviceEmulation({
      screenPosition: "mobile",
      screenSize: preset,
      viewPosition: { x: Math.max(0, Math.round((width - preset.width * scale) / 2)), y: 0 },
      deviceScaleFactor: 0,
      viewSize: preset,
      scale,
    });
  }

  /** Lays the view over the pane's rectangle, or hides it. */
  function place(entry: Entry): void {
    if (entry.window.isDestroyed() || entry.owner.isDestroyed()) return;
    const content = entry.window.getContentBounds();
    const bounds =
      entry.rect === null
        ? null
        : previewViewBounds(entry.rect, entry.owner.getZoomFactor(), {
            width: content.width,
            height: content.height,
          });
    if (bounds === null) {
      entry.view.setVisible(false);
      return;
    }
    const resized = bounds.width !== entry.bounds.width || bounds.height !== entry.bounds.height;
    entry.bounds = bounds;
    entry.view.setBounds(bounds);
    entry.view.setVisible(true);
    if (resized && entry.size !== "desktop") emulate(entry);
  }

  function sessionFor(projectDir: string): Session {
    const known = sessions.get(projectDir);
    if (known !== undefined) return known;
    const folder = options.storagePath?.(projectDir) ?? null;
    const target =
      folder === null
        ? electronSession.fromPartition(partitionFor(projectDir), { cache: true })
        : electronSession.fromPath(folder, { cache: true });
    sessions.set(projectDir, target);
    if (!hardened.has(target)) {
      hardened.add(target);
      const entryOf = (contentsId: number | null) =>
        contentsId === null ? undefined : entryOfContents.get(contentsId);
      hardenPreviewSession(target, {
        refused: (url, reason, contentsId) => {
          const entry = entryOf(contentsId);
          if (entry) refuse(entry, url, reason);
        },
        downloadRefused: (url, filename, contentsId) => {
          const entry = entryOf(contentsId);
          log(`Cancelled a download of ${filename} in the preview`);
          if (entry) {
            setNotice(entry, {
              kind: "download",
              url: /^https?:/i.test(url) ? url : null,
              text: `The page started a download (${filename}). The preview does not download files.`,
            });
          }
        },
        failed: (request) => {
          const entry = entryOf(request.webContentsId);
          if (entry) pushConsole(entry, failedRequestEntry(request, now()));
        },
        log,
      });
    }
    return target;
  }

  function watch(entry: Entry): void {
    const contents = entry.view.webContents;
    const id = contents.id;
    previewIds.add(id);
    entryOfContents.set(id, entry);

    contents.setWindowOpenHandler(({ url }) => {
      const verdict = previewNavigation(url, "main");
      if (verdict.allowed) {
        // A page on this Mac opens here, not in a new window.
        void contents.loadURL(url).catch(() => {});
      } else {
        refuse(entry, url, verdict.reason);
      }
      return { action: "deny" };
    });
    contents.on("will-frame-navigate", (details) => {
      const verdict = previewNavigation(details.url, details.isMainFrame ? "main" : "frame");
      if (verdict.allowed) return;
      details.preventDefault();
      refuse(entry, details.url, verdict.reason);
    });
    contents.on("will-redirect", (details) => {
      const verdict = previewNavigation(details.url, details.isMainFrame ? "main" : "frame");
      if (verdict.allowed) return;
      details.preventDefault();
      refuse(entry, details.url, verdict.reason);
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("select-bluetooth-device", (event, _devices, callback) => {
      event.preventDefault();
      callback("");
    });
    contents.on("did-start-navigation", (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      // A new attempt: what was said about the last one no longer applies.
      if (entry.notice !== null && entry.notice.kind !== "download") entry.notice = null;
      emit(entry);
    });
    contents.on("did-navigate", (_event, url) => {
      pushConsole(entry, {
        kind: "navigation",
        level: "info",
        text: url,
        source: "",
        line: 0,
        at: now(),
      });
      emit(entry);
    });
    contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
      if (isMainFrame) emit(entry);
    });
    contents.on("page-title-updated", (_event, title) => {
      entry.title = title;
      emit(entry);
    });
    contents.on("did-start-loading", () => emit(entry));
    contents.on("did-stop-loading", () => emit(entry));
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      // -3 is a navigation this file stopped (or the person did); -20 is the network rule's.
      if (!isMainFrame || code === -3 || code === -20) return;
      setNotice(entry, { kind: "failed", url, text: loadFailureText(url, code, description) });
    });
    contents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit") return;
      setNotice(entry, {
        kind: "crashed",
        url: null,
        text: `The page stopped (${details.reason.replace(/-/g, " ")}). Reload to try again.`,
      });
    });
    contents.on("console-message", (event) => {
      pushConsole(entry, {
        ...consoleEntry(0, event, now()),
      });
    });
    // Dialogs are off for preview pages (policy.ts). Electron reports each one a page tries on
    // this internal event, whose own handler then answers it as refused; the console says so.
    // Should a later Electron drop the event, only this line goes: the dialogs stay off.
    (contents as unknown as NodeJS.EventEmitter).on("-run-dialog", (info: unknown) => {
      pushConsole(entry, dialogConsoleEntry(info, now()));
    });
    contents.once("destroyed", () => {
      previewIds.delete(id);
      entryOfContents.delete(id);
    });
  }

  function find(owner: WebContents, page: PreviewPage): Entry | null {
    const entry = byOwner.get(owner.id)?.get(page.sessionId) ?? null;
    // A page is the session's in its project; a session asked for under another project has none.
    return entry !== null && entry.projectDir === page.projectDir ? entry : null;
  }

  function destroy(entry: Entry): void {
    if (entry.consoleTimer !== null) clearTimeout(entry.consoleTimer);
    const views = byOwner.get(entry.owner.id);
    if (views?.get(entry.sessionId) === entry) views.delete(entry.sessionId);
    if (!entry.window.isDestroyed()) {
      try {
        entry.window.contentView.removeChildView(entry.view);
      } catch {
        // The window is going.
      }
    }
    const contents = entry.view.webContents;
    if (!contents.isDestroyed()) {
      if (contents.isDevToolsOpened()) contents.closeDevTools();
      contents.close();
    }
  }

  /**
   * Review (round 9): a page closed to make room for another session's. Its window is told, so the
   * pane shows no page rather than a dead one.
   */
  function evict(entry: Entry): void {
    destroy(entry);
    if (entry.owner.isDestroyed()) return;
    options.sendState(entry.owner, emptyState(entry));
    options.sendConsole(entry.owner, {
      sessionId: entry.sessionId,
      projectDir: entry.projectDir,
      reset: true,
      entries: [],
    });
  }

  function create(owner: WebContents, page: PreviewPage): Entry | null {
    const window = options.windowOf(owner);
    if (window === null || window.isDestroyed()) return null;
    let views = byOwner.get(owner.id);
    if (!views) {
      const fresh = new Map<string, Entry>();
      views = fresh;
      byOwner.set(owner.id, fresh);
      owner.once("destroyed", () => {
        for (const entry of [...fresh.values()]) destroy(entry);
        byOwner.delete(owner.id);
        shownLast.delete(owner.id);
      });
    }
    const stale = views.get(page.sessionId);
    if (stale) destroy(stale);
    if (views.size >= MAX_VIEWS) {
      // The page on show is in use now, and so is the one the window showed last (a menu or a
      // dialog may cover it for a moment): neither is the one to go.
      const shown = shownLast.get(owner.id);
      const oldest = [...views.values()]
        .filter((entry) => entry.rect === null && entry.sessionId !== shown)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (oldest) evict(oldest);
    }
    const view = new WebContentsView({
      webPreferences: previewWebPreferences(sessionFor(page.projectDir)),
    });
    // Never shown yet: laid out at the size the window's pages last had, so the agent can read it.
    const sibling = [...views.values()].sort((a, b) => b.lastUsed - a.lastUsed)[0];
    const bounds = sibling ? { ...sibling.bounds } : { x: 0, y: 0, ...HIDDEN_SIZE };
    view.setBounds(bounds);
    view.setVisible(false);
    const entry: Entry = {
      owner,
      window,
      sessionId: page.sessionId,
      projectDir: page.projectDir,
      view,
      rect: null,
      bounds,
      title: "",
      notice: null,
      console: [],
      pending: [],
      consoleTimer: null,
      nextId: 1,
      lastUsed: now(),
      size: "desktop",
      refKey: `__dawgPreview${randomBytes(8).toString("hex")}`,
    };
    views.set(page.sessionId, entry);
    watch(entry);
    window.contentView.addChildView(view);
    return entry;
  }

  /** Only one session's page shows in a window at a time. */
  function hideOthers(owner: WebContents, sessionId: string): void {
    for (const other of byOwner.get(owner.id)?.values() ?? []) {
      if (other.sessionId === sessionId || other.rect === null) continue;
      other.rect = null;
      other.lastUsed = now();
      place(other);
    }
  }

  function open(owner: WebContents, page: PreviewPage, url: string): Entry | PreviewState {
    const verdict = previewNavigation(url, "main");
    const entry = find(owner, page) ?? (verdict.allowed ? create(owner, page) : null);
    if (!verdict.allowed) {
      if (entry) {
        refuse(entry, url, verdict.reason);
        return stateOf(entry);
      }
      return { ...emptyState(page), notice: { kind: "refused", url, text: verdict.reason } };
    }
    if (!entry) throw new Error("The preview needs the app's window.");
    entry.lastUsed = now();
    entry.notice = null;
    return entry;
  }

  // --- The agent's page actions (round 9) ----------------------------------------------------

  function pageInfo(entry: Entry | null): PreviewActionResult["page"] {
    if (entry === null) return null;
    const url = urlOf(entry);
    return url === null
      ? null
      : { url: cut(url, PREVIEW_LIMITS.urlChars), title: cut(entry.title, 1000) };
  }

  function answer(
    entry: Entry | null,
    ok: boolean,
    note: string,
    more: Partial<PreviewActionResult> = {},
  ): PreviewActionResult {
    return {
      ok,
      note: cut(note, PREVIEW_LIMITS.noteChars),
      content: null,
      image: null,
      page: pageInfo(entry),
      cursor: null,
      ...more,
    };
  }

  /**
   * A navigation the preview refused or that failed. A refusal's reason is dawg's own sentence; a
   * failed load's names the address the page went to, so that one is page content.
   */
  function noticeAnswer(entry: Entry): PreviewActionResult {
    const notice = entry.notice;
    if (notice === null || notice.kind === "refused" || notice.kind === "crashed") {
      return answer(entry, false, notice?.text ?? "The page did not open.");
    }
    return answer(entry, false, "The page did not load; why is in the page content.", {
      content: cut(notice.text, 2000),
    });
  }

  /**
   * Waits a moment for what an action set off, then for a page it started loading, `maxMs` at
   * most in all.
   */
  async function settle(entry: Entry, firstMs: number, maxMs: number): Promise<void> {
    const end = Date.now() + maxMs;
    await delay(Math.min(firstMs, maxMs));
    const contents = entry.view.webContents;
    while (!contents.isDestroyed() && contents.isLoading()) {
      const left = end - Date.now();
      if (left <= 0) return;
      await delay(Math.min(100, left));
    }
  }

  /** `promise`, or `fallback` once `ms` have passed. */
  async function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    });
    try {
      return await Promise.race([promise, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Runs the page script in dawg's isolated world (page-script.ts), waiting only so long for the
   * page. The note is dawg's; what the page wrote is only ever `content`.
   */
  async function runScript(entry: Entry, operation: PageOperation): Promise<PageAnswer> {
    const contents = entry.view.webContents;
    if (contents.isDestroyed()) {
      return { ok: false, note: "The page is gone.", content: null, next: null };
    }
    try {
      const result = await within<unknown>(
        contents.executeJavaScriptInIsolatedWorld(
          PAGE_SCRIPT_WORLD,
          [{ code: pageCall(operation, entry.refKey) }],
          operation.op !== "snapshot",
        ),
        SCRIPT_MS,
        LATE,
      );
      if (result === LATE) {
        return {
          ok: false,
          note: `The page did not answer within ${SCRIPT_MS / 1000} seconds; it may be busy.`,
          content: null,
          next: null,
        };
      }
      const answer = readPageAnswer(result, operation, PREVIEW_LIMITS.contentChars);
      if (answer.next !== null) {
        refFloors.set(entry.sessionId, Math.max(refFloors.get(entry.sessionId) ?? 1, answer.next));
      }
      return answer;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        note: "The page's script failed; what it said is in the page content.",
        content: cut(message, 500),
        next: null,
      };
    }
  }

  async function capture(entry: Entry, width: number) {
    const contents = entry.view.webContents;
    if (contents.isDestroyed()) return null;
    const image = await within(
      contents.capturePage(undefined, { stayHidden: true }),
      CAPTURE_MS,
      null,
    );
    if (image === null || image.isEmpty()) return null;
    const size = image.getSize();
    return size.width > width ? image.resize({ width, quality: "good" }) : image;
  }

  async function screenshot(entry: Entry): Promise<PreviewActionResult> {
    let image = await capture(entry, SHOT_WIDTH).catch(() => null);
    if (image === null) return answer(entry, false, "The page could not be captured.");
    let data = image.toJPEG(80);
    if (data.length > PREVIEW_LIMITS.imageBytes) {
      image = image.resize({ width: Math.round(image.getSize().width / 2) });
      data = image.toJPEG(60);
    }
    if (data.length > PREVIEW_LIMITS.imageBytes) {
      return answer(entry, false, "The page's image was too large to send.");
    }
    const { width, height } = image.getSize();
    return answer(entry, true, `An image of the page as it shows, ${width} by ${height} pixels.`, {
      image: { mediaType: "image/jpeg", data: data.toString("base64") },
    });
  }

  function consoleAnswer(
    entry: Entry,
    since: number | null,
    errorsOnly: boolean,
  ): PreviewActionResult {
    const after = entry.console.filter((line) => line.id > (since ?? 0));
    const chosen = errorsOnly
      ? after.filter((line) => line.kind === "message" && line.level === "error")
      : after;
    const lines: string[] = [];
    let size = 0;
    // The newest lines matter most: kept from the end, then shown oldest first.
    for (let index = chosen.length - 1; index >= 0; index -= 1) {
      const line = chosen[index];
      if (!line) continue;
      const text =
        line.kind === "navigation"
          ? `--- opened ${line.text}`
          : `[${line.level}] ${line.text}${line.source !== "" ? ` (${line.source}${line.line > 0 ? `:${line.line}` : ""})` : ""}`;
      if (size + text.length + 1 > PREVIEW_LIMITS.contentChars - 100) break;
      lines.unshift(text);
      size += text.length + 1;
    }
    const cursor = entry.console.at(-1)?.id ?? since ?? 0;
    const dropped = chosen.length - lines.length;
    const note =
      chosen.length === 0
        ? since === null
          ? "The console is empty."
          : "Nothing new in the console."
        : `${chosen.length} console line${chosen.length === 1 ? "" : "s"}${dropped > 0 ? `; the oldest ${dropped} left out for length` : ""}. Failed requests show as errors from "network".`;
    return answer(entry, true, note, {
      content: lines.length === 0 ? null : lines.join("\n"),
      cursor,
    });
  }

  async function act(
    owner: WebContents,
    page: PreviewPage,
    action: PageAction,
  ): Promise<PreviewActionResult> {
    if (action.kind === "navigate") {
      const opened = open(owner, page, action.url);
      if (!("view" in opened)) {
        return answer(null, false, opened.notice?.text ?? "The address was not opened.");
      }
      const entry = opened;
      const contents = entry.view.webContents;
      // The load and what it sets off share one wait (`PAGE_WAIT_MS`).
      const end = Date.now() + LOAD_MS;
      await within(
        contents.loadURL(action.url).then(
          () => true,
          () => false,
        ),
        LOAD_MS,
        false,
      );
      await settle(entry, 100, Math.max(0, end - Date.now()));
      if (entry.notice !== null && entry.notice.kind !== "download") return noticeAnswer(entry);
      // The page's title is the page's text: the engine shows it inside the page block.
      const loading = !contents.isDestroyed() && contents.isLoading();
      return answer(
        entry,
        true,
        `Opened ${cut(action.url, 500)}.${loading ? " It is still loading: read it again in a moment." : ""}`,
      );
    }
    const entry = find(owner, page);
    if (entry === null || urlOf(entry) === null) {
      return answer(
        null,
        false,
        action.kind === "console"
          ? "No page is open in this session's preview, so it has no console."
          : "No page is open in this session's preview. Open one with PreviewStart or PreviewNavigate.",
      );
    }
    entry.lastUsed = now();
    const contents = entry.view.webContents;
    switch (action.kind) {
      case "history": {
        const history = contents.navigationHistory;
        if (action.go === "back" && !history.canGoBack()) {
          return answer(entry, false, "There is no page to go back to.");
        }
        if (action.go === "forward" && !history.canGoForward()) {
          return answer(entry, false, "There is no page to go forward to.");
        }
        if (action.go === "back") history.goBack();
        else if (action.go === "forward") history.goForward();
        else contents.reload();
        await settle(entry, 250, LOAD_MS);
        return answer(entry, true, `Went ${action.go === "reload" ? "and reloaded" : action.go}.`);
      }
      case "snapshot": {
        const result = await runScript(entry, {
          op: "snapshot",
          maxChars: PREVIEW_LIMITS.contentChars,
          first: refFloors.get(entry.sessionId) ?? 1,
        });
        return answer(entry, result.ok, result.note, { content: result.content });
      }
      case "screenshot":
        return screenshot(entry);
      case "click":
      case "type":
      case "fill":
      case "press": {
        const operation: PageOperation =
          action.kind === "click"
            ? { op: "click", ref: action.ref }
            : action.kind === "type"
              ? { op: "type", ref: action.ref, text: action.text, submit: action.submit }
              : action.kind === "fill"
                ? { op: "fill", fields: action.fields }
                : { op: "press", key: action.key, ref: action.ref };
        const before = urlOf(entry);
        const result = await runScript(entry, operation);
        await settle(entry, 300, AFTER_ACTION_MS);
        const after = urlOf(entry);
        // The new address is the page's to choose: the engine shows it inside the page block.
        const moved = after !== before && after !== null ? " The page's address changed." : "";
        return answer(entry, result.ok, `${result.note}${moved}`, { content: result.content });
      }
      case "console":
        return consoleAnswer(entry, action.since, action.errorsOnly);
      case "resize": {
        setSizeOf(entry, action.size);
        await settle(entry, 200, AFTER_RESIZE_MS);
        const size = action.size === "desktop" ? null : PREVIEW_SIZES[action.size];
        return answer(
          entry,
          true,
          size === null
            ? "The page shows at the pane's own size again."
            : `The page shows at a ${action.size}'s size, ${size.width} by ${size.height}.`,
        );
      }
    }
  }

  function setSizeOf(entry: Entry, size: PreviewSize): void {
    entry.size = size;
    emulate(entry);
    emit(entry);
  }

  return {
    state(owner, page) {
      const entry = find(owner, page);
      return entry ? stateOf(entry) : emptyState(page);
    },

    setBounds(owner, page, rect) {
      if (rect !== null) {
        hideOthers(owner, page.sessionId);
        shownLast.set(owner.id, page.sessionId);
      }
      const entry = find(owner, page);
      if (!entry) return;
      entry.rect = rect;
      // Shown until now: in use until now (an entry on show is never evicted either).
      entry.lastUsed = now();
      place(entry);
    },

    navigate(owner, page, url) {
      const opened = open(owner, page, url);
      if (!("view" in opened)) return opened;
      void opened.view.webContents.loadURL(url).catch(() => {
        // did-fail-load says why.
      });
      return stateOf(opened);
    },

    reload(owner, page) {
      const contents = find(owner, page)?.view.webContents;
      if (contents && !contents.isDestroyed() && contents.getURL() !== "") contents.reload();
    },

    back(owner, page) {
      const contents = find(owner, page)?.view.webContents;
      if (contents?.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    },

    forward(owner, page) {
      const contents = find(owner, page)?.view.webContents;
      if (contents?.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    },

    showDevtools(owner, page) {
      const contents = find(owner, page)?.view.webContents;
      if (contents && !contents.isDestroyed()) contents.openDevTools({ mode: "detach" });
    },

    dismissNotice(owner, page) {
      const entry = find(owner, page);
      if (entry) setNotice(entry, null);
    },

    console(owner, page) {
      return [...(find(owner, page)?.console ?? [])];
    },

    clearConsole(owner, page) {
      const entry = find(owner, page);
      if (!entry) return;
      entry.console = [];
      entry.pending = [];
      if (!entry.owner.isDestroyed()) {
        options.sendConsole(entry.owner, {
          sessionId: entry.sessionId,
          projectDir: entry.projectDir,
          reset: true,
          entries: [],
        });
      }
    },

    async still(owner, page) {
      const entry = find(owner, page);
      if (!entry || urlOf(entry) === null) return null;
      const image = await capture(entry, 2560).catch(() => null);
      return image === null
        ? null
        : `data:image/jpeg;base64,${image.toJPEG(85).toString("base64")}`;
    },

    async clearData(_owner, page) {
      const target = sessionFor(page.projectDir);
      await Promise.all([
        target.clearStorageData(),
        target.clearCache(),
        target.clearAuthCache(),
      ]).catch((error: unknown) => {
        log(
          `Could not clear the preview's site data: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      log("Cleared a project's site data in the preview");
      // Every open page of the project starts again without it, in every window.
      for (const views of byOwner.values()) {
        for (const entry of views.values()) {
          if (entry.projectDir !== page.projectDir || urlOf(entry) === null) continue;
          entry.view.webContents.reload();
        }
      }
    },

    setSize(owner, page, size) {
      const entry = find(owner, page);
      if (!entry) return emptyState(page);
      setSizeOf(entry, size);
      return stateOf(entry);
    },

    act: (owner, page, action) =>
      act(owner, page, action).catch(
        (error: unknown): PreviewActionResult => ({
          ok: false,
          note: cut(
            `The preview could not do that: ${error instanceof Error ? error.message : String(error)}`,
            PREVIEW_LIMITS.noteChars,
          ),
          content: null,
          image: null,
          page: null,
          cursor: null,
        }),
      ),

    isPreview(contents) {
      return previewIds.has(contents.id);
    },

    dispose() {
      for (const views of byOwner.values()) for (const entry of [...views.values()]) destroy(entry);
      byOwner.clear();
    },
  };
}
