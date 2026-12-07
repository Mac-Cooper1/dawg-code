/**
 * One session's view of its project's language servers (./manager.ts), as the file tools use it
 * (./types.ts): which server handles a file, starting it when a file of its language is read or
 * edited, the problems an edit brought, and the LSP tool's requests.
 *
 * Every wait is bounded and nothing here throws to a tool: a server that is missing, waiting for
 * approval, starting slowly or failing leaves the tool's result as it would be without one.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { PluginLspServer } from "@dawg/compat";
import type { EditDiagnostics } from "@dawg/protocol";
import { editDiagnostics, textLines, utf16Offset } from "./diagnostics.ts";
import type { LspManager, ServerCandidate } from "./manager.ts";
import { fileUri, type LanguageServer, MAX_SYNCED_CHARS } from "./server.ts";
import type { LspAnswer, LspQuery, ToolLanguageServers } from "./types.ts";

type Route =
  | { kind: "none" }
  | { kind: "outside"; candidate: ServerCandidate }
  | { kind: "not-installed"; candidate: ServerCandidate }
  | { kind: "needs-approval"; candidate: ServerCandidate }
  | { kind: "ok"; candidate: ServerCandidate; server: LanguageServer };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A file's text for its server, or null when it is too large or not text. */
async function readSource(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > MAX_SYNCED_CHARS) return null;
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

export class SessionLanguageServers implements ToolLanguageServers {
  readonly #manager: LspManager;
  readonly #sessionId: string;
  readonly #projectDir: string;
  readonly #candidates: readonly ServerCandidate[];
  /** Whether the session offers the LSP tool: some server could run when it opened. */
  readonly offersTool: boolean;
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
    this.offersTool = offersTool;
  }

  /** The session's servers, decided once as it opens. */
  static async open(
    manager: LspManager,
    options: { sessionId: string; projectDir: string; plugins: readonly PluginLspServer[] },
  ): Promise<SessionLanguageServers> {
    const projectDir = path.resolve(options.projectDir);
    const candidates = await manager.candidates(projectDir, options.plugins);
    let offers = false;
    for (const candidate of candidates) {
      if (await manager.allowed(candidate, projectDir)) {
        offers = true;
        break;
      }
    }
    manager.attach(options.sessionId, projectDir);
    return new SessionLanguageServers(manager, options.sessionId, projectDir, candidates, offers);
  }

  /** The servers this session may use, for people (`/lsp`-like listings and tests). */
  get candidates(): readonly ServerCandidate[] {
    return this.#candidates;
  }

  /**
   * The server for a file: the first installed one that handles its type, if it may run. A file
   * outside the server's folder is not sent to it.
   */
  async #route(filePath: string): Promise<Route> {
    if (this.#released) return { kind: "none" };
    const ext = path.extname(filePath).toLowerCase();
    if (ext === "") return { kind: "none" };
    const handling = this.#candidates.filter((c) => Object.hasOwn(c.languages, ext));
    const installed = handling.filter((c) => c.command !== null);
    const first = handling[0];
    if (first === undefined) return { kind: "none" };
    if (installed.length === 0) return { kind: "not-installed", candidate: first };
    for (const candidate of installed) {
      if (!(await this.#manager.allowed(candidate, this.#projectDir))) continue;
      if (!isInside(candidate.root, filePath)) return { kind: "outside", candidate };
      const server = this.#manager.server(this.#projectDir, candidate);
      if (server === null) return { kind: "none" };
      return { kind: "ok", candidate, server };
    }
    return { kind: "needs-approval", candidate: installed[0] as ServerCandidate };
  }

  fileRead(filePath: string): void {
    // Read now, not once the server has started: the text the model was shown is the one an edit
    // will start from, and the file may change before the server is up.
    const reading = readSource(filePath);
    void (async () => {
      const route = await this.#route(filePath);
      if (route.kind !== "ok") return;
      const { server } = route;
      const started = await server.ready(Date.now() + server.spec.startupTimeoutMs);
      const text = await reading;
      if (started && text !== null) server.sync(filePath, text);
    })().catch(() => {});
  }

  async afterEdit(input: {
    filePath: string;
    before: string | null;
    after: string;
    signal: AbortSignal;
  }): Promise<EditDiagnostics | null> {
    try {
      const route = await this.#route(input.filePath);
      if (route.kind !== "ok" || !route.candidate.diagnostics) return null;
      const { server } = route;
      const deadline = Date.now() + this.#manager.options.diagnosticsWaitMs;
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

  async query(query: LspQuery, signal: AbortSignal): Promise<LspAnswer> {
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
    return this.#manager.release(this.#sessionId).catch(() => {});
  }
}
