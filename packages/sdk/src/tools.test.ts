import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { collect, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { createSdkMcpServer, query, tool } from "./index.ts";
import { startToolServer } from "./mcp-http.ts";
import { boundResult, MAX_RESULT_TEXT_CHARS, type SdkServer } from "./tools.ts";
import type { SDKSystemMessage, SDKUserMessage, ToolResultBlock } from "./types.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** The tool results a query yielded, as text, in order. */
function results(messages: { type: string }[]): { text: string; isError: boolean }[] {
  return messages
    .filter((m): m is SDKUserMessage => m.type === "user")
    .flatMap((m) => (Array.isArray(m.message.content) ? m.message.content : []))
    .filter((b): b is ToolResultBlock => b.type === "tool_result")
    .map((b) => ({
      text: b.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
      isError: b.is_error,
    }));
}

describe("tool() and createSdkMcpServer()", () => {
  it("lists a zod shape as JSON Schema, with its required fields", () => {
    const add = tool(
      "add",
      "Adds two numbers",
      { a: z.number().describe("The first"), b: z.number(), note: z.string().optional() },
      async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }] }),
    );
    const server = createSdkMcpServer({ name: "calc", version: "2.0.0", tools: [add] });
    expect(server).toMatchObject({ type: "sdk", name: "calc" });
    expect(server.instance.version).toBe("2.0.0");
    const [listed] = (server.instance as SdkServer).list();
    expect(listed).toMatchObject({
      name: "add",
      description: "Adds two numbers",
      inputSchema: {
        type: "object",
        properties: { a: { type: "number", description: "The first" }, b: { type: "number" } },
        required: ["a", "b"],
      },
    });
  });

  it("takes a whole object schema as well as a shape", async () => {
    const server = createSdkMcpServer({
      name: "s",
      tools: [
        tool(
          "greet",
          "Greets",
          z.object({ name: z.string(), loud: z.boolean().optional() }),
          async ({ name, loud }) => ({
            content: [{ type: "text", text: loud ? `HI ${name}` : `hi ${name}` }],
          }),
        ),
      ],
    }).instance as SdkServer;
    expect(server.list()[0]).toMatchObject({
      inputSchema: { type: "object", required: ["name"] },
    });
    const signal = new AbortController().signal;
    expect(await server.call("greet", { name: "ada", loud: true }, signal)).toEqual({
      content: [{ type: "text", text: "HI ada" }],
    });
    expect((await server.call("greet", { loud: true }, signal)).isError).toBe(true);
  });

  it("refuses a name the engine cannot use, and a schema that is not an object", () => {
    expect(() => tool("no spaces", "", {}, async () => ({ content: [] }))).toThrow(/tool name/);
    expect(() => tool("x", "", z.string() as never, async () => ({ content: [] }))).toThrow();
    expect(() => createSdkMcpServer({ name: "" })).toThrow(/name/);
  });

  it("checks the input against the schema before the handler sees it", async () => {
    let calls = 0;
    const even = tool(
      "even",
      "Takes an even number",
      { n: z.number().refine((v) => v % 2 === 0, "n must be even") },
      async ({ n }) => {
        calls += 1;
        return { content: [{ type: "text", text: `got ${n}` }] };
      },
    );
    const server = createSdkMcpServer({ name: "s", tools: [even] }).instance as SdkServer;
    const signal = new AbortController().signal;
    expect(await server.call("even", { n: 4 }, signal)).toEqual({
      content: [{ type: "text", text: "got 4" }],
    });
    const refused = await server.call("even", { n: 3 }, signal);
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("n must be even");
    expect(calls).toBe(1);
  });

  it("bounds what a handler returns", () => {
    const big = boundResult(
      { content: [{ type: "text", text: "x".repeat(MAX_RESULT_TEXT_CHARS + 10) }] },
      "t",
    );
    const first = big.content[0] as { text: string };
    expect(first.text.length).toBe(MAX_RESULT_TEXT_CHARS);
    expect(JSON.stringify(big.content)).toContain("dawg cut this result");
    const junk = boundResult({ content: [{ type: "text" }, { type: "text", text: "ok" }] }, "t");
    expect(junk.content[0]).toEqual({ type: "text", text: "ok" });
    expect(JSON.stringify(junk.content)).toContain("left out");
    expect(boundResult("nope", "t").isError).toBe(true);
  });
});

