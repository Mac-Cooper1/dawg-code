/**
 * Test helpers for the connected components of the app shell, sidebar, composer and Settings
 * (imported by tests only).
 *
 * The state layer is built separately, so connected tests do not depend on its selectors or
 * actions: they use a plain Zustand store holding `initialAppState(…)`, fake actions (vi.fn) that
 * apply the obvious layout and settings changes, and selectors replaced through `vi.mock` with
 * `mockedSelectors` below, which return the view models a test puts in `testViews`:
 *
 *   vi.mock("../state/selectors.ts", async (importOriginal) => ({
 *     ...(await importOriginal<object>()),
 *     ...(await import("../app/testing.tsx")).mockedSelectors,
 *   }));
 */
import type { SessionId } from "@dawg/protocol";
import type { ReactElement } from "react";
import { type Mock, vi } from "vitest";
import { createStore, type StoreApi } from "zustand";
import type { ModelOption, ResolvedTheme } from "../../shared/bridge.ts";
import { MOCK_MODELS } from "../../shared/mock-models.ts";
import {
  closeSide,
  focusSide,
  openBeside,
  selectInLayout,
  setRatio,
  swapSides,
} from "../state/split.ts";
import { AppStoreProvider, initialAppState } from "../state/store.ts";
import type {
  AppActions,
  AppState,
  AppStore,
  ComposerView,
  ModelFooterView,
  SidebarGroup,
  TitleBarView,
  TranscriptView,
} from "../state/types.ts";
import { renderInTheme } from "../test/render.tsx";
import { type PlatformOs, PlatformProvider } from "./platform.tsx";

export const HOME = "/Users/me";

export const TEST_MODELS: ModelOption[] = MOCK_MODELS.map((model) => model.option);

export type FakeActions = { [K in keyof AppActions]: Mock<AppActions[K]> };

export interface TestStore {
  store: StoreApi<AppStore>;
  actions: FakeActions;
}

