/**
 * Keybindings for the app (Phase 5, Part B): reads `~/.dawg/keybindings.json` and Claude Code's
 * `~/.claude/keybindings.json` with @dawg/compat (dawg's wins key by key), works out what each
 * binding does in the app, and tells every window when either file changes. Claude Code's file is
 * only read; `open()` makes and opens dawg's own.
 *
 * Both files are watched by polling their status, so a file that does not exist yet, a folder
 * made later and an editor that saves by renaming are all noticed.
 *
 * Round 8: `write()` saves Settings → Shortcuts' changes into dawg's file with @dawg/compat's
 * writer (dawg's file only, atomic, never through a link out of `~/.dawg`) and tells every
 * window at once, without waiting for the watcher.
 */
import { unwatchFile, watchFile } from "node:fs";
import {
  APP_ACTION_COMMANDS,
  appSupport,
  commandActionName,
  createKeybindingsFile,
  dawgActionId,
  editKeybindingsFile,
  type KeyBinding,
  keybindingsSources,
  keybindingsWriteProblem,
  loadKeybindings,
  SettingsWriteError,
} from "@dawg/compat";
import { IPC, type Unsubscribe } from "../shared/bridge.ts";
import {
  type AppKeybinding,
  type KeybindingOrigin,
  type KeybindingsOpenResult,
  type KeybindingsState,
  type KeybindingsWriteInput,
  KeybindingsWriteInputSchema,
  type KeybindingsWriteResult,
  type KeybindingTarget,
} from "../shared/keybindings.ts";
import type { InvokeHandler } from "./ipc-handlers.ts";
import { validateInput } from "./validate.ts";

/** How often the files' status is checked. */
export const KEYBINDINGS_POLL_MS = 500;

/** How long after a change the files are read, so a save in several writes is read once. */
export const KEYBINDINGS_SETTLE_MS = 100;

/** Calls `onChange` when the file at `path` changes; returns a function that stops watching. */
export type FileWatcher = (path: string, onChange: () => void) => () => void;

const pollFile: FileWatcher = (path, onChange) => {
  const listener = () => onChange();
  watchFile(path, { interval: KEYBINDINGS_POLL_MS, persistent: false }, listener);
  return () => unwatchFile(path, listener);
};

export interface KeybindingsServiceDeps {
  homeDir: string;
  /** Opens a file in the app macOS opens it with (`shell.openPath`). */
  openFile(path: string): Promise<void>;
  /** Default: polls the file's status. */
  watch?: FileWatcher;
  log?(message: string): void;
}

export interface KeybindingsService {
  get(): Promise<KeybindingsState>;
  open(): Promise<KeybindingsOpenResult>;
  /** Round 8: saves changes into dawg's file; a refusal comes back as `message`, not thrown. */
  write(input: KeybindingsWriteInput): Promise<KeybindingsWriteResult>;
  /** Called with the new state after either file changes. */
  onChanged(listener: (state: KeybindingsState) => void): Unsubscribe;
  /** Starts watching both files. */
  start(): void;
  close(): void;
}

function origin(binding: KeyBinding): KeybindingOrigin {
  return binding.source.origin === "claude" ? "claude" : "dawg";
}

/** What a binding does in the app. */
export function appTarget(binding: KeyBinding): {
  target: KeybindingTarget | null;
  reason: string | null;
} {
  const support = appSupport(binding);
  if (!support.applied) return { target: null, reason: support.reason };
  const action = binding.action;
  if (action === null) return { target: { kind: "unbind" }, reason: null };
  const id = dawgActionId(action) ?? APP_ACTION_COMMANDS[action];
  if (id !== undefined) return { target: { kind: "action", id }, reason: null };
  const name = commandActionName(action);
  if (name !== null) return { target: { kind: "command", name }, reason: null };
  return { target: null, reason: `The app has no ${action}.` };
}

function appBinding(binding: KeyBinding): AppKeybinding {
  return {
    context: binding.context,
    keys: binding.keys,
    chord: binding.chord.map((stroke) => ({ ...stroke })),
    action: binding.action,
    origin: origin(binding),
    path: binding.source.path,
    ...appTarget(binding),
  };
}

/** Reads both files and says what the app applies. */
export async function readKeybindingsState(homeDir: string): Promise<KeybindingsState> {
  const [resolved, writeProblem] = await Promise.all([
    loadKeybindings({ homeDir }),
    keybindingsWriteProblem(homeDir),
  ]);
  return {
    files: resolved.files.map((file) => ({
      path: file.path,
      origin: file.source.origin === "claude" ? "claude" : "dawg",
      status: file.status,
      // Round 8: whether Settings → Shortcuts can change it (dawg's file only).
      ...(file.source.origin === "claude" ? {} : { writeProblem }),
    })),
    bindings: resolved.bindings.map(appBinding),
    overridden: resolved.overridden.map(appBinding),
    problems: resolved.problems.map((problem) => ({
      path: problem.source.path,
      origin: problem.source.origin === "claude" ? "claude" : "dawg",
      context: problem.context,
      keys: problem.keys,
      message: problem.message,
    })),
  };
}

export function createKeybindingsService(deps: KeybindingsServiceDeps): KeybindingsService {
  const watch = deps.watch ?? pollFile;
  const listeners = new Set<(state: KeybindingsState) => void>();
  let stops: (() => void)[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last: string | null = null;
  let closed = false;

  async function read(): Promise<KeybindingsState> {
    const state = await readKeybindingsState(deps.homeDir);
    last = JSON.stringify(state);
    return state;
  }

  async function reload(): Promise<void> {
    timer = null;
    if (closed) return;
    const before = last;
    try {
      const state = await read();
      if (closed || JSON.stringify(state) === before) return;
      for (const listener of listeners) listener(state);
    } catch (error) {
      deps.log?.(
        `Could not read the keybindings files: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function changed(): void {
    if (closed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => void reload(), KEYBINDINGS_SETTLE_MS);
  }

  return {
    get: read,
    async write(input) {
      try {
        await editKeybindingsFile({ homeDir: deps.homeDir, edits: input.edits });
      } catch (error) {
        if (!(error instanceof SettingsWriteError)) throw error;
        return { saved: false, message: error.message, state: await read() };
      }
      // Every window hears of it now; the watcher then finds nothing new.
      const state = await read();
      if (!closed) for (const listener of listeners) listener(state);
      return { saved: true, message: null, state };
    },
    async open() {
      const result = await createKeybindingsFile(deps.homeDir);
      await deps.openFile(result.path);
      // A new file changes the state at once; the watcher would say so a moment later.
      if (result.created) changed();
      return result;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start() {
      if (closed || stops.length > 0) return;
      stops = keybindingsSources(deps.homeDir).map((source) => watch(source.path, changed));
    },
    close() {
      closed = true;
      for (const stop of stops) stop();
      stops = [];
      if (timer !== null) clearTimeout(timer);
      timer = null;
      listeners.clear();
    },
  };
}

/** The bridge's calls. Only `write` takes input, checked again here as main checks all IPC. */
export function createKeybindingsInvokeHandlers<Sender>(
  service: Pick<KeybindingsService, "get" | "open" | "write">,
): Record<string, InvokeHandler<Sender>> {
  return {
    [IPC.keybindingsGet]: async () => service.get(),
    [IPC.keybindingsOpen]: async () => service.open(),
    [IPC.keybindingsWrite]: async (_sender, args) =>
      service.write(validateInput(KeybindingsWriteInputSchema, args[0], "keybindings change")),
  };
}
