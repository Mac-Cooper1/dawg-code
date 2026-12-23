/**
 * The main process: one window, the menu, settings and window state, the model manager and the
 * engine host. See README.md ("Processes") for how the pieces talk.
 */
import path from "node:path";
import type { CodeTrust } from "@dawg/engine";
import { resolveRuntimeBinary } from "@dawg/models";
import { PROTOCOL_VERSION } from "@dawg/protocol";
import {
  app,
  autoUpdater,
  BrowserWindow,
  crashReporter,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  MessageChannelMain,
  type MessagePortMain,
  Notification,
  nativeImage,
  nativeTheme,
  type OpenDialogOptions,
  powerMonitor,
  powerSaveBlocker,
  type Session,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
  type WebContents,
} from "electron";
import type { AwayState, QuitAnswer, QuitAsk } from "../shared/away.ts";
import { AWAY_WORDS } from "../shared/away-words.ts";
import {
  type DesktopSettings,
  type EngineRestartInfo,
  IPC,
  type PlatformInfo,
  PlatformInfoSchema,
  PROJECT_URL,
} from "../shared/bridge.ts";
import {
  type HostToMain,
  HostToMainSchema,
  type MainToHost,
} from "../shared/engine-host-messages.ts";
import { appLocation, appUrl, describeRefusedSender, isTrustedSender } from "./app-url.ts";
import { type Away, createAway } from "./away/away.ts";
import { createAwayInvokeHandlers } from "./away/ipc.ts";
import { createLeaving, RUNS_STOP_MS } from "./away/leave.ts";
import { type AwaySystem, electronSystem, startedByTest, stubSystem } from "./away/system.ts";
import { checkConfigFile } from "./config-files.ts";
import { dawgFolderTest, NO_PROJECT_IN_A_DAWG_FOLDER } from "./dawg-folders.ts";
import { createRevealDawgHome } from "./dawg-home.ts";
import { dawgsForNotice, tellOfDawgs } from "./dawg-notices.ts";
import { createDawgTrash } from "./dawg-trash.ts";
import { compatReportSource } from "./diagnostics/compat-report.ts";
import { startLocalCrashReports } from "./diagnostics/crash.ts";
import { createDiagnosticsService, llamaServerVersion } from "./diagnostics/export.ts";
import { createDiagnosticsInvokeHandlers } from "./diagnostics/ipc.ts";
import { type ConsoleLike, createAppLog, logsDir, teeConsole } from "./diagnostics/log.ts";
import { spawnEngineHost } from "./engine-host-process.ts";
import { createEngineSupervisor, type EngineSupervisor } from "./engine-supervisor.ts";
import {
  createInvokeHandlers,
  createMenuSendHandlers,
  createSendHandlers,
} from "./ipc-handlers.ts";
import { createKeybindingsInvokeHandlers, createKeybindingsService } from "./keybindings.ts";
import { createMenuBar } from "./menu-bar.ts";
import { createModelService, engineMode, resolveResourcesDir } from "./models/index.ts";
import { answerHostMessage } from "./models/service.ts";
import { noticesFile, showThirdPartyNotices } from "./notices.ts";
import { createNotificationService } from "./notifications.ts";
import { homeDirFrom, resolveDataRoot, settingsFile, stateFile, workspaceFile } from "./paths.ts";
import { createPermissionSettingsService } from "./permissions.ts";
import { createPreviewAgent } from "./preview/agent.ts";
import { createPreviewInvokeHandlers, createPreviewSendHandlers } from "./preview/ipc.ts";
import { createOfferService } from "./preview/offers.ts";
import { createPortProbe } from "./preview/ports.ts";
import { createServerService } from "./preview/servers.ts";
import { createPreviewStorage } from "./preview/storage.ts";
import { createPreviewViews } from "./preview/views.ts";
import { installSecurity } from "./security.ts";
import { createSettingsStore, createWindowStateStore } from "./stores.ts";
import { createNodePtySpawner } from "./terminal/node-pty.ts";
import { createTerminalService } from "./terminal/service.ts";
import { fetchChannelFeed } from "./updates/feed.ts";
import { createUpdatesInvokeHandlers } from "./updates/ipc.ts";
import { createUpdateService } from "./updates/service.ts";
import { bundleOf, updateSupport } from "./updates/support.ts";
import { createWebInvokeHandlers } from "./web/ipc.ts";
import { createWebSettingsService } from "./web/service.ts";
import {
  initialBounds,
  MIN_WINDOW_SIZE,
  TRAFFIC_LIGHT_POSITION,
  WINDOW_BACKGROUND,
} from "./window-geometry.ts";
import { createWorkspaceService } from "./workspace/service.ts";
import { createWorkspaceStore } from "./workspace/store.ts";
import { createWorktreeService } from "./workspace/worktrees.ts";

const APP_NAME = "Dawg Code";
/** Chromium's profile folder in Application Support. Not the app's name, so a rename keeps it. */
const PROFILE_NAME = "dawg-code";
const launchedAt = Date.now();

function log(message: string): void {
  console.log(`[main] ${message}`);
}

const devServerUrl = process.env.ELECTRON_RENDERER_URL;
const isDev = devServerUrl !== undefined && devServerUrl !== "";
const here = import.meta.dirname;
const location = appLocation(devServerUrl, path.join(here, "../renderer/index.html"));
const preloadPath = path.join(here, "../preload/index.cjs");
const engineHostPath = path.join(here, "engine-host.js");

