/**
 * Newline-delimited JSON-RPC over standard input and output, as the ACP library's `Stream`: one
 * message per line, UTF-8 (ACP's stdio transport).
 *
 * Bounded both ways. A line longer than `maxLineLength` characters is dropped unread and answered
 * with an Invalid Request error; a line that is not JSON gets a Parse Error; a batch (a JSON
 * array) or anything other than an object gets Invalid Request. None of them ends the
 * connection. Reading pauses while messages wait to be handled, so a client that floods the
 * input does not fill memory. On the way out, a notification longer than `maxMessageLength` is
 * left out (with a line on standard error), and writes wait for the pipe to drain.
 */
import type { Readable, Writable } from "node:stream";
import type { AnyMessage, Stream } from "@agentclientprotocol/sdk/unstable";

/** Longest input line, in characters: prompts can carry base64 images. As `dawg serve`. */
export const MAX_INPUT_LINE = 64 * 1024 * 1024;
/** Longest message dawg writes, in characters. What dawg builds is far below it. */
export const MAX_OUTPUT_MESSAGE = 16 * 1024 * 1024;

export interface StdioStreamOptions {
  input: Readable;
  output: Writable;
  maxLineLength?: number;
  maxMessageLength?: number;
  /** A line for standard error: a message left out, a write that failed. */
  onProblem?: (message: string) => void;
}

function errorResponse(code: number, message: string): AnyMessage {
  return { jsonrpc: "2.0", id: null, error: { code, message } } as AnyMessage;
}

export function createStdioStream(options: StdioStreamOptions): Stream {
  const { input, output } = options;
  const maxLine = options.maxLineLength ?? MAX_INPUT_LINE;
  const maxMessage = options.maxMessageLength ?? MAX_OUTPUT_MESSAGE;
  const problem = options.onProblem ?? (() => {});
  let writes: Promise<void> = Promise.resolve();
  let outputFailed: Error | null = null;
  output.on("error", (error: Error) => {
    outputFailed ??= error;
  });

  const writeLine = (line: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (outputFailed !== null || output.destroyed || output.writableEnded) {
        reject(outputFailed ?? new Error("Standard output is closed."));
        return;
      }
      const onClose = () => reject(new Error("Standard output closed."));
      const onError = (error: Error) => reject(error);
      output.once("close", onClose);
      output.once("error", onError);
      const done = () => {
        output.off("close", onClose);
        output.off("error", onError);
        resolve();
      };
      if (output.write(line)) done();
      else output.once("drain", done);
    });

  const send = (message: AnyMessage): Promise<void> => {
    let line = JSON.stringify(message);
    if (line.length > maxMessage) {
      const record = message as Record<string, unknown>;
      if (!("id" in record)) {
        problem(`Left out a ${String(record.method)} message of ${line.length} characters.`);
        return writes;
      }
      if (!("method" in record)) {
        line = JSON.stringify({
          jsonrpc: "2.0",
          id: record.id,
          error: { code: -32603, message: "The answer was too large to send." },
        });
      }
    }
    writes = writes.then(() => writeLine(`${line}\n`));
    return writes;
  };

  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let discarding = false;
  let controller: ReadableStreamDefaultController<AnyMessage> | null = null;
  let finished = false;

  const deliver = (text: string) => {
    const line = text.endsWith("\r") ? text.slice(0, -1) : text;
    if (line.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      void send(errorResponse(-32700, "Parse error: the line is not valid JSON.")).catch(() => {});
      return;
    }
    if (Array.isArray(value)) {
      void send(errorResponse(-32600, "Invalid Request: batches are not supported.")).catch(
        () => {},
      );
      return;
    }
    if (typeof value !== "object" || value === null) {
      void send(errorResponse(-32600, "Invalid Request: a message is a JSON object.")).catch(
        () => {},
      );
      return;
    }
    controller?.enqueue(value as AnyMessage);
  };

  const oversized = () => {
    void send(
      errorResponse(-32600, `Invalid Request: a line over ${maxLine} characters was dropped.`),
    ).catch(() => {});
  };

  const onData = (chunk: string | Buffer) => {
    if (finished) return;
    let text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    while (text.length > 0) {
      const newline = text.indexOf("\n");
      if (newline === -1) {
        if (discarding) return;
        if (buffer.length + text.length > maxLine) {
          buffer = "";
          discarding = true;
          oversized();
          return;
        }
        buffer += text;
        break;
      }
      const piece = text.slice(0, newline);
      text = text.slice(newline + 1);
      if (discarding) {
        discarding = false;
        continue;
      }
      if (buffer.length + piece.length > maxLine) {
        buffer = "";
        oversized();
        continue;
      }
      const line = buffer + piece;
      buffer = "";
      deliver(line);
    }
    // Wait for the connection to take what is queued before reading more.
    if (controller !== null && (controller.desiredSize ?? 1) <= 0) input.pause();
  };

  const detach = () => {
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
    input.off("error", onError);
  };

  function onEnd() {
    if (finished) return;
    if (!discarding) {
      const rest = buffer + decoder.decode();
      if (rest.trim() !== "") deliver(rest);
    }
    buffer = "";
    finished = true;
    detach();
    controller?.close();
  }

  function onError(error: Error) {
    if (finished) return;
    finished = true;
    detach();
    controller?.error(error);
  }

  const readable = new ReadableStream<AnyMessage>(
    {
      start(c) {
        controller = c;
        input.on("data", onData);
        input.on("end", onEnd);
        input.on("close", onEnd);
        input.on("error", onError);
      },
      pull() {
        if (!finished && input.isPaused()) input.resume();
      },
      cancel() {
        finished = true;
        detach();
        input.pause();
      },
    },
    { highWaterMark: 64 },
  );

  const writable = new WritableStream<AnyMessage>({
    write(message) {
      return send(message);
    },
  });

  return { readable, writable };
}