describe("in-process tools in a query", () => {
  it("reach the model as mcp__<server>__<tool>, with validated input, in this process", async () => {
    h = await startHarness({
      script: [
        toolCall("mcp__calc__add", { a: 2, b: 3 }),
        toolCall("mcp__calc__add", { a: 2, b: "three" }),
        text("Five."),
      ],
    });
    const seen: unknown[] = [];
    const calc = createSdkMcpServer({
      name: "calc",
      tools: [
        tool("add", "Adds two numbers", { a: z.number(), b: z.number() }, async (args) => {
          seen.push(args);
          return { content: [{ type: "text", text: String(args.a + args.b) }] };
        }),
      ],
    });
    const { messages, result } = await collect(
      query({
        prompt: "Add 2 and 3",
        options: h.options({ mcpServers: { calc }, allowedTools: ["mcp__calc__add"] }),
      }),
    );
    expect((messages[0] as SDKSystemMessage).tools).toContain("mcp__calc__add");
    expect((messages[0] as SDKSystemMessage).mcp_servers).toContainEqual({
      name: "calc",
      status: "connected",
    });
    expect(seen).toEqual([{ a: 2, b: 3 }]);
    const [ok, bad] = results(messages);
    expect(ok).toMatchObject({ isError: false });
    expect(ok?.text).toContain("5");
    expect(bad?.isError).toBe(true);
    expect(result?.subtype).toBe("success");
  });

  it("gives the model a tool error when a handler throws or returns too much", async () => {
    h = await startHarness({
      script: [toolCall("mcp__t__boom", {}), toolCall("mcp__t__flood", {}), text("ok")],
    });
    const t = createSdkMcpServer({
      name: "t",
      tools: [
        tool("boom", "Fails", {}, async () => {
          throw new Error("the disk is on fire");
        }),
        tool("flood", "Too much", {}, async () => ({
          content: [{ type: "text", text: "y".repeat(MAX_RESULT_TEXT_CHARS * 2) }],
        })),
      ],
    });
    const { messages, result } = await collect(
      query({
        prompt: "Go",
        options: h.options({ mcpServers: { t }, allowedTools: ["mcp__t__*"] }),
      }),
    );
    const [boom, flood] = results(messages);
    expect(boom?.isError).toBe(true);
    expect(boom?.text).toContain("the disk is on fire");
    expect(flood?.text.length).toBeLessThan(MAX_RESULT_TEXT_CHARS + 10_000);
    expect(result?.subtype).toBe("success");
  });

  it("are refused like any MCP tool when no rule allows them and nothing can answer", async () => {
    h = await startHarness({ script: [toolCall("mcp__calc__add", { a: 1, b: 1 }), text("no")] });
    let ran = false;
    const calc = createSdkMcpServer({
      name: "calc",
      tools: [
        tool("add", "Adds", { a: z.number(), b: z.number() }, async () => {
          ran = true;
          return { content: [] };
        }),
      ],
    });
    const { result } = await collect(
      query({ prompt: "Add", options: h.options({ mcpServers: { calc } }) }),
    );
    expect(ran).toBe(false);
    expect(result?.permission_denials).toEqual([
      { tool_name: "mcp__calc__add", tool_use_id: expect.any(String), tool_input: { a: 1, b: 1 } },
    ]);
  });
});

describe("the loopback server", () => {
  it("cancels a call in its own server only, though each server's ids start alike", async () => {
    const ended: string[] = [];
    const waiter = (label: string) =>
      createSdkMcpServer({
        name: label,
        tools: [
          tool("wait", "Waits", {}, async (_args, { signal }) => {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 1_000);
              signal.addEventListener("abort", () => {
                clearTimeout(timer);
                resolve();
              });
            });
            ended.push(`${label} ${signal.aborted ? "cancelled" : "finished"}`);
            return { content: [] };
          }),
        ],
      }).instance as SdkServer;
    const server = await startToolServer(
      new Map([
        ["a", waiter("a")],
        ["b", waiter("b")],
      ]),
    );
    try {
      const post = (name: string, body: unknown) => {
        const config = server.config(name) as { url: string; headers: Record<string, string> };
        return fetch(config.url, {
          method: "POST",
          headers: { ...config.headers, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      };
      const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "wait" } };
      const calls = [post("a", call), post("b", call)];
      await new Promise((resolve) => setTimeout(resolve, 200));
      const cancel = { method: "notifications/cancelled", params: { requestId: 7 } };
      expect((await post("a", { jsonrpc: "2.0", ...cancel })).status).toBe(202);
      await Promise.all(calls);
      expect(ended.sort()).toEqual(["a cancelled", "b finished"]);
    } finally {
      await server.close();
    }
  });
});
