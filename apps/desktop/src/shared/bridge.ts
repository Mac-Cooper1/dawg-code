/**
 * The contract between the renderer and the rest of the app.
 *
 * The preload script exposes these calls to the sandboxed renderer. Every input is validated
 * against the schemas below twice: in the preload before it goes over IPC, and in main before it
 * is used. The renderer never touches files, processes or the network itself.
 *
 * Renderer code reaches the bridge only through `getBridge()` in `src/renderer/bridge/`, which
 * adds the engine message port (ports cannot cross `contextBridge`, so the preload forwards them
 * with `window.postMessage`) and falls back to an in-memory bridge with an in-process mock engine
 * when the page runs in a plain browser.
 *
 * This file is a contract shared by several directories. Add to it freely; rename or remove only
 * deliberately.
 */
import { z } from "zod";
import type { QuitAnswer, QuitAsk } from "./away.ts";
import type {
  DiagnosticsPreview,
  DiagnosticsRequest,
  DiagnosticsSaveInput,
  DiagnosticsSaveResult,
} from "./diagnostics.ts";
import type {
  KeybindingsOpenResult,
  KeybindingsState,
  KeybindingsWriteInput,
  KeybindingsWriteResult,
} from "./keybindings.ts";
import type {
  PreviewActionResult,
  PreviewAgentInput,
  PreviewCandidate,
  PreviewConsoleEntry,
  PreviewConsoleEvent,
  PreviewNavigateInput,
  PreviewOffer,
  PreviewPage,
  PreviewRect,
  PreviewServerInput,
  PreviewServersInput,
  PreviewServersState,
  PreviewSizeInput,
  PreviewStartResult,
  PreviewState,
  PreviewTaskEnded,
} from "./preview.ts";
import { UpdateChannelSchema, type UpdateState } from "./updates.ts";

export const BRIDGE_VERSION = 1;

export type Unsubscribe = () => void;

// ---------------------------------------------------------------------------------------------
// Settings (persisted in `<data root>/settings.json` under the "desktop" key)
// ---------------------------------------------------------------------------------------------

/** Settings → General → Appearance. "system" follows macOS and is the default. */
export const AppearanceSchema = z.enum(["system", "dark", "light"]);
export type Appearance = z.infer<typeof AppearanceSchema>;

/** The theme actually shown, after "system" is resolved. */
export type ResolvedTheme = "dark" | "light";

/**
 * Settings → General → Tool calls in the transcript.
 * - smart: "Open what needs a look". Failed commands and edits open; reads, searches and passing
 *   commands stay closed.
 * - closed: one line per call.
 * - open: every output and diff in full.
 */
export const ToolCallDisplaySchema = z.enum(["smart", "closed", "open"]);
export type ToolCallDisplay = z.infer<typeof ToolCallDisplaySchema>;

/**
 * Settings → General → New sessions: where a new session in a git project runs.
 * - ask: the new-session dialog asks each time (the default).
 * - folder: in the project folder, without asking.
 * - worktree: in a new worktree, with the name and base the dialog would suggest, without asking.
 */
export const NewSessionWorktreeSchema = z.enum(["ask", "folder", "worktree"]);
export type NewSessionWorktree = z.infer<typeof NewSessionWorktreeSchema>;

/** Phase 6: a dawg's id, as `DAWG_ID_PATTERN` in @dawg/protocol has it. */
const DawgIdField = z.string().regex(/^d-[0-9a-z]{8}$/);
/** More than there can be dawgs. */
const MUTED_DAWGS_MAX = 100;

export const DesktopSettingsSchema = z.object({
  appearance: AppearanceSchema.default("system"),
  toolCalls: ToolCallDisplaySchema.default("smart"),
  /**
   * Settings → General → Notifications: a macOS notification when a session needs the person,
   * finishes or fails while no dawg window is focused.
   */
  notifications: z.boolean().default(true),
  /** Settings → General → Notifications: the Dock icon counts the sessions that need the person. */
  dockBadge: z.boolean().default(true),
  newSessionWorktree: NewSessionWorktreeSchema.default("ask"),
  /**
   * Projects (absolute folders) whose Claude Code setup the window has told the person about,
   * once, when a session there was first opened (Settings → Project setup has the details).
   */
  projectSetupNoticed: z.array(z.string().min(1)).default([]),
  /** Round 6: Settings → General → Updates. Beta sees stable releases too (shared/updates.ts). */
  updateChannel: UpdateChannelSchema.default("stable"),
  /**
   * Round 9: the Preview pane's ⋯ menu. Pages keep their project's cookies and storage after
   * quitting (from the next launch when changed); off, they are cleared at the next launch.
   */
  previewKeepData: z.boolean().default(true),
  /** Round 9: the Preview pane's "Auto-verify changes" (with the launch file's `autoVerify`). */
  previewAutoVerify: z.boolean().default(true),
  /**
   * Phase 6, milestone 13: dawgs muted from their row's menu: main raises no notification for them
   * (they still count on the Dock badge). By id (`DAWG_ID_PATTERN`).
   */
  mutedDawgs: z.array(DawgIdField).max(MUTED_DAWGS_MAX).default([]),
  /**
   * Phase 6, milestone 16: Settings → Dawgs, "Working while you are away" (shared/away.ts). Quit
   * closes the windows and leaves dawg-code in the menu bar, with no Dock icon, its dawgs at work;
   * "Quit completely", in the menu bar item's menu, quits.
   */
  keepDawgsWorking: z.boolean().default(false),
  /** Milestone 16: dawg-code opens when the person logs in, hidden, in the menu bar. */
  openAtLogin: z.boolean().default(false),
  /** Milestone 16: the Mac does not sleep when idle while a run works. The display still does. */
  keepAwakeForRuns: z.boolean().default(false),
  /** Milestone 16: no run starts by itself while the Mac runs on battery. */
  pauseOnBattery: z.boolean().default(true),
  /**
   * Milestone 16: the offer to turn the first two on was made, once, the first time a job was
   * approved (renderer/dawgs/BackgroundOffer.tsx). It is never made again.
   */
  awayOfferMade: z.boolean().default(false),
});
export type DesktopSettings = z.infer<typeof DesktopSettingsSchema>;

export const DesktopSettingsPatchSchema = z.strictObject({
  appearance: AppearanceSchema.optional(),
  toolCalls: ToolCallDisplaySchema.optional(),
  notifications: z.boolean().optional(),
  dockBadge: z.boolean().optional(),
  newSessionWorktree: NewSessionWorktreeSchema.optional(),
  projectSetupNoticed: z.array(z.string().min(1)).optional(),
  updateChannel: UpdateChannelSchema.optional(),
  previewKeepData: z.boolean().optional(),
  previewAutoVerify: z.boolean().optional(),
  mutedDawgs: z.array(DawgIdField).max(MUTED_DAWGS_MAX).optional(),
  keepDawgsWorking: z.boolean().optional(),
  openAtLogin: z.boolean().optional(),
  keepAwakeForRuns: z.boolean().optional(),
  pauseOnBattery: z.boolean().optional(),
  awayOfferMade: z.boolean().optional(),
});
export type DesktopSettingsPatch = z.infer<typeof DesktopSettingsPatchSchema>;

export const DEFAULT_SETTINGS: DesktopSettings = DesktopSettingsSchema.parse({});

// ---------------------------------------------------------------------------------------------
// Window state (persisted in `<data root>/state.json`, one entry per window)
// ---------------------------------------------------------------------------------------------

// Round 6: "preview", the project's dev server (shared/preview.ts).
export const PaneSchema = z.enum(["changes", "files", "terminal", "plan", "tasks", "preview"]);
export type Pane = z.infer<typeof PaneSchema>;

export const SIDEBAR_WIDTH = { min: 200, max: 420, default: 264 } as const;
export const DOCK_WIDTH = { min: 360, max: 900, default: 560 } as const;

/** A file mentioned in a saved message (`FileMention` in @dawg/protocol). */
export const SavedMentionSchema = z.object({
  path: z.string().min(1),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});

/** A message typed while dawg worked, not sent yet. It comes back held after a relaunch. */
export const SavedMessageSchema = z.object({
  text: z.string(),
  mentions: z.array(SavedMentionSchema).default([]),
  /** How many images it had: they are not saved, and the message says so when it comes back. */
  imagesNotKept: z.number().int().nonnegative().default(0),
  /**
   * Round 8 review: its text in parts when it was sent so (a review comment's file and quoted
   * lines attached, the comment as the person's words), so it is sent the same way after a
   * relaunch.
   */
  parts: z.array(z.object({ text: z.string(), attached: z.boolean() })).optional(),
});
export type SavedMessage = z.infer<typeof SavedMessageSchema>;

/** One session's composer as it was left. */
export const SavedComposerSchema = z.object({
  draft: z.string().default(""),
  /** Paths the `@` menu inserted into the draft, so they still become mentions when it is sent. */
  mentionPaths: z.array(z.string()).default([]),
  /** Images attached to the draft, which are not saved. */
  imagesNotKept: z.number().int().nonnegative().default(0),
  /** Queued and held messages, oldest first. */
  queue: z.array(SavedMessageSchema).default([]),
});
export type SavedComposer = z.infer<typeof SavedComposerSchema>;