const homeDir = homeDirFrom();
const dataRoot = resolveDataRoot(process.env, homeDir);
// Diagnostics (diagnostics/): everything main prints, the engine host's output with it, also goes
// to <data root>/logs/main.log, redacted and rotated; crash reports stay in <data root>/crashes.
// Both are set up before anything else runs, and neither touches ~/Library. Keys main holds (a
// server's, a search service's) are added to what the log takes out as they are read.
const appLog = createAppLog({ dir: logsDir(dataRoot) });
teeConsole(console as unknown as ConsoleLike, appLog);
startLocalCrashReports(
  {
    setPath: (name, value) => app.setPath(name, value),
    setAppLogsPath: (value) => app.setAppLogsPath(value),
    start: (options) => crashReporter.start(options),
  },
  dataRoot,
  logsDir(dataRoot),
  log,
);
const settings = createSettingsStore(settingsFile(dataRoot), log);
const windowState = createWindowStateStore(stateFile(dataRoot), log);
// The environment as launched, before DAWG_ENGINE goes below: a copy a test started (they set it)
// never checks for updates (updates/support.ts).
const launchEnv = { ...process.env };
// A packaged app always runs the real engine: the mock engine and its recorded sessions are for
// tests and demos in a checkout, so DAWG_ENGINE=mock is ignored there.
if (app.isPackaged) delete process.env.DAWG_ENGINE;
const mode = engineMode(process.env);
const resourcesDir = resolveResourcesDir(app.isPackaged, here);
const models = createModelService({
  env: process.env,
  dataRoot,
  homeDir,
  resourcesDir,
  isPackaged: app.isPackaged,
  mainDir: here,
  // The Intel app on an Apple silicon Mac carries no runtime that can run there: no catalog
  // model is offered, and servers are (Phase 5, "Packaging"). Only Electron's answer counts; no
  // environment variable can fake it in a packaged app.
  translated: app.runningUnderARM64Translation,
  log: (message) => log(`[models] ${message}`),
  onKey: (key) => appLog.addSecrets([key]),
});
// Help → Export diagnostics… and Settings → General (diagnostics/export.ts).
const diagnostics = createDiagnosticsService({
  dataRoot,
  homeDir,
  app: {
    version: app.getVersion(),
    packaged: app.isPackaged,
    arch: process.arch,
    translated: app.runningUnderARM64Translation,
  },
  versions: process.versions,
  protocolVersion: PROTOCOL_VERSION,
  modelsState: () => models.state(),
  desktopSettings: () => settings.get(),
  runtimeVersion: async () => {
    try {
      const { binary } = await resolveRuntimeBinary({
        env: process.env,
        runtimeDir: path.join(resourcesDir, "runtime"),
      });
      return await llamaServerVersion(binary);
    } catch {
      return null;
    }
  },
  compatReport: compatReportSource({ homeDir, dataRoot }),
  transcriptFile: async (projectDir, sessionId) => {
    const engine = await import("@dawg/engine");
    const folder = await engine.resolveProjectDir(dataRoot, projectDir, { create: false });
    return engine.sessionPaths(folder, sessionId).file;
  },
  secrets: () => appLog.secrets(),
});
// Settings → Web: the search service WebSearch uses, its key in the Keychain (web/service.ts).
const web = createWebSettingsService({
  dataRoot,
  encryption: safeStorage,
  log: (message) => log(`[web] ${message}`),
});
// Keybindings (keybindings.ts): ~/.dawg/keybindings.json over Claude Code's, watched for changes.
const keybindings = createKeybindingsService({
  homeDir,
  openFile: async (file) => {
    const failure = await shell.openPath(file);
    if (failure !== "") throw new Error(failure);
  },
  log: (message) => log(`[keybindings] ${message}`),
});
// Auto-update (updates/): only a Developer ID-signed copy in Applications, not started by a test,
// ever checks. The feed is read through a session of its own, kept in memory, so the page's
// session stays closed to the network (security.ts) and the request carries no cookies.
let updatesSession: Session | null = null;
const updates = createUpdateService({
  currentVersion: app.getVersion(),
  arch: process.arch === "arm64" || process.arch === "x64" ? process.arch : null,
  support: () =>
    updateSupport({
      platform: process.platform,
      isPackaged: app.isPackaged,
      env: launchEnv,
      hasSwitch: (name) => app.commandLine.hasSwitch(name),
      inApplicationsFolder: () => app.isInApplicationsFolder(),
      bundlePath: bundleOf(app.getPath("exe")),
    }),
  channel: async () => (await settings.get()).updateChannel,
  readFeed: (url, channel, arch) => {
    updatesSession ??= session.fromPartition("dawg-updates", { cache: false });
    const feedSession = updatesSession;
    return fetchChannelFeed((input, init) => feedSession.fetch(input, init), url, channel, arch);
  },
  autoUpdater,
  log: (message) => log(`[updates] ${message}`),
});
// The panes' files, git and shells (Changes, Files, Terminal), each limited to a session's folders.
const workspaceStore = createWorkspaceStore(workspaceFile(dataRoot), (message) =>
  log(`[workspace] ${message}`),
);
// Phase 6 (confinement review): no git, or any other program, runs in a dawg's folders.
const isDawgFolder = dawgFolderTest(dataRoot);
const workspace = createWorkspaceService({
  store: workspaceStore,
  isDawgFolder,
  log: (message) => log(`[workspace] ${message}`),
  // Lists files for `@` mentions outside git (fetched by `pnpm fetch-ripgrep` in a checkout).
  ripgrepPath: path.join(resourcesDir, "bin", `${process.platform}-${process.arch}`, "rg"),
  // `/memory` shows the project's memory folder in the Files pane; main works out where it is.
  memoryDirectory: async (projectDir) =>
    (await import("@dawg/engine")).memoryDirectory(dataRoot, projectDir),
});
const worktrees = createWorktreeService({
  store: workspaceStore,
  isDawgFolder,
  log: (message) => log(`[worktrees] ${message}`),
});
const terminals = createTerminalService({
  isDawgFolder,
  spawn: createNodePtySpawner((message) => log(`[terminal] ${message}`)),
  resolveDirectory: (sessionId, dir) => workspace.resolveDirectory(sessionId, dir),
  log: (message) => log(`[terminal] ${message}`),
});
// Round 6: the Preview pane (preview/). Each window's pages, in views main lays over the pane;
// servers that commands started, confirmed with lsof; and the project's launch entries, started
// only once the person approved them in the project's trust dialog.
// Round 9: a project's cookies and storage are kept under the data root between launches,
// unless the person turned that off in the pane (preview/storage.ts).
const previewStorage = createPreviewStorage({
  root: path.join(dataRoot, "preview"),
  keep: async () => (await settings.get()).previewKeepData,
  log: (message) => log(`[preview] ${message}`),
});
const previewViews = createPreviewViews({
  windowOf: (owner) => BrowserWindow.fromWebContents(owner),
  sendState: (owner, state) => owner.send(IPC.previewStateChanged, state),
  sendConsole: (owner, event) => owner.send(IPC.previewConsoleChanged, event),
  storagePath: (projectDir) => previewStorage.pathFor(projectDir),
  log: (message) => log(`[preview] ${message}`),
});
const previewOffers = createOfferService({
  probe: createPortProbe(),
  appPid: process.pid,
  terminalOwner: (terminalId) => terminals.ownerOf?.(terminalId) ?? null,
  log: (message) => log(`[preview] ${message}`),
});
let previewTrust: CodeTrust | null = null;
// Round 9: a worktree session's launch files are the worktree's own; approval is the project's.
const previewServers = createServerService({
  isDawgFolder,
  readSetup: async (folder) => (await import("@dawg/compat")).readLaunchSetup(folder),
  // The same consent file the engine host keeps, read again at every start.
  allowed: async (config, projectDir) => {
    const engine = await import("@dawg/engine");
    previewTrust ??= engine.createTrustStore({ storeRoot: dataRoot, homeDir });
    return engine.launchConfigAllowed(previewTrust, config, projectDir);
  },
  env: { ...process.env, HOME: homeDir },
  log: (message) => log(`[preview] ${message}`),
});
// Round 9: the agent's preview tools, on the asking session's own page.
const previewAgent = createPreviewAgent({
  views: previewViews,
  servers: previewServers,
  readSetup: async (folder) => (await import("@dawg/compat")).readLaunchSetup(folder),
  autoVerify: async () => (await settings.get()).previewAutoVerify,
});
const previewServices = {
  views: previewViews,
  offers: previewOffers,
  servers: previewServers,
  agent: previewAgent,
};
// macOS notifications and the Dock badge. Windows decide when to ask; see notifications.ts.
const notifications = createNotificationService<WebContents>({
  getSettings: () => settings.get(),
  isAnyWindowFocused: () => BrowserWindow.getFocusedWindow() !== null,
  isSupported: () => Notification.isSupported(),
  createNotification: (options) => {
    const notification = new Notification(options);
    return {
      show: () => notification.show(),
      close: () => notification.close(),
      onClick: (listener) => notification.on("click", listener),
      onClose: (listener) => notification.on("close", listener),
    };
  },
  setDockBadge: (text) => app.dock?.setBadge(text),
  windowKeyOf: (sender) => String(sender.id),
  openInWindow: (sender, sessionId) => {
    if (sender.isDestroyed()) return false;
    const window = BrowserWindow.fromWebContents(sender);
    if (!window || window.isDestroyed()) return false;
    bringForward(window);
    sendWhenLoaded(sender, IPC.notificationsOpenSession, sessionId);
    return true;
  },
  openInMainWindow: (sessionId) => void openSessionInMainWindow(sessionId),
  // Phase 6, milestone 13: a dawg's notification opens it at its run, window or none.
  openDawg: (dawgId, runId) => void openDawgInMainWindow(dawgId, runId),
  log: (message) => log(`[notifications] ${message}`),
});

