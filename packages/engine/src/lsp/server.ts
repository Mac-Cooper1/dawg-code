/**
 * One language server process for one project (Phase 5 spec, "Notebook editing and LSP
 * diagnostics"), spoken to as the Language Server Protocol specifies: `initialize`, the files
 * dawg's tools touch opened and kept in step, their problems as the server publishes (or, where
 * it offers, answers) them, and the requests the LSP tool makes.
 *
 * It starts when first needed and runs as a program with arguments, never through a shell, in
 * the project's folder, in a process group of its own so that stopping it stops everything it
 * started. When it exits on its own it is started again on the next need, after a wait that
 * doubles each time, a few times at most; then it stays failed. What it may hold in dawg is
 * bounded: open files, the problems kept per file and in all, and its last words on stderr.
 *
 * The server never changes files: a request to apply edits is refused.
 *
 * Round 9: a server that declares notebook document sync for Jupyter notebooks is sent a
 * notebook's cells as LSP 3.17 describes (./notebook.ts), each cell a text document of its own
 * whose problems are kept like a file's. A failed server can be started again by hand (`reset`).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clip } from "../pull-request/shared.ts";
import { groupAlive, signalGroup, trackGroup, untrackGroup } from "../tools/exec/process.ts";
import {
  FrameError,
  FrameReader,
  RPC_CLOSED,
  RPC_METHOD_NOT_FOUND,
  RpcConnection,
  RpcError,
} from "./jsonrpc.ts";
import {
  type CellIdentity,
  cellListChange,
  JUPYTER_NOTEBOOK,
  MAX_NOTEBOOK_CELLS,
  type NotebookCellText,
  type NotebookText,
  notebookSaveWanted,
  notebookSyncLanguages,
} from "./notebook.ts";

/** Files open in one server at once; the one used longest ago is closed for another. */
const MAX_OPEN_FILES = 64;
/** Files whose problems are kept, and problems kept per file. */
const MAX_DIAGNOSTIC_FILES = 1000;
const MAX_DIAGNOSTICS_PER_FILE = 500;
/** A file larger than this is not sent to the server (its text would be held there and here). */
export const MAX_SYNCED_CHARS = 4 * 1024 * 1024;
/** What is kept of the server's stderr, for saying why it failed. */
const STDERR_CHARS = 4000;
/** After the first report of a file's problems, how long to wait for a second one. */
const QUIET_MS = 250;
/** The longest wait before starting again after a crash. */
const MAX_BACKOFF_MS = 30_000;
/** Round 9: notebooks open in one server at once; the one used longest ago is closed. */
const MAX_OPEN_NOTEBOOKS = 8;
/** Review (round 9): a notebook's cells asked about at once, for problems. */
const PULL_AT_ONCE = 16;

/** Runs `work` on every item, at most `limit` at a time, keeping the order of the results. */
async function inBatches<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

export interface ServerSpec {
  /** Its name, for people: "gopls", or a plugin's name for its server. */
  name: string;
  /** The program, absolute. */
  command: string;
  args: readonly string[];
  /** Its whole environment (./env.ts). */
  env: Readonly<Record<string, string>>;
  /** The project's folder: its working directory and the workspace it is told about. */
  root: string;
  /** File extension (lower case, with its dot) to LSP language id. */
  languages: Readonly<Record<string, string>>;
  initializationOptions?: unknown;
  /** Sent after `initialized`, and the answer to `workspace/configuration`. */
  settings?: unknown;
  startupTimeoutMs: number;
  requestTimeoutMs: number;
  shutdownTimeoutMs: number;
  restartOnCrash: boolean;
  /** Starts after crashes, at most; then it stays failed. */
  maxRestarts: number;
  /** The first wait before starting again after a crash; it doubles each time. */
  restartBackoffMs: number;
  /**
   * Review (round 9): asked before every start of the process, a restart after a crash included;
   * false (or a throw) and it is not started, and waits for the next need as if never started.
   */
  mayStart?: () => Promise<boolean>;
}

/** Review (round 9): why a server whose consent no longer holds was not started. */
export const NOT_APPROVED =
  "It was not started: it waits for your approval for this project (its program or its plugin changed since you approved it, or its plugin was turned off).";

/**
 * idle: not started yet, or stopped after idling (starts on the next need); starting; running;
 * crashed: exited on its own, starts again on a need after its wait; failed: will not start
 * again; stopped: for good (the engine or its last session closed).
 */
export type ServerState = "idle" | "starting" | "running" | "crashed" | "failed" | "stopped";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