/**
 * Round 6: a window split into two sessions side by side. `ratio` is the left side's share of
 * the main column; the focused side's session is also `selectedSessionId`.
 */
export const SavedSplitSchema = z.object({
  left: z.string().min(1),
  right: z.string().min(1),
  focused: z.enum(["left", "right"]),
  ratio: z.number().min(0.25).max(0.75),
});
export type SavedSplit = z.infer<typeof SavedSplitSchema>;

/**
 * Phase 6: where the Dawgs side of a window was. An older dawg-code drops it and opens on the
 * sessions, which is what a window without it does.
 */
export const SavedDawgsSchema = z.object({
  /** The Dawgs side was showing, and not the sessions. */
  shown: z.boolean().default(false),
  /** The dawg whose page was open; null for All dawgs. */
  dawgId: z.string().min(1).max(64).nullable().default(null),
  /** Which view of it. A name from a newer dawg-code is read as the chat. */
  page: z.string().max(32).default("chat"),
  /** The chat that was open, where it was not the dawg's main one. */
  chatId: z.string().min(1).max(200).nullable().default(null),
  /** Milestone 13: the run its Activity showed, from a notification clicked with no window. */
  runId: z
    .string()
    .regex(/^r-[0-9a-z]{12}$/)
    .optional(),
  /** Milestone 8: the group chat whose page was open, in place of a dawg's. */
  groupId: z
    .string()
    .regex(/^g-[0-9a-z]{8}$/)
    .nullable()
    .optional(),
  /** For the unsent words in `composers`: which dawg's chat each of these sessions is. */
  chatOwners: z.record(z.string(), z.string()).default({}),
});
export type SavedDawgs = z.infer<typeof SavedDawgsSchema>;

/** What a window remembers between launches. Saved by the renderer, debounced. */
export const WindowStateSchema = z.object({
  sidebarOpen: z.boolean().default(true),
  sidebarWidth: z
    .number()
    .int()
    .min(SIDEBAR_WIDTH.min)
    .max(SIDEBAR_WIDTH.max)
    .default(SIDEBAR_WIDTH.default),
  dockOpen: z.boolean().default(false),
  dockPane: PaneSchema.default("changes"),
  dockWidth: z.number().int().min(DOCK_WIDTH.min).max(DOCK_WIDTH.max).default(DOCK_WIDTH.default),
  selectedSessionId: z.string().min(1).nullable().default(null),
  /**
   * The highest event `seq` the person has seen, per session. A session whose turn finished
   * after this shows "Done, unread".
   */
  seenSeq: z.record(z.string(), z.number().int().nonnegative()).default({}),
  /**
   * What the person typed and has not sent, per session, so quitting loses none of it: the
   * composer's draft and the messages queued or held above it. Images are not kept.
   */
  composers: z.record(z.string(), SavedComposerSchema).default({}),
  /** Round 6: the split view, or null for one session. */
  split: SavedSplitSchema.nullable().default(null),
  /** Phase 6: the Dawgs side. */
  dawgs: SavedDawgsSchema.optional(),
});
export type WindowState = z.infer<typeof WindowStateSchema>;

export const DEFAULT_WINDOW_STATE: WindowState = WindowStateSchema.parse({});

// ---------------------------------------------------------------------------------------------
// Models (from the model manager in main: `@dawg/models` under it; with DAWG_ENGINE=mock, the
// mock data in shared/mock-models.ts)
//
// Model ids are stable, because sessions store them: a catalog entry's id ("qwen3.8-27b-q8"),
// "file:<sha256 of the path>" for a model file added by hand, and "<server id>/<model>" for a
// server's model ("ollama/qwen3:32b", "remote:1f3a9c/gpt-oss-120b").
// ---------------------------------------------------------------------------------------------

/** A model that can run now: something the composer's model picker offers. */
export const ModelOptionSchema = z.object({
  /** The id sessions use, passed to `session.setModel`. */
  id: z.string().min(1),
  /** Full name, for menus: "Qwen3.8 27B (8-bit)". */
  label: z.string(),
  /** Compact name, for pills and the sidebar footer: "Qwen3.8 27B · 8-bit". */
  shortLabel: z.string(),
  /** One line under the name: "Bundled runtime · 204.8K context · loaded". */
  description: z.string(),
  /** "bundled" lists under "On this Mac", "server" under "Servers". */
  source: z.enum(["bundled", "server"]),
  contextWindow: z.number().int().positive(),
  /**
   * Where it comes from: a catalog download, a model file added by hand, or a server (Ollama,
   * LM Studio, or a remote URL).
   */
  origin: z.enum(["catalog", "file", "ollama", "lmstudio", "remote"]).default("catalog"),
  /** True when Settings → Models can delete its files (a catalog model dawg downloaded). */
  removable: z.boolean().default(false),
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

export const ModelStatusSchema = z.object({
  /** The bundled runtime: a model loaded and answering, loading, nothing loaded, or failed. */
  state: z.enum(["ready", "loading", "stopped", "error"]),
  /** The loaded model, or null when nothing runs. */
  modelId: z.string().nullable(),
  /** Short label of the loaded model: "Qwen3.8 27B · 8-bit". */
  label: z.string().nullable(),
  /** A short line when not ready: "Loading into memory", "Stopped", or what failed. */
  message: z.string().nullable(),
  /** Memory the runtime uses, while a model is loaded; null when unknown. */
  memoryBytes: z.number().int().nonnegative().nullable().default(null),
});
export type ModelStatus = z.infer<typeof ModelStatusSchema>;

/** What the app knows about this Mac: shown on the welcome screen, used for the memory checks. */
export const MachineInfoSchema = z.object({
  /** "Apple M4 Max". */
  chip: z.string(),
  arch: z.enum(["arm64", "x64"]),
  memoryBytes: z.number().int().nonnegative(),
  /** Free space where models are stored. */
  freeDiskBytes: z.number().int().nonnegative(),
  macosVersion: z.string(),
  /**
   * True when this copy of the app runs through Rosetta: the Intel app on an Apple silicon Mac
   * (`arch` is still the Mac's, arm64). It cannot run models here; the Apple silicon download can.
   */
  translated: z.boolean().optional(),
});
export type MachineInfo = z.infer<typeof MachineInfoSchema>;

/** One catalog entry: a model dawg can download and run on the bundled runtime. */
export const CatalogModelSchema = z.object({
  /** The catalog entry's id, which is also the model id once installed. */
  id: z.string().min(1),
  /** "Qwen3.8 27B (8-bit)". */
  displayName: z.string(),
  /** "Qwen3.8 27B · 8-bit". */
  shortLabel: z.string(),
  licence: z.object({ spdx: z.string(), url: z.string() }),
  /** Download size: the weights, plus the vision projector when the entry has one. */
  sizeBytes: z.number().int().nonnegative(),
  /** Memory it needs at its default context. */
  memoryBytes: z.number().int().nonnegative(),
  context: z.object({ default: z.number().int().positive(), max: z.number().int().positive() }),
  capabilities: z.object({ tools: z.boolean(), vision: z.boolean(), reasoning: z.boolean() }),
  /** The catalog's pick for this Mac. At most one entry is recommended. */
  recommended: z.boolean(),
  /** Whether it fits this Mac's memory and free disk space. */
  fits: z.boolean(),
  /** Why it does not fit, as a sentence ("Needs 48 GB of memory; this Mac has 24 GB."); else null. */
  fitNote: z.string().nullable(),
  /** Where it stands on this Mac. */
  state: z.enum(["available", "downloading", "paused", "failed", "installed"]),
  /**
   * Set when another app already has its files (found by the scanner), so `useExisting` can
   * adopt them instead of downloading.
   */
  foundIn: z.enum(["lmstudio", "ollama", "huggingface"]).nullable(),
});
export type CatalogModel = z.infer<typeof CatalogModelSchema>;

/** A download, by the catalog entry it fetches. Sent whole on every change (about 4 a second). */
export const DownloadStateSchema = z.object({
  modelId: z.string().min(1),
  phase: z.enum([
    "queued",
    "checking",
    "downloading",
    "verifying",
    "paused",
    "done",
    "failed",
    "cancelled",
  ]),
  /** Bytes on disk so far, across the entry's files. */
  bytesDone: z.number().int().nonnegative(),
  bytesTotal: z.number().int().nonnegative(),
  /** Recent speed; 0 until known. */
  bytesPerSecond: z.number().nonnegative(),
  /** Null when unknown. */
  secondsLeft: z.number().nonnegative().nullable(),
  /** A sentence when `phase` is "failed"; else null. */
  error: z.string().nullable(),
});
export type DownloadState = z.infer<typeof DownloadStateSchema>;

/** A model server dawg can use: Ollama or LM Studio found on this Mac, or a remote URL. */
export const ServerInfoSchema = z.object({
  /** "ollama", "lmstudio", or "remote:<short hash of the URL>". The prefix of its models' ids. */
  id: z.string().min(1),
  kind: z.enum(["ollama", "lmstudio", "remote"]),
  /** For display, without credentials: "http://localhost:11434". */
  url: z.string(),
  /** Whether it answered the last check. */
  reachable: z.boolean(),
  /** The ids of its models, which are also in `ModelsState.installed`. */
  modelIds: z.array(z.string()),
  /** True when a key is stored for it. The key itself never leaves main (it is in the Keychain). */
  hasKey: z.boolean(),
});
export type ServerInfo = z.infer<typeof ServerInfoSchema>;

/**
 * The helper model: a tiny catalog model that answers side requests (session titles, WebFetch's
 * page summaries) in its own llama-server beside the main model, whatever the main model is. It
 * is never in `installed` or the model picker, and never the default. Download, pause, cancel and
 * remove it with the usual calls and its `id`.
 */
export const HelperInfoSchema = z.object({
  /** The catalog entry's id ("minicpm5-1b-q8"). */
  id: z.string().min(1),
  /** "MiniCPM5 1B (8-bit)". */
  displayName: z.string(),
  licence: z.object({ spdx: z.string(), url: z.string() }),
  /** Download size. */
  sizeBytes: z.number().int().nonnegative(),
  /**
   * Memory it uses while it runs: its weights, its cache and its runtime. The main model's window
   * is chosen with this already taken, while the helper is downloaded and on.
   */
  memoryBytes: z.number().int().nonnegative(),
  /** Its window in tokens: what one side request (a page to summarise) can hold. */
  contextWindow: z.number().int().positive(),
  /** The catalog offers it on this Mac: first run downloads it with the recommended model. */
  recommended: z.boolean(),
  /** Whether it fits this Mac's memory and free disk space beside a main model. */
  fits: z.boolean(),
  /** Why it does not fit, as a sentence; else null. */
  fitNote: z.string().nullable(),
  /**
   * Where it stands. "available": not downloaded. "downloading", "paused", "failed": its
   * download (the details are in `downloads`, by `id`). "ready": downloaded, not running (it
   * starts with the main model). "starting": loading. "running": answering side requests.
   * "error": it could not start; side requests use the main model (`message` says why).
   */
  state: z.enum([
    "available",
    "downloading",
    "paused",
    "failed",
    "ready",
    "starting",
    "running",
    "error",
  ]),
  /** False when the person chose the main model for side requests instead. */
  enabled: z.boolean(),
  /** A short line about its state ("Turned off: the main model answers side requests"), or null. */
  message: z.string().nullable(),
  /** Memory its runtime uses now, while running; null otherwise or when unknown. */
  runtimeMemoryBytes: z.number().int().nonnegative().nullable(),
  /** Set when another app already has its file, so `useExisting` can adopt it. */
  foundIn: z.enum(["lmstudio", "ollama", "huggingface"]).nullable(),
});
export type HelperInfo = z.infer<typeof HelperInfoSchema>;

/** `models.setHelperEnabled`'s argument. */
export const HelperEnabledSchema = z.boolean();

/**
 * Everything Settings → Models and the welcome screen show, sent whole on every change. The
 * welcome screen shows while `installed` is empty.
 */
export const ModelsStateSchema = z.object({
  machine: MachineInfoSchema,
  /** Models that can run now, the default first: installed catalog models, model files, servers'. */
  installed: z.array(ModelOptionSchema),
  /** The catalog, the recommended entry first, then best for this Mac first. */
  catalog: z.array(CatalogModelSchema),
  /** Unfinished downloads, plus finished or failed ones until the person dismisses them. */
  downloads: z.array(DownloadStateSchema),
  servers: z.array(ServerInfoSchema),
  status: ModelStatusSchema,
  /** The model new sessions use; null while nothing is installed. */
  defaultModelId: z.string().nullable(),
  /** Unload the bundled runtime's model after this many idle minutes; null never. */
  idleUnloadMinutes: z.number().int().positive().nullable(),
  /** The helper model for side requests; null when the catalog has none. */
  helper: HelperInfoSchema.nullable().default(null),
});
export type ModelsState = z.infer<typeof ModelsStateSchema>;

export const ModelIdSchema = z.string().min(1).max(512);

/** A server's address: an OpenAI-compatible root, http or https ("https://example.com/v1"). */
export const ServerUrlSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" || url.protocol === "http:";
    } catch {
      return false;
    }
  }, "A server address must be an http or https URL");

