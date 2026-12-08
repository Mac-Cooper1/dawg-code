/**
 * In-process tools: `tool()` and `createSdkMcpServer()`. A tool's input schema is a zod raw shape
 * (or any Standard Schema that converts to JSON Schema); its handler runs in the caller's
 * process. The engine reaches the tools as an MCP server (mcp-http.ts), so they are named
 * `mcp__<server>__<tool>` and permission rules, hooks and result limits apply to them as to any
 * MCP tool.
 *
 * Everything a handler returns is checked and bounded here before it leaves the process: a
 * handler that throws, returns something that is not a tool result, or returns too much gives
 * the model a tool error or a shortened result, never a failed query.
 */
import type {
  CallToolResult,
  InferToolInput,
  McpSdkServerConfigWithInstance,
  SdkMcpServer,
  SdkMcpToolDefinition,
  StandardSchemaLike,
  ToolAnnotations,
  ToolExtra,
  ToolInputSchema,
} from "./types.ts";

/** Most characters of text a result may carry; the rest is cut, with a note saying so. */
export const MAX_RESULT_TEXT_CHARS = 1_000_000;
/** Most characters of a whole result as JSON (images and resources included). */
export const MAX_RESULT_JSON_CHARS = 16 * 1024 * 1024;
/** Most characters of an error message given to the model. */
const MAX_ERROR_CHARS = 10_000;
/** A tool name the engine can turn into `mcp__<server>__<tool>`. */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** Defines one in-process tool. The handler gets input already checked against the schema. */
export function tool<S extends ToolInputSchema>(
  name: string,
  description: string,
  inputSchema: S,
  handler: (args: InferToolInput<S>, extra: ToolExtra) => Promise<CallToolResult>,
  extras?: { annotations?: ToolAnnotations },
): SdkMcpToolDefinition<S> {
  if (typeof name !== "string" || !TOOL_NAME.test(name)) {
    throw new TypeError(
      `tool(): "${String(name)}" is not a usable tool name: use 1 to 64 letters, digits, "_", "-" or ".".`,
    );
  }
  if (typeof handler !== "function") throw new TypeError(`tool(): ${name} needs a handler.`);
  // Checked now, so a schema dawg cannot use fails where it is written, not mid-conversation.
  compileSchema(name, inputSchema);
  return {
    name,
    description: typeof description === "string" ? description : "",
    inputSchema,
    handler,
    ...(extras?.annotations === undefined ? {} : { annotations: extras.annotations }),
  };
}

/** A server holding in-process tools, for `Options.mcpServers`. */
export function createSdkMcpServer(options: {
  name: string;
  version?: string;
  /** Told to the model with the server's tools. */
  instructions?: string;
  tools?: SdkMcpToolDefinition[];
}): McpSdkServerConfigWithInstance {
  if (typeof options?.name !== "string" || options.name.trim() === "") {
    throw new TypeError("createSdkMcpServer(): the server needs a name.");
  }
  const server = new SdkServer(
    options.name,
    options.version ?? "1.0.0",
    options.instructions ?? null,
    options.tools ?? [],
  );
  return { type: "sdk", name: options.name, instance: server };
}

/** One tool, ready to list and call. */
interface CompiledTool {
  definition: SdkMcpToolDefinition;
  jsonSchema: Record<string, unknown>;
  validate(value: unknown): Promise<{ ok: true; value: unknown } | { ok: false; issues: string[] }>;
}

/** The object behind `McpSdkServerConfigWithInstance.instance`. */
export class SdkServer implements SdkMcpServer {
  readonly name: string;
  readonly version: string;
  readonly instructions: string | null;
  readonly #tools = new Map<string, CompiledTool>();

