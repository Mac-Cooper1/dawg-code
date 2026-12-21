/**
 * The object the preload exposes as `window.dawgPreload`. Built from an injected `ipcRenderer`
 * so it is unit-tested without Electron.
 *
 * Every input is validated here before it goes over IPC (main validates again): a call with bad
 * input rejects with an Error and never reaches main.
 */
import type { z } from "zod";
import { QuitAnswerSchema, QuitAskSchema } from "../shared/away.ts";
import {
  type AddedModelFile,
  BadgeCountSchema,
  BRIDGE_VERSION,
  type BranchList,
  type ChangeSet,
  ChooseFolderOptionsSchema,
  ConfigFilePathSchema,
  ConnectServerInputSchema,
  CreateWorktreeInputSchema,
  DawgIdInputSchema,
  DawgTargetSchema,
  type DesktopSettings,
  DesktopSettingsPatchSchema,
  type DirEntry,
  type EngineRestartInfo,
  ExternalUrlSchema,
  type FileContent,
  type FileDiff,
  FileRefSchema,
  FindFilesInputSchema,
  type FindFilesResult,
  HelperEnabledSchema,
  IdleUnloadSchema,
  IPC,
  KeyedSearchProviderSchema,
  MenuModelSchema,
  ModelIdSchema,
  type ModelOption,
  type ModelStatus,
  type ModelsState,
  NotifyInputSchema,
  OpenTerminalInputSchema,
  PermissionRuleTextSchema,
  type PermissionSettingsState,
  PermissionsProjectSchema,
  PermissionsWriteInputSchema,
  type PlatformInfo,
  type PreloadApi,
  ProjectRefSchema,
  RevertInputSchema,
  type ServerInfo,
  SessionRefSchema,
  type TerminalDataEvent,
  type TerminalExitEvent,
  TerminalIdSchema,
  type TerminalInfo,
  TerminalInputSchema,
  type TerminalReattach,
  TerminalSizeSchema,
  TrackSessionInputSchema,
  type Unsubscribe,
  WebCheckInputSchema,
  type WebCheckResult,
  WebSettingsInputSchema,
  type WebSettingsState,
  type WindowState,
  WindowStateSchema,
  type WorkspaceChangedEvent,
  type WorkspaceInfo,
  type WorktreeCleanup,
  type WorktreeInfo,
  WriteFileInputSchema,
} from "../shared/bridge.ts";
import {
  type DiagnosticsPreview,
  DiagnosticsRequestSchema,
  DiagnosticsRevealInputSchema,
  DiagnosticsSaveInputSchema,
  type DiagnosticsSaveResult,
} from "../shared/diagnostics.ts";
import {
  type KeybindingsOpenResult,
  type KeybindingsState,
  KeybindingsWriteInputSchema,
  type KeybindingsWriteResult,
} from "../shared/keybindings.ts";
import {
  type PreviewActionResult,
  PreviewAgentInputSchema,
  PreviewBoundsInputSchema,
  PreviewCandidateSchema,
  type PreviewConsoleEntry,
  type PreviewConsoleEvent,
  PreviewNavigateInputSchema,
  type PreviewOffer,
  PreviewOfferIdSchema,
  PreviewPageSchema,
  PreviewServerInputSchema,
  PreviewServersInputSchema,
  type PreviewServersState,
  PreviewSizeInputSchema,
  type PreviewStartResult,
  type PreviewState,
  PreviewTaskEndedSchema,
} from "../shared/preview.ts";
import type { UpdateState } from "../shared/updates.ts";

/** An absolute path (the contract's schema for one, taken from a schema that has it). */
const AbsolutePathSchema = FileRefSchema.shape.path;

type IpcListener = (event: unknown, ...args: unknown[]) => void;

/** The slice of Electron's `ipcRenderer` the API uses. */
export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  on(channel: string, listener: IpcListener): unknown;
  removeListener(channel: string, listener: IpcListener): unknown;
}

export function validate<S extends z.ZodType>(
  schema: S,
  value: unknown,
  what: string,
): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues
    .map((issue) =>
      issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
    )
    .join("; ");
  throw new Error(`Invalid ${what}: ${issues}`);
}

