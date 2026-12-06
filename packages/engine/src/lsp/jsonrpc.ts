/**
 * JSON-RPC 2.0 over a language server's standard input and output, framed as the Language Server
 * Protocol's base protocol specifies: a `Content-Length` header, a blank line, then that many
 * bytes of UTF-8 JSON. What a server sends is bounded: the header block, each message, and how
 * many of dawg's requests may wait for an answer at once.
 */

/** Headers longer than this are not LSP. */
const MAX_HEADER_BYTES = 64 * 1024;
/** One message from a server may be at most this large (a big workspace's symbols fit). */
export const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
/** Requests waiting for an answer at once; more are refused rather than queued without end. */
const MAX_PENDING = 256;

/** The server sent something that is not LSP's framing. */
export class FrameError extends Error {
  override name = "FrameError";
}

/** An error answer from the server, or one dawg makes up for a request that cannot be sent. */
export class RpcError extends Error {
  override name = "RpcError";
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** JSON-RPC's and LSP's error codes dawg uses. */
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_REQUEST_CANCELLED = -32800;
/** dawg's own: the request took longer than allowed, or the server is gone. */
export const RPC_TIMED_OUT = -32001;
export const RPC_CLOSED = -32002;

export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

function contentLength(headers: string): number {
  let length: number | null = null;
  for (const line of headers.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) throw new FrameError("A header line has no name.");
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "content-length") {
      if (!/^\d{1,10}$/.test(value)) throw new FrameError("Content-Length is not a number.");
      length = Number(value);
    }
  }
  if (length === null) throw new FrameError("A message has no Content-Length.");
  if (length > MAX_MESSAGE_BYTES) throw new FrameError("A message is larger than dawg reads.");
  return length;
}

/**
 * Splits the bytes a server writes into messages. Chunks are kept as they arrive and joined once
 * a whole message is there, so a large message costs one copy, not one per chunk.
 */
export class FrameReader {
  #chunks: Buffer[] = [];
  #size = 0;
  #bodyLength: number | null = null;

  /** Takes more bytes; returns the messages they complete. Throws `FrameError` for bad framing. */
  push(chunk: Buffer): unknown[] {
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    const out: unknown[] = [];
    for (;;) {
      if (this.#bodyLength === null) {
        const head = this.#joined();
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) {
          if (this.#size > MAX_HEADER_BYTES)
            throw new FrameError("A message's headers are too long.");
          return out;
        }
        if (end > MAX_HEADER_BYTES) throw new FrameError("A message's headers are too long.");
        const length = contentLength(head.subarray(0, end).toString("ascii"));
        this.#take(end + 4);
        this.#bodyLength = length;
      }
      if (this.#size < this.#bodyLength) return out;
      const body = this.#take(this.#bodyLength);
      this.#bodyLength = null;
      try {
        out.push(JSON.parse(body.toString("utf8")));
      } catch {
        throw new FrameError("A message is not JSON.");
      }
    }
  }

  #joined(): Buffer {
    if (this.#chunks.length > 1) this.#chunks = [Buffer.concat(this.#chunks, this.#size)];
    return this.#chunks[0] ?? Buffer.alloc(0);
  }

  #take(count: number): Buffer {
    const all = this.#joined();
    const taken = all.subarray(0, count);
    const rest = all.subarray(count);
    // A copy of what is left, so the message just taken can be freed on its own.
    this.#chunks = rest.length === 0 ? [] : [Buffer.from(rest)];
    this.#size = rest.length;
    return taken;
  }
}

/** How a connection answers what the server sends on its own. */
export interface RpcHandlers {
  notification(method: string, params: unknown): void;
  /** Answers a request from the server; throws `RpcError` to answer with an error. */
  request(method: string, params: unknown): unknown;
}

interface Pending {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  cleanup(): void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One JSON-RPC conversation with a server, over a way to send bytes. */
export class RpcConnection {
  readonly #send: (bytes: Buffer) => void;
  readonly #handlers: RpcHandlers;
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;
  #closed: string | null = null;

