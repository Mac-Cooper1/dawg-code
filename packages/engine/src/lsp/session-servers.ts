/**
 * One session's view of its project's language servers (./manager.ts), as the file tools use it
 * (./types.ts): which server handles a file, starting it when a file of its language is read or
 * edited, the problems an edit brought, and the LSP tool's requests.
 *
 * Every wait is bounded and nothing here throws to a tool: a server that is missing, waiting for
 * approval, starting slowly or failing leaves the tool's result as it would be without one.
 *
 * Round 9:
 * - A file type goes to the first installed server that claims it (./claims.ts), whether or not
 *   it may run yet; another server never stands in for it.
 * - Whether the session offers the LSP tool follows the person's consent while it is open: the
 *   manager calls back when consent changes, and the session runtime adds or removes the tool.
 * - A notebook goes to the server that claims `.ipynb`, else to the first that handles its
 *   language (a Python notebook to a Python server). When that server declares notebook sync its
 *   cells go as a notebook document (./notebook.ts); otherwise a server claiming `.ipynb` keeps
 *   getting the file's text as before, and one found by language gets nothing.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { PluginLspServer } from "@dawg/compat";
import type { EditDiagnostics } from "@dawg/protocol";
import { ownerOf } from "./claims.ts";
import { editDiagnostics, notebookEditDiagnostics, textLines, utf16Offset } from "./diagnostics.ts";
import type { LspManager, PluginCode, ServerCandidate } from "./manager.ts";
import { type NotebookText, notebookText } from "./notebook.ts";
import { fileUri, type LanguageServer, MAX_SYNCED_CHARS } from "./server.ts";
import type { LspAnswer, LspQuery, ToolLanguageServers } from "./types.ts";

type Route =
  | { kind: "none" }
  | { kind: "outside"; candidate: ServerCandidate }
  | { kind: "not-installed"; candidate: ServerCandidate }
  | { kind: "needs-approval"; candidate: ServerCandidate }
  | {
      kind: "ok";
      candidate: ServerCandidate;
      server: LanguageServer;
      /** Round 9: found by a notebook's language, not by the file's type. */
      byLanguage: boolean;
    };

/** Round 9: a notebook file larger than this is not read for its cells. */
const MAX_NOTEBOOK_FILE = 32 * 1024 * 1024;

function isNotebook(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === ".ipynb";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A file's text for its server, or null when it is too large or not text. */
async function readSource(filePath: string, max = MAX_SYNCED_CHARS): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > max) return null;
    const text = await readFile(filePath, "utf8");
    if (text.includes("\0")) return null;
    // As the file tools decode it: without a byte order mark.
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  } catch {
    return null;
  }
}