export const ConnectServerInputSchema = z.strictObject({
  url: ServerUrlSchema,
  /** Stored in the Keychain, never on disk in the clear and never sent back to the renderer. */
  apiKey: z.string().min(1).max(4096).optional(),
});
export type ConnectServerInput = z.infer<typeof ConnectServerInputSchema>;

export const IdleUnloadSchema = z
  .number()
  .int()
  .positive()
  .max(24 * 60)
  .nullable();

/** The result of adding a model file: the new option, and a warning when it may not fit. */
export interface AddedModelFile {
  option: ModelOption;
  /** "This model may need more memory than this Mac has (…)." Null when it fits. */
  memoryWarning: string | null;
}

// ---------------------------------------------------------------------------------------------
// Workspace: a session's files and what changed (the Changes and Files panes)
//
// A window registers each session it shows with `workspace.track`; main then answers for that
// session id and allows paths only inside the session's directories (its working directory and
// additional directories), after resolving symlinks. Paths cross the bridge absolute.
// ---------------------------------------------------------------------------------------------

const AbsolutePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith("/"), "Must be an absolute path");

export const SessionRefSchema = z.string().min(1).max(200);

export const TrackSessionInputSchema = z.strictObject({
  sessionId: SessionRefSchema,
  /** The session's working directory: its worktree for a worktree session. */
  cwd: AbsolutePathSchema,
  /** The project the session belongs to (equals `cwd` unless it runs in a worktree). */
  projectDir: AbsolutePathSchema,
  additionalDirectories: z.array(AbsolutePathSchema).max(64).default([]),
  /**
   * Also show the project's memory folder (after `/memory`), read and write like the session's
   * folders. Main finds the folder itself from `projectDir` and the data root; no path for it
   * ever comes from a window.
   */
  memory: z.boolean().optional(),
});
export type TrackSessionInput = z.input<typeof TrackSessionInputSchema>;

/** A git worktree a session runs in (see "Worktree per session" in the Phase 3 spec). */
export const WorktreeInfoSchema = z.object({
  /** `<project>/.dawg/worktrees/<name>`. */
  path: z.string(),
  /** `dawg/<name>`. */
  branch: z.string(),
  /** The ref it was made from, as chosen ("main"). */
  base: z.string(),
  /** The commit `base` pointed at then. */
  baseCommit: z.string(),
});
export type WorktreeInfo = z.infer<typeof WorktreeInfoSchema>;

export const WorkspaceInfoSchema = z.object({
  sessionId: z.string(),
  cwd: z.string(),
  /** Null when the working directory is not in a git repository. */
  git: z
    .object({
      /** The repository's top level (absolute). */
      root: z.string(),
      /** Null when HEAD is detached. */
      branch: z.string().nullable(),
      /**
       * What the Changes pane compares with: for a worktree session, where its branch left its
       * base; otherwise the commit HEAD was on when the session was first tracked, so commits the
       * agent made during the session still show.
       */
      baseCommit: z.string(),
      /** For people: "main" or "where the session started (a1b2c3d)". */
      baseLabel: z.string(),
      worktree: WorktreeInfoSchema.nullable(),
    })
    .nullable(),
  /** The project's memory folder, a root of the session's files, when `memory` was asked for. */
  memoryDirectory: z.string().nullable().optional(),
});
export type WorkspaceInfo = z.infer<typeof WorkspaceInfoSchema>;

/** One file that differs from the base. */
export const ChangedFileSchema = z.object({
  /** Absolute. */
  path: z.string(),
  /** The path before a rename (absolute); else null. */
  oldPath: z.string().nullable(),
  status: z.enum(["added", "modified", "deleted", "renamed", "untracked"]),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  binary: z.boolean(),
});
export type ChangedFile = z.infer<typeof ChangedFileSchema>;

export const ChangeSetSchema = z.object({
  /** Null when the session is not in a git repository: the pane then shows the session's edits. */
  baseCommit: z.string().nullable(),
  files: z.array(ChangedFileSchema),
  /** True when there were more changed files than main lists (it lists the first 2,000). */
  truncated: z.boolean(),
});
export type ChangeSet = z.infer<typeof ChangeSetSchema>;

/** A unified-diff hunk: the same shape as the protocol's `DiffHunk`. */
export const HunkSchema = z.object({
  oldStart: z.number().int().nonnegative(),
  oldLines: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newLines: z.number().int().nonnegative(),
  /** Each starts with " ", "+" or "-". */
  lines: z.array(z.string()),
});
export type Hunk = z.infer<typeof HunkSchema>;