/** One problem as a server reports it, checked enough to use. */
export interface LspDiagnostic {
  range: LspRange;
  /** 1 error, 2 warning, 3 information, 4 hint; absent means the client decides. */
  severity: number | null;
  code: string | null;
  source: string | null;
  message: string;
}

interface OpenFile {
  uri: string;
  version: number;
  hash: string;
  /** The problems the server reported for this text, once it has. */
  diagnostics: LspDiagnostic[] | null;
}

/** Round 9: one cell of an open notebook, a text document of its own in the server. */
interface OpenCell extends CellIdentity {
  label: string;
  uri: string;
  version: number;
  hash: string;
  diagnostics: LspDiagnostic[] | null;
}

interface OpenNotebook {
  uri: string;
  version: number;
  cells: OpenCell[];
}

/** Round 9: the problems a server reported in one cell of a notebook. */
export interface CellDiagnostics {
  /**
   * Review (round 9): the cell as the server has it (its document's URI), the same from one
   * version of the notebook to the next while the cell is kept; problems are compared by it.
   */
  id: string;
  /** The cell's name in Read and NotebookEdit. */
  label: string;
  text: string;
  items: LspDiagnostic[];
}

interface Published {
  seq: number;
  version: number | null;
  items: LspDiagnostic[];
}

export function fileUri(filePath: string): string {
  return pathToFileURL(filePath).href;
}

export function textHash(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function position(value: unknown): LspPosition | null {
  if (!isObject(value)) return null;
  const { line, character } = value;
  if (typeof line !== "number" || typeof character !== "number") return null;
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) {
    return null;
  }
  return { line, character };
}

export function range(value: unknown): LspRange | null {
  if (!isObject(value)) return null;
  const start = position(value.start);
  const end = position(value.end);
  return start === null || end === null ? null : { start, end };
}

/** The diagnostics a server sent, those that make sense; at most a file's worth. */
export function readDiagnostics(value: unknown): LspDiagnostic[] {
  if (!Array.isArray(value)) return [];
  const out: LspDiagnostic[] = [];
  for (const item of value) {
    if (out.length >= MAX_DIAGNOSTICS_PER_FILE) break;
    if (!isObject(item) || typeof item.message !== "string") continue;
    const where = range(item.range);
    if (where === null) continue;
    const severity =
      typeof item.severity === "number" && [1, 2, 3, 4].includes(item.severity)
        ? item.severity
        : null;
    const code =
      typeof item.code === "string" || typeof item.code === "number" ? String(item.code) : null;
    out.push({
      range: where,
      severity,
      code: code === null ? null : code.slice(0, 100),
      source: typeof item.source === "string" ? item.source.slice(0, 100) : null,
      // Kept whole enough to compare; cut again where shown.
      message: item.message.slice(0, 2000),
    });
  }
  return out;
}