/** A store with fake actions. `patch` adjusts the initial state. */
export function createTestStore(patch?: (state: AppState) => Partial<AppState>): TestStore {
  let store: StoreApi<AppStore> | null = null;
  const get = (): AppStore => {
    if (!store) throw new Error("store not ready");
    return store.getState();
  };
  const set = (partial: Partial<AppStore>) => store?.setState(partial);
  const layout = (change: Partial<AppState["layout"]>) =>
    set({ layout: { ...get().layout, ...change } });
  const settings = (change: Partial<AppState["settings"]>) =>
    set({ settings: { ...get().settings, ...change } });
  const done = async () => {};

  const actions: FakeActions = {
    start: vi.fn(done),
    stop: vi.fn(),
    selectSession: vi.fn((id: SessionId) => set({ layout: selectInLayout(get().layout, id) })),
    setView: vi.fn((view) => layout(view === "settings" ? { view } : { view, back: view })),
    setSettingsPage: vi.fn((settingsPage) => layout({ settingsPage })),
    setSidebarOpen: vi.fn((sidebarOpen) => layout({ sidebarOpen })),
    setSidebarWidth: vi.fn((sidebarWidth) => layout({ sidebarWidth })),
    openPane: vi.fn((dockPane) => layout({ dockOpen: true, dockPane })),
    closeDock: vi.fn(() => layout({ dockOpen: false })),
    setDockWidth: vi.fn((dockWidth) => layout({ dockWidth })),
    setSearch: vi.fn((search) => layout({ search })),
    openBeside: vi.fn((id, side) => set({ layout: openBeside(get().layout, id, side) })),
    closeSplitSide: vi.fn((side) => set({ layout: closeSide(get().layout, side) })),
    swapSplitSides: vi.fn(() => set({ layout: swapSides(get().layout) })),
    focusSplitSide: vi.fn((side) => set({ layout: focusSide(get().layout, side) })),
    setSplitRatio: vi.fn((ratio) => set({ layout: setRatio(get().layout, ratio) })),
    dismissNotice: vi.fn((id) => set({ notices: get().notices.filter((n) => n.id !== id) })),
    setAppearance: vi.fn(async (appearance) => settings({ appearance })),
    setToolCallDisplay: vi.fn(async (toolCalls) => settings({ toolCalls })),
    setNotifications: vi.fn(async (notifications) => settings({ notifications })),
    setDockBadge: vi.fn(async (dockBadge) => settings({ dockBadge })),
    setDawgMuted: vi.fn(async (dawgId, muted) => {
      const others = get().settings.mutedDawgs.filter((id) => id !== dawgId);
      settings({ mutedDawgs: muted ? [...others, dawgId] : others });
    }),
    setNewSessionWorktree: vi.fn(async (newSessionWorktree) => settings({ newSessionWorktree })),
    setAwaySettings: vi.fn(async (patch) => settings(patch)),
    offerBackgroundWork: vi.fn((requestId: string) => {
      const { awayOfferMade, keepDawgsWorking, openAtLogin } = get().settings;
      if (awayOfferMade || (keepDawgsWorking && openAtLogin)) return false;
      set({ awayOffer: requestId });
      settings({ awayOfferMade: true });
      return true;
    }),
    endBackgroundOffer: vi.fn(() => set({ awayOffer: null })),
    setPreviewSettings: vi.fn(async (patch) => settings(patch)),
    setResolvedTheme: vi.fn((resolvedTheme: ResolvedTheme) => set({ resolvedTheme })),
    newSession: vi.fn(async () => null),
    answerNewSessionOffer: vi.fn(async () => set({ newSessionOffer: null })),
    trackSession: vi.fn(async () => null),
    renameSession: vi.fn(done),
    forkSession: vi.fn(async () => null),
    archiveSession: vi.fn(done),
    deleteSession: vi.fn(done),
    markUnread: vi.fn(),
    reviewProjectCode: vi.fn(),
    inspectProject: vi.fn(async (projectDir) => ({ projectDir, items: [], approval: null })),
    restartLanguageServer: vi.fn(async () => ({ state: "running" as const, failure: null })),
    previewMemoryImport: vi.fn(async () => ({ error: "Not in this test." })),
    importMemory: vi.fn(async () => ({ error: "Not in this test." })),
    showMemoryImport: vi.fn((projectDir: string | null) =>
      set({ ui: { ...get().ui, memoryImport: projectDir } }),
    ),
    answerTrustReview: vi.fn(async () => set({ trustReview: null })),
    listHooks: vi.fn(async (projectDir) => ({ projectDir, hooks: [], disabledBy: null })),
    listSkills: vi.fn(async (projectDir) => ({ projectDir, skills: [], commands: [] })),
    listSubagents: vi.fn(async (projectDir) => ({
      projectDir,
      agents: [],
      folders: { user: "/Users/me/.dawg/agents", project: null },
    })),
    createSubagent: vi.fn(async () => ({ error: "Not in this test." })),
    listMcpServers: vi.fn(async (projectDir) => ({ projectDir, servers: [], importable: 0 })),
    restartMcpServer: vi.fn(async () => null),
    setMcpServerEnabled: vi.fn(async () => true),
    previewMcpImport: vi.fn(async () => ({ from: "", to: "", hash: null, items: [] })),
    importMcpServers: vi.fn(async () => ({ imported: 0, path: "" })),
    signInMcpServer: vi.fn(async () => ({ error: "Not in this test." })),
    signOutMcpServer: vi.fn(async () => null),
    cancelMcpSignIn: vi.fn(async () => null),
    mcpOffer: vi.fn(async () => ({ resources: [], prompts: [] })),
    // Settings → General's output style (round 5): the built-ins, the default chosen.
    listOutputStyles: vi.fn(async (projectDir) => ({
      projectDir,
      styles: [],
      selected: { value: null, name: "default", source: null, unknown: false },
      active: null,
      files: { local: null, user: "/Users/me/.dawg/settings.json" },
    })),
    selectOutputStyle: vi.fn(async () => ({ error: "Not in this test." })),
    // Settings → Permissions' auto mode rules (round 8): not in these tests.
    inspectAutoMode: vi.fn(async () => ({ error: "Not in this test." })),
    critiqueAutoMode: vi.fn(async () => ({ error: "Not in this test." })),
    // Settings → Plugins (round 5): nothing installed, and every change refused.
    listPlugins: vi.fn(async (projectDir) => ({
      projectDir,
      plugins: [],
      marketplaces: [],
      offers: [],
      storeDir: "/Users/me/.dawg/plugins",
    })),
    previewPlugin: vi.fn(async () => ({ error: "Not in this test." })),
    installPlugin: vi.fn(async () => ({ error: "Not in this test." })),
    updatePlugin: vi.fn(async () => ({ error: "Not in this test." })),
    removePlugin: vi.fn(async () => ({ error: "Not in this test." })),
    setPluginEnabled: vi.fn(async () => ({ error: "Not in this test." })),
    approvePlugin: vi.fn(async () => ({ error: "Not in this test." })),
    addMarketplace: vi.fn(async () => ({ error: "Not in this test." })),
    updateMarketplace: vi.fn(async () => ({ error: "Not in this test." })),
    removeMarketplace: vi.fn(async () => ({ error: "Not in this test." })),
    browseMarketplace: vi.fn(async () => ({ error: "Not in this test." })),
    pluginConfig: vi.fn(async () => ({ error: "Not in this test." })),
    configurePlugin: vi.fn(async () => ({ error: "Not in this test." })),
    setHookEnabled: vi.fn(async () => true),
    setDraft: vi.fn((sessionId, text) =>
      set({ ui: { ...get().ui, drafts: { ...get().ui.drafts, [sessionId]: text } } }),
    ),
    submit: vi.fn(done),
    interrupt: vi.fn(done),
    sendQueuedNow: vi.fn(done),
    removeQueued: vi.fn(),
    addAttachments: vi.fn((sessionId, images) => {
      const attachments = get().ui.attachments;
      const next = [...(attachments[sessionId] ?? []), ...images];
      set({ ui: { ...get().ui, attachments: { ...attachments, [sessionId]: next } } });
    }),
    removeAttachment: vi.fn((sessionId, imageId) => {
      const attachments = get().ui.attachments;
      const next = (attachments[sessionId] ?? []).filter((image) => image.id !== imageId);
      set({ ui: { ...get().ui, attachments: { ...attachments, [sessionId]: next } } });
    }),
    rememberMention: vi.fn(),
    setMode: vi.fn(done),
    cycleMode: vi.fn(done),
    setModel: vi.fn(done),
    setEffort: vi.fn(done),
    compact: vi.fn(done),
    downloadModel: vi.fn(done),
    pauseDownload: vi.fn(done),
    cancelDownload: vi.fn(done),
    dismissDownload: vi.fn(done),
    adoptExistingModel: vi.fn(done),
    removeModel: vi.fn(done),
    startModel: vi.fn(done),
    stopModel: vi.fn(done),
    setDefaultModel: vi.fn(done),
    setIdleUnload: vi.fn(done),
    setHelperEnabled: vi.fn(done),
    addModelFile: vi.fn(async () => null),
    connectServer: vi.fn(async () => ({ error: "Not in this test." })),
    removeServer: vi.fn(done),
    refreshServers: vi.fn(done),
    openExternal: vi.fn(done),
    openConfigFile: vi.fn(done),
    openKeybindings: vi.fn(done),
    setUpModel: vi.fn(done),
    showWelcome: vi.fn(() => set({ onboarding: { step: "welcome" } })),
    respondPermission: vi.fn(done),
    respondQuestion: vi.fn(done),
    respondPlan: vi.fn(done),
    respondElicitation: vi.fn(done),
    setItemOpen: vi.fn(),
    setShownAgain: vi.fn(),
    readBackgroundOutput: vi.fn(async () => ({
      text: "",
      nextOffset: 0,
      totalBytes: 0,
      done: true,
    })),
    stopBackground: vi.fn(async () => true),
    cancelSchedule: vi.fn(async () => true),
    holdScheduledTurns: vi.fn(done),
    // Round 7: a workflow run's Stop.
    cancelWorkflow: vi.fn(async () => true),
    // Round 8: Pause, Resume, Restart and Save.
    pauseWorkflow: vi.fn(async () => true),
    resumeWorkflow: vi.fn(async () => true),
    restartWorkflowAgent: vi.fn(async () => true),
    saveWorkflow: vi.fn(
      async (_sessionId: SessionId, _runId: string, options: { name: string }) => ({
        saved: true,
        path: `/Users/you/code/tally/.dawg/workflows/${options.name}.js`,
        name: options.name,
        exists: false,
        reason: null,
      }),
    ),
    // Round 6: the header's pull request (state/pull-requests.ts).
    watchPullRequest: vi.fn(),
    refreshPullRequest: vi.fn(done),
    attachCheckLog: vi.fn(async () => true as const),
    removeCheckLog: vi.fn(),
    openSubagent: vi.fn((sessionId: SessionId, agentId: string) =>
      set({ ui: { ...get().ui, openSubagent: { sessionId, agentId } } }),
    ),
    closeSubagent: vi.fn(() => set({ ui: { ...get().ui, openSubagent: null } })),
    stopSubagent: vi.fn(async () => true),
    sendToSubagent: vi.fn(async () => true),
    openRewind: vi.fn(done),
    closeRewind: vi.fn(() => set({ rewind: null })),
    dismissRewindConflict: vi.fn(),
    rewind: vi.fn(done),
    openMemory: vi.fn(done),
    // Phase 6: the Dawgs tab's. Its own tests run on the store and the mock engine.
    openDawg: vi.fn(),
    showAllDawgs: vi.fn(),
    newDawg: vi.fn(done),
    changeNewDawg: vi.fn(),
    startNewDawgFrom: vi.fn(done),
    cancelNewDawg: vi.fn(),
    makeDawg: vi.fn(done),
    searchDawgs: vi.fn(),
    moveDawg: vi.fn(done),
    setDawgMode: vi.fn(done),
    setDawgPaused: vi.fn(done),
    deleteDawg: vi.fn(async () => true),
    keepDawg: vi.fn(),
    editDawgGrant: vi.fn(),
    chooseDawgFolder: vi.fn(done),
    editDawg: vi.fn(),
    putBackDawg: vi.fn(),
    saveDawg: vi.fn(done),
    openDawgChat: vi.fn(),
    listDawgChats: vi.fn(done),
    readDawgs: vi.fn(done),
    // Phase 6, milestone 6: Settings → Dawgs.
    readDawgSettings: vi.fn(async () => ({
      settings: { order: [], hopsPerChain: 1 },
      problem: null,
    })),
    setDawgHops: vi.fn(async (hops: number) => ({
      settings: { order: [], hopsPerChain: hops },
      problem: null,
    })),
    // Phase 6, milestone 13: the default limits on runs.
    setDawgDefaults: vi.fn(async (budgets) => ({
      settings: { order: [], hopsPerChain: 1, budgets },
      problem: null,
    })),
    // Phase 6, milestone 6: About's "May hand work to".
    readHandoffGrant: vi.fn(async () => ({ dawgs: [] })),
    setHandoffGrant: vi.fn(async (_dawgId: string, to: string, on: boolean) => ({
      dawgs: on ? [to] : [],
    })),
    // Phase 6, milestone 14: "Send to a dawg…".
    openSendToDawg: vi.fn(),
    sendToDawg: vi.fn(async () => null),
    // Phase 6, milestone 9.
    importDawg: vi.fn(done),
    makeImportedDawg: vi.fn(done),
    cancelImport: vi.fn(),
    exportDawg: vi.fn(async () => null),
    answerDawgProposal: vi.fn(async () => null),
    // Phase 6, milestone 5: the Memory view.
    openMemoryPage: vi.fn(),
    editMemory: vi.fn(),
    changeMemoryDraft: vi.fn(),
    cancelMemoryEdit: vi.fn(),
    saveMemory: vi.fn(done),
    readDawgMemory: vi.fn(done),
    undoDawgMemory: vi.fn(async () => null),
    // Phase 6, milestone 13: the Activity view.
    openRun: vi.fn(),
    stopRun: vi.fn(done),
    answerRun: vi.fn(done),
    answerRunForm: vi.fn(done),
    readDawgRuns: vi.fn(done),
    setPauseAll: vi.fn(async () => null),
    setDawgBudgets: vi.fn(async () => null),
    grantFromReport: vi.fn(async () => null),
    continueRunInChat: vi.fn(),
    readDawgDetails: vi.fn(),
    attachQuote: vi.fn(),
    // Phase 6, milestone 8: group chats.
    openGroup: vi.fn(),
    newGroup: vi.fn(),
    changeNewGroup: vi.fn(),
    pickGroupMember: vi.fn(),
    leadNewGroup: vi.fn(),
    cancelNewGroup: vi.fn(),
    makeGroup: vi.fn(done),
    changeGroup: vi.fn(done),
    deleteGroup: vi.fn(async () => true),
    continueGroup: vi.fn(done),
    // Milestone 17: the Workspace view.
    readDawgWorkspace: vi.fn(done),
    pickDawgBranch: vi.fn(done),
    toggleDawgChange: vi.fn(done),
    chooseDawgRepository: vi.fn(done),
    makeDawgCopy: vi.fn(done),
    cancelDawgCopy: vi.fn(),
    askBringDawgBranch: vi.fn(),
    bringDawgBranch: vi.fn(done),
    cancelBringDawgBranch: vi.fn(),
    revealDawgHome: vi.fn(done),
    // Phase 6, milestone 15: the Jobs view.
    readDawgJobs: vi.fn(done),
    runJob: vi.fn(done),
    setJobPaused: vi.fn(done),
    setJobSchedule: vi.fn(async () => null),
    deleteJob: vi.fn(async () => true),
    openJobRun: vi.fn(),
  };

  const base = initialAppState(HOME);
  const state: AppState = { ...base, models: TEST_MODELS, ...patch?.(base) };
  store = createStore<AppStore>()(() => ({ ...state, resolvedTheme: "dark", actions }));
  return { store, actions };
}

