/**
 * The Agent Client Protocol's shapes, to and from dawg's: prompt content, tool calls, plans,
 * commands, modes, config options, MCP servers, stop reasons and the choices of a permission
 * request. Pure functions, so the adapter (./session.ts) only routes. Questions and MCP servers'
 * forms are in ./forms.ts.
 *
 * Everything sent to the editor is bounded here: text is cut with a note, raw inputs and outputs
 * are trimmed, diffs and plans have a most. What a model or a tool wrote is plain text to the
 * editor, with control characters taken out of the one-line fields (titles, option names).
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  AvailableCommand,
  ContentBlock,
  McpServer,
  PermissionOption,
  PlanEntry,
  SessionConfigOption,
  SessionModeState,
  StopReason,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallUpdate,
  ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import type {
  CommandInfo,
  ContentPart,
  DiffDisplay,
  EventPayload,
  FileMention,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  PlanResponse,
  Prompt,
  TaskItem,
  ToolDisplay,
  WorkflowPlan,
} from "@dawg/protocol";
import { scriptLines, visibleText } from "@dawg/protocol";
import { plain } from "../elicitation.ts";
import type { ModelChoice } from "../models.ts";
import { describeInput, permissionLines, sandboxLine } from "../render.ts";

/** Most characters of one text block sent to the editor (a tool's output, a plan). */
export const MAX_TEXT_CHARS = 20_000;
/** Most characters of one chunk of the agent's message or thinking. */
export const MAX_CHUNK_CHARS = 16_000;
/** Most characters of any string inside `rawInput` and `rawOutput`. */
const MAX_RAW_STRING_CHARS = 8_000;
/** Most diff lines a tool call carries, over all its hunks. */
const MAX_DIFF_LINES = 2_000;
/** Most base64 characters of an image a tool returned that is passed on. */
const MAX_IMAGE_CHARS = 4 * 1024 * 1024;
const MAX_PLAN_ENTRIES = 200;
const MAX_COMMANDS = 500;

export class AcpInputError extends Error {
  override name = "AcpInputError";
}

