/**
 * How tool calls are named in the UI: the transcript card ("Ran uv run pytest -q"), the sidebar
 * ("Working: editing money.py") and decision cards ("Needs you: run a command").
 * Tool and field names follow Claude Code's documented tools (Bash, Edit, `file_path`, ...).
 */
import { type PermissionRequest, type ToolDisplay, visibleDawgText } from "@dawg/protocol";
import { basename, displayPath, truncate } from "./format.ts";

function stringField(input: Record<string, unknown>, key: string): string | null {
  const value = input[key];
  return typeof value === "string" && value !== "" ? value : null;
}

function firstLine(text: string): string {
  const index = text.indexOf("\n");
  return index === -1 ? text : `${text.slice(0, index)} …`;
}

function hostAndPath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
}

/** The tool that calls an MCP server's tool by name (the engine's `CallMcpTool`). */
export const MCP_DISPATCHER = "CallMcpTool";
/** The MCP resource tools, named as Claude Code names them. */
export const LIST_MCP_RESOURCES = "ListMcpResourcesTool";
export const READ_MCP_RESOURCE = "ReadMcpResourceTool";

/**
 * The MCP server and tool a call is made to, by its own name (`mcp__github__get_issue`) or
 * through `CallMcpTool`; null for any other call.
 */
export function mcpCallOf(
  toolName: string,
  input: Record<string, unknown>,
  display?: ToolDisplay | null,
): { server: string; tool: string } | null {
  if (toolName === LIST_MCP_RESOURCES || toolName === READ_MCP_RESOURCE) return null;
  if (display?.kind === "mcp") return { server: display.server, tool: display.tool };
  const name = toolName === MCP_DISPATCHER ? (stringField(input, "name") ?? "") : toolName;
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match === null ? null : { server: match[1] as string, tool: match[2] as string };
}