function isInside(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Whether some server may run in the project now. */
async function anyAllowed(
  manager: LspManager,
  candidates: readonly ServerCandidate[],
  projectDir: string,
): Promise<boolean> {
  for (const candidate of candidates) {
    if (await manager.allowed(candidate, projectDir).catch(() => false)) return true;
  }
  return false;
}

export class SessionLanguageServers implements ToolLanguageServers {
  readonly #manager: LspManager;
  readonly #sessionId: string;
  readonly #projectDir: string;
  readonly #candidates: readonly ServerCandidate[];
  /**
   * Whether the session offers the LSP tool: some server may run. Round 9: kept up to date as
   * consent changes (`#recheck`).
   */
  #offers: boolean;
  #onOffer: ((offers: boolean) => void) | null = null;
  #released = false;

  private constructor(
    manager: LspManager,
    sessionId: string,
    projectDir: string,
    candidates: readonly ServerCandidate[],
    offersTool: boolean,
  ) {
    this.#manager = manager;
    this.#sessionId = sessionId;
    this.#projectDir = projectDir;
    this.#candidates = candidates;
    this.#offers = offersTool;
  }

  get offersTool(): boolean {
    return this.#offers;
  }

  /**
   * Round 9: called with the new answer when whether the session offers LSP changes; the
   * session runtime adds or removes the tool.
   */
  onOfferChange(listener: ((offers: boolean) => void) | null): void {
    this.#onOffer = listener;
  }

  /** Round 9: consent for the project changed: may some server run now? */
  async #recheck(): Promise<void> {
    if (this.#released) return;
    const offers = await anyAllowed(this.#manager, this.#candidates, this.#projectDir);
    if (offers === this.#offers || this.#released) return;
    this.#offers = offers;
    this.#onOffer?.(offers);
  }

  /** The session's servers, decided once as it opens. */
  static async open(
    manager: LspManager,
    options: {
      sessionId: string;
      projectDir: string;
      plugins: readonly PluginLspServer[];
      /** Review (round 9): how its plugins' servers are checked before each start. */
      pluginCode?: PluginCode;
    },
  ): Promise<SessionLanguageServers> {
    const projectDir = path.resolve(options.projectDir);
    const candidates = await manager.candidates(projectDir, options.plugins, options.pluginCode);
    const offers = await anyAllowed(manager, candidates, projectDir);
    const view = new SessionLanguageServers(
      manager,
      options.sessionId,
      projectDir,
      candidates,
      offers,
    );
    manager.attach(options.sessionId, projectDir, {
      changed: () => view.#recheck(),
      candidates,
    });
    return view;
  }

  /** The servers this session may use, for people (`/lsp`-like listings and tests). */
  get candidates(): readonly ServerCandidate[] {
    return this.#candidates;
  }

  /**
   * The server for a file: the first installed one that claims its type, if it may run. A file
   * outside the server's folder is not sent to it. Round 9: a notebook no server claims goes to
   * the first installed server for its language (`language`, from its cells).
   */
  async #route(filePath: string, language: string | null = null): Promise<Route> {
    if (this.#released) return { kind: "none" };
    const ext = path.extname(filePath).toLowerCase();
    if (ext === "") return { kind: "none" };
    let candidate = ownerOf(this.#candidates, ext);
    let byLanguage = false;
    if (candidate === undefined && language !== null && isNotebook(filePath)) {
      candidate = this.#candidates.find(
        (c) =>
          c.command !== null &&
          Object.values(c.languages).some((id) => id.toLowerCase() === language),
      );
      byLanguage = candidate !== undefined;
    }
    if (candidate === undefined) {
      const claimed = this.#candidates.find((c) => Object.hasOwn(c.languages, ext));
      return claimed === undefined
        ? { kind: "none" }
        : { kind: "not-installed", candidate: claimed };
    }
    if (!(await this.#manager.allowed(candidate, this.#projectDir, { quick: true }))) {
      return { kind: "needs-approval", candidate };
    }
    if (!isInside(candidate.root, filePath)) return { kind: "outside", candidate };
    const server = this.#manager.server(this.#projectDir, candidate);
    if (server === null) return { kind: "none" };
    return { kind: "ok", candidate, server, byLanguage };
  }

  fileRead(filePath: string): void {
    // Read now, not once the server has started: the text the model was shown is the one an edit
    // will start from, and the file may change before the server is up.
    const notebook = isNotebook(filePath);
    const reading = readSource(filePath, notebook ? MAX_NOTEBOOK_FILE : MAX_SYNCED_CHARS);
    void (async () => {
      const text = await reading;
      const cells = notebook && text !== null ? notebookText(text) : null;
      const route = await this.#route(filePath, cells?.language ?? null);
      if (route.kind !== "ok") return;
      const { server } = route;
      const started = await server.ready(Date.now() + server.spec.startupTimeoutMs);
      if (!started || text === null) return;
      // Round 9: a notebook's cells, to a server that takes them that way.
      if (cells !== null && server.notebookSync(filePath) !== null) {
        server.syncNotebook(filePath, cells);
      } else if (!route.byLanguage && text.length <= MAX_SYNCED_CHARS) {
        server.sync(filePath, text);
      }
    })().catch(() => {});
  }

  async afterEdit(input: {
    filePath: string;
    before: string | null;
    after: string;
    signal: AbortSignal;
  }): Promise<EditDiagnostics | null> {
    try {
      const notebook = isNotebook(input.filePath);
      const afterCells = notebook ? notebookText(input.after) : null;
      const route = await this.#route(input.filePath, afterCells?.language ?? null);
      if (route.kind !== "ok" || !route.candidate.diagnostics) return null;
      const { server } = route;
      const deadline = Date.now() + this.#manager.options.diagnosticsWaitMs;
      if (afterCells !== null) {
        // Round 9: once it runs, a server that takes notebooks gets the cells.
        const cells = await this.#notebookAfterEdit(route, input, afterCells, deadline);
        if (cells !== "text") return cells;
      }
      if (route.byLanguage) return null;
      // What the server said about the file before the edit, when it said it for that very text;
      // a new file had nothing.
      let before = input.before === null ? [] : server.known(input.filePath, input.before);
      if (!(await server.ready(deadline, input.signal))) return null;
      if (before === null && input.before !== null) {
        // Not known yet (the server was still starting when the file was read, say): ask about
        // the text before the edit first, with half the time left, so only new problems are
        // reported.
        before =
          server.known(input.filePath, input.before) ??
          (await server.diagnostics(
            input.filePath,
            input.before,
            Date.now() + Math.floor((deadline - Date.now()) / 2),
            input.signal,
            { saved: false },
          ));
      }
      const after = await server.diagnostics(input.filePath, input.after, deadline, input.signal);
      if (after === null) return null;
      return editDiagnostics(route.candidate.name, after, before, input.after);
    } catch {
      return null;
    }
  }

  /**
   * Round 9: an edit's problems in a notebook, cell by cell, when its server takes notebooks.
   * "text" when it does not, so the file's text goes the old way.
   */
  async #notebookAfterEdit(
    route: Extract<Route, { kind: "ok" }>,
    input: { filePath: string; before: string | null; signal: AbortSignal },
    after: NotebookText,
    deadline: number,
  ): Promise<EditDiagnostics | null | "text"> {
    const { server, candidate } = route;
    const beforeCells = input.before === null ? null : notebookText(input.before);
    let before =
      input.before === null
        ? []
        : beforeCells === null
          ? null
          : server.knownNotebook(input.filePath, beforeCells);
    if (!(await server.ready(deadline, input.signal))) return null;
    if (server.notebookSync(input.filePath) === null) return "text";
    if (before === null && beforeCells !== null) {
      before =
        server.knownNotebook(input.filePath, beforeCells) ??
        (await server.notebookDiagnostics(
          input.filePath,
          beforeCells,
          Date.now() + Math.floor((deadline - Date.now()) / 2),
          input.signal,
          { saved: false },
        ));
    }
    const found = await server.notebookDiagnostics(input.filePath, after, deadline, input.signal);
    if (found === null) return null;
    return notebookEditDiagnostics(candidate.name, found, before);
  }

  async query(query: LspQuery, signal: AbortSignal): Promise<LspAnswer> {
    if (isNotebook(query.filePath)) {
      // Round 9: a notebook's cells are documents of their own, which a file position cannot
      // name; a server that maps .ipynb itself still answers as before.
      const text = await readSource(query.filePath, MAX_NOTEBOOK_FILE);
      const cells = text === null ? null : notebookText(text);
      const route = await this.#route(query.filePath, cells?.language ?? null);
      if (route.kind === "ok") {
        const started = await route.server.ready(
          Date.now() + route.server.spec.startupTimeoutMs,
          signal,
        );
        if (route.byLanguage || (started && route.server.notebookSync(query.filePath) !== null)) {
          return {
            kind: "error",
            message: `The LSP tool does not look into notebooks: ${route.candidate.name} checks a notebook's cells, and reports their problems after each edit.`,
          };
        }
      }
    }
    const route = await this.#route(query.filePath);
    const ext = path.extname(query.filePath) || path.basename(query.filePath);
    switch (route.kind) {
      case "none":
        return {
          kind: "error",
          message: `No language server handles ${ext} files in this project.`,
        };
      case "outside":
        return {
          kind: "error",
          message: `${query.filePath} is outside the folder ${route.candidate.name} works in (${route.candidate.root}).`,
        };
      case "not-installed":
        return {
          kind: "error",
          message: `The language server for ${ext} files, ${route.candidate.written}, is not installed on this Mac.`,
        };
      case "needs-approval":
        return {
          kind: "error",
          message: `The language server ${route.candidate.name} waits for the person's approval for this project (Settings → Project setup). Ask them to approve it, or carry on without it.`,
        };
      default:
        break;
    }
    const { server, candidate } = route;
    const started = await server.ready(Date.now() + server.spec.startupTimeoutMs, signal);
    if (!started) {
      if (signal.aborted) return { kind: "error", message: "Stopped." };
      const why = server.failure === null ? "" : ` ${server.failure}`;
      return {
        kind: "error",
        message:
          server.state === "starting"
            ? `The language server ${candidate.name} is still starting. Try again in a moment.`
            : `The language server ${candidate.name} is not running.${why}`,
      };
    }
    const text = await readSource(query.filePath);
    if (text === null) {
      return {
        kind: "error",
        message: `${query.filePath} could not be read as a text file for the language server (missing, too large, or not text).`,
      };
    }
    const synced = server.sync(query.filePath, text);
    if (synced === null) {
      return {
        kind: "error",
        message: `The language server ${candidate.name} did not take the file.`,
      };
    }
    const textDocument = { uri: fileUri(query.filePath) };
    let position: { line: number; character: number } | null = null;
    if (query.line !== null) {
      const lines = textLines(text);
      const lineText = lines[query.line - 1];
      if (lineText === undefined) {
        return {
          kind: "error",
          message: `Line ${query.line} is past the end of ${query.filePath}, which has ${lines.length} lines.`,
        };
      }
      position = { line: query.line - 1, character: utf16Offset(lineText, query.character ?? 1) };
    }
    const at = position === null ? {} : { textDocument, position };
    const ask = (method: string, params: unknown) => server.request(method, params, { signal });
    try {
      let result: unknown;
      let item: unknown;
      switch (query.operation) {
        case "goToDefinition":
          result = await ask("textDocument/definition", at);
          break;
        case "goToImplementation":
          result = await ask("textDocument/implementation", at);
          break;
        case "findReferences":
          result = await ask("textDocument/references", {
            ...at,
            context: { includeDeclaration: true },
          });
          break;
        case "hover": {
          result = await ask("textDocument/hover", at);
          if (result === null || result === undefined) break;
          // Where the symbol is defined: its description may quote that file (review, round 6).
          try {
            const definition = await ask("textDocument/definition", at);
            return { kind: "ok", server: candidate.name, result, definition };
          } catch (error) {
            if (signal.aborted) return { kind: "error", message: "Stopped." };
            return {
              kind: "ok",
              server: candidate.name,
              result,
              definitionError: errorText(error),
            };
          }
        }
        case "documentSymbol":
          result = await ask("textDocument/documentSymbol", { textDocument });
          break;
        case "workspaceSymbol":
          result = await ask("workspace/symbol", { query: query.query });
          break;
        case "prepareCallHierarchy":
          result = await ask("textDocument/prepareCallHierarchy", at);
          break;
        case "incomingCalls":
        case "outgoingCalls": {
          const items = await ask("textDocument/prepareCallHierarchy", at);
          item = Array.isArray(items) ? items[0] : undefined;
          if (item === undefined) {
            result = null;
            break;
          }
          result = await ask(
            query.operation === "incomingCalls"
              ? "callHierarchy/incomingCalls"
              : "callHierarchy/outgoingCalls",
            { item },
          );
          break;
        }
      }
      return {
        kind: "ok",
        server: candidate.name,
        result,
        ...(item === undefined ? {} : { item }),
      };
    } catch (error) {
      if (signal.aborted) return { kind: "error", message: "Stopped." };
      return {
        kind: "error",
        message: `The language server ${candidate.name} could not answer: ${errorText(error)}`,
      };
    }
  }

  /** The session closed. */
  release(): Promise<void> {
    if (this.#released) return Promise.resolve();
    this.#released = true;
    this.#onOffer = null;
    return this.#manager.release(this.#sessionId).catch(() => {});
  }
}
