/**
 * Added (round 7 follow-up): PostToolUse's `updatedToolOutput` (and the older
 * `updatedMCPToolOutput`) as the result the model gets instead of the tool's. The hooks
 * reference: the value "must match the tool's output shape"; for an MCP tool, "a string or an
 * array of content blocks"; a built-in tool's is the object its `tool_response` has.
 *
 * dawg's tools give results of their own, and `tool_response` rebuilds only the shapes hook
 * scripts read most (./tool-response.ts). So any value given replaces the output, read as
 * leniently as it can be: a string is the text; content blocks (alone, or as an MCP result's
 * `content`) are text and images; a command's shape is its `stdout` (and `stderr`); a file's is
 * its `content`; anything else is its JSON. Decided so because a hook that redacts must never
 * fail open: a value that does not fit is still what the model gets, never the original.
 */
import type { ContentPart } from "@dawg/protocol";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One content block, or a value in a list of them, as content parts. */
function part(value: unknown): ContentPart {
  if (typeof value === "string") return { type: "text", text: value };
  if (isPlainObject(value)) {
    if (value.type === "text" && typeof value.text === "string") {
      return { type: "text", text: value.text };
    }
    // MCP's image block names its type `mimeType`; dawg's own, `mediaType`.
    const mediaType =
      typeof value.mimeType === "string"
        ? value.mimeType
        : typeof value.mediaType === "string"
          ? value.mediaType
          : null;
    if (value.type === "image" && typeof value.data === "string" && mediaType !== null) {
      return { type: "image", mediaType, data: value.data };
    }
  }
  return { type: "text", text: JSON.stringify(value) ?? "" };
}

function parts(list: readonly unknown[]): ContentPart[] {
  const out = list.map(part);
  return out.length === 0 ? [{ type: "text", text: "" }] : out;
}

/** The result `value` gives, for the model and the transcript. */
export function replacementContent(value: unknown): ContentPart[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (Array.isArray(value)) return parts(value);
  if (isPlainObject(value)) {
    if (Array.isArray(value.content)) return parts(value.content);
    if (typeof value.content === "string") return [{ type: "text", text: value.content }];
    if (typeof value.stdout === "string") {
      const stderr = typeof value.stderr === "string" ? value.stderr : "";
      return [{ type: "text", text: stderr === "" ? value.stdout : `${value.stdout}\n${stderr}` }];
    }
  }
  return [{ type: "text", text: JSON.stringify(value, null, 2) ?? String(value) }];
}

/**
 * The replacement for `toolName`'s output from hooks that ran, in order: the first that gave
 * one wins (callbacks run first, as for `updatedInput`). `updatedMCPToolOutput` counts only for
 * MCP tools. Null when none applies.
 */
export function updatedToolOutput(
  toolName: string,
  given: readonly ({ value: unknown; mcpOnly: boolean } | null)[],
): ContentPart[] | null {
  const mcp = toolName.startsWith("mcp__");
  const first = given.find((g) => g !== null && (mcp || !g.mcpOnly));
  return first == null ? null : replacementContent(first.value);
}