/** Renders inside the store and platform providers, in a theme. */
export function renderWithStore(
  ui: ReactElement,
  options: { theme: ResolvedTheme; store: StoreApi<AppStore>; os?: PlatformOs },
) {
  return renderInTheme(
    <PlatformProvider os={options.os ?? "darwin"}>
      <AppStoreProvider store={options.store}>{ui}</AppStoreProvider>
    </PlatformProvider>,
    options.theme,
  );
}

// ---------------------------------------------------------------------------------------------
// View models (the approved mockup's sample data)
// ---------------------------------------------------------------------------------------------

export function sampleSidebar(): SidebarGroup[] {
  const row = (
    sessionId: string,
    title: string,
    mark: SidebarGroup["rows"][number]["mark"],
    markLabel: string,
    subtitle: string | null,
    timeLabel: string,
    extra: Partial<SidebarGroup["rows"][number]> = {},
  ) => ({
    sessionId,
    title,
    mark,
    markLabel,
    subtitle,
    timeLabel,
    selected: false,
    shownBeside: false,
    worktree: false,
    ...extra,
  });
  return [
    {
      projectDir: `${HOME}/code/tally`,
      name: "tally",
      displayPath: "~/code/tally",
      rows: [
        row(
          "fix",
          "Fix the failing split test",
          "working",
          "Working",
          "Working: editing money.py",
          "now",
          {
            selected: true,
            worktree: true,
          },
        ),
        row(
          "csv",
          "Flaky CSV import test",
          "needs-you",
          "Needs you",
          "Needs you: run a command",
          "3m",
        ),
        row("pdf", "Receipt PDF layout", "unread", "Done, unread", "Done, not opened yet", "1h"),
      ],
    },
    {
      projectDir: `${HOME}/code/dawg-site`,
      name: "dawg-site",
      displayPath: "~/code/dawg-site",
      rows: [
        row("docs", "Docs search page", "queued", "Queued", "Queued: waits for the model", "1m"),
        row("links", "Fix broken links in docs", "idle", "Idle", null, "Yesterday"),
      ],
    },
    {
      projectDir: `${HOME}/code/notes-cli`,
      name: "notes-cli",
      displayPath: "~/code/notes-cli",
      rows: [
        row(
          "py",
          "Bump to Python 3.13",
          "error",
          "Error",
          "Error: the model stopped responding",
          "Mon",
        ),
      ],
    },
  ];
}

