/**
 * The bridge between a query's in-process tools and its engine process: a small MCP server
 * (streamable HTTP, JSON responses, no session state) on 127.0.0.1 and a port the system picks,
 * one per query, serving each `createSdkMcpServer()` server at its own path. The engine connects
 * to it as to any remote MCP server the person gave for the session.
 *
 * Round 7 follow-up: it also takes the engine's calls to the query's hook callbacks
 * (`options.hooks`, hooks.ts) at `/hooks/<n>`: the hook input in, the callback's answer out.
 *
 * Only the engine may use it: every request must carry the query's random bearer token, which
 * travels to the engine over the protocol pipe and its side channel, never through arguments or
 * the environment.
 * Requests from a browser page (an Origin header, or a Host other than the loopback address and
 * port) are refused, so a web page cannot reach it by DNS rebinding either. Bodies are bounded.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { HookCallbacks } from "./hooks.ts";
import type { SdkServer } from "./tools.ts";
import type { McpHttpServerConfig } from "./types.ts";

/** Largest request body accepted, in bytes. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Largest hook input accepted: PostToolBatch carries every result of a batch. */
const MAX_HOOK_BODY_BYTES = 32 * 1024 * 1024;
/** A hook callback's path. */
const HOOK_ROUTE = /^\/hooks\/(\d{1,6})$/;

export interface ToolServer {
  /** The definition the engine is given for the server registered under `name`. */
  config(name: string): McpHttpServerConfig;
  /** Where the engine posts hook callback `index`'s input. */
  hookUrl(index: number): string;
  /** The Authorization header every request must carry. */
  readonly authorization: string;
  /** Cancels calls in flight and stops listening. */
  close(): Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Starts one server for the given in-process MCP servers, by the name the query gave each, and
 * the query's hook callbacks, if it has any.
 */
export async function startToolServer(
  servers: ReadonlyMap<string, SdkServer>,
  hooks?: HookCallbacks,
): Promise<ToolServer> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const paths = new Map<string, SdkServer>();
  const pathOf = new Map<string, string>();
  let index = 0;
  for (const [name, server] of servers) {
    const route = `/mcp/${index++}`;
    paths.set(route, server);
    pathOf.set(name, route);
  }
  /**
   * Calls in flight, so `notifications/cancelled` can stop one: keyed by route and JSON-RPC id,
   * since each server's client numbers its requests on its own. `inFlight` holds every call,
   * even one whose id a later call reused, so closing stops them all.
   */
  const calls = new Map<string, AbortController>();
  const inFlight = new Set<AbortController>();
  const callKey = (route: string, id: unknown) => `${route} ${JSON.stringify(id)}`;
  let port = 0;
  let closed = false;