/** Text cut to `max` characters, with a line saying so. */
export function bounded(text: string, max = MAX_TEXT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]`;
}

/** One line of untrusted text for a title or a label: no control characters, no line breaks. */
export function label(text: string, max = 200): string {
  const line = plain(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

/** A copy of a JSON value with long strings cut and deep or wide structures trimmed. */
export function boundedJson(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return bounded(value, MAX_RAW_STRING_CHARS);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 8) return "[nested too deeply]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 200).map((item) => boundedJson(item, depth + 1));
    if (value.length > 200) items.push(`[${value.length - 200} more items]`);
    return items;
  }
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    if (count++ >= 200) {
      out["…"] = "more fields left out";
      break;
    }
    out[key] = boundedJson(item, depth + 1);
  }
  return out;
}

/** Splits text into pieces of at most `MAX_CHUNK_CHARS`, for message and thought chunks. */
export function chunks(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += MAX_CHUNK_CHARS) {
    out.push(text.slice(i, i + MAX_CHUNK_CHARS));
  }
  return out;
}

/** A Markdown code fence longer than any run of backticks in `text`. */
function fence(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(3, longest + 1));
}

function fenced(text: string): string {
  const f = fence(text);
  return `${f}\n${text}\n${f}`;
}

// ---------------------------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------------------------

/** dawg's names for its permission modes, as the app shows them. */
export const MODE_NAMES: Readonly<Record<PermissionMode, { name: string; description: string }>> = {
  default: { name: "Ask first", description: "Asks before every edit and command" },
  acceptEdits: { name: "Accept edits", description: "Edits apply; commands still ask" },
  plan: { name: "Plan", description: "Reads and plans; changes nothing" },
  auto: {
    name: "Auto",
    description: "A safety check lets safe calls run; the rest ask. Needs the sandbox on",
  },
  dontAsk: { name: "Don't ask", description: "Only what rules allow; the rest is refused" },
  bypassPermissions: { name: "Bypass", description: "Everything runs without asking" },
};

export function modeState(
  current: PermissionMode,
  allowed: readonly PermissionMode[],
): SessionModeState {
  const modes = allowed.includes(current) ? allowed : [...allowed, current];
  return {
    currentModeId: current,
    availableModes: modes.map((id) => ({
      id,
      name: MODE_NAMES[id].name,
      description: MODE_NAMES[id].description,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Config options
// ---------------------------------------------------------------------------------------------

/**
 * The value of the effort option that means the model's own default, as `/effort auto` does (so,
 * as there, a level of that very name cannot be picked).
 */
export const EFFORT_DEFAULT = "auto";
/** Most models the model option lists. */
const MAX_MODEL_CHOICES = 200;
/** Longest model id offered: the id goes back to the endpoint as it is. */
const MAX_MODEL_ID_CHARS = 256;

/** What a session's config options are built from. */
export interface ConfigState {
  mode: PermissionMode;
  /** The modes `session/set_mode` offers. */
  allowedModes: readonly PermissionMode[];
  /** The model the session uses now. */
  model: string;
  /** Null for the model's default. */
  effort: string | null;
  /** The levels the session's model takes, weakest first; empty when it has none. */
  effortLevels: readonly string[];
  /** The models this dawg can use. */
  models: readonly ModelChoice[];
}

function modelDescription(model: ModelChoice): string {
  const parts: string[] = [];
  if (model.contextWindow > 0) {
    parts.push(`${model.contextWindow.toLocaleString("en-US")}-token context window`);
  }
  if (model.vision) parts.push("reads images");
  return parts.join("; ");
}

/** The models offered: listed ones with a usable id, at most `MAX_MODEL_CHOICES`, and `current`. */
export function modelChoices(models: readonly ModelChoice[], current: string): ModelChoice[] {
  const out: ModelChoice[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    if (out.length >= MAX_MODEL_CHOICES) break;
    const id = model.id;
    if (id === "" || id.length > MAX_MODEL_ID_CHARS || plain(id) !== id || seen.has(id)) continue;
    seen.add(id);
    out.push(model);
  }
  // The session's own model is always there, listed or not (a list that failed, a model the
  // endpoint no longer lists).
  if (!seen.has(current)) out.unshift({ id: current, contextWindow: 0, vision: false });
  return out;
}

/**
 * A session's config options (ACP's session config options), most used first: the model, the
 * reasoning effort when the model has levels, and the permission mode (category `mode`, beside
 * the older `modes` field, which says the same).
 */
export function configOptions(state: ConfigState): SessionConfigOption[] {
  const options: SessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      description: "The model this session talks to",
      category: "model",
      type: "select",
      currentValue: state.model,
      options: modelChoices(state.models, state.model).map((model) => {
        const description = modelDescription(model);
        return {
          value: model.id,
          name: label(model.id),
          ...(description === "" ? {} : { description }),
        };
      }),
    },
  ];
  if (state.effortLevels.length > 0) {
    const levels = state.effortLevels.filter((level) => level !== EFFORT_DEFAULT);
    const current = state.effort ?? EFFORT_DEFAULT;
    if (current !== EFFORT_DEFAULT && !levels.includes(current)) levels.push(current);
    options.push({
      id: "effort",
      name: "Effort",
      description: "How much the model reasons before it answers",
      category: "thought_level",
      type: "select",
      currentValue: current,
      options: [
        { value: EFFORT_DEFAULT, name: "Model default" },
        ...levels.map((level) => ({ value: level, name: label(level, 100) })),
      ],
    });
  }
  const modes = modeState(state.mode, state.allowedModes);
  options.push({
    id: "mode",
    name: "Mode",
    description: "What dawg may do without asking",
    category: "mode",
    type: "select",
    currentValue: modes.currentModeId,
    options: modes.availableModes.map((mode) => ({
      value: mode.id,
      name: mode.name,
      ...(mode.description == null ? {} : { description: mode.description }),
    })),
  });
  return options;
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

/**
 * dawg's commands that open another session (`/clear`, `/resume`). An editor's session cannot
 * follow dawg into another one, so they are not offered, and typing one is refused.
 */
export const COMMANDS_NOT_IN_ACP: ReadonlySet<string> = new Set(["clear", "resume"]);

export function availableCommands(commands: readonly CommandInfo[]): AvailableCommand[] {
  return commands
    .filter((c) => !COMMANDS_NOT_IN_ACP.has(c.name))
    .slice(0, MAX_COMMANDS)
    .map((c) => ({
      name: c.name,
      description: label(c.description, 300),
      input: c.argumentHint === null ? null : { hint: label(c.argumentHint, 100) },
    }));
}

// ---------------------------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------------------------

/** A file a `file:` URI names, with the line range in its fragment (`#L10`, `#L10-20`). */
function fileFromUri(uri: string): FileMention | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  const range = /^#?L(\d+)(?:[-:]L?(\d+))?$/.exec(url.hash);
  url.hash = "";
  url.search = "";
  let file: string;
  try {
    // A file on another host is not one this Mac can read: fileURLToPath refuses it.
    file = fileURLToPath(url);
  } catch {
    return null;
  }
  const mention: FileMention = { path: file };
  if (range !== null) {
    const start = Number(range[1]);
    const end = range[2] === undefined ? start : Number(range[2]);
    if (start >= 1 && end >= start) {
      mention.startLine = start;
      mention.endLine = end;
    }
  }
  return mention;
}