app.setName(APP_NAME);
// Chromium's profile: separate for dev so a dev build and the built app can run side by side,
// and under $DAWG_HOME when it is set so tests and experiments leave the real profile alone.
if (process.env.DAWG_HOME) app.setPath("userData", path.join(dataRoot, "electron"));
else
  app.setPath(
    "userData",
    path.join(app.getPath("appData"), isDev ? `${PROFILE_NAME}-dev` : PROFILE_NAME),
  );

let mainWindow: BrowserWindow | null = null;
let supervisor: EngineSupervisor<MessagePortMain> | null = null;
// Phase 6, milestone 16: dawgs that work while the person is away (away/). Made once the app is
// ready, since the power monitor is not usable before.
let away: Away | null = null;
const ownWebContents = new Set<number>();

const platform: PlatformInfo = PlatformInfoSchema.parse({
  os: process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux",
  arch: process.arch,
  homeDir,
  appVersion: app.getVersion(),
  isDev,
  engine: mode,
});

// The menu bar and the Dock menu, from each window's action registry (see menu-bar.ts).
const menuBar = createMenuBar({
  template: {
    appName: APP_NAME,
    isDev,
    platform: process.platform,
    onRestartEngineHost: () => supervisor?.restart(),
    onShowThirdPartyNotices: () =>
      void showThirdPartyNotices({
        file: noticesFile(app.isPackaged, resourcesDir, here),
        isPackaged: app.isPackaged,
        openPath: (file) => shell.openPath(file),
        showMessage: (message, detail) =>
          void dialog.showMessageBox({ type: "warning", message, detail }),
      }),
  },
  show: (bar, dock) => {
    Menu.setApplicationMenu(Menu.buildFromTemplate(bar));
    app.dock?.setMenu(Menu.buildFromTemplate(dock));
  },
  focusedWindow: () => {
    const window = BrowserWindow.getFocusedWindow();
    if (!window || window.isDestroyed()) return null;
    return ownWebContents.has(window.webContents.id) ? window.webContents.id : null;
  },
  openWindows: () => ownWindows().map((window) => window.webContents.id),
  bringForward: (id) => {
    const window = ownWindows().find((candidate) => candidate.webContents.id === id);
    if (window) bringForward(window);
  },
  openMainWindow: () => {
    if (mainWindow && !mainWindow.isDestroyed()) bringForward(mainWindow);
    else createMainWindow();
    // createMainWindow sets it.
    return (mainWindow as BrowserWindow | null)?.webContents.id ?? -1;
  },
  sendAction: (id, actionId) => {
    const window = ownWindows().find((candidate) => candidate.webContents.id === id);
    if (window && !window.webContents.isDestroyed()) {
      window.webContents.send(IPC.menuAction, actionId);
    }
  },
  openSession: (sessionId) => void openSessionInMainWindow(sessionId),
  openProjectPage: () => {
    shell.openExternal(PROJECT_URL).catch((error: unknown) => {
      log(
        `Could not open ${PROJECT_URL}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  },
});

/** dawg's open windows (not DevTools and the like). */
function ownWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter(
    (window) => !window.isDestroyed() && ownWebContents.has(window.webContents.id),
  );
}

async function start(): Promise<void> {
  installSecurity(location, log, (contents) => previewViews.isPreview(contents));
  applyAppearance(await settings.get());
  // Before any page opens: the kept site data stays, or goes (preview/storage.ts).
  await previewStorage.prepare();
  nativeTheme.on("updated", () => updateWindowBackgrounds());
  if (!app.isPackaged) showDockIcon();

  models.onState((state) => broadcast(IPC.modelsStateChanged, state));
  models.onStatus((status) => broadcast(IPC.modelsStatusChanged, status));
  workspace.onChanged((event) => broadcast(IPC.workspaceChanged, event));
  keybindings.onChanged((state) => broadcast(IPC.keybindingsChanged, state));
  keybindings.start();
  updates.onState((state) => broadcast(IPC.updatesStateChanged, state));
  void updates.start();
  terminals.onData((event) => broadcast(IPC.terminalData, event));
  terminals.onExit((event) => broadcast(IPC.terminalExit, event));
  // Round 6: servers a terminal starts are offered in the Preview pane (preview/offers.ts).
  terminals.onData((event) => previewOffers.terminalData(event.terminalId, event.data));
  terminals.onExit((event) => previewOffers.terminalExited(event.terminalId));
  previewOffers.onChange((offers) => broadcast(IPC.previewOffersChanged, offers));
  previewServers.onChange((folder) => broadcast(IPC.previewServersChanged, folder));
  models.onModelsChanged(() => {
    const message: MainToHost = { type: "models-changed" };
    supervisor?.post(message);
  });
  void models.init().catch((error: unknown) => {
    log(
      `The model manager did not start: ${error instanceof Error ? error.message : String(error)}`,
    );
  });

  // The engine host gets the search service first thing, and again whenever it changes.
  await web.load().catch((error: unknown) => {
    log(`Web settings did not load: ${error instanceof Error ? error.message : String(error)}`);
  });
  // The search key in use, for main's log to take out (diagnostics/log.ts).
  const searchKey = web.hostConfig()?.apiKey;
  if (searchKey !== undefined) appLog.addSecrets([searchKey]);
  web.onChange((search) => {
    if (search?.apiKey !== undefined) appLog.addSecrets([search.apiKey]);
    const message: MainToHost = { type: "web-config", search };
    supervisor?.post(message);
  });

  const system = awaySystem();
  away = createAway({
    system,
    settings: {
      get: () => settings.get(),
      update: async (patch) => {
        const next = await settings.update(patch);
        settingsChanged(next);
        return next;
      },
    },
    askHost: askHostAway,
    postHost: (message) => supervisor?.post(message),
    windows: {
      count: () => ownWindows().length,
      closeAll: () => {
        for (const window of ownWindows()) window.close();
      },
      open: () => {
        if (mainWindow && !mainWindow.isDestroyed()) bringForward(mainWindow);
        else createMainWindow();
      },
      openDawg: (dawgId, runId) => void openDawgInMainWindow(dawgId, runId),
      ask: (question) => {
        if (!mainWindow || mainWindow.isDestroyed()) createMainWindow();
        const window = mainWindow as BrowserWindow | null;
        if (!window) return;
        // A page that died could never be answered: it is loaded again, and asks for the question.
        if (window.webContents.isCrashed()) window.webContents.reload();
        bringForward(window);
        sendWhenLoaded(window.webContents, IPC.awayQuitAsk, question);
      },
    },
    // Not in a test, where nobody could answer it.
    ...(system.stubbed ? {} : { askPlainly: askQuitPlainly }),
    dock: {
      hide: () => app.dock?.hide(),
      show: () => void app.dock?.show(),
    },
    quit: () => app.quit(),
    log: (message) => log(`[away] ${message}`),
  });
  // Opened at login: hidden, in the menu bar, with no window.
  const openWindow = await away.start();
  // An update being installed quits without asking.
  autoUpdater.on("before-quit-for-update", () => away?.letQuit());

  const dawgTrash = createDawgTrash({
    dataRoot,
    env: process.env,
    trashItem: (file) => shell.trashItem(file),
    log,
  });
  supervisor = createEngineSupervisor<MessagePortMain>({
    spawn: () => {
      const child = spawnEngineHost({
        modulePath: engineHostPath,
        env: engineHostEnv(),
        log: console.log,
      });
      // Before any window's connection, so every session sees it (messages keep their order).
      const message: MainToHost = { type: "web-config", search: web.hostConfig() };
      child.postMessage(message, []);
      // Phase 6, milestone 16: and whether the battery holds new runs back.
      if (away) child.postMessage(away.holdMessage(), []);
      // One that takes another's place while dawg-code quits starts no run: the models are going.
      if (leaving.begun) child.postMessage({ type: "stop-runs", requestId: "leaving" }, []);
      return child;
    },
    createChannel: () => {
      const { port1, port2 } = new MessageChannelMain();
      return { engineEnd: port1, clientEnd: port2 };
    },
    log: (message) => log(`[supervisor] ${message}`),
    onGaveUp: (reason) => {
      // Phase 6, milestone 16: no run is at work without an engine, so nothing keeps the Mac awake.
      away?.hostMessage({ type: "dawg-working", runs: 0 });
      void showEngineFailure(reason);
    },
    onMessage: (message, reply) => {
      void answerHostMessage(models, message, (line) => log(`[models] ${line}`)).then((answer) => {
        if (answer) reply(answer);
      });
      // Phase 6: a deleted dawg's folder, to the Trash.
      void dawgTrash(message).then((answer) => {
        if (answer) reply(answer);
      });
      // Phase 6, milestone 13: what the person is told of the dawgs, window or none.
      tellOfDawgs(notifications, message);
      // Phase 6, milestone 16: the work that goes on while the person is away.
      hearHostAway(message);
    },
  });
  supervisor.start();

  registerIpc();
  menuBar.render();
  // The menus follow the window with focus.
  app.on("browser-window-focus", () => menuBar.render());

  if (openWindow) createMainWindow();
  // Phase 6, milestone 16 (second look): brought to the front, it is in use, as by a click in it.
  app.on("did-become-active", () => away?.used());
  app.on("activate", () => {
    away?.used();
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
}

function engineHostEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.HOME = homeDir;
  env.DAWG_HOME = dataRoot;
  env.DAWG_ENGINE = mode;
  env.DAWG_RESOURCES_DIR = resourcesDir;
  // Round 5: the status line's `version` (engine/src/status-line).
  env.DAWG_VERSION = app.getVersion();
  if (process.env.DAWG_MOCK_SPEED !== undefined) env.DAWG_MOCK_SPEED = process.env.DAWG_MOCK_SPEED;
  return env;
}

/**
 * Phase 6, milestone 16: macOS's menu bar item, login item, sleep blocker and power, or stand-ins
 * that record what was asked when a test started this copy (away/system.ts).
 */
function awaySystem(): AwaySystem {
  if (startedByTest({ env: launchEnv, hasSwitch: (name) => app.commandLine.hasSwitch(name) })) {
    const stand = stubSystem({
      // A test may have this launch count as the login item's.
      openedAtLogin: launchEnv.DAWG_TEST_OPENED_AT_LOGIN === "1",
      letQuit: () => away?.letQuit(),
    });
    // For the end-to-end tests to read and drive: never there outside a test.
    (globalThis as unknown as { __dawgAway?: unknown }).__dawgAway = stand.stubs;
    return stand;
  }
  return electronSystem({
    createTray: (image) => new Tray(image as Electron.NativeImage),
    image: (bitmaps) => {
      const [first, ...more] = bitmaps;
      if (first === undefined) return nativeImage.createEmpty();
      const image = nativeImage.createFromBuffer(first.pixels, {
        width: first.width,
        height: first.height,
        scaleFactor: first.scaleFactor,
      });
      for (const bitmap of more) {
        image.addRepresentation({
          scaleFactor: bitmap.scaleFactor,
          width: bitmap.width,
          height: bitmap.height,
          buffer: bitmap.pixels,
        });
      }
      image.setTemplateImage(true);
      return image;
    },
    buildMenu: (template) => Menu.buildFromTemplate(template),
    setLoginItem: (open) => app.setLoginItemSettings({ openAtLogin: open }),
    loginItem: () => app.getLoginItemSettings(),
    isPackaged: app.isPackaged,
    blocker: powerSaveBlocker,
    onBattery: () => powerMonitor.isOnBatteryPower(),
    onPower: (event, listener) => {
      powerMonitor.on(event as "on-battery", listener);
    },
    log: (message) => log(`[away] ${message}`),
  });
}

/** Phase 6, milestone 16: the Quit question without a page to show it. */
async function askQuitPlainly(question: QuitAsk, problem: string | null): Promise<QuitAnswer> {
  const answers: { label: string; answer: QuitAnswer }[] = [
    { label: AWAY_WORDS.quit, answer: "quit" },
    ...(question.canKeep ? [{ label: AWAY_WORDS.keepWorking, answer: "keep" as const }] : []),
    { label: AWAY_WORDS.cancel, answer: "cancel" },
  ];
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: question.completely ? AWAY_WORDS.quitCompletelyTitle : AWAY_WORDS.quitTitle,
    detail: [problem, AWAY_WORDS.quitText(question)].filter(Boolean).join("\n\n"),
    buttons: answers.map(({ label }) => label),
    defaultId: answers.length - 1,
    cancelId: answers.length - 1,
  });
  return answers[response]?.answer ?? "cancel";
}

/** Phase 6, milestone 16: what main waits to hear from the engine host, by request id. */
const awayWaits = new Map<string, (answer: HostToMain | null) => void>();
let awayAskCount = 0;
/** How long main waits for the engine host to say what work there is. */
const AWAY_ASK_MS = 3000;

/** Asks the engine host, and waits so long for its answer. Null when none runs, or none comes. */
function askEngineHost(type: "away-ask" | "stop-runs", ms: number): Promise<HostToMain | null> {
  awayAskCount += 1;
  const requestId = `away-${awayAskCount}`;
  if (supervisor?.post({ type, requestId }) !== true) return Promise.resolve(null);
  return new Promise((resolve) => {
    const settle = (answer: HostToMain | null) => {
      clearTimeout(timer);
      awayWaits.delete(requestId);
      resolve(answer);
    };
    const timer = setTimeout(() => settle(null), ms);
    awayWaits.set(requestId, settle);
  });
}

async function askHostAway(): Promise<AwayState | null> {
  const answer = await askEngineHost("away-ask", AWAY_ASK_MS);
  return answer?.type === "away-state" ? answer.state : null;
}

function hearHostAway(raw: unknown): void {
  const parsed = HostToMainSchema.safeParse(raw);
  if (!parsed.success) return;
  const message = parsed.data;
  if (message.type === "away-state" || message.type === "runs-stopped") {
    awayWaits.get(message.requestId)?.(message);
  } else away?.hostMessage(message);
}

/** A packaged build takes its icon from the bundle; unpackaged, Electron's own would show. */
function showDockIcon(): void {
  const icon = path.join(resourcesDir, "icon.png");
  try {
    // At 256 px, the Dock's largest regular tile: handing it the 1024 px artwork kept the window
    // from showing for 0.35 to 0.6 s on an Intel Mac (README, "Performance").
    app.dock?.setIcon(nativeImage.createFromPath(icon).resize({ width: 256, quality: "best" }));
  } catch (error) {
    log(
      `Could not show the Dock icon from ${icon}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Sends to every window's page. */
function broadcast(channel: string, value: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.webContents.isDestroyed()) window.webContents.send(channel, value);
  }
}

function createMainWindow(): void {
  // Phase 6, milestone 16: from the menu bar, the Dock icon comes back with the window.
  away?.windowOpening();
  const bounds = initialBounds(screen.getPrimaryDisplay().workArea);
  const window = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    show: false,
    title: APP_NAME,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: TRAFFIC_LIGHT_POSITION,
    backgroundColor: currentBackground(),
    webPreferences: {
      preload: preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
    },
  });
  mainWindow = window;
  const contentsId = window.webContents.id;
  ownWebContents.add(contentsId);

  let shown = false;
  const show = (why: string) => {
    if (shown || window.isDestroyed()) return;
    shown = true;
    window.show();
    // From the process's creation, which includes Electron's own start (the spec's budget is
    // 2 s from launch), and from when this file began to run.
    const created = process.getCreationTime();
    const sinceStart =
      created === null ? "" : `${Math.round(Date.now() - created)} ms after the app started, `;
    log(`Window visible ${sinceStart}${Date.now() - launchedAt} ms after main loaded (${why}).`);
  };
  window.once("ready-to-show", () => show("ready to show"));
  // A page that never paints (a crash, a broken build) must still give the person a window.
  setTimeout(() => show("timeout"), 3000);

  window.webContents.on("render-process-gone", (_event, details) => {
    log(`The renderer exited (${details.reason}, code ${details.exitCode}).`);
  });
  if (isDev) {
    // In dev, page errors (CSP violations, failed imports) show up in the terminal too.
    window.webContents.on("console-message", (event) => {
      if (event.level === "error" || event.level === "warning") {
        log(`[renderer:${event.level}] ${event.message} (${event.sourceId}:${event.lineNumber})`);
      }
    });
  }
  window.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) menuBar.pageLoading(contentsId);
  });
  // Phase 6, milestone 16 (review): the person is at work in it: a shutdown may be called off.
  window.webContents.on("input-event", (_event, input) => {
    if (input.type === "mouseDown" || input.type === "rawKeyDown" || input.type === "keyDown") {
      away?.used();
    }
  });
  window.webContents.once("destroyed", () => {
    ownWebContents.delete(contentsId);
    menuBar.windowClosed(contentsId);
    supervisor?.removeClient(String(contentsId));
    workspace.releaseOwner(String(contentsId));
    notifications.windowClosed(String(contentsId));
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
    // Phase 6, milestone 16: the Quit question closed unanswered is Cancel.
    away?.windowClosed();
  });

  void window.loadURL(appUrl(location)).catch((error: unknown) => {
    log(`Could not load the app page: ${error instanceof Error ? error.message : String(error)}`);
  });
}

