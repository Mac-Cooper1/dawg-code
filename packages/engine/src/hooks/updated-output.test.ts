import { describe, expect, it } from "vitest";
import { callbackDefinition } from "./callback.ts";
import { interpretHandler } from "./output.ts";
import { replacementContent, updatedToolOutput } from "./updated-output.ts";

/** What an answer of `json` means on `event`, as any hook's JSON is read. */
function applyHookJson(event: string, json: Record<string, unknown>) {
  const { handler } = callbackDefinition({
    event: "PostToolUse",
    matcher: null,
    timeout: null,
    onFailure: null,
    url: "http://127.0.0.1:1/hooks/0",
    authorization: "Bearer x",
    name: "test",
  });
  return interpretHandler(event, handler, {
    kind: "output",
    from: "http",
    text: JSON.stringify(json),
    durationMs: 1,
  });
}

describe("updatedToolOutput", () => {
  it("reads strings, content blocks, an MCP result and dawg's tool_response shapes", () => {
    expect(replacementContent("[redacted]")).toEqual([{ type: "text", text: "[redacted]" }]);
    expect(
      replacementContent([
        { type: "text", text: "a" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        "b",
      ]),
    ).toEqual([
      { type: "text", text: "a" },
      { type: "image", mediaType: "image/png", data: "AAAA" },
      { type: "text", text: "b" },
    ]);
    expect(replacementContent({ content: [{ type: "text", text: "mcp" }] })).toEqual([
      { type: "text", text: "mcp" },
    ]);
    expect(
      replacementContent({ stdout: "out", stderr: "err", interrupted: false, isImage: false }),
    ).toEqual([{ type: "text", text: "out\nerr" }]);
    expect(replacementContent({ filePath: "/p/a.txt", content: "new text" })).toEqual([
      { type: "text", text: "new text" },
    ]);
    expect(replacementContent([])).toEqual([{ type: "text", text: "" }]);
  });

  it("never falls back to the tool's own output: any other value is given as JSON", () => {
    expect(replacementContent({ filePath: "/p/a.txt", success: true })).toEqual([
      { type: "text", text: JSON.stringify({ filePath: "/p/a.txt", success: true }, null, 2) },
    ]);
    expect(replacementContent(42)).toEqual([{ type: "text", text: "42" }]);
    expect(replacementContent([{ type: "image", data: 1 }])).toEqual([
      { type: "text", text: '{"type":"image","data":1}' },
    ]);
  });

  it("takes the first hook's; the older field only for MCP tools", () => {
    const mcpOnly = { value: "mcp only", mcpOnly: true };
    const any = { value: "any tool", mcpOnly: false };
    expect(updatedToolOutput("Read", [null, mcpOnly, any])).toEqual([
      { type: "text", text: "any tool" },
    ]);
    expect(updatedToolOutput("mcp__s__t", [mcpOnly, any])).toEqual([
      { type: "text", text: "mcp only" },
    ]);
    expect(updatedToolOutput("Read", [mcpOnly])).toBeNull();
    expect(updatedToolOutput("Read", [])).toBeNull();
  });

  it("is read from a PostToolUse hook's JSON, updatedToolOutput first", () => {
    const out = (specific: Record<string, unknown>) =>
      applyHookJson("PostToolUse", {
        hookSpecificOutput: { hookEventName: "PostToolUse", ...specific },
      }).updatedOutput;
    expect(out({ updatedToolOutput: "x", updatedMCPToolOutput: "y" })).toEqual({
      value: "x",
      mcpOnly: false,
    });
    expect(out({ updatedMCPToolOutput: ["y"] })).toEqual({ value: ["y"], mcpOnly: true });
    expect(out({ updatedToolOutput: null })).toBeNull();
    expect(out({})).toBeNull();
    // Not on other events.
    expect(
      applyHookJson("PostToolUseFailure", {
        hookSpecificOutput: { hookEventName: "PostToolUseFailure", updatedToolOutput: "x" },
      }).updatedOutput,
    ).toBeNull();
  });
});