  const send = (res: ServerResponse, status: number, body?: unknown) => {
    if (res.headersSent) return;
    if (body === undefined) {
      res.writeHead(status).end();
      return;
    }
    const text = JSON.stringify(body);
    res
      .writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      })
      .end(text);
  };

  const sendText = (res: ServerResponse, status: number, type: string, text: string) => {
    if (res.headersSent) return;
    res
      .writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(text) })
      .end(text);
  };

  /** One call of a hook callback: the engine stops waiting by hanging up. */
  const handleHook = async (index: number, input: unknown, res: ServerResponse) => {
    const callbacks = hooks as HookCallbacks;
    const gone = new AbortController();
    inFlight.add(gone);
    res.on("close", () => {
      if (!res.writableFinished) gone.abort();
    });
    try {
      const answer = await callbacks.call(index, input, gone.signal);
      if (answer.status === 200) sendText(res, 200, "application/json", answer.json);
      else sendText(res, answer.status, "text/plain; charset=utf-8", answer.text);
    } finally {
      inFlight.delete(gone);
    }
  };

  const authorized = (req: IncomingMessage): boolean => {
    const given = Buffer.from(req.headers.authorization ?? "");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const handleMessage = async (
    route: string,
    server: SdkServer,
    message: JsonRpcRequest,
    res: ServerResponse,
  ): Promise<void> => {
    const { id, method } = message;
    // A notification or a response: nothing to answer.
    if (id === undefined || id === null || typeof method !== "string") {
      if (method === "notifications/cancelled" && isObject(message.params)) {
        calls.get(callKey(route, message.params.requestId))?.abort();
      }
      send(res, 202);
      return;
    }
    const reply = (result: unknown) => send(res, 200, { jsonrpc: "2.0", id, result });
    const fail = (code: number, text: string) =>
      send(res, 200, { jsonrpc: "2.0", id, error: { code, message: text } });
    const params = isObject(message.params) ? message.params : {};
    switch (method) {
      case "initialize":
        reply({
          // The subset served here (tools only) reads the same in every version so far.
          protocolVersion:
            typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: server.name, version: server.version },
          ...(server.instructions === null ? {} : { instructions: server.instructions }),
        });
        return;
      case "ping":
        reply({});
        return;
      case "tools/list":
        reply({ tools: server.list() });
        return;
      case "tools/call": {
        if (typeof params.name !== "string") {
          fail(-32602, "tools/call needs a tool name.");
          return;
        }
        const controller = new AbortController();
        const key = callKey(route, id);
        calls.set(key, controller);
        inFlight.add(controller);
        // The engine gave up on the call (it hung up): the handler is told through its signal.
        res.on("close", () => {
          if (!res.writableFinished) controller.abort();
        });
        try {
          const result = await server.call(params.name, params.arguments, controller.signal);
          reply(result);
        } finally {
          inFlight.delete(controller);
          if (calls.get(key) === controller) calls.delete(key);
        }
        return;
      }
      default:
        fail(-32601, `Method not found: ${method}`);
    }
  };

  const http = createServer((req, res) => {
    void (async () => {
      // Refused before anything is read: wrong host (DNS rebinding), a browser, no token.
      if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin !== undefined) {
        send(res, 403);
        return;
      }
      if (!authorized(req)) {
        send(res, 401);
        return;
      }
      const route = req.url ?? "";
      const server = paths.get(route);
      const hookMatch = hooks === undefined ? null : HOOK_ROUTE.exec(route);
      const hook = hookMatch === null ? null : Number(hookMatch[1]);
      if (server === undefined && (hook === null || hook >= (hooks as HookCallbacks).size)) {
        send(res, 404);
        return;
      }
      // No server-sent event stream and no session to end: only POST.
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" }).end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const limit = hook === null ? MAX_BODY_BYTES : MAX_HOOK_BODY_BYTES;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > limit) {
          send(res, 413);
          req.destroy();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      let message: unknown;
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        if (hook !== null) {
          sendText(res, 400, "text/plain; charset=utf-8", "The hook input is not JSON.");
          return;
        }
        send(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      if (hook !== null) {
        await handleHook(hook, message, res);
        return;
      }
      if (server === undefined) {
        send(res, 404);
        return;
      }
      if (!isObject(message) || message.jsonrpc !== "2.0") {
        send(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid request" },
        });
        return;
      }
      await handleMessage(route, server, message as unknown as JsonRpcRequest, res);
    })().catch(() => {
      if (!res.headersSent) send(res, 500);
      else res.destroy();
    });
  });
  // A call can take as long as its handler does; the engine keeps its own clock.
  http.requestTimeout = 0;
  http.headersTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => {
      http.off("error", reject);
      resolve();
    });
  });
  port = (http.address() as AddressInfo).port;

  return {
    authorization: `Bearer ${token}`,
    hookUrl: (index) => `http://127.0.0.1:${port}/hooks/${index}`,
    config(name) {
      const route = pathOf.get(name);
      if (route === undefined) throw new Error(`No in-process server named ${name}.`);
      return {
        type: "http",
        url: `http://127.0.0.1:${port}${route}`,
        headers: { Authorization: `Bearer ${token}` },
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const controller of inFlight) controller.abort();
      hooks?.close();
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    },
  };
}