export const SAMPLE_FOOTER: ModelFooterView = {
  label: "Qwen3.8 27B · 8-bit",
  state: "ready",
  detail: "Ready · 1 running, 1 queued",
};

export function sampleTitleBar(overrides: Partial<TitleBarView> = {}): TitleBarView {
  return {
    sessionId: "fix",
    title: "Fix the failing split test",
    projectName: "tally",
    worktreeLabel: "worktree · split-cents",
    worktreeTitle: "Runs in a worktree on dawg/split-cents, made from main",
    changes: { files: 3, additions: 11, deletions: 2 },
    tasks: { done: 1, total: 3 },
    ...overrides,
  };
}

export function sampleComposer(overrides: Partial<ComposerView> = {}): ComposerView {
  return {
    sessionId: "fix",
    status: "idle",
    working: false,
    answering: null,
    placeholder: "Reply to dawg. / for commands, @ to mention a file",
    mode: "acceptEdits",
    model: { id: "qwen3.8-27b-q8", label: "Qwen3.8 27B · 8-bit" },
    effort: { value: "xhigh", levels: ["low", "medium", "high", "xhigh"] },
    context: {
      used: 74_200,
      window: 204_800,
      fraction: 74_200 / 204_800,
      last: {
        promptTokens: 74_200,
        cachedTokens: 72_000,
        completionTokens: 320,
        promptTokensPerSecond: 1240,
        completionTokensPerSecond: 41,
      },
      compactAt: 133_120,
      breakdown: { systemPrompt: 4_112, instructions: 1_186, tools: 10_992, messages: 57_910 },
      compacting: false,
    },
    queue: [],
    commands: [
      {
        name: "compact",
        description: "Summarise the conversation to free context",
        argumentHint: "[focus]",
      },
      { name: "context", description: "Show what fills the context", argumentHint: null },
      { name: "help", description: "List the commands", argumentHint: null },
      { name: "clear", description: "Start over with an empty context", argumentHint: null },
    ],
    draft: "",
    draftImagesNotKept: 0,
    canAttachImages: true,
    statusLine: null,
    ...overrides,
  };
}