function shortPath(file: string, cwd: string): string {
  const rel = path.relative(cwd, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file;
}

/** What an embedded resource's text becomes in the prompt: its URI, then the text, fenced. */
function embeddedText(uri: string, text: string): string {
  return `Context the person attached from ${uri}:\n${fenced(text)}`;
}

/**
 * The editor's prompt as dawg's: text as text; an embedded resource as text with its URI; a link
 * to a file as a mention (the engine reads it, as for an `@` in the app); other links as text;
 * images only when `images` is on. Audio is never taken.
 */
export function promptFromBlocks(
  blocks: readonly ContentBlock[],
  options: { images: boolean; cwd: string },
): { content: ContentPart[]; mentions: FileMention[]; attachedParts?: number[] } {
  const content: ContentPart[] = [];
  const mentions: FileMention[] = [];
  // Round 7 review: the parts an embedded resource became, which the person attached rather
  // than typed (`Prompt.attachedParts`), so auto mode's check does not read them as their words.
  const attachedParts: number[] = [];
  const image = (mimeType: string, data: string) => {
    if (!options.images) {
      throw new AcpInputError("This agent does not take images in prompts.");
    }
    if (!/^image\/[A-Za-z0-9.+-]+$/.test(mimeType)) {
      throw new AcpInputError(`An image needs an image media type, not "${mimeType}".`);
    }
    content.push({ type: "image", mediaType: mimeType, data });
  };
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        if (block.text !== "") content.push({ type: "text", text: block.text });
        break;
      case "image":
        image(block.mimeType, block.data);
        break;
      case "audio":
        throw new AcpInputError("This agent does not take audio in prompts.");
      case "resource_link": {
        const file = fileFromUri(block.uri);
        if (file !== null) {
          mentions.push(file);
          const range =
            file.startLine === undefined ? "" : `#L${file.startLine}-${file.endLine ?? ""}`;
          content.push({ type: "text", text: `@${shortPath(file.path, options.cwd)}${range}` });
        } else {
          content.push({ type: "text", text: `[${label(block.name)}](${block.uri})` });
        }
        break;
      }
      case "resource": {
        const resource = block.resource;
        if ("text" in resource) {
          attachedParts.push(content.length);
          content.push({ type: "text", text: embeddedText(resource.uri, resource.text) });
        } else if (options.images && /^image\//.test(resource.mimeType ?? "")) {
          image(resource.mimeType as string, resource.blob);
        } else {
          attachedParts.push(content.length);
          content.push({
            type: "text",
            text: `(The person attached ${resource.uri}${resource.mimeType ? `, ${resource.mimeType}` : ""}; its binary contents are not included.)`,
          });
        }
        break;
      }
      default:
        throw new AcpInputError("The prompt holds a kind of content this agent does not take.");
    }
  }
  if (content.length === 0 && mentions.length === 0) {
    throw new AcpInputError("The prompt is empty.");
  }
  if (content.length === 0) {
    content.push({ type: "text", text: "(The person mentioned these files.)" });
  }
  return attachedParts.length === 0 ? { content, mentions } : { content, mentions, attachedParts };
}

/** A prompt the person sent, as the editor shows a user message (for `session/load`). */
export function promptBlocks(prompt: Prompt): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const part of prompt.content) {
    if (part.type === "text") {
      for (const piece of chunks(part.text)) blocks.push({ type: "text", text: piece });
    } else if (part.data.length <= MAX_IMAGE_CHARS) {
      blocks.push({ type: "image", mimeType: part.mediaType, data: part.data });
    }
  }
  for (const mention of prompt.mentions) {
    blocks.push({
      type: "resource_link",
      uri: pathToFileURL(mention.path).href,
      name: path.basename(mention.path),
    });
  }
  return blocks;
}