/** Both sides of one changed file, for a diff view. */
export const FileDiffSchema = z.object({
  path: z.string(),
  /** The base version; null when the file is new. */
  original: z.string().nullable(),
  /** The working-tree version; null when the file was deleted. */
  modified: z.string().nullable(),
  /** Set (and both sides null) when either side is binary. */
  binary: z.boolean(),
  /** Set (and both sides null) when either side is over 5 MB. */
  tooLarge: z.boolean(),
  /** The changes, for reverting one hunk at a time. */
  hunks: z.array(HunkSchema),
});
export type FileDiff = z.infer<typeof FileDiffSchema>;

export const FileRefSchema = z.strictObject({
  sessionId: SessionRefSchema,
  path: AbsolutePathSchema,
});
export type FileRef = z.infer<typeof FileRefSchema>;

export const RevertInputSchema = z.strictObject({
  sessionId: SessionRefSchema,
  path: AbsolutePathSchema,
  /**
   * One hunk, as `fileDiff` gave it; omitted reverts the whole file to its base version (a new
   * file is deleted). Main refuses a hunk that no longer matches the file.
   */
  hunk: HunkSchema.optional(),
});
export type RevertInput = z.infer<typeof RevertInputSchema>;

export const DirEntrySchema = z.object({
  name: z.string(),
  /** Absolute. */
  path: z.string(),
  kind: z.enum(["file", "directory", "symlink"]),
  /** Ignored by git (shown dimmed, listed last). */
  ignored: z.boolean(),
  /** Bytes, for files. */
  size: z.number().int().nonnegative().nullable(),
});
export type DirEntry = z.infer<typeof DirEntrySchema>;

export const FileContentSchema = z.object({
  path: z.string(),
  /** UTF-8 text; null when the file is binary or over 5 MB. */
  content: z.string().nullable(),
  binary: z.boolean(),
  tooLarge: z.boolean(),
  size: z.number().int().nonnegative(),
  /** For saving without overwriting someone else's change. */
  mtimeMs: z.number().nonnegative(),
});
export type FileContent = z.infer<typeof FileContentSchema>;

export const WriteFileInputSchema = z.strictObject({
  sessionId: SessionRefSchema,
  path: AbsolutePathSchema,
  content: z.string().max(5 * 1024 * 1024),
  /** The `mtimeMs` the editor loaded. Main refuses the save when the file changed since. */
  expectedMtimeMs: z.number().nonnegative().optional(),
});
export type WriteFileInput = z.infer<typeof WriteFileInputSchema>;

/**
 * `@` in the composer: files and directories under a session's working directory that match
 * what the person typed.
 */
export const FindFilesInputSchema = z.strictObject({
  sessionId: SessionRefSchema,
  /**
   * What follows "@", matched fuzzily against paths relative to the working directory. Empty
   * asks for a starting list: files changed recently first, then the top level.
   */
  query: z.string().max(1000),
  limit: z.number().int().min(1).max(200).default(50),
});
export type FindFilesInput = z.input<typeof FindFilesInputSchema>;

export interface FileMatch {
  /** Absolute. */
  path: string;
  /**
   * Relative to the session's working directory, "/"-separated; a directory ends with "/".
   * What the composer inserts after "@".
   */
  relativePath: string;
  kind: "file" | "directory";
  /** Indexes into `relativePath` of the characters that matched the query, for highlighting. */
  highlights: number[];
}

export interface FindFilesResult {
  /** Best match first, at most `limit`. */
  matches: FileMatch[];
  /** The working directory holds more files than main indexes, so some could not be matched. */
  truncated: boolean;
}

/** Files changed on disk under a tracked session's directories (debounced). */
export interface WorkspaceChangedEvent {
  sessionId: string;
  /** Absolute paths; empty when main only knows that something changed. */
  paths: string[];
}

// ---------------------------------------------------------------------------------------------
// Worktrees (a git worktree per session, chosen when the session is created)
// ---------------------------------------------------------------------------------------------

export const ProjectRefSchema = z.strictObject({ projectDir: AbsolutePathSchema });

export interface BranchList {
  /** False when the folder is not in a git repository (no worktree can be made). */
  isRepo: boolean;
  /** The checked-out branch, or null when detached. */
  current: string | null;
  /** Local branches, the current one first. */
  branches: string[];
}

/** A worktree name: lowercase letters, digits and dashes. */
export const WorktreeNameSchema = z
  .string()
  .min(1)
  .max(60)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "Use lowercase letters, digits and dashes");

export const CreateWorktreeInputSchema = z.strictObject({
  projectDir: AbsolutePathSchema,
  name: WorktreeNameSchema,
  /** A local branch (or any ref) to start from. */
  base: z.string().min(1).max(200),
});
export type CreateWorktreeInput = z.infer<typeof CreateWorktreeInputSchema>;

export interface WorktreeCleanup {
  removed: boolean;
  /** Why it was kept, as a sentence ("It has changes that are not committed."); null if removed. */
  reason: string | null;
}

// ---------------------------------------------------------------------------------------------
// Terminal (the person's own shells; the agent never types here)
// ---------------------------------------------------------------------------------------------

export const TerminalSizeSchema = z.strictObject({
  cols: z.number().int().min(2).max(1000),
  rows: z.number().int().min(1).max(500),
});

export const OpenTerminalInputSchema = z.strictObject({
  sessionId: SessionRefSchema,
  /** Where the shell starts: the session's directory (main checks it is one of them). */
  cwd: AbsolutePathSchema,
  cols: TerminalSizeSchema.shape.cols,
  rows: TerminalSizeSchema.shape.rows,
});
export type OpenTerminalInput = z.infer<typeof OpenTerminalInputSchema>;

export const TerminalIdSchema = z.string().min(1).max(100);

/** What `terminal.write` sends: keystrokes or a paste, up to 1 MB at a time. */
export const TerminalInputSchema = z.string().max(1024 * 1024);

export interface TerminalInfo {
  terminalId: string;
  sessionId: string;
  cwd: string;
  /** The shell's name for a tab ("zsh"). */
  title: string;
  /** Still running. */
  alive: boolean;
}

/** A terminal still open in main, with its recent output so a reloaded window can redraw it. */
export interface TerminalReattach extends TerminalInfo {
  /** The last output (up to about 256 KB), with escape sequences, as the shell wrote it. */
  backlog: string;
}

export interface TerminalDataEvent {
  terminalId: string;
  /** Output, with escape sequences, as the shell wrote it. */
  data: string;
}

export interface TerminalExitEvent {
  terminalId: string;
  exitCode: number | null;
  signal: number | null;
}

// ---------------------------------------------------------------------------------------------
// Notifications and the Dock badge
// ---------------------------------------------------------------------------------------------

/**
 * Why a session wants the person: a decision waits, its turn finished, or its turn failed; or
 * (round 8) a scheduled prompt or loop started a run while the window was hidden.
 */
export const AttentionReasonSchema = z.enum(["needs-you", "finished", "failed", "scheduled"]);
export type AttentionReason = z.infer<typeof AttentionReasonSchema>;

export const NotifyInputSchema = z.strictObject({
  sessionId: SessionRefSchema,
  reason: AttentionReasonSchema,
  /** The session's title ("Fix the flaky test"). */
  title: z.string().min(1).max(200),
  /**
   * One line saying what happened: "Needs you: run a command", "Finished", "The turn failed".
   * Never the model's output: notifications can show on a locked screen.
   */
  body: z.string().max(500),
});
export type NotifyInput = z.infer<typeof NotifyInputSchema>;

/** Sessions that need the person, for the Dock badge. */
export const BadgeCountSchema = z.number().int().min(0).max(9999);

/** Phase 6, milestone 13: the dawg a notification opens, and the run in its Activity, if any. */
export const DawgTargetSchema = z.object({
  dawgId: DawgIdField,
  runId: z
    .string()
    .regex(/^r-[0-9a-z]{12}$/)
    .nullable(),
});
export type DawgTarget = z.infer<typeof DawgTargetSchema>;

// ---------------------------------------------------------------------------------------------
// Permissions (Settings → Permissions: the default mode and rules in the settings files)
// ---------------------------------------------------------------------------------------------

/**
 * The values of `permissions.defaultMode` in a settings file: the protocol's permission modes
 * (kept here so the preload does not bundle the protocol; a test checks they match).
 */
export const DefaultModeSchema = z.enum([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions",
]);
export type DefaultMode = z.infer<typeof DefaultModeSchema>;

/**
 * Which settings file:
 * - user: the person's own, `~/.dawg/settings.json`.
 * - project: the project's shared file, `<project>/.dawg/settings.json`, meant for git.
 * - local: the project's personal file, `<project>/.dawg/settings.local.json`, kept out of git.
 *   "Always allow" writes here.
 */
export const PermissionScopeSchema = z.enum(["user", "project", "local"]);
export type PermissionScope = z.infer<typeof PermissionScopeSchema>;

/** One rule as written in a settings file: `Bash(npm run test *)`, `Read(./secrets/**)`, `WebFetch`. */
export const PermissionRuleTextSchema = z.string().trim().min(1).max(1000);