function focusMainWindow(): void {
  if (mainWindow) bringForward(mainWindow);
}

function bringForward(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** Sends to a page, after it has loaded when it is still loading (a window just made). */
function sendWhenLoaded(contents: WebContents, channel: string, value: unknown): void {
  if (contents.isDestroyed()) return;
  if (!contents.isLoading()) {
    contents.send(channel, value);
    return;
  }
  contents.once("did-finish-load", () => {
    if (!contents.isDestroyed()) contents.send(channel, value);
  });
}

/**
 * A notification was clicked after the window that asked closed. With no window open, the new one
 * starts on the session: it is saved as the window's selection before the page loads, so the
 * page cannot miss it.
 */
async function openSessionInMainWindow(sessionId: string): Promise<void> {
  if (mainWindow && !mainWindow.isDestroyed()) {
    bringForward(mainWindow);
    sendWhenLoaded(mainWindow.webContents, IPC.notificationsOpenSession, sessionId);
    return;
  }
  try {
    const saved = await windowState.load("main");
    // Phase 6: a session shows on the sessions side.
    const dawgs = saved.dawgs === undefined ? {} : { dawgs: { ...saved.dawgs, shown: false } };
    await windowState.save("main", { ...saved, ...dawgs, selectedSessionId: sessionId });
  } catch (error) {
    log(
      `Could not select the session for the new window: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!mainWindow) createMainWindow();
}

/**
 * Phase 6, milestone 13: a dawg's notification was clicked. The main window shows the dawg, at
 * the run in its Activity; with no window open, the new one starts there, saved as the window's
 * place before the page loads.
 */
async function openDawgInMainWindow(dawgId: string, runId: string | null): Promise<void> {
  if (mainWindow && !mainWindow.isDestroyed()) {
    bringForward(mainWindow);
    sendWhenLoaded(mainWindow.webContents, IPC.notificationsOpenDawg, { dawgId, runId });
    return;
  }
  try {
    const saved = await windowState.load("main");
    await windowState.save("main", { ...saved, dawgs: dawgsForNotice(saved.dawgs, dawgId, runId) });
  } catch (error) {
    log(
      `Could not choose the dawg for the new window: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!mainWindow) createMainWindow();
}

// ---------------------------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------------------------

function currentBackground(): string {
  return nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light;
}

function applyAppearance(value: DesktopSettings): void {
  nativeTheme.themeSource = value.appearance;
  updateWindowBackgrounds();
}

function updateWindowBackgrounds(): void {
  const color = currentBackground();
  for (const window of BrowserWindow.getAllWindows()) window.setBackgroundColor(color);
}

// ---------------------------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------------------------

/** A setting changed, from any window or from main: everything that follows one, and the windows. */
function settingsChanged(value: DesktopSettings): void {
  applyAppearance(value);
  notifications.settingsChanged(value);
  updates.settingsChanged(value);
  // Phase 6, milestone 16: the menu bar item, the login item, the sleep blocker, the battery.
  away?.settingsChanged(value);
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send(IPC.settingsChanged, value);
  }
}

function trusted(event: IpcMainEvent | IpcMainInvokeEvent, channel: string): boolean {
  const isOwn = (id: number) => ownWebContents.has(id);
  const ok = isTrustedSender(event, location, isOwn);
  if (!ok) log(describeRefusedSender(event, channel, isOwn));
  return ok;
}

function registerIpc(): void {
  const handlers = createInvokeHandlers<WebContents>({
    settings,
    windowState,
    models,
    workspace,
    worktrees,
    terminals,
    notifications,
    // The same home the engine host is given as HOME, so the page edits the files sessions read.
    permissions: createPermissionSettingsService({
      homeDir,
      // Round 8: "Open settings file" under auto mode's rules.
      openFile: async (file) => {
        const failure = await shell.openPath(file);
        if (failure !== "") throw new Error(failure);
      },
    }),
    ownerOf: (sender) => String(sender.id),
    windowIdFor: () => "main",
    settingsChanged,
    chooseFolder: async (sender, options) => {
      const owner = BrowserWindow.fromWebContents(sender);
      const dialogOptions: OpenDialogOptions = {
        properties: ["openDirectory", "createDirectory"],
        ...(options?.title === undefined ? {} : { title: options.title }),
        ...(options?.defaultPath === undefined ? {} : { defaultPath: options.defaultPath }),
      };
      const result = owner
        ? await dialog.showOpenDialog(owner, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      const chosen = result.canceled ? null : (result.filePaths[0] ?? null);
      // Phase 6, milestone 17 (review): no project in a dawg's folder.
      if (chosen !== null && options?.project === true && isDawgFolder(chosen)) {
        throw new Error(NO_PROJECT_IN_A_DAWG_FOLDER);
      }
      return chosen;
    },
    chooseModelFile: async (sender) => {
      const owner = BrowserWindow.fromWebContents(sender);
      const dialogOptions: OpenDialogOptions = {
        title: "Add a model file",
        buttonLabel: "Add",
        properties: ["openFile"],
        filters: [{ name: "GGUF model", extensions: ["gguf"] }],
      };
      const result = owner
        ? await dialog.showOpenDialog(owner, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    openExternal: (url) => shell.openExternal(url),
    openConfigFile: async (file) => {
      const failure = await shell.openPath(await checkConfigFile(file));
      if (failure !== "") throw new Error(failure);
    },
    // Phase 6, milestone 17: a dawg's home, by its id (dawg-home.ts).
    revealDawgHome: createRevealDawgHome({
      dataRoot,
      env: process.env,
      showItem: (folder) => shell.showItemInFolder(folder),
      log,
    }),
  });

  for (const [channel, handler] of Object.entries({
    ...handlers,
    ...createWebInvokeHandlers<WebContents>(web),
    ...createKeybindingsInvokeHandlers<WebContents>(keybindings),
    ...createUpdatesInvokeHandlers<WebContents>(updates),
    // Phase 6, milestone 16: the Quit question's answer.
    ...createAwayInvokeHandlers<WebContents>(() => away),
    ...createPreviewInvokeHandlers(previewServices),
    ...createDiagnosticsInvokeHandlers<WebContents>({
      service: diagnostics,
      chooseDestination: async (sender, suggestedName) => {
        const owner = BrowserWindow.fromWebContents(sender);
        const options = {
          title: "Export diagnostics",
          buttonLabel: "Save",
          defaultPath: path.join(app.getPath("downloads"), suggestedName),
          filters: [{ name: "Zip archive", extensions: ["zip"] }],
        };
        const result = owner
          ? await dialog.showSaveDialog(owner, options)
          : await dialog.showSaveDialog(options);
        return result.canceled || !result.filePath ? null : result.filePath;
      },
      reveal: (file) => shell.showItemInFolder(file),
    }),
  })) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!trusted(event, channel))
        throw new Error("This call is only allowed from the app's own page");
      return handler(event.sender, args);
    });
  }

  const sendHandlers = {
    ...createSendHandlers<WebContents>({ terminals }, (message) => log(`[ipc] ${message}`)),
    ...createPreviewSendHandlers(previewServices, (message) => log(`[ipc] ${message}`)),
    ...createMenuSendHandlers<WebContents>(
      { update: (sender, model) => menuBar.update(sender.id, model) },
      (message) => log(`[ipc] ${message}`),
    ),
  };
  for (const [channel, handler] of Object.entries(sendHandlers)) {
    ipcMain.on(channel, (event, ...args: unknown[]) => {
      if (trusted(event, channel)) handler(event.sender, args);
    });
  }

  ipcMain.on(IPC.platform, (event) => {
    event.returnValue = trusted(event, IPC.platform) ? platform : null;
  });

  ipcMain.on(IPC.engineConnect, (event) => {
    if (!trusted(event, IPC.engineConnect)) return;
    connectEngine(event.sender);
  });
}

