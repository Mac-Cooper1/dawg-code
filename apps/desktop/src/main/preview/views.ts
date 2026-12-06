/**
 * The Preview pane's pages: one `WebContentsView` per project and window, owned here and laid
 * over the pane's page area. The window reports that rectangle (or null when the pane is hidden
 * or something covers it) and the view follows; nothing else ever shows it.
 *
 * Each view is sandboxed, isolated from Node, without a preload, in its project's own in-memory
 * session (policy.ts). It goes only to http(s) pages on this Mac: a link, redirect, frame or
 * `window.open` elsewhere is refused, and the pane says so with "Open in browser", which only the
 * person's click acts on. `window.open` to a page on this Mac opens in the same view. Developer
 * tools open only when asked, in a window of their own.
 *
 * A window keeps at most `MAX_VIEWS` projects' pages; the one used longest ago goes first.
 */
import {
  type BrowserWindow,
  session as electronSession,
  type WebContents,
  WebContentsView,
} from "electron";
import {
  PREVIEW_CONSOLE_LIMIT,
  type PreviewConsoleEntry,
  type PreviewConsoleEvent,
  type PreviewNotice,
  type PreviewRect,
  type PreviewState,
  previewNavigation,
  previewViewBounds,
} from "../../shared/preview.ts";
import {
  consoleEntry,
  dialogConsoleEntry,
  hardenPreviewSession,
  loadFailureText,
  partitionFor,
  previewWebPreferences,
} from "./policy.ts";

export const MAX_VIEWS = 4;
const CONSOLE_BATCH_MS = 100;

export interface PreviewViewsOptions {
  /** The window a page belongs to. */
  windowOf(owner: WebContents): BrowserWindow | null;
  sendState(owner: WebContents, state: PreviewState): void;
  sendConsole(owner: WebContents, event: PreviewConsoleEvent): void;
  log(message: string): void;
  now?: () => number;
}

interface Entry {
  owner: WebContents;
  window: BrowserWindow;
  projectDir: string;
  view: WebContentsView;
  rect: PreviewRect | null;
  title: string;
  notice: PreviewNotice | null;
  console: PreviewConsoleEntry[];
  pending: PreviewConsoleEntry[];
  consoleTimer: NodeJS.Timeout | null;
  nextId: number;
  lastUsed: number;
}

export interface PreviewViews {
  state(owner: WebContents, projectDir: string): PreviewState;
  setBounds(owner: WebContents, projectDir: string, rect: PreviewRect | null): void;
  navigate(owner: WebContents, projectDir: string, url: string): PreviewState;
  reload(owner: WebContents, projectDir: string): void;
  back(owner: WebContents, projectDir: string): void;
  forward(owner: WebContents, projectDir: string): void;
  showDevtools(owner: WebContents, projectDir: string): void;
  dismissNotice(owner: WebContents, projectDir: string): void;
  console(owner: WebContents, projectDir: string): PreviewConsoleEntry[];
  clearConsole(owner: WebContents, projectDir: string): void;
  /** Whether `contents` is a preview page (the app-wide navigation rules leave it to this file). */
  isPreview(contents: WebContents): boolean;
  dispose(): void;
}