// ---------------------------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------------------------

const KINDS: Readonly<Record<string, ToolKind>> = {
  Read: "read",
  TaskOutput: "read",
  Write: "edit",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Bash: "execute",
  Monitor: "execute",
  Glob: "search",
  Grep: "search",
  LSP: "search",
  WebFetch: "fetch",
  WebSearch: "fetch",
  TodoWrite: "think",
  Agent: "think",
  EnterPlanMode: "switch_mode",
  ExitPlanMode: "switch_mode",
};

export function toolKind(toolName: string): ToolKind {
  return KINDS[toolName] ?? "other";
}

export function toolTitle(toolName: string, input: Record<string, unknown>, cwd: string): string {
  const what = describeInput(toolName, input, cwd);
  return label(what === "" ? toolName : `${toolName} ${what}`, 300);
}

/** The files a call reads or changes, for the editor to follow along. Absolute paths only. */
export function toolLocations(
  input: Record<string, unknown>,
  display: ToolDisplay | null | undefined,
  cwd: string,
): ToolCallLocation[] {
  const out: ToolCallLocation[] = [];
  const add = (file: unknown, line?: unknown) => {
    if (typeof file !== "string" || file === "" || file.includes("\u0000")) return;
    const absolute = path.resolve(cwd, file);
    if (out.some((l) => l.path === absolute)) return;
    out.push(
      typeof line === "number" && Number.isInteger(line) && line >= 1
        ? { path: absolute, line }
        : { path: absolute },
    );
  };
  if (display?.kind === "diff") add(display.filePath, display.hunks[0]?.newStart);
  if (display?.kind === "file") add(display.filePath, display.startLine);
  add(input.file_path, input.offset);
  add(input.notebook_path);
  return out.slice(0, 20);
}

/** The diff an edit made (or would make), one entry per hunk, as `oldText` and `newText`. */
export function diffContent(display: DiffDisplay, maxLines = MAX_DIFF_LINES): ToolCallContent[] {
  const out: ToolCallContent[] = [];
  let lines = 0;
  for (const hunk of display.hunks) {
    if (lines >= maxLines) {
      out.push({
        type: "content",
        content: { type: "text", text: "[More changes in this file are not shown.]" },
      });
      break;
    }
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (const line of hunk.lines.slice(0, maxLines - lines)) {
      const body = line.slice(1);
      if (line.startsWith("-")) oldLines.push(body);
      else if (line.startsWith("+")) newLines.push(body);
      else {
        oldLines.push(body);
        newLines.push(body);
      }
    }
    lines += hunk.lines.length;
    out.push({
      type: "diff",
      path: display.filePath,
      oldText: display.created ? null : oldLines.join("\n"),
      newText: newLines.join("\n"),
    });
  }
  return out;
}

function textContent(text: string): ToolCallContent {
  return { type: "content", content: { type: "text", text } };
}

