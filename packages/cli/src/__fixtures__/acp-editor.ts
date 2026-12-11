/**
 * A pretend editor for `dawg acp`'s end-to-end tests: the real command as a child process,
 * driven by the ACP library's own client-side connection over its standard input and output.
 * It answers permission requests and forms (`elicitation/create`) as each test says, and keeps
 * every update, request and `elicitation/complete` it receives. Round 8: it also serves its files
 * (unsaved buffers first, then the disk; writes land in its buffers) and runs commands in
 * terminals of its own, real child processes, for an editor that advertises them.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  type AnyMessage,
  type ClientCapabilities,
  type ClientConnection,
  type CreateElicitationRequest,
  client,
  RequestError,
  type RequestPermissionRequest,
  type SessionNotification,
  type Stream,
} from "@agentclientprotocol/sdk/unstable";
import { type ScriptReply, text } from "@dawg/mock-model";
import { expect } from "vitest";
import type { Child, Harness } from "./harness.ts";

const execFileAsync = promisify(execFile);

/** Sessions name themselves after their first turn; titles get a lane of their own. */
export function withTitles(replies: ScriptReply[]) {
  return {
    replies,
    lanes: {
      title: { match: { hasTools: false }, replies: [text("A title"), text("A title")] },
    },
  };
}

export const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

/** The child's standard input and output as the library's `Stream`, one message per line. */
export function childStream(child: Child): Stream {
  const stdin = child.process.stdin;
  const stdout = child.process.stdout;
  if (stdin === null || stdout === null) throw new Error("no pipes");
  let buffer = "";
  const readable = new ReadableStream<AnyMessage>({
    start(controller) {
      let open = true;
      stdout.on("data", (chunk: string) => {
        buffer += chunk;
        for (let i = buffer.indexOf("\n"); i !== -1; i = buffer.indexOf("\n")) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          // A line that is not JSON fails the purity check of each test, not the reader.
          if (line.trim() !== "" && open) {
            try {
              controller.enqueue(JSON.parse(line) as AnyMessage);
            } catch {}
          }
        }
      });
      stdout.on("close", () => {
        if (!open) return;
        open = false;
        controller.close();
      });
    },
  });
  const writable = new WritableStream<AnyMessage>({
    write: (message) =>
      new Promise<void>((resolve, reject) => {
        stdin.write(`${JSON.stringify(message)}\n`, (error) => (error ? reject(error) : resolve()));
      }),
    close: () => {
      stdin.end();
    },
  });
  return { readable, writable };
}

export type Answer = (
  request: RequestPermissionRequest,
  requestId: unknown,
) => Promise<unknown> | unknown;

/** `signal` aborts when dawg withdraws the form (`$/cancel_request`). */
export type FormAnswer = (
  request: CreateElicitationRequest,
  signal: AbortSignal,
) => Promise<unknown> | unknown;

/** A terminal the pretend editor runs a command in: a real child process. */
export interface FakeTerminal {
  id: string;
  command: string;
  args: string[];
  cwd: string | null;
  env: { name: string; value: string }[];
  outputByteLimit: number | null;
  /** What it printed, the last `outputByteLimit` bytes of it. */
  output: string;
  truncated: boolean;
  process: ChildProcess;
  exit: Promise<{ exitCode: number | null; signal: string | null }>;
  killed: boolean;
  released: boolean;
}

/** The pretend editor's files and terminals (round 8). */
export interface EditorIo {
  /** Unsaved buffers, by absolute path: read before the disk; writes land here. */
  buffers: Map<string, string>;
  /** Every `fs/*` and `terminal/*` request, in order. */
  requests: { method: string; params: Record<string, unknown> }[];
  /** Answers `fs/read_text_file` instead of the buffers and the disk, when set. */
  read: ((params: { path: string }) => Promise<unknown> | unknown) | null;
  /** Answers `fs/write_text_file` instead of the buffers, when set. */
  write: ((params: { path: string; content: string }) => Promise<unknown> | unknown) | null;
  /** Terminals made, by id. */
  terminals: Map<string, FakeTerminal>;
  /** Answers `terminal/output` instead of the terminal, when set. */
  output: ((terminal: FakeTerminal) => unknown) | null;
}

