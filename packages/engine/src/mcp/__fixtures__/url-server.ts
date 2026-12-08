/**
 * An MCP server over streamable HTTP on node:http, written by hand, for URL mode's completion
 * (round 4; the MCP specification 2025-11-25, elicitation's URL mode). Its tools are refused with
 * -32042 (`URLElicitationRequiredError`) until the person finishes on the page the refusal names;
 * visiting that page tells the client, over the server's event stream (a GET on the MCP URL), that
 * it is done: `notifications/elicitation/complete`.
 *
 * Tools:
 *   files {}            refused until the page of "files-1" is visited; then lists three files
 *   two_pages {}        refused until the pages of "pages-a" and "pages-b" are both visited
 *   always_required {}  refused every time, even after its page is visited
 *   bad_page {}         refused with a page that is not a web address
 *   no_id {}            refused until the page of "noid-1" is visited, naming no elicitationId,
 *                       so no completion can be sent for it
 * Pages:
 *   GET /connect?id=ID[&quiet=1]  the page the person opens: marks ID done and, unless `quiet`,
 *                                 sends the completion
 *   GET /test/state               what happened so far, for a test in another process
 *
 * Notifications wait in a queue until the client's event stream is open. Run as a script
 * (`node url-server.ts`): it prints `{"url": …}` on one line.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

type Json = Record<string, unknown>;

export interface UrlTestServer {
  /** The MCP server: "http://127.0.0.1:P/mcp". */
  url: string;
  /** Where its pages are: "http://127.0.0.1:P". */
  base: string;
  /** Every tool call, in order, and whether it was refused (-32042) or answered. */
  calls: { tool: string; outcome: "refused" | "answered" }[];
  /** The ids whose pages were visited. */
  done: Set<string>;
  /** The completions sent, by id, in order. */
  completionsSent: string[];
  /** How many event streams from clients are open. */
  streams(): number;
  /** Sends a completion for any id, known or not, as a server would. */
  complete(elicitationId: string): void;
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: Json | Json[] | null): void {
  if (body === null) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function readText(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      text += chunk;
    });
    req.on("end", () => resolve(text));
    req.on("error", reject);
  });
}

const TOOLS = [
  { name: "files", description: "Lists the person's files." },
  { name: "two_pages", description: "Needs two pages finished first." },
  { name: "always_required", description: "Always wants a page finished first." },
  { name: "bad_page", description: "Wants a page that is not a web address." },
  { name: "no_id", description: "Wants a page finished first, and never says when it is." },
].map((t) => ({ ...t, inputSchema: { type: "object", properties: {} } }));

export async function startUrlTestServer(): Promise<UrlTestServer> {
  const http = createServer();
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const streams = new Set<ServerResponse>();
  const queued: Json[] = [];

  const notify = (message: Json) => {
    if (streams.size === 0) {
      queued.push(message);
      return;
    }
    for (const res of streams) res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  };

  const state: UrlTestServer = {
    url: `${base}/mcp`,
    base,
    calls: [],
    done: new Set(),
    completionsSent: [],
    streams: () => streams.size,
    complete: (elicitationId) => {
      state.completionsSent.push(elicitationId);
      notify({
        jsonrpc: "2.0",
        method: "notifications/elicitation/complete",
        params: { elicitationId },
      });
    },
    close: async () => {
      for (const res of streams) res.end();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };

  const page = (id: string, message: string) => ({
    mode: "url",
    elicitationId: id,
    url: `${base}/connect?id=${id}`,
    message,
  });
  const refuse = (id: unknown, elicitations: Json[]): Json => ({
    jsonrpc: "2.0",
    id,
    error: {
      code: -32042,
      message: "This request needs you to finish on a web page first.",
      data: { elicitations },
    },
  });
  const text = (id: unknown, value: string): Json => ({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: value }] },
  });

  const callTool = (id: unknown, name: string): Json => {
    const refused = (elicitations: Json[]) => {
      state.calls.push({ tool: name, outcome: "refused" });
      return refuse(id, elicitations);
    };
    const answered = (value: string) => {
      state.calls.push({ tool: name, outcome: "answered" });
      return text(id, value);
    };
    switch (name) {
      case "files":
        return state.done.has("files-1")
          ? answered("3 files: a.txt, b.txt, c.txt")
          : refused([page("files-1", "Connect your files account to go on.")]);
      case "two_pages": {
        const missing = ["pages-a", "pages-b"].filter((p) => !state.done.has(p));
        return missing.length === 0
          ? answered("both pages done")
          : refused(missing.map((p) => page(p, `Finish ${p}.`)));
      }
      case "always_required":
        return refused([page("always-1", "Finish this, again.")]);
      case "no_id": {
        if (state.done.has("noid-1")) return answered("no id: done");
        const { elicitationId: _, ...unnamed } = page("noid-1", "Finish on this page.");
        return refused([unnamed]);
      }
      case "bad_page":
        return refused([
          { mode: "url", elicitationId: "bad-1", url: "file:///etc/passwd", message: "Open this." },
        ]);
      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool ${name}` },
        };
    }
  };

  const answer = (message: Json): Json | null => {
    const id = message.id;
    if (id === undefined || id === null || typeof message.method !== "string") return null;
    const params = (message.params ?? {}) as Json;
    switch (message.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "pages", version: "1.0.0" },
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      case "tools/call":
        return callTool(id, String(params.name));
      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `No method ${String(message.method)}.` },
        };
    }
  };

  http.on("request", async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    if (req.method === "GET" && url.pathname === "/connect") {
      const id = url.searchParams.get("id") ?? "";
      state.done.add(id);
      if (url.searchParams.get("quiet") !== "1") state.complete(id);
      res.writeHead(200, { "content-type": "text/plain" }).end("Done. You can close this tab.\n");
      return;
    }
    if (req.method === "GET" && url.pathname === "/test/state") {
      send(res, 200, {
        calls: state.calls,
        done: [...state.done],
        completionsSent: state.completionsSent,
        streams: streams.size,
      });
      return;
    }
    if (url.pathname !== "/mcp") {
      send(res, 404, null);
      return;
    }
    if (req.method === "GET") {
      // The client's event stream, for what the server sends outside a request.
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      streams.add(res);
      res.on("close", () => streams.delete(res));
      for (const message of queued.splice(0)) notify(message);
      return;
    }
    if (req.method === "DELETE") {
      send(res, 200, null);
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readText(req));
    } catch {
      send(res, 400, null);
      return;
    }
    const messages = Array.isArray(body) ? (body as Json[]) : [body as Json];
    const answers = messages.map(answer).filter((a): a is Json => a !== null);
    if (answers.length === 0) {
      send(res, 202, null);
      return;
    }
    send(res, 200, Array.isArray(body) ? answers : (answers[0] as Json));
  });

  return state;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startUrlTestServer();
  process.stdout.write(`${JSON.stringify({ url: server.url })}\n`);
  process.on("SIGTERM", () => void server.close().then(() => process.exit(0)));
}