export function sampleTranscript(sessionId: SessionId): TranscriptView {
  return {
    sessionId,
    items: [],
    loaded: true,
    working: false,
    activeTurnId: null,
    promptProgress: null,
    toolCallDisplay: "smart",
    openItems: {},
    shownAgain: {},
    queuedTurnIds: {},
    cwd: `${HOME}/code/tally`,
  };
}

// ---------------------------------------------------------------------------------------------
// Mocked selectors
// ---------------------------------------------------------------------------------------------

export interface TestViews {
  sidebar: SidebarGroup[];
  footer: ModelFooterView;
  titleBar: TitleBarView;
  /** Round 6: a split view's side headers, per session; else `titleBar`. */
  titleBars: Record<SessionId, TitleBarView>;
  /** Per session; the draft comes from `state.ui.drafts`, as the real selector does. */
  composer: Record<SessionId, ComposerView>;
  transcript: Record<SessionId, TranscriptView>;
}

export const testViews: TestViews = {
  sidebar: [],
  footer: SAMPLE_FOOTER,
  titleBar: sampleTitleBar(),
  titleBars: {},
  composer: {},
  transcript: {},
};

export function resetTestViews(views: Partial<TestViews> = {}): void {
  Object.assign(testViews, {
    sidebar: [],
    footer: SAMPLE_FOOTER,
    titleBar: sampleTitleBar(),
    titleBars: {},
    composer: {},
    transcript: {},
    ...views,
  });
}

// Selectors must return the same object for unchanged inputs.
const composerCache = new WeakMap<ComposerView, { draft: string; view: ComposerView }>();

export const mockedSelectors = {
  selectSidebar: (_state: AppStore, _now: number) => testViews.sidebar,
  selectModelFooter: (_state: AppStore) => testViews.footer,
  selectTitleBar: (_state: AppStore) => testViews.titleBar,
  selectSessionTitleBar: (_state: AppStore, id: SessionId | null) =>
    (id !== null ? testViews.titleBars[id] : undefined) ?? testViews.titleBar,
  selectTranscript: (_state: AppStore, id: SessionId) => testViews.transcript[id] ?? null,
  selectComposer: (state: AppStore, id: SessionId): ComposerView | null => {
    const base = testViews.composer[id];
    if (!base) return null;
    const draft = state.ui.drafts[id] ?? "";
    const cached = composerCache.get(base);
    if (cached && cached.draft === draft) return cached.view;
    const view = { ...base, draft };
    composerCache.set(base, { draft, view });
    return view;
  },
};