export interface Editor {
  child: Child;
  /** Round 8: the editor's files and terminals. */
  io: EditorIo;
  connection: ClientConnection;
  agent: ClientConnection["agent"];
  updates: SessionNotification[];
  asked: RequestPermissionRequest[];
  /** Every `elicitation/create` dawg sent. */
  forms: CreateElicitationRequest[];
  /** Every `elicitation/complete` dawg sent. */
  completed: string[];
  /** How the next permission requests are answered. */
  answer: Answer;
  /** How the next forms are answered. */
  answerForm: FormAnswer;
  initialize(capabilities?: ClientCapabilities): Promise<void>;
  newSession(extra?: Record<string, unknown>): Promise<string>;
  /** Writes a raw line to dawg's standard input. */
  raw(line: string): void;
}

/** Starts `dawg acp` and connects to it as an editor. */
export function editor(harness: Harness, args: string[] = [], endpoint?: string): Editor {
  const child = harness.spawn(["acp", "--endpoint", endpoint ?? harness.mock.baseUrl, ...args]);
  const updates: SessionNotification[] = [];
  const asked: RequestPermissionRequest[] = [];
  const forms: CreateElicitationRequest[] = [];
  const completed: string[] = [];
  const io: EditorIo = {
    buffers: new Map(),
    requests: [],
    read: null,
    write: null,
    terminals: new Map(),
    output: null,
  };
  const ed: Editor = {
    child,
    io,
    updates,
    asked,
    forms,
    completed,
    answer: () => ({ outcome: { outcome: "cancelled" } }),
    answerForm: () => ({ action: "cancel" }),
    connection: null as unknown as ClientConnection,
    agent: null as unknown as ClientConnection["agent"],
    async initialize(capabilities = {}) {
      const init = await ed.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: capabilities,
      });
      expect(init.protocolVersion).toBe(1);
    },
    async newSession(extra = {}) {
      const created = await ed.agent.request("session/new", {
        cwd: harness.project,
        mcpServers: [],
        ...extra,
      });
      return created.sessionId;
    },
    raw(line) {
      child.process.stdin?.write(`${line}\n`);
    },
  };
  const app = client({ name: "test-editor" })
    .onRequest("session/request_permission", async ({ params, requestId }) => {
      asked.push(params);
      return (await ed.answer(params, requestId)) as never;
    })
    .onRequest("elicitation/create", async ({ params, signal }) => {
      forms.push(params);
      return (await ed.answerForm(params, signal)) as never;
    })
    .onNotification("elicitation/complete", ({ params }) => {
      completed.push(params.elicitationId);
    })
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
    })
    .onRequest("fs/read_text_file", async ({ params }) => {
      io.requests.push({ method: "fs/read_text_file", params });
      if (io.read !== null) return (await io.read(params)) as never;
      const buffer = io.buffers.get(params.path);
      if (buffer !== undefined) return { content: buffer };
      try {
        return { content: await readFile(params.path, "utf8") };
      } catch {
        throw new RequestError(-32002, `No file at ${params.path}`);
      }
    })
    .onRequest("fs/write_text_file", async ({ params }) => {
      io.requests.push({ method: "fs/write_text_file", params });
      if (io.write !== null) return (await io.write(params)) as never;
      io.buffers.set(params.path, params.content);
      return {};
    })
    .onRequest("terminal/create", ({ params }) => {
      io.requests.push({ method: "terminal/create", params });
      const terminal = runTerminal(`term-${io.terminals.size + 1}`, params, harness.env);
      io.terminals.set(terminal.id, terminal);
      return { terminalId: terminal.id };
    })
    .onRequest("terminal/wait_for_exit", async ({ params }) => {
      io.requests.push({ method: "terminal/wait_for_exit", params });
      return await terminalFor(io, params.terminalId).exit;
    })
    .onRequest("terminal/output", async ({ params }) => {
      io.requests.push({ method: "terminal/output", params });
      const terminal = terminalFor(io, params.terminalId);
      if (io.output !== null) return io.output(terminal) as never;
      const done = terminal.process.exitCode !== null || terminal.process.signalCode !== null;
      return {
        output: terminal.output,
        truncated: terminal.truncated,
        ...(done ? { exitStatus: await terminal.exit } : {}),
      };
    })
    .onRequest("terminal/kill", ({ params }) => {
      io.requests.push({ method: "terminal/kill", params });
      const terminal = terminalFor(io, params.terminalId);
      terminal.killed = true;
      stopGroup(terminal.process);
      return {};
    })
    .onRequest("terminal/release", ({ params }) => {
      io.requests.push({ method: "terminal/release", params });
      const terminal = terminalFor(io, params.terminalId);
      terminal.released = true;
      stopGroup(terminal.process);
      return {};
    });
  ed.connection = app.connect(childStream(child));
  ed.agent = ed.connection.agent;
  return ed;
}

