/** The newline-delimited stream under the ACP connection: bounded, and never ended by bad input. */
import { PassThrough } from "node:stream";
import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it } from "vitest";
import { createStdioStream } from "./stdio.ts";

function pipes(options: { maxLineLength?: number; maxMessageLength?: number } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    written += chunk;
  });
  const problems: string[] = [];
  const stream = createStdioStream({
    input,
    output,
    ...options,
    onProblem: (line) => problems.push(line),
  });
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  const lines = () =>
    written
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { input, reader, writer, lines, problems };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("the ACP stdio stream", () => {
  it("reads one message per line, across chunks, with or without a carriage return", async () => {
    const p = pipes();
    p.input.write('{"jsonrpc":"2.0","method":"a"}\n{"jsonrpc":"2.0",');
    p.input.write('"method":"b"}\r\n');
    p.input.end('{"jsonrpc":"2.0","method":"c"}');
    const got: AnyMessage[] = [];
    for (;;) {
      const { value, done } = await p.reader.read();
      if (done) break;
      got.push(value);
    }
    expect(got.map((m) => (m as { method: string }).method)).toEqual(["a", "b", "c"]);
  });

  it("answers bad lines with JSON-RPC errors and keeps reading", async () => {
    const p = pipes({ maxLineLength: 100 });
    p.input.write("not json\n");
    p.input.write("[1,2]\n");
    p.input.write("42\n");
    p.input.write(`{"jsonrpc":"2.0","method":"long","params":"${"x".repeat(200)}"}\n`);
    p.input.write(`${"y".repeat(150)}`);
    p.input.write(`${"y".repeat(150)}\n`);
    p.input.write('{"jsonrpc":"2.0","method":"after"}\n');
    const { value } = await p.reader.read();
    expect(value).toEqual({ jsonrpc: "2.0", method: "after" });
    await settle();
    expect(p.lines().map((l) => (l.error as { code: number }).code)).toEqual([
      -32700, -32600, -32600, -32600, -32600,
    ]);
    expect(p.lines().every((l) => l.id === null)).toBe(true);
  });

  it("writes one line per message, leaves out an oversized notification and fails an oversized answer", async () => {
    const p = pipes({ maxMessageLength: 200 });
    await p.writer.write({ jsonrpc: "2.0", method: "small" } as AnyMessage);
    await p.writer.write({
      jsonrpc: "2.0",
      method: "session/update",
      params: { text: "z".repeat(500) },
    } as AnyMessage);
    await p.writer.write({
      jsonrpc: "2.0",
      id: 7,
      result: { text: "z".repeat(500) },
    } as AnyMessage);
    await settle();
    expect(p.lines()).toEqual([
      { jsonrpc: "2.0", method: "small" },
      {
        jsonrpc: "2.0",
        id: 7,
        error: { code: -32603, message: "The answer was too large to send." },
      },
    ]);
    expect(p.problems).toEqual([expect.stringContaining("session/update")]);
  });
});