export interface PermissionSettingsFile {
  scope: PermissionScope;
  /**
   * "dawg" files are edited in Settings; "claude" files (Claude Code's own, read for
   * compatibility) are shown and never written.
   */
  origin: "dawg" | "claude";
  /** Absolute. */
  path: string;
  exists: boolean;
  /** False for Claude Code's files, and for a dawg file that cannot be parsed (fixed by hand). */
  writable: boolean;
  defaultMode: DefaultMode | null;
  allow: string[];
  ask: string[];
  deny: string[];
  /** What is wrong with the file or one of its rules, as sentences. */
  problems: string[];
  /** Added (Phase 4, sandbox): the file's `sandbox` key, or null when it has none. */
  sandbox?: SandboxFileSettings | null;
}

/** Added (Phase 4, sandbox): the parts of one file's `sandbox` key Settings shows and edits. */
export interface SandboxFileSettings {
  /** Null where the file does not say. */
  enabled: boolean | null;
  autoAllowBashIfSandboxed: boolean | null;
  allowUnsandboxedCommands: boolean | null;
  /** `sandbox.network.allowedDomains`. */
  allowedDomains: string[];
  excludedCommands: string[];
}

/** Added (Phase 4, sandbox): the sandbox a new session gets, every file merged. */
export interface SandboxSettingsSummary {
  enabled: boolean;
  /** The file whose `enabled` is in force; null when none sets it (off by default). */
  enabledBy: string | null;
  autoAllowBashIfSandboxed: boolean;
  allowUnsandboxedCommands: boolean;
  allowedDomains: string[];
  deniedDomains: string[];
  excludedCommands: string[];
  /** Whether the sandbox can run on this Mac; `unavailableReason` says why not. */
  available: boolean;
  unavailableReason: string | null;
}

export interface PermissionSettingsState {
  /** The project whose files are listed; null lists only the person's own files. */
  projectDir: string | null;
  /**
   * Every settings file that applies, highest precedence first (local, project, user; within
   * a level dawg's file before Claude Code's), whether or not it exists.
   */
  files: PermissionSettingsFile[];
  /** The mode new sessions start in, with every file merged ("default" when none sets one). */
  defaultMode: DefaultMode;
  /** A file turns the bypass mode off (`permissions.disableBypassPermissionsMode`). */
  bypassDisabled: boolean;
  /** Added (Phase 4, sandbox): absent from a main that predates it. */
  sandbox?: SandboxSettingsSummary;
}

/** A host as `sandbox.network.allowedDomains` lists it: `github.com`, `*.npmjs.org:443`. */
export const SandboxDomainSchema = z.string().trim().min(1).max(260);

/** Added (Phase 4, sandbox): what a write changes in the file's `sandbox` key. */
export const SandboxWriteSchema = z.strictObject({
  /** Each boolean given sets the key; null removes it; left out keeps it. */
  enabled: z.boolean().nullable().optional(),
  autoAllowBashIfSandboxed: z.boolean().nullable().optional(),
  allowUnsandboxedCommands: z.boolean().nullable().optional(),
  /** Replaces the file's list; an empty one removes it; left out keeps it. */
  allowedDomains: z.array(SandboxDomainSchema).max(500).optional(),
});

/** `permissions.read`: a project folder, or null for only the person's own files. */
export const PermissionsProjectSchema = AbsolutePathSchema.nullable();

export const PermissionsWriteInputSchema = z.strictObject({
  scope: PermissionScopeSchema,
  /** Required for "project" and "local"; ignored for "user". */
  projectDir: AbsolutePathSchema.nullable(),
  /** Null removes the key; left out keeps it. */
  defaultMode: DefaultModeSchema.nullable().optional(),
  /** Each list given replaces the file's list; a list left out is kept. */
  allow: z.array(PermissionRuleTextSchema).max(1000).optional(),
  ask: z.array(PermissionRuleTextSchema).max(1000).optional(),
  deny: z.array(PermissionRuleTextSchema).max(1000).optional(),
  /** Added (Phase 4, sandbox): changes to the file's `sandbox` key. */
  sandbox: SandboxWriteSchema.optional(),
});
export type PermissionsWriteInput = z.input<typeof PermissionsWriteInputSchema>;

// ---------------------------------------------------------------------------------------------
// Web (Settings → Web: the search service WebSearch uses)
//
// WebFetch needs no setup. WebSearch has no built-in service: the person picks one and gives it
// their own key (Brave Search, Tavily) or an address (SearXNG). Main keeps the choice in
// `<data root>/web-search.json` and keys in the Keychain (`search-keys.json`, encrypted), and
// hands the engine host the service with its key (`web-config` in engine-host-messages.ts).
// Keys go into main and never come back out.
// ---------------------------------------------------------------------------------------------

export const SearchProviderIdSchema = z.enum(["brave", "tavily", "searxng"]);
export type SearchProviderId = z.infer<typeof SearchProviderIdSchema>;

/** The services that take a key. */
export const KeyedSearchProviderSchema = z.enum(["brave", "tavily"]);
export type KeyedSearchProvider = z.infer<typeof KeyedSearchProviderSchema>;

export interface WebSettingsState {
  /** The service WebSearch uses; null when web search is off. */
  provider: SearchProviderId | null;
  /** The SearXNG address saved, or null. */
  searxngUrl: string | null;
  /** Which services have a key stored. */
  keys: Record<KeyedSearchProvider, boolean>;
  /** False when keys cannot be stored safely on this Mac (no Keychain). */
  keychainAvailable: boolean;
}

/** A search API key, as typed. Stored in the Keychain, never on disk in the clear. */
export const SearchApiKeySchema = z.string().trim().min(1).max(4096);

export const WebSettingsInputSchema = z.strictObject({
  /** Null turns web search off; stored keys are kept. */
  provider: SearchProviderIdSchema.nullable(),
  /** A new key for `provider`; left out keeps the stored one. */
  apiKey: SearchApiKeySchema.optional(),
  /** SearXNG's address; null forgets it, left out keeps it. */
  searxngUrl: ServerUrlSchema.nullable().optional(),
});
export type WebSettingsInput = z.input<typeof WebSettingsInputSchema>;

/** "Check it works": one search with these settings (a key left out means the stored one). */
export const WebCheckInputSchema = z.strictObject({
  provider: SearchProviderIdSchema,
  apiKey: SearchApiKeySchema.optional(),
  searxngUrl: ServerUrlSchema.optional(),
});
export type WebCheckInput = z.input<typeof WebCheckInputSchema>;

export interface WebCheckResult {
  ok: boolean;
  /** A sentence: "Brave Search answered with 10 results." or what went wrong. */
  message: string;
}

// ---------------------------------------------------------------------------------------------
// The menu bar and the Dock menu
//
// The window builds them from its action registry (renderer/app/commands/menu.ts) and sends the
// model whenever it changes; main shows the focused window's model around macOS's own items
// (main/menu.ts). Choosing an item sends its action id back to that window, which checks that
// the action still applies and runs it.
// ---------------------------------------------------------------------------------------------

/** Help → "dawg-code on GitHub". */
export const PROJECT_URL = "https://github.com/Mac-Cooper1/dawg-code";

/** Where the downloads are: the Apple silicon and Intel apps. Opened in the browser, never fetched. */
export const RELEASES_URL = `${PROJECT_URL}/releases`;

/**
 * A registry action ("session.fork", "model:qwen3-8b"), or one of the Dock menu's sessions
 * (`MENU_OPEN_SESSION` and the session's id).
 */
export const MenuActionIdSchema = z.string().min(1).max(600);

/** The Dock menu's items for sessions that need the person: main opens the session itself. */
export const MENU_OPEN_SESSION = "session.open:";

/**
 * An Electron accelerator, for showing an item's keys: modifiers, then one key ("CmdOrCtrl+K",
 * "Alt+CmdOrCtrl+1", "Shift+CmdOrCtrl+]", "Escape").
 */
export const MenuAcceleratorSchema = z
  .string()
  .max(64)
  .regex(
    /^(?:(?:Command|Cmd|Control|Ctrl|CommandOrControl|CmdOrCtrl|Alt|Option|Shift|Super|Meta)\+)*(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4])|[,./;'[\]\\`=-]|Plus|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Escape|Esc)$/,
    "Not an accelerator",
  );

const MenuLabelSchema = z.string().min(1).max(200);

export const MenuItemModelSchema = z.strictObject({
  type: z.literal("item"),
  id: MenuActionIdSchema,
  label: MenuLabelSchema,
  /**
   * The keys the window runs the action with, shown beside it. The window's own key handling
   * stays in charge of them: see main/menu.ts.
   */
  accelerator: MenuAcceleratorSchema.optional(),
  /**
   * Round 8: a chord the keybindings files give the action, one accelerator per keystroke, when
   * it has no single key. A menu item holds one keystroke, so main shows it after the label;
   * the window's own chord handling runs it.
   */
  chord: z.array(MenuAcceleratorSchema).min(2).max(4).optional(),
  /** False: shown greyed out (it does not apply in the window now). */
  enabled: z.boolean(),
  /** Left out for an action; true or false for an option, ticked while it is in effect. */
  checked: z.boolean().optional(),
});
export type MenuItemModel = z.infer<typeof MenuItemModelSchema>;