export function createPreviewViews(options: PreviewViewsOptions): PreviewViews {
  const { log } = options;
  const now = options.now ?? Date.now;
  const byOwner = new Map<number, Map<string, Entry>>();
  const previewIds = new Set<number>();
  const hardened = new WeakSet<object>();
  /** Which entry a preview page belongs to, for the session-wide hooks. */
  const entryOfContents = new Map<number, Entry>();

  function emptyState(projectDir: string): PreviewState {
    return {
      projectDir,
      url: null,
      title: "",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      notice: null,
    };
  }

  function stateOf(entry: Entry): PreviewState {
    const contents = entry.view.webContents;
    if (contents.isDestroyed()) return emptyState(entry.projectDir);
    const url = contents.getURL();
    return {
      projectDir: entry.projectDir,
      url: url === "" || url === "about:blank" ? null : url,
      title: entry.title,
      loading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      notice: entry.notice,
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
    options.sendConsole(entry.owner, { projectDir: entry.projectDir, reset: false, entries });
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
    entry.view.setBounds(bounds);
    entry.view.setVisible(true);
  }

  function sessionFor(projectDir: string) {
    const target = electronSession.fromPartition(partitionFor(projectDir), { cache: true });
    if (!hardened.has(target)) {
      hardened.add(target);
      hardenPreviewSession(target, {
        refused: (url, reason, contentsId) => {
          const entry = contentsId === null ? undefined : entryOfContents.get(contentsId);
          if (entry) refuse(entry, url, reason);
        },
        downloadRefused: (url, filename, contentsId) => {
          const entry = contentsId === null ? undefined : entryOfContents.get(contentsId);
          log(`Cancelled a download of ${filename} in the preview`);
          if (entry) {
            setNotice(entry, {
              kind: "download",
              url: /^https?:/i.test(url) ? url : null,
              text: `The page started a download (${filename}). The preview does not download files.`,
            });
          }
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

  function find(owner: WebContents, projectDir: string): Entry | null {
    return byOwner.get(owner.id)?.get(projectDir) ?? null;
  }

  function destroy(entry: Entry): void {
    if (entry.consoleTimer !== null) clearTimeout(entry.consoleTimer);
    byOwner.get(entry.owner.id)?.delete(entry.projectDir);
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

  function create(owner: WebContents, projectDir: string): Entry | null {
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
      });
    }
    if (views.size >= MAX_VIEWS) {
      const oldest = [...views.values()].sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (oldest) destroy(oldest);
    }
    const view = new WebContentsView({
      webPreferences: previewWebPreferences(sessionFor(projectDir)),
    });
    view.setVisible(false);
    const entry: Entry = {
      owner,
      window,
      projectDir,
      view,
      rect: null,
      title: "",
      notice: null,
      console: [],
      pending: [],
      consoleTimer: null,
      nextId: 1,
      lastUsed: now(),
    };
    views.set(projectDir, entry);
    watch(entry);
    window.contentView.addChildView(view);
    return entry;
  }

  /** Only one project's page shows in a window at a time. */
  function hideOthers(owner: WebContents, projectDir: string): void {
    for (const other of byOwner.get(owner.id)?.values() ?? []) {
      if (other.projectDir === projectDir || other.rect === null) continue;
      other.rect = null;
      place(other);
    }
  }

  return {
    state(owner, projectDir) {
      const entry = find(owner, projectDir);
      return entry ? stateOf(entry) : emptyState(projectDir);
    },

    setBounds(owner, projectDir, rect) {
      if (rect !== null) hideOthers(owner, projectDir);
      const entry = find(owner, projectDir);
      if (!entry) return;
      entry.rect = rect;
      entry.lastUsed = now();
      place(entry);
    },

    navigate(owner, projectDir, url) {
      const verdict = previewNavigation(url, "main");
      const entry = find(owner, projectDir) ?? (verdict.allowed ? create(owner, projectDir) : null);
      if (!verdict.allowed) {
        if (entry) {
          refuse(entry, url, verdict.reason);
          return stateOf(entry);
        }
        return {
          ...emptyState(projectDir),
          notice: { kind: "refused", url, text: verdict.reason },
        };
      }
      if (!entry) throw new Error("The preview needs the app's window.");
      entry.lastUsed = now();
      entry.notice = null;
      void entry.view.webContents.loadURL(url).catch(() => {
        // did-fail-load says why.
      });
      return stateOf(entry);
    },

    reload(owner, projectDir) {
      const contents = find(owner, projectDir)?.view.webContents;
      if (contents && !contents.isDestroyed() && contents.getURL() !== "") contents.reload();
    },

    back(owner, projectDir) {
      const contents = find(owner, projectDir)?.view.webContents;
      if (contents?.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    },

    forward(owner, projectDir) {
      const contents = find(owner, projectDir)?.view.webContents;
      if (contents?.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    },

    showDevtools(owner, projectDir) {
      const contents = find(owner, projectDir)?.view.webContents;
      if (contents && !contents.isDestroyed()) contents.openDevTools({ mode: "detach" });
    },

    dismissNotice(owner, projectDir) {
      const entry = find(owner, projectDir);
      if (entry) setNotice(entry, null);
    },

    console(owner, projectDir) {
      return [...(find(owner, projectDir)?.console ?? [])];
    },

    clearConsole(owner, projectDir) {
      const entry = find(owner, projectDir);
      if (!entry) return;
      entry.console = [];
      entry.pending = [];
      if (!entry.owner.isDestroyed()) {
        options.sendConsole(entry.owner, { projectDir, reset: true, entries: [] });
      }
    },

    isPreview(contents) {
      return previewIds.has(contents.id);
    },

    dispose() {
      for (const views of byOwner.values()) for (const entry of [...views.values()]) destroy(entry);
      byOwner.clear();
    },
  };
}
