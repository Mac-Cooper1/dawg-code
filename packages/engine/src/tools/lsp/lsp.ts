/**
 * The LSP tool (code.claude.com/docs tools reference: "LSP", code intelligence through language
 * servers): where a symbol is defined or implemented, where it is used, what it is, the symbols of
 * a file or of the workspace, and who calls what. It asks the session's language servers
 * (../../lsp) and reads only, so it needs no more permission than reading the file.
 *
 * A session is offered it only when one of its project's language servers could run when the
 * session opened (../../runtime/session.ts), since the tool list never changes mid-session.
 * The input's names are dawg's: Claude Code's documentation names the operations, not the fields.
 */
import type { ToolContext, ToolDefinition, ToolOutput } from "../../contracts/index.ts";
import { LSP_OPERATIONS, type LspOperation } from "../../lsp/types.ts";
import { resolveToolPath } from "../files/index.ts";
import { errorResult, textParts } from "../files/messages.ts";
import { formatAnswer } from "./format.ts";

export const LSP_TOOL_NAME = "LSP";

export interface LspInput {
  operation: LspOperation;
  file_path: string;
  line?: number;
  character?: number;
  query?: string;
}

/** Operations about one place in a file, which need a line and a character. */
const AT_POSITION: ReadonlySet<LspOperation> = new Set([
  "goToDefinition",
  "findReferences",
  "hover",
  "goToImplementation",
  "prepareCallHierarchy",
  "incomingCalls",
  "outgoingCalls",
]);

export const LSP_DESCRIPTION = `Ask the project's language server about code: precise answers from the compiler's own understanding, where Grep only matches text.

- operation: goToDefinition, goToImplementation, findReferences, hover (type and documentation), documentSymbol (the outline of file_path), workspaceSymbol (symbols named like query, across the project), prepareCallHierarchy, incomingCalls (what calls the function at the position), outgoingCalls (what it calls).
- file_path: the file the question is about (for workspaceSymbol, any file of that language; it picks the server).
- line and character: where the symbol is, counting from 1, as Read numbers lines. Needed by every operation but documentSymbol and workspaceSymbol. Point at the symbol's name.
- Places in the answer are path:line:character, with the line of code.
- Problems an edit brings are reported in the Edit, Write and NotebookEdit results on their own; this tool is not needed for them.`;

export const lspTool: ToolDefinition<LspInput> = {
  name: LSP_TOOL_NAME,
  description: LSP_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: [...LSP_OPERATIONS],
        description: "What to ask the language server.",
      },
      file_path: {
        type: "string",
        description: "The file: an absolute path, or relative to the working directory.",
      },
      line: {
        type: "integer",
        minimum: 1,
        description: "The symbol's line, counting from 1.",
      },
      character: {
        type: "integer",
        minimum: 1,
        description: "The symbol's character on that line, counting from 1.",
      },
      query: {
        type: "string",
        description: "For workspaceSymbol: the name, or part of it, to look for.",
      },
    },
    required: ["operation", "file_path"],
    additionalProperties: false,
  },
  readOnly: true,
  permission(input, ctx) {
    return { kind: "read", paths: [resolveToolPath(input.file_path, ctx.cwd)] };
  },
  execute: executeLsp,
};

async function executeLsp(input: LspInput, ctx: ToolContext): Promise<ToolOutput> {
  if (input.file_path.trim() === "") {
    return errorResult("file_path is empty. Give the file the question is about.");
  }
  const filePath = resolveToolPath(input.file_path, ctx.cwd);
  const operation = input.operation;
  const needsPlace = AT_POSITION.has(operation);
  if (needsPlace && (input.line === undefined || input.character === undefined)) {
    return errorResult(
      `${operation} needs line and character: where the symbol's name is in ${filePath}, counting from 1.`,
    );
  }
  if (operation === "workspaceSymbol" && (input.query ?? "").trim() === "") {
    return errorResult("workspaceSymbol needs query: the name, or part of it, to look for.");
  }
  const servers = ctx.lsp;
  if (servers === undefined) {
    return errorResult("No language server is available in this session.");
  }
  const answer = await servers.query(
    {
      operation,
      filePath,
      line: needsPlace ? (input.line ?? null) : null,
      character: needsPlace ? (input.character ?? null) : null,
      query: input.query ?? "",
    },
    ctx.signal,
  );
  if (answer.kind === "error") return errorResult(answer.message);
  const target =
    operation === "workspaceSymbol"
      ? `“${input.query ?? ""}”`
      : needsPlace
        ? `${input.file_path}:${input.line}:${input.character}`
        : input.file_path;
  const found = await formatAnswer(operation, answer, target, ctx);
  return {
    content: textParts(found.text),
    display: {
      kind: "search",
      pattern: `${operation} ${target}`,
      resultCount: found.count,
      truncated: found.cut,
    },
    touched: { read: [filePath] },
  };
}