export const MenuSeparatorSchema = z.strictObject({ type: z.literal("separator") });

/** One level deep: Mode, Model, Effort, the panes, Appearance. */
export const MenuSubmenuModelSchema = z.strictObject({
  type: z.literal("submenu"),
  label: MenuLabelSchema,
  enabled: z.boolean(),
  items: z.array(z.discriminatedUnion("type", [MenuItemModelSchema, MenuSeparatorSchema])).max(200),
});

export const MenuEntrySchema = z.discriminatedUnion("type", [
  MenuItemModelSchema,
  MenuSeparatorSchema,
  MenuSubmenuModelSchema,
]);
export type MenuEntry = z.infer<typeof MenuEntrySchema>;

const MenuSectionSchema = z.array(MenuEntrySchema).max(100);

/** dawg's items in each menu. Main adds macOS's own (About, Hide, Quit, Undo, Copy, Zoom…). */
export const MenuModelSchema = z.strictObject({
  /** The app menu, after About: Settings… */
  app: MenuSectionSchema,
  file: MenuSectionSchema,
  /** After the standard editing items. */
  edit: MenuSectionSchema,
  /** Before zoom and full screen. */
  view: MenuSectionSchema,
  session: MenuSectionSchema,
  help: MenuSectionSchema,
  /** The Dock icon's menu. */
  dock: MenuSectionSchema,
});
export type MenuModel = z.infer<typeof MenuModelSchema>;

// ---------------------------------------------------------------------------------------------
// Platform
// ---------------------------------------------------------------------------------------------

export const PlatformInfoSchema = z.object({
  /** "browser" when the renderer runs outside Electron (Vite dev server in a plain browser). */
  os: z.enum(["darwin", "win32", "linux", "browser"]),
  arch: z.string(),
  /** Absolute home directory, for showing paths as "~/code/tally". */
  homeDir: z.string(),
  appVersion: z.string(),
  /** True in `electron-vite dev` and in the browser fallback. */
  isDev: z.boolean(),
  /** Which engine the engine host runs: "real" unless DAWG_ENGINE=mock. */
  engine: z.enum(["mock", "real"]),
});
export type PlatformInfo = z.infer<typeof PlatformInfoSchema>;

// ---------------------------------------------------------------------------------------------
// Input schemas for calls that take arguments
// ---------------------------------------------------------------------------------------------

export const ChooseFolderOptionsSchema = z
  .strictObject({
    title: z.string().max(200).optional(),
    defaultPath: z.string().max(4096).optional(),
    /**
     * Phase 6, milestone 17 (review): a folder for a coding session. Main refuses one in a dawg's
     * folder, saying why: a session there would run git as the person (main/dawg-folders.ts).
     */
    project: z.boolean().optional(),
  })
  .optional();
export type ChooseFolderOptions = z.infer<typeof ChooseFolderOptionsSchema>;

/** Only http and https links leave the app, and only to the system browser. */
export const ExternalUrlSchema = z
  .string()
  .max(8192)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" || url.protocol === "http:";
    } catch {
      return false;
    }
  }, "Only http and https links can be opened");

/**
 * An agent, skill or command file to open in the person's own editor: an absolute `.md` path.
 * Main also checks it is under an `agents`, `skills` or `commands` folder of `.claude` or `.dawg`
 * and is a regular file (main/config-files.ts), since opening a file can start a program.
 */
export const ConfigFilePathSchema = AbsolutePathSchema.refine(
  (value) => value.toLowerCase().endsWith(".md"),
  "Only Markdown files can be opened",
);

/**
 * Phase 6, milestone 17: a dawg, by its id, for main to open its home in Finder. Main works the
 * folder out from its own data root: the window never names a path there.
 */
export const DawgIdInputSchema = z.string().regex(/^d-[0-9a-z]{8}$/);

// ---------------------------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------------------------

export interface EngineRestartInfo {
  /** A short reason, for logs and the one-line notice: "The engine host exited (code 1)". */
  reason: string;
}

/**
 * What renderer code gets from `getBridge()`. Every method validates its input; a call with
 * invalid input rejects with an Error and never reaches main.
 */
export interface DawgBridge {
  readonly bridgeVersion: typeof BRIDGE_VERSION;
  /** Fixed for the window's life. */
  readonly platform: PlatformInfo;

  readonly settings: {
    get(): Promise<DesktopSettings>;
    /** Saves the given fields, returns the whole result, and notifies every window. */
    update(patch: DesktopSettingsPatch): Promise<DesktopSettings>;
    /** Called after any window (or the title-bar theme switch) changes a setting. */
    onChange(listener: (settings: DesktopSettings) => void): Unsubscribe;
  };

  readonly windowState: {
    load(): Promise<WindowState>;
    /** Replaces this window's saved state. Callers debounce. */
    save(state: WindowState): Promise<void>;
  };

  readonly engine: {
    /**
     * Asks for a message port to the engine host. The port arrives through `onPort`; call this
     * once at startup. After the engine host restarts, a new port arrives without asking.
     */
    connect(): void;
    /** Each new port speaks JSON-RPC (`createMessagePortTransport` from @dawg/protocol). */
    onPort(listener: (port: MessagePort) => void): Unsubscribe;
    /** The engine host exited unexpectedly; a new port follows once it has restarted. */
    onRestart(listener: (info: EngineRestartInfo) => void): Unsubscribe;
  };

  readonly models: {
    /** Models that can run now: the same as `state().installed`. */
    list(): Promise<ModelOption[]>;
    status(): Promise<ModelStatus>;
    onStatus(listener: (status: ModelStatus) => void): Unsubscribe;
    /** Everything at once, for the welcome screen and Settings → Models. */
    state(): Promise<ModelsState>;
    /** The whole state after every change, a running download's progress included. */
    onState(listener: (state: ModelsState) => void): Unsubscribe;
    /** Starts or resumes downloading a catalog model. Progress arrives through `onState`. */
    download(modelId: string): Promise<void>;
    pauseDownload(modelId: string): Promise<void>;
    /** Stops a download and removes its partial files. */
    cancelDownload(modelId: string): Promise<void>;
    /** Drops a finished, failed or cancelled download from `downloads`. */
    dismissDownload(modelId: string): Promise<void>;
    /** Uses the copy another app already has (`CatalogModel.foundIn`) instead of downloading. */
    useExisting(modelId: string): Promise<void>;
    /** Deletes a downloaded catalog model's files, unloading it first when it is loaded. */
    remove(modelId: string): Promise<void>;
    /**
     * Loads a model into the bundled runtime, replacing the loaded one; for a server's model,
     * checks the server answers. Resolves once it is ready, rejects with a readable reason.
     */
    start(modelId: string): Promise<void>;
    /** Unloads the bundled runtime's model. */
    stop(): Promise<void>;
    /** The model new sessions use. */
    setDefault(modelId: string): Promise<void>;
    setIdleUnload(minutes: number | null): Promise<void>;
    /**
     * Whether side requests (titles, page summaries) go to the helper model (true, the default)
     * or to the main model (false). Turning it off stops the helper.
     */
    setHelperEnabled(enabled: boolean): Promise<void>;
    /** Asks for a GGUF model file with the native picker and adds it. Null when cancelled. */
    addModelFile(): Promise<AddedModelFile | null>;
    /** Adds a remote server, after checking it answers, or replaces its key. */
    connectServer(input: ConnectServerInput): Promise<ServerInfo>;
    /** Forgets a remote server and its key. */
    removeServer(serverId: string): Promise<void>;
    /** Looks for Ollama and LM Studio again, and asks every server for its models. */
    refreshServers(): Promise<void>;
  };

  /** A session's files and changes. Every call but `track` needs the session tracked first. */
  readonly workspace: {
    /**
     * Registers a session's directories, records its base commit the first time, and watches
     * its files. Call whenever a window shows a session; calling again is harmless.
     */
    track(input: TrackSessionInput): Promise<WorkspaceInfo>;
    /** Stops watching a session's files (no window shows it any more). */
    untrack(sessionId: string): Promise<void>;
    /** Every file that differs from the base: committed since, staged, unstaged or untracked. */
    changes(sessionId: string): Promise<ChangeSet>;
    fileDiff(ref: FileRef): Promise<FileDiff>;
    /** Reverts a file, or one hunk of it, to the base version. */
    revert(input: RevertInput): Promise<void>;
    /** One directory's entries: directories first, then files, git-ignored ones last. */
    listDirectory(ref: FileRef): Promise<DirEntry[]>;
    readFile(ref: FileRef): Promise<FileContent>;
    /** Saves a file. Rejects, naming the reason, when it changed on disk since it was read. */
    writeFile(input: WriteFileInput): Promise<{ mtimeMs: number }>;
    /**
     * `@` mentions: files and directories under the session's working directory matching the
     * query, best first. Git-ignored files are left out.
     */
    findFiles(input: FindFilesInput): Promise<FindFilesResult>;
    /** Files changed on disk under a tracked session's directories. */
    onChanged(listener: (event: WorkspaceChangedEvent) => void): Unsubscribe;
  };