/** The arguments an MCP tool was given: through the dispatcher they are its `arguments`. */
export function mcpArguments(call: {
  toolName: string;
  input: Record<string, unknown>;
}): Record<string, unknown> {
  if (call.toolName !== MCP_DISPATCHER) return call.input;
  const args = call.input.arguments;
  return args !== null && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

/** The LSP tool's operation and where: "references src/a.ts:12:5", "workspaceSymbol “Foo”". */
function lspTarget(input: Record<string, unknown>, cwd: string, homeDir: string): string {
  const operation = stringField(input, "operation") ?? "";
  if (operation === "workspaceSymbol") {
    return `${operation} “${stringField(input, "query") ?? ""}”`;
  }
  const path = stringField(input, "file_path");
  const where = path ? displayPath(path, cwd, homeDir) : "";
  const line = input.line;
  const character = input.character;
  const place =
    typeof line === "number" && typeof character === "number"
      ? `${where}:${line}:${character}`
      : where;
  return `${operation} ${place}`.trim();
}

/** A line a model wrote, with what hides or reorders text written out, and cut short. */
function shownLine(text: string): string {
  return truncate(visibleDawgText(text, { oneLine: true }), 60);
}

/** What a call works on, for the card's second column: a command, a path, a pattern. */
export function toolTarget(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  homeDir: string,
): string {
  const path = stringField(input, "file_path") ?? stringField(input, "notebook_path");
  switch (toolName) {
    case "Bash":
      return firstLine(stringField(input, "command") ?? "");
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return path ? displayPath(path, cwd, homeDir) : "";
    case "Glob":
    case "Grep":
      return stringField(input, "pattern") ?? "";
    case "WebFetch":
      return hostAndPath(stringField(input, "url") ?? "");
    case "WebSearch":
    case "ToolSearch":
      return stringField(input, "query") ?? "";
    case "LSP":
      return lspTarget(input, cwd, homeDir);
    // Phase 6, milestone 9: what a dawg suggests, written out as its card shows it.
    case "DawgCreate": {
      const said = [stringField(input, "name"), stringField(input, "role")];
      return said.flatMap((text) => (text === null ? [] : [shownLine(text)])).join(", ");
    }
    case "DawgEdit":
      return ["name", "role", "description", "instructions"]
        .filter((field) => stringField(input, field) !== null)
        .join(", ");
    case LIST_MCP_RESOURCES:
      return stringField(input, "server") ?? "every server";
    case READ_MCP_RESOURCE: {
      const server = stringField(input, "server");
      const uri = stringField(input, "uri") ?? "";
      return server === null ? uri : `${server} · ${uri}`;
    }
    default: {
      const mcp = mcpCallOf(toolName, input);
      if (mcp !== null) return `${mcp.server} · ${mcp.tool}`;
      if (path) return displayPath(path, cwd, homeDir);
      for (const value of Object.values(input)) {
        if (typeof value === "string" && value !== "") return truncate(firstLine(value), 120);
      }
      return "";
    }
  }
}

const RUNNING_VERB: Record<string, string> = {
  Bash: "Running",
  Read: "Reading",
  Edit: "Editing",
  MultiEdit: "Editing",
  Write: "Writing",
  NotebookEdit: "Editing",
  Glob: "Finding files",
  Grep: "Searching",
  WebFetch: "Fetching",
  WebSearch: "Searching the web",
  ToolSearch: "Searching MCP tools",
  LSP: "Asking the language server",
  [LIST_MCP_RESOURCES]: "Listing MCP resources",
  [READ_MCP_RESOURCE]: "Reading an MCP resource",
  TodoWrite: "Updating tasks",
  EnterPlanMode: "Entering plan mode",
  ExitPlanMode: "Proposing a plan",
  AskUserQuestion: "Asking",
  // Round 9: the agent's preview tools.
  PreviewServers: "Listing preview servers",
  PreviewStart: "Starting in the preview",
  PreviewStop: "Stopping a preview server",
  PreviewNavigate: "Opening in the preview",
  PreviewSnapshot: "Reading the preview",
  PreviewScreenshot: "Capturing the preview",
  PreviewClick: "Clicking in the preview",
  PreviewType: "Typing in the preview",
  PreviewFill: "Filling in the preview",
  PreviewPress: "Pressing a key in the preview",
  PreviewConsole: "Reading the preview's console",
  PreviewResize: "Resizing the preview",
};

const DONE_VERB: Record<string, string> = {
  Bash: "Ran",
  Read: "Read",
  Edit: "Edited",
  MultiEdit: "Edited",
  Write: "Wrote",
  NotebookEdit: "Edited",
  Glob: "Found files",
  Grep: "Searched",
  WebFetch: "Fetched",
  WebSearch: "Searched the web",
  ToolSearch: "Searched MCP tools",
  LSP: "Asked the language server",
  [LIST_MCP_RESOURCES]: "Listed MCP resources",
  [READ_MCP_RESOURCE]: "Read an MCP resource",
  TodoWrite: "Updated tasks",
  EnterPlanMode: "Entered plan mode",
  ExitPlanMode: "Proposed a plan",
  AskUserQuestion: "Asked",
  PreviewServers: "Listed preview servers",
  PreviewStart: "Started in the preview",
  PreviewStop: "Stopped a preview server",
  PreviewNavigate: "Opened in the preview",
  PreviewSnapshot: "Read the preview",
  PreviewScreenshot: "Captured the preview",
  PreviewClick: "Clicked in the preview",
  PreviewType: "Typed in the preview",
  PreviewFill: "Filled in the preview",
  PreviewPress: "Pressed a key in the preview",
  PreviewConsole: "Read the preview's console",
  PreviewResize: "Resized the preview",
};

/** The card's first column. `display` lets a Write that created a file read "Created". */
export function toolVerb(
  toolName: string,
  state: "running" | "success" | "error" | "denied" | "invalid" | "interrupted",
  display?: ToolDisplay | null,
): string {
  const mcp = toolName === MCP_DISPATCHER || toolName.startsWith("mcp__");
  if (state === "running") return mcp ? "Calling" : (RUNNING_VERB[toolName] ?? toolName);
  if (state === "interrupted") return "Stopped";
  if (state === "denied") return "Denied";
  if (state === "invalid") return "Could not run";
  if (toolName === "Write" && display?.kind === "diff" && display.created) return "Created";
  if (mcp) return "Called";
  return DONE_VERB[toolName] ?? toolName;
}

/** Lower-case activity for "Working: …" in the sidebar. */
export function toolActivity(toolName: string, input: Record<string, unknown>): string {
  const path = stringField(input, "file_path") ?? stringField(input, "notebook_path");
  const file = path ? basename(path) : null;
  switch (toolName) {
    case "Bash":
      return `running ${truncate(firstLine(stringField(input, "command") ?? "a command"), 40)}`;
    case "Read":
      return file ? `reading ${file}` : "reading a file";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return file ? `editing ${file}` : "editing a file";
    case "Write":
      return file ? `writing ${file}` : "writing a file";
    case "Glob":
      return "finding files";
    case "Grep": {
      const pattern = stringField(input, "pattern");
      return pattern ? `searching for ${truncate(pattern, 30)}` : "searching";
    }
    case "WebFetch":
      return `fetching ${truncate(hostAndPath(stringField(input, "url") ?? "a page"), 40)}`;
    case "WebSearch":
      return "searching the web";
    case "TodoWrite":
      return "updating the task list";
    case "ToolSearch":
      return "searching MCP tools";
    case "LSP":
      return file ? `looking into ${file}` : "asking the language server";
    case LIST_MCP_RESOURCES:
      return "listing MCP resources";
    case READ_MCP_RESOURCE: {
      const server = stringField(input, "server");
      return server === null ? "reading an MCP resource" : `reading a resource of ${server}`;
    }
    default: {
      const mcp = mcpCallOf(toolName, input);
      return mcp === null ? `using ${toolName}` : `using ${mcp.server}’s ${mcp.tool}`;
    }
  }
}

/** What a permission request asks for, after "Needs you: ". */
export function permissionNeed(request: Pick<PermissionRequest, "toolName" | "display">): string {
  switch (request.toolName) {
    case "Bash":
      return "run a command";
    case "Edit":
    case "MultiEdit":
      return "edit a file";
    case "Write":
      return request.display?.kind === "diff" && request.display.created
        ? "create a file"
        : "write a file";
    case "NotebookEdit":
      return "edit a notebook";
    case "WebFetch":
      return "fetch a page";
    case "WebSearch":
      return "search the web";
    default:
      if (request.toolName.startsWith("mcp__")) {
        const mcp = mcpCallOf(request.toolName, {});
        return mcp === null ? "use a tool" : `use ${mcp.server}’s ${mcp.tool}`;
      }
      return `use ${request.toolName}`;
  }
}