  constructor(send: (bytes: Buffer) => void, handlers: RpcHandlers) {
    this.#send = send;
    this.#handlers = handlers;
  }

  get closed(): boolean {
    return this.#closed !== null;
  }

  /** Sends a request and waits for its answer, at most `timeoutMs`. */
  request<T = unknown>(
    method: string,
    params: unknown,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<T> {
    if (this.#closed !== null) return Promise.reject(new RpcError(RPC_CLOSED, this.#closed));
    if (this.#pending.size >= MAX_PENDING) {
      return Promise.reject(
        new RpcError(RPC_TIMED_OUT, "The language server has too many requests waiting."),
      );
    }
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(new RpcError(RPC_REQUEST_CANCELLED, "Stopped."));
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        this.#settle(id);
        // The server may stop working on it (LSP's `$/cancelRequest`).
        this.notify("$/cancelRequest", { id });
        reject(new RpcError(RPC_REQUEST_CANCELLED, "Stopped."));
      };
      const timer = setTimeout(() => {
        this.#settle(id);
        this.notify("$/cancelRequest", { id });
        reject(
          new RpcError(
            RPC_TIMED_OUT,
            `The language server did not answer ${method} within ${
              options.timeoutMs < 1000
                ? `${options.timeoutMs} ms`
                : `${Math.round(options.timeoutMs / 1000)} s`
            }.`,
          ),
        );
      }, options.timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      });
      try {
        this.#send(encodeMessage({ jsonrpc: "2.0", id, method, params }));
      } catch (error) {
        this.#settle(id);
        reject(new RpcError(RPC_CLOSED, error instanceof Error ? error.message : String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.#closed !== null) return;
    try {
      this.#send(encodeMessage({ jsonrpc: "2.0", method, params }));
    } catch {
      // The server is gone; its exit is handled where the process is watched.
    }
  }

  /** Handles one message from the server. Malformed ones are ignored. */
  receive(message: unknown): void {
    if (!isObject(message)) return;
    const { id, method } = message;
    if (typeof method === "string") {
      if (id === undefined || id === null) {
        try {
          this.#handlers.notification(method, message.params);
        } catch {
          // A handler's failure is not the server's business.
        }
        return;
      }
      if (typeof id !== "number" && typeof id !== "string") return;
      this.#answer(id, method, message.params);
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.#settle(id);
    if (pending === undefined) return;
    if (isObject(message.error)) {
      const code = typeof message.error.code === "number" ? message.error.code : -32603;
      const text = typeof message.error.message === "string" ? message.error.message : "Failed.";
      pending.reject(new RpcError(code, text.slice(0, 1000)));
    } else {
      pending.resolve(message.result ?? null);
    }
  }

  /** Fails every waiting request; nothing more is sent. */
  close(reason: string): void {
    if (this.#closed !== null) return;
    this.#closed = reason;
    for (const id of [...this.#pending.keys()]) {
      this.#settle(id)?.reject(new RpcError(RPC_CLOSED, reason));
    }
  }

  #settle(id: number): Pending | undefined {
    const pending = this.#pending.get(id);
    if (pending === undefined) return undefined;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    pending.cleanup();
    return pending;
  }

  #answer(id: number | string, method: string, params: unknown): void {
    let result: unknown;
    try {
      result = this.#handlers.request(method, params);
    } catch (error) {
      const code = error instanceof RpcError ? error.code : -32603;
      const message = error instanceof Error ? error.message : String(error);
      if (this.#closed === null) {
        try {
          this.#send(encodeMessage({ jsonrpc: "2.0", id, error: { code, message } }));
        } catch {
          // Gone.
        }
      }
      return;
    }
    if (this.#closed !== null) return;
    try {
      this.#send(encodeMessage({ jsonrpc: "2.0", id, result: result ?? null }));
    } catch {
      // Gone.
    }
  }
}