export function createPreloadApi(ipc: IpcRendererLike, platform: PlatformInfo): PreloadApi {
  function subscribe<T>(channel: string, listener: (value: T) => void): Unsubscribe {
    const wrapped: IpcListener = (_event, value) => listener(value as T);
    ipc.on(channel, wrapped);
    return () => {
      ipc.removeListener(channel, wrapped);
    };
  }

  /** A call that takes one model id: validated here, then sent. */
  function withModelId(channel: string, what = "model id") {
    return async (id: string): Promise<void> => {
      const valid = validate(ModelIdSchema, id, what);
      await ipc.invoke(channel, valid);
    };
  }

  /** A call that takes one value: validated against `schema`, then sent. */
  function invokeWith<S extends z.ZodType, R>(channel: string, schema: S, what: string) {
    return async (value: z.input<S>): Promise<R> => {
      const valid = validate(schema, value, what);
      return (await ipc.invoke(channel, valid)) as R;
    };
  }

  return {
    bridgeVersion: BRIDGE_VERSION,
    platform,
    settings: {
      get: async () => (await ipc.invoke(IPC.settingsGet)) as DesktopSettings,
      update: async (patch) => {
        const valid = validate(DesktopSettingsPatchSchema, patch, "settings");
        return (await ipc.invoke(IPC.settingsUpdate, valid)) as DesktopSettings;
      },
      onChange: (listener) => subscribe<DesktopSettings>(IPC.settingsChanged, listener),
    },
    windowState: {
      load: async () => (await ipc.invoke(IPC.windowStateLoad)) as WindowState,
      save: async (state) => {
        const valid = validate(WindowStateSchema, state, "window state");
        await ipc.invoke(IPC.windowStateSave, valid);
      },
    },
    engine: {
      connect: () => ipc.send(IPC.engineConnect),
      onRestart: (listener) => subscribe<EngineRestartInfo>(IPC.engineRestart, listener),
    },
    models: {
      list: async () => (await ipc.invoke(IPC.modelsList)) as ModelOption[],
      status: async () => (await ipc.invoke(IPC.modelsStatus)) as ModelStatus,
      onStatus: (listener) => subscribe<ModelStatus>(IPC.modelsStatusChanged, listener),
      state: async () => (await ipc.invoke(IPC.modelsState)) as ModelsState,
      onState: (listener) => subscribe<ModelsState>(IPC.modelsStateChanged, listener),
      download: withModelId(IPC.modelsDownload),
      pauseDownload: withModelId(IPC.modelsPauseDownload),
      cancelDownload: withModelId(IPC.modelsCancelDownload),
      dismissDownload: withModelId(IPC.modelsDismissDownload),
      useExisting: withModelId(IPC.modelsUseExisting),
      remove: withModelId(IPC.modelsRemove),
      start: withModelId(IPC.modelsStart),
      stop: async () => {
        await ipc.invoke(IPC.modelsStop);
      },
      setDefault: withModelId(IPC.modelsSetDefault),
      setIdleUnload: async (minutes) => {
        const valid = validate(IdleUnloadSchema, minutes, "idle unload time");
        await ipc.invoke(IPC.modelsSetIdleUnload, valid);
      },
      setHelperEnabled: async (enabled) => {
        const valid = validate(HelperEnabledSchema, enabled, "helper setting");
        await ipc.invoke(IPC.modelsSetHelperEnabled, valid);
      },
      addModelFile: async () => (await ipc.invoke(IPC.modelsAddFile)) as AddedModelFile | null,
      connectServer: async (input) => {
        const valid = validate(ConnectServerInputSchema, input, "server");
        return (await ipc.invoke(IPC.modelsConnectServer, valid)) as ServerInfo;
      },
      removeServer: withModelId(IPC.modelsRemoveServer, "server id"),
      refreshServers: async () => {
        await ipc.invoke(IPC.modelsRefreshServers);
      },
    },
    workspace: {
      track: invokeWith<typeof TrackSessionInputSchema, WorkspaceInfo>(
        IPC.workspaceTrack,
        TrackSessionInputSchema,
        "session",
      ),
      untrack: invokeWith<typeof SessionRefSchema, void>(
        IPC.workspaceUntrack,
        SessionRefSchema,
        "session id",
      ),
      changes: invokeWith<typeof SessionRefSchema, ChangeSet>(
        IPC.workspaceChanges,
        SessionRefSchema,
        "session id",
      ),
      fileDiff: invokeWith<typeof FileRefSchema, FileDiff>(
        IPC.workspaceFileDiff,
        FileRefSchema,
        "file",
      ),
      revert: invokeWith<typeof RevertInputSchema, void>(
        IPC.workspaceRevert,
        RevertInputSchema,
        "revert",
      ),
      listDirectory: invokeWith<typeof FileRefSchema, DirEntry[]>(
        IPC.workspaceListDirectory,
        FileRefSchema,
        "file",
      ),
      readFile: invokeWith<typeof FileRefSchema, FileContent>(
        IPC.workspaceReadFile,
        FileRefSchema,
        "file",
      ),
      writeFile: invokeWith<typeof WriteFileInputSchema, { mtimeMs: number }>(
        IPC.workspaceWriteFile,
        WriteFileInputSchema,
        "file",
      ),
      findFiles: invokeWith<typeof FindFilesInputSchema, FindFilesResult>(
        IPC.workspaceFindFiles,
        FindFilesInputSchema,
        "file search",
      ),
      onChanged: (listener) => subscribe<WorkspaceChangedEvent>(IPC.workspaceChanged, listener),
    },
    worktrees: {
      branches: async (projectDir) => {
        const valid = validate(ProjectRefSchema, { projectDir }, "project");
        return (await ipc.invoke(IPC.worktreesBranches, valid)) as BranchList;
      },
      create: invokeWith<typeof CreateWorktreeInputSchema, WorktreeInfo>(
        IPC.worktreesCreate,
        CreateWorktreeInputSchema,
        "worktree",
      ),
      cleanup: invokeWith<typeof AbsolutePathSchema, WorktreeCleanup>(
        IPC.worktreesCleanup,
        AbsolutePathSchema,
        "worktree path",
      ),
    },
    terminal: {
      open: invokeWith<typeof OpenTerminalInputSchema, TerminalInfo>(
        IPC.terminalOpen,
        OpenTerminalInputSchema,
        "terminal",
      ),
      // One-way, like keystrokes: invalid input throws here and is never sent.
      write: (terminalId, data) => {
        ipc.send(
          IPC.terminalWrite,
          validate(TerminalIdSchema, terminalId, "terminal id"),
          validate(TerminalInputSchema, data, "terminal input"),
        );
      },
      resize: (terminalId, cols, rows) => {
        const id = validate(TerminalIdSchema, terminalId, "terminal id");
        const size = validate(TerminalSizeSchema, { cols, rows }, "terminal size");
        ipc.send(IPC.terminalResize, id, size.cols, size.rows);
      },
      close: invokeWith<typeof TerminalIdSchema, void>(
        IPC.terminalClose,
        TerminalIdSchema,
        "terminal id",
      ),
      list: invokeWith<typeof SessionRefSchema, TerminalReattach[]>(
        IPC.terminalList,
        SessionRefSchema,
        "session id",
      ),
      onData: (listener) => subscribe<TerminalDataEvent>(IPC.terminalData, listener),
      onExit: (listener) => subscribe<TerminalExitEvent>(IPC.terminalExit, listener),
    },
    notifications: {
      show: invokeWith<typeof NotifyInputSchema, boolean>(
        IPC.notificationsShow,
        NotifyInputSchema,
        "notification",
      ),
      setBadge: invokeWith<typeof BadgeCountSchema, void>(
        IPC.notificationsSetBadge,
        BadgeCountSchema,
        "badge count",
      ),
      onOpenSession: (listener) => subscribe<string>(IPC.notificationsOpenSession, listener),
      // Phase 6, milestone 13: checked here, as everything main sends the page is.
      onOpenDawg: (listener) =>
        subscribe<unknown>(IPC.notificationsOpenDawg, (value) => {
          const parsed = DawgTargetSchema.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
    },
    // Phase 6, milestone 16: the Quit question, checked here as everything main sends is.
    away: {
      onQuitAsk: (listener) =>
        subscribe<unknown>(IPC.awayQuitAsk, (value) => {
          const parsed = QuitAskSchema.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
      answerQuit: invokeWith<typeof QuitAnswerSchema, string | null>(
        IPC.awayQuitAnswer,
        QuitAnswerSchema,
        "answer",
      ),
      quitShown: async () => {
        await ipc.invoke(IPC.awayQuitShown);
      },
      pendingQuit: async () => {
        const parsed = QuitAskSchema.nullable().safeParse(await ipc.invoke(IPC.awayQuitPending));
        return parsed.success ? parsed.data : null;
      },
    },
    permissions: {
      read: invokeWith<typeof PermissionsProjectSchema, PermissionSettingsState>(
        IPC.permissionsRead,
        PermissionsProjectSchema,
        "project",
      ),
      write: invokeWith<typeof PermissionsWriteInputSchema, PermissionSettingsState>(
        IPC.permissionsWrite,
        PermissionsWriteInputSchema,
        "permission settings",
      ),
      checkRule: invokeWith<typeof PermissionRuleTextSchema, string | null>(
        IPC.permissionsCheckRule,
        PermissionRuleTextSchema,
        "rule",
      ),
      openUserSettings: async () => {
        await ipc.invoke(IPC.permissionsOpenUserSettings);
      },
    },
    web: {
      read: async () => (await ipc.invoke(IPC.webRead)) as WebSettingsState,
      write: invokeWith<typeof WebSettingsInputSchema, WebSettingsState>(
        IPC.webWrite,
        WebSettingsInputSchema,
        "web settings",
      ),
      removeKey: invokeWith<typeof KeyedSearchProviderSchema, WebSettingsState>(
        IPC.webRemoveKey,
        KeyedSearchProviderSchema,
        "search service",
      ),
      check: invokeWith<typeof WebCheckInputSchema, WebCheckResult>(
        IPC.webCheck,
        WebCheckInputSchema,
        "web settings",
      ),
    },
    diagnostics: {
      preview: invokeWith<typeof DiagnosticsRequestSchema, DiagnosticsPreview>(
        IPC.diagnosticsPreview,
        DiagnosticsRequestSchema,
        "diagnostics request",
      ),
      save: invokeWith<typeof DiagnosticsSaveInputSchema, DiagnosticsSaveResult>(
        IPC.diagnosticsSave,
        DiagnosticsSaveInputSchema,
        "diagnostics request",
      ),
      reveal: invokeWith<typeof DiagnosticsRevealInputSchema, void>(
        IPC.diagnosticsReveal,
        DiagnosticsRevealInputSchema,
        "file",
      ),
    },
    updates: {
      state: async () => (await ipc.invoke(IPC.updatesState)) as UpdateState,
      check: async () => (await ipc.invoke(IPC.updatesCheck)) as UpdateState,
      restart: async () => (await ipc.invoke(IPC.updatesRestart)) as boolean,
      onState: (listener) => subscribe<UpdateState>(IPC.updatesStateChanged, listener),
    },
    // Round 6: the Preview pane (shared/preview.ts).
    preview: {
      state: invokeWith<typeof PreviewPageSchema, PreviewState>(
        IPC.previewState,
        PreviewPageSchema,
        "page",
      ),
      // One-way, as the pane moves: invalid input throws here and is never sent.
      setBounds: (page, rect) => {
        ipc.send(
          IPC.previewSetBounds,
          validate(PreviewBoundsInputSchema, { page, rect }, "bounds"),
        );
      },
      navigate: invokeWith<typeof PreviewNavigateInputSchema, PreviewState>(
        IPC.previewNavigate,
        PreviewNavigateInputSchema,
        "address",
      ),
      reload: invokeWith<typeof PreviewPageSchema, void>(
        IPC.previewReload,
        PreviewPageSchema,
        "page",
      ),
      back: invokeWith<typeof PreviewPageSchema, void>(IPC.previewBack, PreviewPageSchema, "page"),
      forward: invokeWith<typeof PreviewPageSchema, void>(
        IPC.previewForward,
        PreviewPageSchema,
        "page",
      ),
      showDevtools: invokeWith<typeof PreviewPageSchema, void>(
        IPC.previewShowDevtools,
        PreviewPageSchema,
        "page",
      ),
      dismissNotice: invokeWith<typeof PreviewPageSchema, void>(
        IPC.previewDismissNotice,
        PreviewPageSchema,
        "page",
      ),
      console: invokeWith<typeof PreviewPageSchema, PreviewConsoleEntry[]>(
        IPC.previewConsole,
        PreviewPageSchema,
        "page",
      ),
      clearConsole: invokeWith<typeof PreviewPageSchema, void>(
        IPC.previewClearConsole,
        PreviewPageSchema,
        "page",
      ),
      // Round 9: the agent's preview tools, the still image, site data and sizes.
      act: invokeWith<typeof PreviewAgentInputSchema, PreviewActionResult>(
        IPC.previewAct,
        PreviewAgentInputSchema,
        "preview request",
      ),
      still: invokeWith<typeof PreviewPageSchema, string | null>(
        IPC.previewStill,
        PreviewPageSchema,
        "page",
      ),
      clearData: invokeWith<typeof PreviewPageSchema, void>(
        IPC.previewClearData,
        PreviewPageSchema,
        "page",
      ),
      setSize: invokeWith<typeof PreviewSizeInputSchema, PreviewState>(
        IPC.previewSetSize,
        PreviewSizeInputSchema,
        "size",
      ),
      onState: (listener) => subscribe<PreviewState>(IPC.previewStateChanged, listener),
      onConsole: (listener) => subscribe<PreviewConsoleEvent>(IPC.previewConsoleChanged, listener),
      offers: async () => (await ipc.invoke(IPC.previewOffers)) as PreviewOffer[],
      onOffers: (listener) => subscribe<PreviewOffer[]>(IPC.previewOffersChanged, listener),
      report: (candidate) => {
        ipc.send(IPC.previewReport, validate(PreviewCandidateSchema, candidate, "server"));
      },
      taskEnded: (input) => {
        ipc.send(IPC.previewTaskEnded, validate(PreviewTaskEndedSchema, input, "command"));
      },
      dismissOffer: invokeWith<typeof PreviewOfferIdSchema, void>(
        IPC.previewDismissOffer,
        PreviewOfferIdSchema,
        "offer",
      ),
      servers: invokeWith<typeof PreviewServersInputSchema, PreviewServersState>(
        IPC.previewServers,
        PreviewServersInputSchema,
        "project",
      ),
      onServersChanged: (listener) => subscribe<string>(IPC.previewServersChanged, listener),
      startServer: invokeWith<typeof PreviewServerInputSchema, PreviewStartResult>(
        IPC.previewStartServer,
        PreviewServerInputSchema,
        "server",
      ),
      stopServer: invokeWith<typeof PreviewServerInputSchema, void>(
        IPC.previewStopServer,
        PreviewServerInputSchema,
        "server",
      ),
    },
    keybindings: {
      get: async () => (await ipc.invoke(IPC.keybindingsGet)) as KeybindingsState,
      open: async () => (await ipc.invoke(IPC.keybindingsOpen)) as KeybindingsOpenResult,
      write: invokeWith<typeof KeybindingsWriteInputSchema, KeybindingsWriteResult>(
        IPC.keybindingsWrite,
        KeybindingsWriteInputSchema,
        "keybindings change",
      ),
      onChanged: (listener) => subscribe<KeybindingsState>(IPC.keybindingsChanged, listener),
    },
    dialogs: {
      chooseFolder: async (options) => {
        const valid = validate(ChooseFolderOptionsSchema, options, "folder options");
        return (await ipc.invoke(IPC.chooseFolder, valid)) as string | null;
      },
    },
    shell: {
      openExternal: async (url) => {
        const valid = validate(ExternalUrlSchema, url, "link");
        await ipc.invoke(IPC.openExternal, valid);
      },
      openConfigFile: async (path) => {
        const valid = validate(ConfigFilePathSchema, path, "file");
        await ipc.invoke(IPC.openConfigFile, valid);
      },
      revealDawgHome: async (dawgId) => {
        const valid = validate(DawgIdInputSchema, dawgId, "dawg");
        await ipc.invoke(IPC.revealDawgHome, valid);
      },
    },
    menu: {
      // One-way: invalid input throws here and is never sent.
      update: (model) => {
        ipc.send(IPC.menuUpdate, validate(MenuModelSchema, model, "menu"));
      },
      onAction: (listener) => subscribe<string>(IPC.menuAction, listener),
    },
  };
}