  readonly worktrees: {
    branches(projectDir: string): Promise<BranchList>;
    /**
     * Makes `<project>/.dawg/worktrees/<name>` on a new branch `dawg/<name>` from `base`, copies
     * the files `.worktreeinclude` lists, and keeps `.dawg/` out of git. Rejects with a sentence
     * when it cannot (not a repository, the name or branch is taken).
     */
    create(input: CreateWorktreeInput): Promise<WorktreeInfo>;
    /**
     * For an archived session: removes its worktree (and branch) when it is clean and merged into
     * its base; otherwise keeps it and says why.
     */
    cleanup(worktreePath: string): Promise<WorktreeCleanup>;
  };

  /** The person's own shells. Opened only by an explicit action; the agent never types here. */
  readonly terminal: {
    open(input: OpenTerminalInput): Promise<TerminalInfo>;
    /** Keystrokes and pastes. */
    write(terminalId: string, data: string): void;
    resize(terminalId: string, cols: number, rows: number): void;
    /** Ends the shell and forgets the terminal. */
    close(terminalId: string): Promise<void>;
    /** Terminals still open for a session, with recent output, to redraw after a reload. */
    list(sessionId: string): Promise<TerminalReattach[]>;
    onData(listener: (event: TerminalDataEvent) => void): Unsubscribe;
    onExit(listener: (event: TerminalExitEvent) => void): Unsubscribe;
  };

  readonly notifications: {
    /**
     * Shows a macOS notification for a session, unless a dawg window is focused or Settings →
     * General turns notifications off. A newer notification for a session replaces its older
     * one. Resolves to whether it was shown.
     */
    show(input: NotifyInput): Promise<boolean>;
    /**
     * The Dock badge: how many sessions need the person; 0 clears it. Nothing shows while
     * Settings → General turns the badge off.
     */
    setBadge(count: number): Promise<void>;
    /** The person clicked a notification: main brought this window forward; show the session. */
    onOpenSession(listener: (sessionId: string) => void): Unsubscribe;
    /**
     * Phase 6, milestone 13: the person clicked a dawg's notification: show the dawg, at the run
     * in its Activity when there is one.
     */
    onOpenDawg(listener: (target: DawgTarget) => void): Unsubscribe;
  };

  /**
   * Phase 6, milestone 16: the Quit question, asked in a window while dawgs work (shared/away.ts).
   */
  readonly away: {
    /** Main asks the question: show it. */
    onQuitAsk(listener: (ask: QuitAsk) => void): Unsubscribe;
    /**
     * The person's answer: quit, keep the dawgs working in the menu bar, or cancel. Null when it
     * was taken; else a sentence saying why not, and the question stays.
     */
    answerQuit(answer: QuitAnswer): Promise<string | null>;
    /** The question is on screen: without this word, main asks it in a dialog of macOS's own. */
    quitShown(): Promise<void>;
    /** The question main asked and nobody answered yet, for a window that just opened. */
    pendingQuit(): Promise<QuitAsk | null>;
  };

  /** Settings → Permissions: the default mode and the rules in the settings files. */
  readonly permissions: {
    read(projectDir: string | null): Promise<PermissionSettingsState>;
    /**
     * Changes one of dawg's settings files, keeping every other key in it, and answers with the
     * new state. Rejects with a sentence for a rule that does not parse, a file that cannot be
     * parsed, or a missing project. Open sessions apply the change from their next turn.
     */
    write(input: PermissionsWriteInput): Promise<PermissionSettingsState>;
    /** Null when `rule` parses, else a sentence saying what is wrong, for checking as it is typed. */
    checkRule(rule: string): Promise<string | null>;
    /**
     * Round 8: opens the person's own `~/.dawg/settings.json` in the app macOS opens JSON with,
     * creating it as `{}` when it is missing, for editing auto mode's rules by hand.
     */
    openUserSettings(): Promise<void>;
  };

  /** Settings → Web: the search service WebSearch uses. */
  readonly web: {
    read(): Promise<WebSettingsState>;
    /**
     * Saves the choice (and a new key, in the Keychain) and hands it to the engine host:
     * sessions opened from then on offer WebSearch when a service is set. Rejects with a
     * sentence when the service lacks what it needs (a key, an address).
     */
    write(input: WebSettingsInput): Promise<WebSettingsState>;
    /** Forgets a service's stored key. When it is the service in use, web search turns off. */
    removeKey(provider: KeyedSearchProvider): Promise<WebSettingsState>;
    /** Runs one search with the given settings. Never rejects for a failed search. */
    check(input: WebCheckInput): Promise<WebCheckResult>;
  };

  /**
   * Export diagnostics (shared/diagnostics.ts): what a zip would hold, then the zip, saved where
   * the person chooses in the save panel main shows. Nothing is uploaded.
   */
  readonly diagnostics: {
    preview(request: DiagnosticsRequest): Promise<DiagnosticsPreview>;
    /** Asks where to save, then writes the zip; `{ saved: false }` when the person cancels. */
    save(input: DiagnosticsSaveInput): Promise<DiagnosticsSaveResult>;
    /** Shows a zip saved just now in Finder. Any other path rejects. */
    reveal(path: string): Promise<void>;
  };

  /**
   * Round 6: auto-update (shared/updates.ts, main/updates). Only a signed copy in Applications
   * ever checks; the state says why another never does. The channel is a desktop setting.
   */
  readonly updates: {
    state(): Promise<UpdateState>;
    /** Checks now, unless a check or a download is under way or an update is ready. */
    check(): Promise<UpdateState>;
    /** Quits and installs a downloaded update; false when none is ready. */
    restart(): Promise<boolean>;
    onState(listener: (state: UpdateState) => void): Unsubscribe;
  };

  /**
   * Round 6: the Preview pane (shared/preview.ts, main/preview). Each window has its own page per
   * session (round 9; per project before), in a view main lays over the rectangle the pane
   * reports. Nothing here opens a page by itself: offers and configured servers wait for the
   * person, and the agent's preview tools act only through `act`.
   */
  readonly preview: {
    state(page: PreviewPage): Promise<PreviewState>;
    /** Where the pane's page area is, in CSS pixels; null hides the page. One-way. */
    setBounds(page: PreviewPage, rect: PreviewRect | null): void;
    /** Opens an address. One outside this Mac resolves with a "refused" notice instead. */
    navigate(input: PreviewNavigateInput): Promise<PreviewState>;
    reload(page: PreviewPage): Promise<void>;
    back(page: PreviewPage): Promise<void>;
    forward(page: PreviewPage): Promise<void>;
    /** Developer tools for the page, in a window of their own. */
    showDevtools(page: PreviewPage): Promise<void>;
    dismissNotice(page: PreviewPage): Promise<void>;
    /** The page's console so far (the newest `PREVIEW_CONSOLE_LIMIT`). */
    console(page: PreviewPage): Promise<PreviewConsoleEntry[]>;
    clearConsole(page: PreviewPage): Promise<void>;
    /** Round 9: what the agent's preview tool asked of the session's page, done; never rejects. */
    act(input: PreviewAgentInput): Promise<PreviewActionResult>;
    /** Round 9: a still image of the page (a data URL), for while something covers it; or null. */
    still(page: PreviewPage): Promise<string | null>;
    /** Round 9: the project's cookies, storage and cache, cleared; the page reloads. */
    clearData(page: PreviewPage): Promise<void>;
    /** Round 9: shows the page at a phone's or tablet's size, or the pane's own. */
    setSize(input: PreviewSizeInput): Promise<PreviewState>;
    /** This window's pages' state as it changes. */
    onState(listener: (state: PreviewState) => void): Unsubscribe;
    /** New console lines, about ten times a second at most. */
    onConsole(listener: (event: PreviewConsoleEvent) => void): Unsubscribe;
    /** Servers commands started, confirmed by main. */
    offers(): Promise<PreviewOffer[]>;
    onOffers(listener: (offers: PreviewOffer[]) => void): Unsubscribe;
    /** A background command printed a loopback address. One-way. */
    report(candidate: PreviewCandidate): void;
    /** A background command ended. One-way. */
    taskEnded(input: PreviewTaskEnded): void;
    dismissOffer(offerId: string): Promise<void>;
    /** The project's launch files' entries, with what each needs (a worktree's own, round 9). */
    servers(input: PreviewServersInput): Promise<PreviewServersState>;
    /** A folder's servers changed (`PreviewServersState.folder`); ask `servers` again. */
    onServersChanged(listener: (folder: string) => void): Unsubscribe;
    /** Starts an entry once the person asked (never rejects for an expected failure). */
    startServer(input: PreviewServerInput): Promise<PreviewStartResult>;
    stopServer(input: PreviewServerInput): Promise<void>;
  };