  constructor(
    name: string,
    version: string,
    instructions: string | null,
    tools: readonly SdkMcpToolDefinition[],
  ) {
    this.name = name;
    this.version = version;
    this.instructions = instructions;
    for (const definition of tools) {
      if (definition === null || typeof definition !== "object") {
        throw new TypeError(`createSdkMcpServer(): ${name}'s tools must be made with tool().`);
      }
      if (this.#tools.has(definition.name)) {
        throw new TypeError(
          `createSdkMcpServer(): ${name} has two tools named ${definition.name}.`,
        );
      }
      this.#tools.set(definition.name, {
        definition,
        ...compileSchema(definition.name, definition.inputSchema),
      });
    }
  }

  /** MCP's `tools/list` entries. */
  list(): Record<string, unknown>[] {
    return [...this.#tools.values()].map(({ definition, jsonSchema }) => ({
      name: definition.name,
      description: definition.description,
      inputSchema: jsonSchema,
      ...(definition.annotations === undefined ? {} : { annotations: definition.annotations }),
    }));
  }

  /**
   * MCP's `tools/call`: checks the input, runs the handler, and returns a result that is always
   * a well-formed, bounded tool result.
   */
  async call(name: string, args: unknown, signal: AbortSignal): Promise<CallToolResult> {
    const compiled = this.#tools.get(name);
    if (compiled === undefined) return errorResult(`The tool ${name} does not exist.`);
    const checked = await compiled.validate(args ?? {});
    if (!checked.ok) {
      return errorResult(`Invalid input for ${name}: ${checked.issues.join("; ")}`);
    }
    let returned: unknown;
    try {
      returned = await compiled.definition.handler(checked.value as never, { signal });
    } catch (error) {
      return errorResult(error instanceof Error ? error.message : String(error));
    }
    return boundResult(returned, name);
  }
}

// ---------------------------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------------------------

function isStandardSchema(value: unknown): value is StandardSchemaLike {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  const standard = (value as { "~standard"?: unknown })["~standard"];
  return (
    typeof standard === "object" &&
    standard !== null &&
    typeof (standard as { validate?: unknown }).validate === "function"
  );
}

function toJsonSchema(tool: string, where: string, schema: StandardSchemaLike) {
  const convert = schema["~standard"].jsonSchema?.input;
  if (typeof convert !== "function") {
    throw new TypeError(
      `tool(): ${tool}'s ${where} cannot be turned into JSON Schema for the model. Use zod 4, or another Standard Schema library with JSON Schema support.`,
    );
  }
  let json: Record<string, unknown>;
  try {
    json = convert({ target: "draft-07" });
  } catch {
    json = convert({ target: "draft-2020-12" });
  }
  const { $schema: _ignored, ...rest } = json;
  return rest;
}

/** Whether a field may be left out: zod marks it, and any schema accepts `undefined` for it. */
function isOptional(schema: StandardSchemaLike): boolean {
  const zod = (schema as { _zod?: { optin?: unknown } })._zod;
  if (zod?.optin === "optional") return true;
  try {
    const result = schema["~standard"].validate(undefined);
    return !(result instanceof Promise) && result.issues === undefined;
  } catch {
    return false;
  }
}

