/**
 * The seam between the file tools and the session's language servers (Phase 5 spec, "Notebook
 * editing and LSP diagnostics"). Tools see only this; the servers themselves live in the engine's
 * `LspManager` (manager.ts), shared by the sessions of a project.
 */
import type { EditDiagnostics } from "@dawg/protocol";

/** The LSP tool's operations, in its input's words. */
export const LSP_OPERATIONS = [
  "goToDefinition",
  "findReferences",
  "hover",
  "documentSymbol",
  "workspaceSymbol",
  "goToImplementation",
  "prepareCallHierarchy",
  "incomingCalls",
  "outgoingCalls",
] as const;
export type LspOperation = (typeof LSP_OPERATIONS)[number];

/** One LSP tool call, checked: the file absolute, the position counted from 1 in characters. */
export interface LspQuery {
  operation: LspOperation;
  filePath: string;
  /** Counting from 1; null for operations that take none. */
  line: number | null;
  character: number | null;
  /** workspaceSymbol's search text. */
  query: string;
}

/**
 * What a query came to: the server's answer as it sent it (the LSP tool words it, ../tools/lsp),
 * or a sentence saying why there is none. `item` is the call hierarchy item asked about.
 *
 * For hover, `definition` is where the server says the symbol is defined, asked at the same
 * place, so the tool can hold back a description that comes from a file the session may not
 * read; `definitionError` says why that could not be asked.
 */
export type LspAnswer =
  | {
      kind: "ok";
      server: string;
      result: unknown;
      item?: unknown;
      definition?: unknown;
      definitionError?: string;
    }
  | { kind: "error"; message: string };

/** What the file tools ask of the session's language servers. Every method fails quietly. */
export interface ToolLanguageServers {
  /**
   * A file was read: start its language server if one may run here, and open the file there,
   * so its problems are known before an edit. Never waits.
   */
  fileRead(filePath: string): void;
  /**
   * After a file tool changed `filePath` from `before` (null for a new file) to `after`: waits a
   * short, bounded time for the server's problems in it, and returns the errors and warnings the
   * change brought (every one when the earlier ones are not known). Null when no server can tell:
   * none for the file, not approved, did not answer in time, or set not to report.
   */
  afterEdit(input: {
    filePath: string;
    before: string | null;
    after: string;
    signal: AbortSignal;
  }): Promise<EditDiagnostics | null>;
  /** The LSP tool's call. */
  query(query: LspQuery, signal: AbortSignal): Promise<LspAnswer>;
}