function connectEngine(contents: WebContents): void {
  supervisor?.connect(String(contents.id), {
    deliverPort: (port) => {
      if (contents.isDestroyed()) {
        port.close();
        return;
      }
      contents.postMessage(IPC.enginePort, null, [port]);
    },
    notifyRestart: (reason) => {
      if (contents.isDestroyed()) return;
      const info: EngineRestartInfo = { reason };
      contents.send(IPC.engineRestart, info);
    },
  });
}

async function showEngineFailure(reason: string): Promise<void> {
  const options = {
    type: "error" as const,
    message: "The engine stopped and could not be restarted",
    detail: reason,
    buttons: ["Try again", "Close"],
    defaultId: 0,
    cancelId: 1,
  };
  const result = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  if (result.response === 0) supervisor?.restart();
}

// ---------------------------------------------------------------------------------------------
// Quit
// ---------------------------------------------------------------------------------------------

// The runtime stops before the app goes: no llama-server outlives it. Phase 6, milestone 16
// (review): and the dawgs' runs before the runtime, or each would fail for want of it, and every
// waiting message after them (away/leave.ts).
const leaving = createLeaving({
  stopRuns: () => askEngineHost("stop-runs", RUNS_STOP_MS),
  // Round 6 (security review): each preview server's process group gets SIGTERM, then SIGKILL
  // after 3 s, meanwhile (preview/servers.ts). Never rejects.
  stopModels: () => Promise.all([models.dispose(), previewServers.stopAll()]),
  quit: () => app.quit(),
  log: (message) => log(`[away] ${message}`),
});
app.on("before-quit", (event) => {
  // Phase 6, milestone 16: to the menu bar, or a question first, when dawgs work.
  if (away?.beforeQuit(event)) return;
  leaving.beforeQuit(event, away?.shuttingDown === true);
});

app.on("will-quit", () => {
  supervisor?.stop();
  // No shell outlives the app.
  terminals.disposeAll();
  // Round 6: no preview server outlives the app either: SIGKILL to what is left of any group.
  previewServers.disposeAll();
  previewOffers.dispose();
  previewViews.dispose();
  workspace.dispose();
  keybindings.close();
  updates.close();
  // A notification clicked after quitting would reach nothing.
  notifications.closeAll();
  // Phase 6, milestone 16: the menu bar item goes, and the Mac may sleep.
  away?.dispose();
});

// On macOS the app stays open with no windows; the Dock icon brings one back ("activate").
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// ---------------------------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------------------------

app.enableSandbox();

if (!app.requestSingleInstanceLock()) {
  log("Another Dawg Code is already running; focusing it instead.");
  app.quit();
} else {
  // Phase 6, milestone 16: from the menu bar, with no window, one is opened.
  app.on("second-instance", () => {
    if (mainWindow) focusMainWindow();
    // Not while the app still starts: that opens its own.
    else if (supervisor) createMainWindow();
  });
  void app.whenReady().then(start);
}