function partsText(parts: readonly ContentPart[]): string {
  return parts
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

export function toolCallStarted(payload: EventPayload<"tool.started">, cwd: string): ToolCall {
  return {
    toolCallId: payload.toolCallId,
    title: toolTitle(payload.toolName, payload.input, cwd),
    kind: toolKind(payload.toolName),
    status: "pending",
    rawInput: boundedJson(payload.input),
    locations: toolLocations(payload.input, null, cwd),
  };
}

/**
 * A finished call: its status, what it did (a diff, a command's output, the result text). A
 * command that ran in the editor's terminal (round 8) keeps that terminal, which shows its
 * output, with dawg's notes after it.
 */
export function toolCallFinished(
  payload: EventPayload<"tool.finished">,
  input: Record<string, unknown> | null,
  cwd: string,
  terminalId: string | null = null,
): ToolCallUpdate {
  const display = payload.display;
  const content: ToolCallContent[] = [];
  const resultText = partsText(payload.content);
  if (terminalId !== null) content.push({ type: "terminal", terminalId });
  if (payload.outcome === "success" && display?.kind === "diff") {
    content.push(...diffContent(display));
  } else if (display?.kind === "command" && display.output !== null) {
    const notes = [
      ...display.notes,
      ...(display.exitCode !== null && display.exitCode !== 0
        ? [`Exit code ${display.exitCode}.`]
        : []),
    ];
    const blocked = sandboxLine(display);
    if (blocked !== null) notes.push(blocked.trim());
    const output =
      display.output === "" || terminalId !== null ? "" : fenced(bounded(display.output));
    const text = [output, ...notes].filter((t) => t !== "").join("\n\n");
    if (text !== "") content.push(textContent(text));
  } else if (resultText.trim() !== "") {
    content.push(textContent(bounded(resultText)));
  }
  for (const part of payload.content) {
    if (part.type === "image" && part.data.length <= MAX_IMAGE_CHARS) {
      content.push({
        type: "content",
        content: { type: "image", mimeType: part.mediaType, data: part.data },
      });
    }
  }
  return {
    toolCallId: payload.toolCallId,
    status: payload.outcome === "success" ? "completed" : "failed",
    content,
    ...(input === null ? {} : { locations: toolLocations(input, display, cwd) }),
    rawOutput: {
      outcome: payload.outcome,
      text: bounded(resultText, MAX_RAW_STRING_CHARS),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Plans, stop reasons, MCP servers
// ---------------------------------------------------------------------------------------------

/** TodoWrite's list as the editor's plan: every entry with its status, as ACP asks. */
export function planEntries(tasks: readonly TaskItem[]): PlanEntry[] {
  return tasks.slice(0, MAX_PLAN_ENTRIES).map((task) => ({
    content: label(
      task.status === "in_progress" && task.activeForm ? task.activeForm : task.content,
      500,
    ),
    priority: "medium",
    status: task.status,
  }));
}

/**
 * Why a prompt turn ended, in ACP's words, or null for a failure, which goes back to the editor
 * as an error with dawg's message. A context window too full to continue in is `max_tokens`.
 */
export function stopReasonFor(finished: EventPayload<"turn.finished">): StopReason | null {
  switch (finished.stopReason) {
    case "completed":
      return "end_turn";
    case "turn_limit":
      return "max_turn_requests";
    case "interrupted":
      return "cancelled";
    case "error":
      return finished.error?.kind === "context_overflow" ? "max_tokens" : null;
  }
}

/**
 * The editor's MCP servers in `.mcp.json`'s shape, for the session's own servers (as
 * `--mcp-config` gives them: the person configured them, so they need no approval). A later
 * server wins for a name two of them use.
 */
export function mcpServersFrom(servers: readonly McpServer[]): Record<string, unknown> | null {
  if (servers.length === 0) return null;
  const out: Record<string, unknown> = {};
  const pairs = (list: readonly { name: string; value: string }[]) =>
    Object.fromEntries(list.map((entry) => [entry.name, entry.value]));
  for (const server of servers) {
    if (server.name.trim() === "") continue;
    if ("type" in server && (server.type === "http" || server.type === "sse")) {
      out[server.name] = { type: server.type, url: server.url, headers: pairs(server.headers) };
    } else if ("command" in server) {
      out[server.name] = { command: server.command, args: server.args, env: pairs(server.env) };
    }
  }
  return Object.keys(out).length === 0 ? null : out;
}

// ---------------------------------------------------------------------------------------------
// Permission requests and plans
// ---------------------------------------------------------------------------------------------

export interface Choice<R> {
  option: PermissionOption;
  response: R;
}

/**
 * Most characters of a permission request or plan approval, as JSON: half of what one message
 * may hold (./stdio.ts). Within it, everything the person would approve is sent whole.
 */
export const MAX_APPROVAL_JSON = 8 * 1024 * 1024;

const TOO_LONG_TO_SHOW =
  "What this would allow is too long to show here in full, so it can only be refused from the editor. To let it run, allow it in dawg or the dawg app, or add a rule that allows it.";
const PLAN_TOO_LONG =
  "The plan is too long to show here in full, so it can only be sent back from the editor. Read and approve it in dawg or the dawg app.";

/** What the editor is asked: the tool call it shows, and the choices it offers. */
export interface Ask<R> {
  toolCall: ToolCallUpdate;
  choices: Choice<R>[];
}

function fits(ask: Ask<unknown>): boolean {
  const json = JSON.stringify({
    toolCall: ask.toolCall,
    options: ask.choices.map((c) => c.option),
  });
  return json.length <= MAX_APPROVAL_JSON;
}

/** "Always allow" with its rules in its name when they are short and plain, else a count. */
function alwaysName(rules: readonly string[]): string {
  const joined = rules.join(", ");
  if (joined.length <= 150 && label(joined, 150) === joined) return `Always allow ${joined}`;
  return `Always allow (the ${rules.length === 1 ? "rule" : `${rules.length} rules`} listed)`;
}

/** Phase 6: the rules "Always allow" may save here: none of a dawg's, which are the person's. */
function savable(request: PermissionRequest): readonly string[] {
  return request.askedBy === undefined ? request.suggestions : [];
}

/**
 * A permission request's choices: allow once; always allow, which saves the rules dawg suggests
 * to the project's personal settings exactly as the app's "Always allow" does (offered only when
 * there is a rule to save, and never for an ask from a dawg's run: Phase 6, only the person changes
 * a dawg's rules); and deny. dawg has no "deny always" answer, so none is offered.
 */
export function permissionChoices(request: PermissionRequest): Choice<PermissionResponse>[] {
  const choices: Choice<PermissionResponse>[] = [
    {
      option: { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      response: { behavior: "allow", scope: "once" },
    },
  ];
  const rules = savable(request);
  if (rules.length > 0) {
    choices.push({
      option: {
        optionId: "allow-always",
        name: alwaysName(rules),
        kind: "allow_always",
      },
      response: { behavior: "allow", scope: "always", rules: [...rules] },
    });
  }
  choices.push(denyChoice());
  return choices;
}

function denyChoice(): Choice<PermissionResponse> {
  return {
    option: { optionId: "reject-once", name: "Deny", kind: "reject_once" },
    response: { behavior: "deny" },
  };
}

/**
 * A workflow run's plan as text: name, description, phases, where it comes from, the script.
 * Review (round 8): written out as the app and the terminal show it (@dawg/protocol's
 * `visibleText` and `scriptLines`), since an editor's Markdown view breaks lines only at line
 * feeds and carriage returns and shows hidden characters as nothing: the script's lines break
 * where the interpreter breaks them, each unusual break written out, before it is fenced.
 */
function workflowText(plan: WorkflowPlan, whole: boolean): string {
  const shown = (text: string, max: number) => label(visibleText(text), max);
  const lines = [`Workflow: ${shown(plan.name, 200)}`];
  if (plan.description.trim() !== "") lines.push(shown(plan.description, 500));
  if (plan.resumeFrom !== null) lines.push(`Resumes run ${shown(plan.resumeFrom, 100)}.`);
  if (plan.phases.length > 0) {
    lines.push("Phases:");
    for (const phase of plan.phases.slice(0, 50)) {
      const about = phase.description === null ? "" : `: ${shown(phase.description, 200)}`;
      lines.push(`- ${shown(phase.title, 200)}${about}`);
    }
  }
  const where = plan.path === null ? "" : `, ${shown(plan.path, 500)}`;
  lines.push(`Script (${plan.source}${where}):`);
  const script = scriptLines(plan.script).join("\n");
  lines.push(fenced(whole ? script : bounded(script)));
  if (plan.args !== null) {
    const args = visibleText(plan.args);
    lines.push(`Arguments: ${whole ? args : bounded(args, 2_000)}`);
  }
  return lines.join("\n");
}

/**
 * The tool call a permission request is about, as the editor shows it while it asks. `whole`:
 * everything the person would approve goes in full (the command, the diff, a workflow's script,
 * the raw input, the rules "Always allow" saves); otherwise each is cut as other updates are.
 */
export function permissionToolCall(
  request: PermissionRequest,
  cwd: string,
  toolCallId: string,
  whole = true,
): ToolCallUpdate {
  const cut = (text: string) => (whole ? text : bounded(text));
  const who =
    request.agent === undefined
      ? ""
      : ` (${request.agent.agentType} agent: ${request.agent.description})`;
  const content: ToolCallContent[] = [];
  // A title is cut to one line: a command is shown whole, fenced, so nothing in it hides.
  const command = request.input.command;
  if (toolKind(request.toolName) === "execute" && typeof command === "string") {
    content.push(textContent(`The command:\n${fenced(cut(command))}`));
  }
  // The reason and where the command would run, as the terminal shows them; the diff goes as one.
  const notes = permissionLines({ ...request, display: undefined }, cwd)
    .slice(2)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (request.autoMode !== undefined) {
    notes.push(`Auto mode's safety check asked you: ${label(request.autoMode.reason, 500)}`);
  }
  if (notes.length > 0) content.push(textContent(bounded(notes.join("\n"))));
  if (request.display?.kind === "diff") {
    content.push(
      ...diffContent(request.display, whole ? Number.POSITIVE_INFINITY : MAX_DIFF_LINES),
    );
  }
  // A workflow's whole plan, script included, so the person reads what would run first.
  if (request.workflow !== undefined) {
    content.push(textContent(workflowText(request.workflow, whole)));
  }
  if (savable(request).length > 0) {
    content.push(
      textContent(
        `"Always allow" saves these rules to this project's personal settings (.dawg/settings.local.json); calls they match then run without asking:\n${fenced(cut(savable(request).join("\n")))}`,
      ),
    );
  }
  return {
    toolCallId,
    title: label(`${request.title}${who}: ${toolTitle(request.toolName, request.input, cwd)}`, 300),
    kind: toolKind(request.toolName),
    status: "pending",
    rawInput: whole ? request.input : boundedJson(request.input),
    locations: toolLocations(request.input, request.display, cwd),
    content,
  };
}

/**
 * What the editor is asked for a permission request: everything the person would approve, in
 * full. When that does not fit in one message, the request is shown cut, with why, and can only
 * be refused: nothing is allowed that the person could not read.
 */
export function permissionAsk(
  request: PermissionRequest,
  cwd: string,
  toolCallId: string,
): Ask<PermissionResponse> {
  const ask = {
    toolCall: permissionToolCall(request, cwd, toolCallId),
    choices: permissionChoices(request),
  };
  if (fits(ask)) return ask;
  const toolCall = permissionToolCall(request, cwd, toolCallId, false);
  toolCall.content = [textContent(TOO_LONG_TO_SHOW), ...(toolCall.content ?? [])];
  return { toolCall, choices: [denyChoice()] };
}

/**
 * Plan approval (ExitPlanMode) as a permission request: approve and accept edits, approve and go
 * back to the mode before plan mode, or keep planning.
 */
export function planChoices(modeBeforePlan: PermissionMode | null): Choice<PlanResponse>[] {
  const choices: Choice<PlanResponse>[] = [
    {
      option: {
        optionId: "approve-accept-edits",
        name: "Approve and accept edits",
        kind: "allow_always",
      },
      response: { decision: "approve", mode: "acceptEdits" },
    },
  ];
  if (modeBeforePlan !== "acceptEdits") {
    choices.push({
      option: {
        optionId: "approve",
        name:
          modeBeforePlan === null || modeBeforePlan === "plan"
            ? "Approve"
            : `Approve and go back to ${MODE_NAMES[modeBeforePlan].name}`,
        kind: "allow_once",
      },
      response: { decision: "approve" },
    });
  }
  choices.push(keepPlanning());
  return choices;
}

function keepPlanning(): Choice<PlanResponse> {
  return {
    option: { optionId: "keep-planning", name: "Keep planning", kind: "reject_once" },
    response: { decision: "reject" },
  };
}

export function planToolCall(payload: EventPayload<"plan.proposed">, whole = true): ToolCallUpdate {
  return {
    toolCallId: payload.toolCallId,
    title: "Ready to leave plan mode and start on the plan",
    kind: "switch_mode",
    status: "pending",
    content: [textContent(whole ? payload.plan : bounded(payload.plan))],
    ...(payload.planPath === null ? {} : { locations: [{ path: payload.planPath }] }),
  };
}

/** Plan approval, with the whole plan; a plan too long to show can only be sent back. */
export function planAsk(payload: EventPayload<"plan.proposed">): Ask<PlanResponse> {
  const ask = { toolCall: planToolCall(payload), choices: planChoices(payload.modeBeforePlan) };
  if (fits(ask)) return ask;
  const toolCall = planToolCall(payload, false);
  toolCall.content = [textContent(PLAN_TOO_LONG), ...(toolCall.content ?? [])];
  return { toolCall, choices: [keepPlanning()] };
}