  /**
   * Keybindings (shared/keybindings.ts): `~/.dawg/keybindings.json` over Claude Code's
   * `~/.claude/keybindings.json`, key by key. Main watches both files.
   */
  readonly keybindings: {
    get(): Promise<KeybindingsState>;
    /** Makes `~/.dawg/keybindings.json` from a template when it is missing, then opens it. */
    open(): Promise<KeybindingsOpenResult>;
    /**
     * Round 8, Settings → Shortcuts: saves changes to `~/.dawg/keybindings.json` (never Claude
     * Code's file) and answers the files' new state, which every window is sent too.
     */
    write(input: KeybindingsWriteInput): Promise<KeybindingsWriteResult>;
    /** Called after either file changes on disk, with the new state. */
    onChanged(listener: (state: KeybindingsState) => void): Unsubscribe;
  };

  readonly dialogs: {
    /** The native folder picker. Resolves to an absolute path, or null when cancelled. */
    chooseFolder(options?: ChooseFolderOptions): Promise<string | null>;
  };

  readonly shell: {
    /** Opens an http(s) URL in the system browser. Other schemes reject. */
    openExternal(url: string): Promise<void>;
    /**
     * Opens an agent, skill or command file (`.md` under `agents`, `skills` or `commands` of a
     * `.claude` or `.dawg` folder) in the app macOS opens Markdown with. Anything else rejects.
     */
    openConfigFile(path: string): Promise<void>;
    /** Phase 6, milestone 17: opens a dawg's home in Finder, by the dawg's id. */
    revealDawgHome(dawgId: string): Promise<void>;
  };

  /** The menu bar and the Dock menu, built in the window from the action registry. */
  readonly menu: {
    /**
     * This window's menus. Main shows them while the window has focus (the Dock menu: the window
     * that had it last). Callers send a model only when it changed, and not more often than
     * every 100 ms or so. Invalid input throws here and is never sent.
     */
    update(model: MenuModel): void;
    /**
     * The person chose an item meant for this window: run the action if it still applies. An
     * item reached with its keys arrives only when the window saw those keys first and did not
     * take them; the window then ignores it (renderer/app/commands/menu-bar.ts).
     */
    onAction(listener: (actionId: string) => void): Unsubscribe;
  };
}

// ---------------------------------------------------------------------------------------------
// Wire names (main ⇄ preload). Renderer code never uses these directly.
// ---------------------------------------------------------------------------------------------

export const IPC = {
  settingsGet: "dawg:settings:get",
  settingsUpdate: "dawg:settings:update",
  settingsChanged: "dawg:settings:changed",
  windowStateLoad: "dawg:window-state:load",
  windowStateSave: "dawg:window-state:save",
  engineConnect: "dawg:engine:connect",
  enginePort: "dawg:engine:port",
  engineRestart: "dawg:engine:restart",
  modelsList: "dawg:models:list",
  modelsStatus: "dawg:models:status",
  modelsStatusChanged: "dawg:models:status-changed",
  modelsState: "dawg:models:state",
  modelsStateChanged: "dawg:models:state-changed",
  modelsDownload: "dawg:models:download",
  modelsPauseDownload: "dawg:models:pause-download",
  modelsCancelDownload: "dawg:models:cancel-download",
  modelsDismissDownload: "dawg:models:dismiss-download",
  modelsUseExisting: "dawg:models:use-existing",
  modelsRemove: "dawg:models:remove",
  modelsStart: "dawg:models:start",
  modelsStop: "dawg:models:stop",
  modelsSetDefault: "dawg:models:set-default",
  modelsSetIdleUnload: "dawg:models:set-idle-unload",
  modelsSetHelperEnabled: "dawg:models:set-helper-enabled",
  modelsAddFile: "dawg:models:add-file",
  modelsConnectServer: "dawg:models:connect-server",
  modelsRemoveServer: "dawg:models:remove-server",
  modelsRefreshServers: "dawg:models:refresh-servers",
  workspaceTrack: "dawg:workspace:track",
  workspaceUntrack: "dawg:workspace:untrack",
  workspaceChanges: "dawg:workspace:changes",
  workspaceFileDiff: "dawg:workspace:file-diff",
  workspaceRevert: "dawg:workspace:revert",
  workspaceListDirectory: "dawg:workspace:list-directory",
  workspaceReadFile: "dawg:workspace:read-file",
  workspaceWriteFile: "dawg:workspace:write-file",
  workspaceFindFiles: "dawg:workspace:find-files",
  workspaceChanged: "dawg:workspace:changed",
  worktreesBranches: "dawg:worktrees:branches",
  worktreesCreate: "dawg:worktrees:create",
  worktreesCleanup: "dawg:worktrees:cleanup",
  terminalOpen: "dawg:terminal:open",
  terminalWrite: "dawg:terminal:write",
  terminalResize: "dawg:terminal:resize",
  terminalClose: "dawg:terminal:close",
  terminalList: "dawg:terminal:list",
  terminalData: "dawg:terminal:data",
  terminalExit: "dawg:terminal:exit",
  notificationsShow: "dawg:notifications:show",
  notificationsSetBadge: "dawg:notifications:set-badge",
  notificationsOpenSession: "dawg:notifications:open-session",
  notificationsOpenDawg: "dawg:notifications:open-dawg",
  // Phase 6, milestone 16: the Quit question.
  awayQuitAsk: "dawg:away:quit-ask",
  awayQuitAnswer: "dawg:away:quit-answer",
  awayQuitPending: "dawg:away:quit-pending",
  awayQuitShown: "dawg:away:quit-shown",
  permissionsRead: "dawg:permissions:read",
  permissionsWrite: "dawg:permissions:write",
  permissionsCheckRule: "dawg:permissions:check-rule",
  permissionsOpenUserSettings: "dawg:permissions:open-user-settings",
  webRead: "dawg:web:read",
  webWrite: "dawg:web:write",
  webRemoveKey: "dawg:web:remove-key",
  webCheck: "dawg:web:check",
  diagnosticsPreview: "dawg:diagnostics:preview",
  diagnosticsSave: "dawg:diagnostics:save",
  diagnosticsReveal: "dawg:diagnostics:reveal",
  updatesState: "dawg:updates:state",
  updatesCheck: "dawg:updates:check",
  updatesRestart: "dawg:updates:restart",
  updatesStateChanged: "dawg:updates:state-changed",
  previewState: "dawg:preview:state",
  previewSetBounds: "dawg:preview:set-bounds",
  previewNavigate: "dawg:preview:navigate",
  previewReload: "dawg:preview:reload",
  previewBack: "dawg:preview:back",
  previewForward: "dawg:preview:forward",
  previewShowDevtools: "dawg:preview:show-devtools",
  previewDismissNotice: "dawg:preview:dismiss-notice",
  previewConsole: "dawg:preview:console",
  previewClearConsole: "dawg:preview:clear-console",
  previewStateChanged: "dawg:preview:state-changed",
  previewConsoleChanged: "dawg:preview:console-changed",
  previewOffers: "dawg:preview:offers",
  previewOffersChanged: "dawg:preview:offers-changed",
  previewReport: "dawg:preview:report",
  previewTaskEnded: "dawg:preview:task-ended",
  previewDismissOffer: "dawg:preview:dismiss-offer",
  previewServers: "dawg:preview:servers",
  previewServersChanged: "dawg:preview:servers-changed",
  previewStartServer: "dawg:preview:start-server",
  previewStopServer: "dawg:preview:stop-server",
  // Round 9: the agent's preview tools, the still image, site data and sizes.
  previewAct: "dawg:preview:act",
  previewStill: "dawg:preview:still",
  previewClearData: "dawg:preview:clear-data",
  previewSetSize: "dawg:preview:set-size",
  keybindingsGet: "dawg:keybindings:get",
  keybindingsOpen: "dawg:keybindings:open",
  keybindingsWrite: "dawg:keybindings:write",
  keybindingsChanged: "dawg:keybindings:changed",
  chooseFolder: "dawg:dialogs:choose-folder",
  openExternal: "dawg:shell:open-external",
  openConfigFile: "dawg:shell:open-config-file",
  revealDawgHome: "dawg:shell:reveal-dawg-home",
  menuUpdate: "dawg:menu:update",
  menuAction: "dawg:menu:action",
  platform: "dawg:platform",
} as const;

/**
 * The `data` of the `window.postMessage` the preload uses to hand an engine port to the page.
 * The port itself is in `event.ports[0]`.
 */
export const ENGINE_PORT_MESSAGE = "dawg:engine-port";

/** The key the preload exposes its half of the bridge under: `window.dawgPreload`. */
export const PRELOAD_GLOBAL = "dawgPreload";

/** What the preload exposes through `contextBridge` (everything but the port listener). */
export type PreloadApi = Omit<DawgBridge, "engine"> & {
  readonly engine: Omit<DawgBridge["engine"], "onPort">;
};