/** The value at a dotted section of the settings (`workspace/configuration`). */
function section(settings: unknown, name: unknown): unknown {
  if (typeof name !== "string" || name === "") return settings ?? null;
  let value: unknown = settings;
  for (const part of name.split(".")) {
    if (!isObject(value) || !Object.hasOwn(value, part)) return null;
    value = value[part];
  }
  return value ?? null;
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) return `it was ended by ${signal}`;
  return `it exited with code ${code ?? "unknown"}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const CLIENT_CAPABILITIES = {
  general: { positionEncodings: ["utf-16"] },
  workspace: {
    configuration: true,
    workspaceFolders: true,
    didChangeConfiguration: { dynamicRegistration: false },
    symbol: { dynamicRegistration: false },
    applyEdit: false,
  },
  window: { workDoneProgress: false, showMessage: {} },
  textDocument: {
    synchronization: {
      dynamicRegistration: false,
      didSave: true,
      willSave: false,
      willSaveWaitUntil: false,
    },
    publishDiagnostics: { relatedInformation: false, versionSupport: true },
    diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
    hover: { dynamicRegistration: false, contentFormat: ["markdown", "plaintext"] },
    definition: { dynamicRegistration: false, linkSupport: true },
    implementation: { dynamicRegistration: false, linkSupport: true },
    references: { dynamicRegistration: false },
    documentSymbol: { dynamicRegistration: false, hierarchicalDocumentSymbolSupport: true },
    callHierarchy: { dynamicRegistration: false },
  },
  // Round 9: notebooks are sent as notebook documents to servers that ask for them.
  notebookDocument: {
    synchronization: { dynamicRegistration: false, executionSummarySupport: false },
  },
};

export class LanguageServer {
  readonly spec: ServerSpec;
  #state: ServerState = "idle";
  /** Times it exited on its own or would not start. */
  #failures = 0;
  #retryAt = 0;
  #failure: string | null = null;
  /** Bumped whenever a process is started or let go, so a late event of an old one is ignored. */
  #generation = 0;
  #child: ChildProcess | null = null;
  #exited: Promise<void> = Promise.resolve();
  #rpc: RpcConnection | null = null;
  #starting: Promise<boolean> | null = null;
  #capabilities: Record<string, unknown> = {};
  #stderr = "";
  readonly #files = new Map<string, OpenFile>();
  readonly #published = new Map<string, Published>();
  /** Round 9: open notebooks by URI, and their cells by cell URI. */
  readonly #notebooks = new Map<string, OpenNotebook>();
  readonly #cells = new Map<string, OpenCell>();
  /** Round 9: numbers cell URIs, so a cell sent again is a new document. */
  #cellCount = 0;
  #seq = 0;
  readonly #listeners = new Set<(uri: string) => void>();
  #lastUsed = Date.now();
  readonly #now: () => number;

  constructor(spec: ServerSpec, options: { now?: () => number } = {}) {
    this.spec = spec;
    this.#now = options.now ?? Date.now;
  }

  get state(): ServerState {
    return this.#state;
  }

  /** Why it failed or last crashed, for people. */
  get failure(): string | null {
    return this.#failure;
  }

  get lastUsed(): number {
    return this.#lastUsed;
  }

  get capabilities(): Readonly<Record<string, unknown>> {
    return this.#capabilities;
  }

  /** The language id of a file it handles, or null. */
  languageOf(filePath: string): string | null {
    return this.spec.languages[path.extname(filePath).toLowerCase()] ?? null;
  }

  /**
   * Running, or started now, waiting at most until `deadline` (a time). A server still starting
   * when the wait ends keeps starting. False when it cannot run now.
   */
  async ready(deadline: number, signal?: AbortSignal): Promise<boolean> {
    this.#lastUsed = this.#now();
    if (this.#state === "running") return true;
    if (this.#state === "failed" || this.#state === "stopped") return false;
    if (this.#state === "crashed" && this.#now() < this.#retryAt) return false;
    // Join a start in progress; otherwise start (a finished start's promise is not reused).
    if (this.#state !== "starting" || this.#starting === null) this.#starting = this.#launch();
    const starting = this.#starting;
    const wait = Math.max(0, deadline - this.#now());
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = await Promise.race([
      starting,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), wait);
        timer.unref?.();
        onAbort = () => resolve(false);
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    // Read again: the state may have changed while waiting.
    return outcome && this.state === "running";
  }

  /**
   * Opens a file in the server with this text, or brings the open one up to it. Returns where the
   * server's reports stood just before, to wait for the next one. Null when it cannot be sent.
   */
  sync(
    filePath: string,
    text: string,
  ): { uri: string; version: number; seq: number; changed: boolean } | null {
    const rpc = this.#rpc;
    const languageId = this.languageOf(filePath);
    if (rpc === null || this.#state !== "running" || languageId === null) return null;
    if (text.length > MAX_SYNCED_CHARS) return null;
    this.#lastUsed = this.#now();
    const uri = fileUri(filePath);
    const hash = textHash(text);
    const seq = this.#seq;
    const open = this.#files.get(uri);
    if (open === undefined) {
      if (this.#files.size >= MAX_OPEN_FILES) this.#closeOldest();
      this.#files.set(uri, { uri, version: 1, hash, diagnostics: null });
      rpc.notify("textDocument/didOpen", { textDocument: { uri, languageId, version: 1, text } });
      return { uri, version: 1, seq, changed: true };
    }
    // Most recently used last, so the oldest is first to close.
    this.#files.delete(uri);
    this.#files.set(uri, open);
    if (open.hash === hash) return { uri, version: open.version, seq, changed: false };
    open.version += 1;
    open.hash = hash;
    open.diagnostics = null;
    rpc.notify("textDocument/didChange", {
      textDocument: { uri, version: open.version },
      contentChanges: [{ text }],
    });
    return { uri, version: open.version, seq, changed: true };
  }

  /** Tells the server the file was written, when it asked to be told. */
  saved(filePath: string, text: string): void {
    const rpc = this.#rpc;
    if (rpc === null || this.#state !== "running") return;
    const sync = this.#capabilities.textDocumentSync;
    const save = isObject(sync) ? sync.save : undefined;
    if (save === undefined || save === false) return;
    const includeText = isObject(save) && save.includeText === true;
    rpc.notify("textDocument/didSave", {
      textDocument: { uri: fileUri(filePath) },
      ...(includeText ? { text } : {}),
    });
  }

  /** The problems already reported for exactly this text of the file, or null. */
  known(filePath: string, text: string): LspDiagnostic[] | null {
    const open = this.#files.get(fileUri(filePath));
    if (open === undefined || open.hash !== textHash(text)) return null;
    return open.diagnostics;
  }

  /**
   * The file's problems with this text: synced, then asked for (when the server answers such
   * requests) or waited for until `deadline`. Null when none came in time. `saved: false` for a
   * text that is not the file's on disk.
   */
  async diagnostics(
    filePath: string,
    text: string,
    deadline: number,
    signal?: AbortSignal,
    options: { saved?: boolean } = {},
  ): Promise<LspDiagnostic[] | null> {
    const synced = this.sync(filePath, text);
    if (synced === null) return null;
    // Only the text on disk is "saved"; an earlier text asked about is not.
    if (synced.changed && options.saved !== false) this.saved(filePath, text);
    else {
      const known = this.known(filePath, text);
      if (known !== null) return known;
    }
    if (this.#capabilities.diagnosticProvider !== undefined) {
      try {
        const result = await this.request(
          "textDocument/diagnostic",
          { textDocument: { uri: synced.uri } },
          { signal, timeoutMs: Math.max(1, deadline - this.#now()) },
        );
        if (isObject(result) && result.kind === "full") {
          const items = readDiagnostics(result.items);
          const open = this.#files.get(synced.uri);
          if (open !== undefined && open.version === synced.version) open.diagnostics = items;
          return items;
        }
        if (isObject(result) && result.kind === "unchanged") return this.known(filePath, text);
      } catch {
        // Fall back to what the server publishes.
      }
    }
    const published = await this.#waitPublished(
      synced.uri,
      synced.seq,
      synced.version,
      deadline,
      signal,
    );
    return published?.items ?? null;
  }

  /**
   * Round 9: which of a notebook's cells this server takes as notebook documents: the languages
   * (null for all), or null when it does not take Jupyter notebooks that way.
   */
  notebookSync(filePath: string): { languages: ReadonlySet<string> | null } | null {
    if (this.#state !== "running") return null;
    return notebookSyncLanguages(this.#capabilities, filePath);
  }

  /** The cells of a notebook this server is sent, or null when it takes none of them. */
  #cellsFor(filePath: string, notebook: NotebookText): NotebookCellText[] | null {
    const sync = this.notebookSync(filePath);
    if (sync === null) return null;
    const cells = notebook.cells.filter(
      (cell) => sync.languages === null || sync.languages.has(cell.language),
    );
    if (cells.length > MAX_NOTEBOOK_CELLS) return null;
    let chars = 0;
    for (const cell of cells) chars += cell.text.length;
    return chars > MAX_SYNCED_CHARS ? null : cells;
  }

  #cellUri(filePath: string): string {
    this.#cellCount += 1;
    // The scheme editors use for notebook cells, which servers that sync notebooks expect.
    return `${fileUri(filePath).replace(/^file:/, "vscode-notebook-cell:")}#c${this.#cellCount}`;
  }

  /**
   * Round 9: opens a notebook in the server as a notebook document, or brings the open one up to
   * these cells with one `notebookDocument/didChange`. Returns where the server's reports stood
   * before, the cells now open, and those whose problems are to be asked again. Null when the
   * server does not take the notebook.
   */
  syncNotebook(
    filePath: string,
    notebook: NotebookText,
  ): { seq: number; cells: readonly OpenCell[]; changed: readonly OpenCell[] } | null {
    const rpc = this.#rpc;
    const wanted = this.#cellsFor(filePath, notebook);
    if (rpc === null || wanted === null) return null;
    this.#lastUsed = this.#now();
    const uri = fileUri(filePath);
    const seq = this.#seq;
    const fresh = (cell: NotebookCellText): OpenCell => ({
      key: cell.key,
      kind: cell.kind,
      language: cell.language,
      label: cell.label,
      uri: this.#cellUri(filePath),
      version: 1,
      hash: textHash(cell.text),
      diagnostics: null,
    });
    const item = (cell: OpenCell, text: string) => ({
      uri: cell.uri,
      languageId: cell.language,
      version: cell.version,
      text,
    });
    const open = this.#notebooks.get(uri);
    if (open === undefined) {
      if (this.#notebooks.size >= MAX_OPEN_NOTEBOOKS) this.#closeOldestNotebook();
      const cells = wanted.map(fresh);
      this.#notebooks.set(uri, { uri, version: 1, cells });
      for (const cell of cells) this.#cells.set(cell.uri, cell);
      rpc.notify("notebookDocument/didOpen", {
        notebookDocument: {
          uri,
          notebookType: JUPYTER_NOTEBOOK,
          version: 1,
          cells: cells.map((cell) => ({ kind: cell.kind, document: cell.uri })),
        },
        cellTextDocuments: cells.map((cell, i) => item(cell, wanted[i]?.text ?? "")),
      });
      return { seq, cells, changed: cells };
    }
    // Most recently used last, so the oldest is first to close.
    this.#notebooks.delete(uri);
    this.#notebooks.set(uri, open);
    const span = cellListChange(open.cells, wanted);
    const removed = open.cells.slice(span.start, span.start + span.deleteCount);
    const insertedText = wanted.slice(span.start, span.start + span.insertCount);
    const inserted = insertedText.map(fresh);
    const changed: OpenCell[] = [...inserted];
    const textContent: unknown[] = [];
    const kept = (cell: OpenCell, now: NotebookCellText | undefined) => {
      const text = now?.text ?? "";
      // A cell without an id of its own may have moved (its label) or been edited (its key).
      if (now !== undefined) {
        cell.key = now.key;
        cell.label = now.label;
      }
      const hash = textHash(text);
      if (cell.hash === hash) return;
      cell.version += 1;
      cell.hash = hash;
      cell.diagnostics = null;
      changed.push(cell);
      textContent.push({
        document: { uri: cell.uri, version: cell.version },
        changes: [{ text }],
      });
    };
    for (let i = 0; i < span.start; i++) {
      kept(open.cells[i] as OpenCell, wanted[i]);
    }
    for (let i = 0; i < span.endKept; i++) {
      kept(
        open.cells[open.cells.length - span.endKept + i] as OpenCell,
        wanted[wanted.length - span.endKept + i],
      );
    }
    const cells = [
      ...open.cells.slice(0, span.start),
      ...inserted,
      ...open.cells.slice(open.cells.length - span.endKept),
    ];
    const structural = span.deleteCount > 0 || span.insertCount > 0;
    if (!structural && textContent.length === 0) return { seq, cells, changed: [] };
    open.version += 1;
    open.cells = cells;
    for (const cell of removed) {
      this.#cells.delete(cell.uri);
      this.#published.delete(cell.uri);
    }
    for (const cell of inserted) this.#cells.set(cell.uri, cell);
    rpc.notify("notebookDocument/didChange", {
      notebookDocument: { uri, version: open.version },
      change: {
        cells: {
          ...(structural
            ? {
                structure: {
                  array: {
                    start: span.start,
                    deleteCount: span.deleteCount,
                    cells: inserted.map((cell) => ({ kind: cell.kind, document: cell.uri })),
                  },
                  didOpen: inserted.map((cell, i) => item(cell, insertedText[i]?.text ?? "")),
                  didClose: removed.map((cell) => ({ uri: cell.uri })),
                },
              }
            : {}),
          ...(textContent.length > 0 ? { textContent } : {}),
        },
      },
    });
    return { seq, cells, changed };
  }

  /**
   * Round 9: the problems already reported for exactly these cells of an open notebook, or null.
   * Cells are matched by key and text.
   */
  knownNotebook(filePath: string, notebook: NotebookText): CellDiagnostics[] | null {
    const open = this.#notebooks.get(fileUri(filePath));
    const wanted = this.#cellsFor(filePath, notebook);
    if (open === undefined || wanted === null || wanted.length !== open.cells.length) return null;
    const out: CellDiagnostics[] = [];
    for (const [i, cell] of open.cells.entries()) {
      const text = wanted[i] as NotebookCellText;
      if (cell.key !== text.key || cell.hash !== textHash(text.text)) return null;
      if (cell.diagnostics === null) return null;
      out.push({ id: cell.uri, label: cell.label, text: text.text, items: cell.diagnostics });
    }
    return out;
  }

  /**
   * Round 9: a notebook's problems with these cells: synced, then asked for or waited for until
   * `deadline`, cell by cell. Null when a changed cell's report did not come in time. A cell the
   * edit did not change keeps what was reported for it (none, if nothing was).
   */
  async notebookDiagnostics(
    filePath: string,
    notebook: NotebookText,
    deadline: number,
    signal?: AbortSignal,
    options: { saved?: boolean } = {},
  ): Promise<CellDiagnostics[] | null> {
    const synced = this.syncNotebook(filePath, notebook);
    if (synced === null) return null;
    const uri = fileUri(filePath);
    if (
      synced.changed.length > 0 &&
      options.saved !== false &&
      notebookSaveWanted(this.#capabilities)
    ) {
      this.#rpc?.notify("notebookDocument/didSave", { notebookDocument: { uri } });
    }
    const pull = this.#capabilities.diagnosticProvider !== undefined;
    // Every cell not reported on yet is waited for: one the edit changed must be reported in
    // time, while one it did not change and the server has not reported yet counts as clean
    // once the wait is over.
    const changed = new Set(synced.changed);
    const waited = synced.cells.filter((cell) => changed.has(cell) || cell.diagnostics === null);
    // Review (round 9): at most `PULL_AT_ONCE` cells are asked about at a time, so a long
    // notebook stays well within the requests a server may have waiting (`MAX_PENDING`).
    const results = await inBatches(waited, PULL_AT_ONCE, async (cell): Promise<boolean> => {
      if (cell.diagnostics !== null) return true;
      if (pull) {
        try {
          const result = await this.request(
            "textDocument/diagnostic",
            { textDocument: { uri: cell.uri } },
            { signal, timeoutMs: Math.max(1, deadline - this.#now()) },
          );
          if (isObject(result) && result.kind === "full") {
            cell.diagnostics = readDiagnostics(result.items);
            return true;
          }
        } catch {
          // Fall back to what the server publishes.
        }
      }
      const published = await this.#waitPublished(
        cell.uri,
        synced.seq,
        cell.version,
        deadline,
        signal,
      );
      if (published === null) {
        if (changed.has(cell)) return false;
        // Review (round 9): an unchanged cell the server said nothing about is taken as
        // clean, and remembered so, so it is not waited for again.
        if (cell.diagnostics === null) cell.diagnostics = [];
        return true;
      }
      if (cell.diagnostics === null) cell.diagnostics = published.items;
      return true;
    });
    if (results.includes(false)) return null;
    const texts = new Map(notebook.cells.map((cell) => [cell.key, cell.text] as const));
    return synced.cells.map((cell) => ({
      id: cell.uri,
      label: cell.label,
      text: texts.get(cell.key) ?? "",
      items: cell.diagnostics ?? [],
    }));
  }

  /**
   * Round 9: lets a failed (or crashed) server start again, as if new: its count of crashes and
   * its last failure are forgotten. It starts on the next need, or now with `ready`. Consent is
   * the caller's to check first (./manager.ts). False when it is running, starting or stopped
   * for good.
   */
  reset(): boolean {
    if (this.#state !== "failed" && this.#state !== "crashed" && this.#state !== "idle") {
      return false;
    }
    this.#failures = 0;
    this.#failure = null;
    this.#retryAt = 0;
    this.#state = "idle";
    return true;
  }

  /** A request to the running server. Rejects with `RpcError` when it is not running. */
  request(
    method: string,
    params: unknown,
    options: { signal?: AbortSignal | undefined; timeoutMs?: number } = {},
  ): Promise<unknown> {
    const rpc = this.#rpc;
    if (rpc === null || this.#state !== "running") {
      return Promise.reject(new RpcError(RPC_CLOSED, "The language server is not running."));
    }
    this.#lastUsed = this.#now();
    return rpc.request(method, params, {
      timeoutMs: options.timeoutMs ?? this.spec.requestTimeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  /**
   * Stops the process: LSP's `shutdown` and `exit`, then signals to its group for whatever is
   * left. `idle`: it may start again on the next need; otherwise it is stopped for good.
   */
  async stop(options: { idle?: boolean } = {}): Promise<void> {
    const wasRunning = this.#state === "running";
    // The generation stays: the process still answers `shutdown`. Its exit is expected now, which
    // the state says (`#failed` leaves a stopped or idle server alone).
    const child = this.#child;
    const rpc = this.#rpc;
    const exited = this.#exited;
    this.#child = null;
    this.#rpc = null;
    this.#starting = null;
    this.#files.clear();
    this.#published.clear();
    this.#notebooks.clear();
    this.#cells.clear();
    if (options.idle === true && this.#state !== "failed" && this.#state !== "stopped") {
      this.#state = "idle";
    } else if (this.#state !== "failed") {
      this.#state = "stopped";
    }
    if (child === null) return;
    if (rpc !== null && wasRunning) {
      await rpc
        .request("shutdown", null, { timeoutMs: this.spec.shutdownTimeoutMs })
        .catch(() => {});
      rpc.notify("exit", null);
    }
    rpc?.close("The language server was stopped.");
    child.stdin?.end();
    await this.#endGroup(child, exited, 1000);
  }

  async #endGroup(child: ChildProcess, exited: Promise<void>, graceMs: number): Promise<void> {
    const pid = child.pid;
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      });
    await Promise.race([exited, wait(graceMs)]);
    if (pid === undefined) return;
    if (groupAlive(pid)) {
      signalGroup(pid, "SIGTERM");
      await Promise.race([exited, wait(graceMs)]);
      if (groupAlive(pid)) signalGroup(pid, "SIGKILL");
    }
    untrackGroup(pid);
  }

  async #launch(): Promise<boolean> {
    const generation = ++this.#generation;
    this.#state = "starting";
    this.#capabilities = {};
    this.#stderr = "";
    const { spec } = this;
    if (spec.mayStart !== undefined) {
      const may = await spec.mayStart().catch(() => false);
      // Stopped, or started anew, while consent was looked at.
      if (generation !== this.#generation || this.#state !== "starting") return false;
      if (!may) {
        this.#state = "idle";
        this.#starting = null;
        this.#failure = NOT_APPROVED;
        return false;
      }
    }
    let child: ChildProcess;
    try {
      child = spawn(spec.command, [...spec.args], {
        cwd: spec.root,
        env: { ...spec.env },
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this.#failed(generation, `It could not be started: ${errorText(error)}.`, true);
      return false;
    }
    this.#child = child;
    if (child.pid !== undefined) trackGroup(child.pid);
    const reader = new FrameReader();
    const rpc = new RpcConnection(
      (bytes) => {
        if (child.stdin === null || !child.stdin.writable) throw new Error("Its input is closed.");
        child.stdin.write(bytes);
      },
      {
        notification: (method, params) => this.#notification(method, params),
        request: (method, params) => this.#serverRequest(method, params),
      },
    );
    this.#rpc = rpc;
    this.#exited = new Promise<void>((resolve) => {
      child.once("error", (error) => {
        const missing = (error as NodeJS.ErrnoException).code;
        this.#failed(
          generation,
          `It could not be started: ${error.message}.`,
          missing === "ENOENT" || missing === "EACCES",
        );
        resolve();
      });
      child.once("exit", (code, signal) => {
        this.#failed(generation, `It stopped: ${describeExit(code, signal)}.`, false);
        resolve();
      });
    });
    child.stdin?.on("error", () => {
      // EPIPE once it is gone; its exit says what happened.
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (generation !== this.#generation) return;
      let messages: unknown[];
      try {
        messages = reader.push(chunk);
      } catch (error) {
        const why = error instanceof FrameError ? error.message : errorText(error);
        this.#failed(generation, `It sent something that is not LSP (${why}).`, false);
        if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
        return;
      }
      for (const message of messages) rpc.receive(message);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-STDERR_CHARS);
    });
    try {
      const result = await rpc.request(
        "initialize",
        {
          processId: process.pid,
          clientInfo: { name: "dawg" },
          rootUri: fileUri(spec.root),
          rootPath: spec.root,
          workspaceFolders: [{ uri: fileUri(spec.root), name: path.basename(spec.root) }],
          capabilities: CLIENT_CAPABILITIES,
          ...(spec.initializationOptions === undefined
            ? {}
            : { initializationOptions: spec.initializationOptions }),
        },
        { timeoutMs: spec.startupTimeoutMs },
      );
      // Stopped, or started again, while it was starting.
      if (generation !== this.#generation || this.#state !== "starting") return false;
      this.#capabilities =
        isObject(result) && isObject(result.capabilities) ? result.capabilities : {};
      rpc.notify("initialized", {});
      if (spec.settings !== undefined) {
        rpc.notify("workspace/didChangeConfiguration", { settings: spec.settings });
      }
      this.#state = "running";
      this.#starting = null;
      return true;
    } catch (error) {
      if (generation !== this.#generation) return false;
      this.#failed(generation, `It did not start: ${errorText(error)}`, false);
      if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
      return false;
    }
  }

  /** The process ended or would not start: crashed (to start again later) or failed for good. */
  #failed(generation: number, why: string, final: boolean): void {
    if (generation !== this.#generation) return;
    if (this.#state === "stopped" || this.#state === "idle") return;
    this.#generation += 1;
    const child = this.#child;
    this.#child = null;
    this.#rpc?.close(why);
    this.#rpc = null;
    this.#starting = null;
    this.#files.clear();
    this.#published.clear();
    this.#notebooks.clear();
    this.#cells.clear();
    this.#failures += 1;
    const tail = this.#stderr.trim().split("\n").slice(-3).join("\n").trim();
    // Review (round 9): what the server printed is untrusted, and is shown to people and the
    // model: one plain line, without control, direction or invisible characters.
    this.#failure = clip(tail === "" ? why : `${why} It said: ${tail.slice(-600)}`, 1000);
    const spec = this.spec;
    if (final || !spec.restartOnCrash || this.#failures > spec.maxRestarts) {
      this.#state = "failed";
    } else {
      this.#state = "crashed";
      const wait = Math.min(spec.restartBackoffMs * 2 ** (this.#failures - 1), MAX_BACKOFF_MS);
      this.#retryAt = this.#now() + wait;
    }
    // Whatever it started may still run.
    if (child?.pid !== undefined) {
      const pid = child.pid;
      if (groupAlive(pid)) signalGroup(pid, "SIGKILL");
      untrackGroup(pid);
    }
    for (const listener of this.#listeners) listener("");
  }

  #closeOldest(): void {
    const oldest = this.#files.keys().next();
    if (oldest.done === true) return;
    const uri = oldest.value;
    this.#files.delete(uri);
    this.#published.delete(uri);
    this.#rpc?.notify("textDocument/didClose", { textDocument: { uri } });
  }

  #closeOldestNotebook(): void {
    const oldest = this.#notebooks.values().next();
    if (oldest.done === true) return;
    const notebook = oldest.value;
    this.#notebooks.delete(notebook.uri);
    for (const cell of notebook.cells) {
      this.#cells.delete(cell.uri);
      this.#published.delete(cell.uri);
    }
    this.#rpc?.notify("notebookDocument/didClose", {
      notebookDocument: { uri: notebook.uri },
      cellTextDocuments: notebook.cells.map((cell) => ({ uri: cell.uri })),
    });
  }

  #notification(method: string, params: unknown): void {
    if (method !== "textDocument/publishDiagnostics" || !isObject(params)) return;
    const { uri } = params;
    if (typeof uri !== "string") return;
    const version = typeof params.version === "number" ? params.version : null;
    const items = readDiagnostics(params.diagnostics);
    this.#seq += 1;
    this.#published.delete(uri);
    this.#published.set(uri, { seq: this.#seq, version, items });
    if (this.#published.size > MAX_DIAGNOSTIC_FILES) {
      const first = this.#published.keys().next();
      if (first.done !== true) this.#published.delete(first.value);
    }
    const open = this.#files.get(uri) ?? this.#cells.get(uri);
    if (open !== undefined && (version === null || version === open.version)) {
      open.diagnostics = items;
    }
    for (const listener of this.#listeners) listener(uri);
  }

  #serverRequest(method: string, params: unknown): unknown {
    switch (method) {
      case "workspace/configuration": {
        const items = isObject(params) && Array.isArray(params.items) ? params.items : [];
        return items.map((item) =>
          section(this.spec.settings, isObject(item) ? item.section : undefined),
        );
      }
      case "workspace/workspaceFolders":
        return [{ uri: fileUri(this.spec.root), name: path.basename(this.spec.root) }];
      case "workspace/applyEdit":
        // dawg's tools change files, with the person's permission; a server never does.
        return { applied: false, failureReason: "dawg does not let language servers edit files." };
      case "client/registerCapability":
      case "client/unregisterCapability":
      case "window/workDoneProgress/create":
      case "window/showMessageRequest":
      case "workspace/diagnostic/refresh":
      case "workspace/semanticTokens/refresh":
      case "workspace/inlayHint/refresh":
      case "workspace/inlineValue/refresh":
      case "workspace/codeLens/refresh":
        return null;
      default:
        throw new RpcError(RPC_METHOD_NOT_FOUND, `dawg does not handle ${method}.`);
    }
  }

  /** Waits for a report of `uri`'s problems newer than `seq`, then a moment for a second. */
  #waitPublished(
    uri: string,
    seq: number,
    version: number,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<Published | null> {
    return new Promise((resolve) => {
      let found: Published | null = null;
      let quiet: NodeJS.Timeout | null = null;
      const finish = () => {
        clearTimeout(overall);
        if (quiet !== null) clearTimeout(quiet);
        this.#listeners.delete(listener);
        signal?.removeEventListener("abort", finish);
        resolve(found);
      };
      const check = () => {
        const entry = this.#published.get(uri);
        if (entry === undefined || entry.seq <= seq) return;
        if (entry.version !== null && entry.version !== version) {
          // A report for a later text: this text's will not come, or no longer matters.
          if (entry.version > version) finish();
          return;
        }
        found = entry;
        if (quiet !== null) clearTimeout(quiet);
        quiet = setTimeout(finish, Math.max(0, Math.min(QUIET_MS, deadline - this.#now())));
      };
      const listener = (changed: string) => {
        // "" when the server went away: nothing more will come.
        if (changed === "") finish();
        else if (changed === uri) check();
      };
      const overall = setTimeout(finish, Math.max(0, deadline - this.#now()));
      overall.unref?.();
      this.#listeners.add(listener);
      signal?.addEventListener("abort", finish, { once: true });
      check();
    });
  }
}