function issueText(
  prefix: readonly PropertyKey[],
  issue: { message: string; path?: ReadonlyArray<PropertyKey | { key: PropertyKey }> | undefined },
): string {
  const path = [...prefix, ...(issue.path ?? []).map((p) => (typeof p === "object" ? p.key : p))]
    .map(String)
    .join(".");
  return path === "" ? issue.message : `${path}: ${issue.message}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compileSchema(
  tool: string,
  schema: ToolInputSchema,
): Pick<CompiledTool, "jsonSchema" | "validate"> {
  if (isStandardSchema(schema)) {
    const jsonSchema = toJsonSchema(tool, "input schema", schema);
    if (jsonSchema.type !== "object") {
      throw new TypeError(`tool(): ${tool}'s input schema must describe an object.`);
    }
    return {
      jsonSchema,
      async validate(value) {
        const result = await schema["~standard"].validate(value);
        if (result.issues !== undefined) {
          return { ok: false, issues: result.issues.map((i) => issueText([], i)) };
        }
        return { ok: true, value: result.value };
      },
    };
  }
  if (!isPlainObject(schema)) {
    throw new TypeError(`tool(): ${tool}'s input schema must be an object of field schemas.`);
  }
  const fields = Object.entries(schema);
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, field] of fields) {
    if (!isStandardSchema(field)) {
      throw new TypeError(
        `tool(): ${tool}'s field "${key}" is not a schema. Use zod 4, or another Standard Schema library with JSON Schema support.`,
      );
    }
    properties[key] = toJsonSchema(tool, `field "${key}"`, field);
    if (!isOptional(field)) required.push(key);
  }
  return {
    jsonSchema: {
      type: "object",
      properties,
      ...(required.length === 0 ? {} : { required }),
    },
    async validate(value) {
      if (!isPlainObject(value)) return { ok: false, issues: ["the input must be an object"] };
      const out: Record<string, unknown> = {};
      const issues: string[] = [];
      // Keys the schema does not name are left out, as a zod object leaves them.
      for (const [key, field] of fields) {
        const result = await field["~standard"].validate(value[key]);
        if (result.issues !== undefined) {
          for (const issue of result.issues) issues.push(issueText([key], issue));
        } else if (result.value !== undefined || Object.hasOwn(value, key)) {
          out[key] = result.value;
        }
      }
      return issues.length > 0 ? { ok: false, issues } : { ok: true, value: out };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------

function errorResult(message: string): CallToolResult {
  const text = message.trim() === "" ? "The tool failed without saying why." : message;
  return {
    content: [{ type: "text", text: cut(text, MAX_ERROR_CHARS) }],
    isError: true,
  };
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

type Block = CallToolResult["content"][number];

/** A content block MCP accepts, or null. */
function wellFormed(block: unknown): Block | null {
  if (!isPlainObject(block)) return null;
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? { type: "text", text: block.text } : null;
    case "image":
    case "audio":
      return typeof block.data === "string" && typeof block.mimeType === "string"
        ? { type: block.type, data: block.data, mimeType: block.mimeType }
        : null;
    case "resource": {
      const r = block.resource;
      if (!isPlainObject(r) || typeof r.uri !== "string") return null;
      if (typeof r.text !== "string" && typeof r.blob !== "string") return null;
      return {
        type: "resource",
        resource: {
          uri: r.uri,
          ...(typeof r.mimeType === "string" ? { mimeType: r.mimeType } : {}),
          ...(typeof r.text === "string" ? { text: r.text } : { blob: r.blob as string }),
        },
      };
    }
    case "resource_link":
      return typeof block.uri === "string" && typeof block.name === "string"
        ? {
            type: "resource_link",
            uri: block.uri,
            name: block.name,
            ...(typeof block.description === "string" ? { description: block.description } : {}),
            ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
          }
        : null;
    default:
      return null;
  }
}

/** Checks a handler's return value and keeps it within the limits. */
export function boundResult(returned: unknown, toolName: string): CallToolResult {
  if (!isPlainObject(returned) || !Array.isArray(returned.content)) {
    return errorResult(
      `${toolName} returned something that is not a tool result (an object with a content array).`,
    );
  }
  const notes: string[] = [];
  const content: Block[] = [];
  let textLeft = MAX_RESULT_TEXT_CHARS;
  let textTotal = 0;
  let jsonLeft = MAX_RESULT_JSON_CHARS;
  let dropped = 0;
  for (const raw of returned.content) {
    const block = wellFormed(raw);
    if (block === null) {
      dropped += 1;
      continue;
    }
    if (block.type === "text") {
      textTotal += block.text.length;
      if (textLeft <= 0) continue;
      const kept = block.text.length <= textLeft ? block.text : block.text.slice(0, textLeft);
      textLeft -= kept.length;
      jsonLeft -= kept.length;
      content.push({ type: "text", text: kept });
      continue;
    }
    const size = JSON.stringify(block).length;
    if (size > jsonLeft) {
      dropped += 1;
      continue;
    }
    jsonLeft -= size;
    content.push(block);
  }
  if (textTotal > MAX_RESULT_TEXT_CHARS) {
    notes.push(
      `[dawg cut this result: its text was ${textTotal.toLocaleString("en-US")} characters, over the limit of ${MAX_RESULT_TEXT_CHARS.toLocaleString("en-US")}.]`,
    );
  }
  if (dropped > 0) {
    notes.push(
      `[dawg left out ${dropped} part${dropped === 1 ? "" : "s"} of this result that ${dropped === 1 ? "was" : "were"} malformed or too large.]`,
    );
  }
  for (const note of notes) content.push({ type: "text", text: note });
  const result: CallToolResult = { content };
  if (isPlainObject(returned.structuredContent)) {
    let size = Number.POSITIVE_INFINITY;
    try {
      size = JSON.stringify(returned.structuredContent).length;
    } catch {
      // Not JSON (a cycle, a BigInt): left out below.
    }
    if (size <= jsonLeft) result.structuredContent = returned.structuredContent;
  }
  if (returned.isError === true) result.isError = true;
  return result;
}