function terminalFor(io: EditorIo, terminalId: string): FakeTerminal {
  const terminal = io.terminals.get(terminalId);
  if (terminal === undefined || terminal.released) {
    throw new RequestError(-32602, `No terminal ${terminalId}`);
  }
  return terminal;
}

/** Kills a terminal's command and whatever it started (it leads its own process group). */
function stopGroup(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
}

/** Runs a `terminal/create` request's command, as an editor's terminal would. */
function runTerminal(
  id: string,
  params: {
    command: string;
    args?: string[] | undefined;
    cwd?: string | null | undefined;
    env?: { name: string; value: string }[] | undefined;
    outputByteLimit?: number | null | undefined;
  },
  base: Record<string, string>,
): FakeTerminal {
  const env = { ...base };
  for (const variable of params.env ?? []) env[variable.name] = variable.value;
  const child = spawn(params.command, params.args ?? [], {
    cwd: params.cwd ?? undefined,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const terminal: FakeTerminal = {
    id,
    command: params.command,
    args: params.args ?? [],
    cwd: params.cwd ?? null,
    env: params.env ?? [],
    outputByteLimit: params.outputByteLimit ?? null,
    output: "",
    truncated: false,
    process: child,
    exit: new Promise((resolve) => {
      child.once("close", (code, signal) => resolve({ exitCode: code, signal }));
      child.once("error", () => resolve({ exitCode: 127, signal: null }));
    }),
    killed: false,
    released: false,
  };
  const take = (chunk: Buffer) => {
    let bytes = Buffer.concat([Buffer.from(terminal.output, "utf8"), chunk]);
    const limit = terminal.outputByteLimit;
    if (limit !== null && bytes.length > limit) {
      bytes = bytes.subarray(bytes.length - limit);
      terminal.truncated = true;
    }
    terminal.output = bytes.toString("utf8");
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  return terminal;
}

/** Every line dawg wrote to standard output is a JSON-RPC 2.0 message. */
export function expectPureStdout(child: Child): void {
  const lines = child
    .stdout()
    .split("\n")
    .filter((l) => l !== "");
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(() => JSON.parse(line), line).not.toThrow();
    expect((JSON.parse(line) as { jsonrpc?: string }).jsonrpc).toBe("2.0");
  }
}

export const ofKind = <K extends SessionNotification["update"]["sessionUpdate"]>(
  updates: readonly SessionNotification[],
  kind: K,
) =>
  updates
    .map((u) => u.update)
    .filter((u): u is Extract<SessionNotification["update"], { sessionUpdate: K }> => {
      return u.sessionUpdate === kind;
    });

export const agentText = (updates: readonly SessionNotification[]) =>
  ofKind(updates, "agent_message_chunk")
    .map((u) => (u.content.type === "text" ? u.content.text : ""))
    .join("");

export const allowOnce = () => ({ outcome: { outcome: "selected", optionId: "allow-once" } });

export async function closeEditor(ed: Editor) {
  ed.child.process.stdin?.end();
  return ed.child.exited;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The processes under `child` whose command line starts with `command`, once there is one. */
export async function descendants(child: Child, command: string): Promise<number[]> {
  const root = child.process.pid;
  if (root === undefined) throw new Error("dawg did not start");
  const end = Date.now() + 15_000;
  for (;;) {
    const { stdout } = await execFileAsync("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="]);
    const rows = stdout.split("\n").flatMap((line) => {
      const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return row === null
        ? []
        : [{ pid: Number(row[1]), ppid: Number(row[2]), command: row[3] as string }];
    });
    const under = new Set([root]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const row of rows) {
        if (!under.has(row.pid) && under.has(row.ppid)) {
          under.add(row.pid);
          grew = true;
        }
      }
    }
    const found = rows
      .filter((r) => under.has(r.pid) && r.command.startsWith(command))
      .map((r) => r.pid);
    if (found.length > 0) return found;
    if (Date.now() > end) throw new Error(`${command} never started`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
