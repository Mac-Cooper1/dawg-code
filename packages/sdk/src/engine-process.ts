/**
 * Where a query's engine runs: a process of its own (engine-main.ts), joined over the engine
 * protocol on its standard input and output, as `dawg serve` is. Spec note in
 * docs/specs/phase-5-long-tail-and-release.md ("Library API"): a process per query gives each
 * query its own environment and working directory, keeps the engine's process-wide parts (exit
 * hooks, signal handling, the bundled runtime) out of the caller's process, and lets closing
 * the query stop everything it started.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  type Client,
  type ClientCapabilities,
  createClient,
  createNdjsonTransport,
  DEFAULT_MAX_LINE_LENGTH,
} from "@dawg/protocol";
import type { HookSetting } from "./hooks.ts";
import type { ListedModel } from "./info.ts";

const ENTRY = fileURLToPath(new URL("./engine-main.ts", import.meta.url));

/** How long a closing engine gets to close its sessions before it is asked again, then killed. */
const CLOSE_WAIT_MS = 8_000;
const TERM_WAIT_MS = 3_000;
/** Lines of the engine's standard error kept, to say why it stopped. */
const STDERR_LINES = 8;

/** The settings the engine process gets on its side channel. */
export interface EngineSettings {
  endpoint?: string;
  /** The model endpoint's key (`dawg.apiKey`, else `DAWG_API_KEY`). */
  apiKey?: string;
  /** `DAWG_SEARCH_API_KEY`, for WebSearch. */
  searchApiKey?: string;
  /** Turns bypassPermissions mode off for everything the engine runs. */
  bypassDisabled?: boolean;
  modelFile?: string;
  contextSize?: number;
  model?: string;
  allowedTools: string[];
  disallowedTools: string[];
  maxTurns?: number;
  sandbox?: boolean;
  systemPrompt?: { replace?: string; append?: string };
  /** Fork this session (null: the latest in `cwd`) before serving, and report the copy's id. */
  fork?: { sessionId: string | null; cwd: string };
  /**
   * Added (round 7 follow-up): the query's hook callbacks (hooks.ts), on its loopback server,
   * with the header that server wants.
   */
  hooks?: { authorization: string; callbacks: HookSetting[] };
  /** Added (round 8): `tools`, the built-in tools every session offers; absent for all. */
  tools?: string[];
  /** Added (round 8): `skills`, the main conversation's skills; absent for all. */
  skills?: string[];
  /** Added (round 8): the `settings` option's `env`, as the flag settings level. */
  settingsEnv?: Record<string, string>;
}

/** What the engine process says on its side channel. */
export type SideMessage =
  | { kind: "ready"; version: string; forked: string | null }
  | { kind: "failed"; message: string }
  | { kind: "session"; sessionId: string; tools: string[] }
  /** Added (round 8): the answer to the library's `listModels`. */
  | { kind: "models"; id: number; models: ListedModel[] | null; error?: string };

/** Added (round 8): what the library asks on the side channel after the settings. */
export type SideRequest = { kind: "listModels"; id: number };

export interface EngineProcess {
  client: Client;
  version: string;
  /** The copy `fork` made, or null. */
  forked: string | null;
  pid: number;
  /** The built-in tools of an opened session, as the engine reported them. */
  tools(sessionId: string, waitMs?: number): Promise<string[] | null>;
  /** Added (round 8): the models the endpoint offers, as the engine process lists them. */
  models(): Promise<ListedModel[]>;
  /** The engine's last lines of diagnostics, to say why it stopped. */
  stderrTail(): string;
  /** Ends the connection and waits for the process to exit, killing it if it must. */
  close(): Promise<void>;
}

/**
 * Added (round 7 follow-up): `env` with 127.0.0.1 in `NO_PROXY` and `no_proxy`. The engine
 * reaches the query's loopback server (tools, hook callbacks) with its bearer token; a proxy the
 * caller's environment names (`HTTP_PROXY` with `NODE_USE_ENV_PROXY`) must never get it.
 */
export function loopbackUnproxied(env: Record<string, string>): Record<string, string> {
  const out = { ...env };
  for (const key of ["NO_PROXY", "no_proxy"]) {
    const hosts = (out[key] ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter((host) => host !== "");
    if (!hosts.includes("127.0.0.1")) hosts.push("127.0.0.1");
    out[key] = hosts.join(",");
  }
  return out;
}

export class EngineStartError extends Error {
  override name = "EngineStartError";
}

export async function startEngineProcess(input: {
  cwd: string;
  env: Record<string, string>;
  settings: EngineSettings;
  capabilities: ClientCapabilities;
  clientVersion: string;
  /** The engine's diagnostic output; null to drop it. */
  stderr: ((data: string) => void) | null;
}): Promise<EngineProcess> {
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [ENTRY], {
      cwd: input.cwd,
      env: loopbackUnproxied(input.env),
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      // Its own process group: a terminal's Ctrl+C is the caller's to handle, not the engine's.
      detached: true,
    });
  } catch (error) {
    throw new EngineStartError(
      `Could not start the engine: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const pid = child.pid ?? -1;
  let exitedFlag = false;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      exitedFlag = true;
      resolve();
    });
    child.once("error", () => {
      exitedFlag = true;
      resolve();
    });
  });

  const lastLines: string[] = [];
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (line.trim() !== "") lastLines.push(line.trim());
    }
    lastLines.splice(0, Math.max(0, lastLines.length - STDERR_LINES));
    if (input.stderr !== null) {
      try {
        input.stderr(chunk);
      } catch {
        // The caller's callback failing must not stop the query.
      }
    }
  });

  const side = child.stdio[3] as unknown as NodeJS.ReadWriteStream & { destroy(): void };
  side.on("error", () => {});
  const sessionTools = new Map<string, string[]>();
  const modelAnswers = new Map<
    number,
    (message: Extract<SideMessage, { kind: "models" }>) => void
  >();
  let nextRequest = 1;
  const toolWaiters = new Set<() => void>();
  let ready: (message: SideMessage) => void = () => {};
  const firstWord = new Promise<SideMessage>((resolve) => {
    ready = resolve;
  });
  let buffer = "";
  side.setEncoding("utf8");
  side.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      let message: SideMessage;
      try {
        message = JSON.parse(line) as SideMessage;
      } catch {
        continue;
      }
      if (message.kind === "session") {
        sessionTools.set(message.sessionId, message.tools);
        for (const wake of [...toolWaiters]) wake();
      } else if (message.kind === "models") {
        modelAnswers.get(message.id)?.(message);
        modelAnswers.delete(message.id);
      } else {
        ready(message);
      }
    }
  });
  side.write(`${JSON.stringify(input.settings)}\n`);

  const why = () =>
    lastLines.length === 0 ? "The engine stopped before it was ready." : lastLines.join("\n");
  const kill = async () => {
    for (const [signal, wait] of [
      ["SIGTERM", TERM_WAIT_MS],
      ["SIGKILL", TERM_WAIT_MS],
    ] as const) {
      if (exitedFlag) return;
      try {
        // The whole group: the engine's own helpers go with it.
        process.kill(-pid, signal);
      } catch {
        child.kill(signal);
      }
      await Promise.race([exited, delay(wait)]);
    }
  };

  const started = await Promise.race([
    firstWord,
    exited.then((): SideMessage => ({ kind: "failed", message: why() })),
  ]);
  if (started.kind !== "ready") {
    await kill();
    side.destroy();
    throw new EngineStartError(started.kind === "failed" ? started.message : why());
  }

  const client = createClient(
    createNdjsonTransport({
      input: child.stdout as NonNullable<typeof child.stdout>,
      output: child.stdin as NonNullable<typeof child.stdin>,
      maxLineLength: DEFAULT_MAX_LINE_LENGTH,
    }),
    // Turns wait on the caller's callbacks for as long as they take.
    { timeoutMs: 0, onProblem: (p) => input.stderr?.(`${p.kind}: ${p.message}\n`) },
  );
  let closing: Promise<void> | null = null;
  const engine: EngineProcess = {
    client,
    version: started.version,
    forked: started.forked,
    pid,
    async tools(sessionId, waitMs = 3_000) {
      const end = Date.now() + waitMs;
      while (!sessionTools.has(sessionId) && Date.now() < end && !exitedFlag) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, Math.max(1, end - Date.now()));
          function done() {
            clearTimeout(timer);
            toolWaiters.delete(done);
            resolve();
          }
          toolWaiters.add(done);
        });
      }
      return sessionTools.get(sessionId) ?? null;
    },
    async models() {
      const id = nextRequest++;
      const answer = new Promise<Extract<SideMessage, { kind: "models" }>>((resolve) => {
        modelAnswers.set(id, resolve);
      });
      const request: SideRequest = { kind: "listModels", id };
      side.write(`${JSON.stringify(request)}\n`);
      const message = await Promise.race([
        answer,
        exited.then(() => ({
          kind: "models" as const,
          id,
          models: null,
          error: "The engine stopped.",
        })),
      ]);
      if (message.models === null) {
        throw new Error(`The models could not be listed: ${message.error ?? "no answer"}`);
      }
      return message.models;
    },
    stderrTail: () => lastLines.join("\n"),
    close() {
      closing ??= (async () => {
        // Ending its input closes every session (a running turn is interrupted and saved) and
        // stops what they started; then it exits by itself.
        client.close();
        side.end();
        await Promise.race([exited, delay(CLOSE_WAIT_MS)]);
        await kill();
        side.destroy();
      })();
      return closing;
    },
  };
  try {
    await client.initialize({
      client: { name: "dawg-sdk", version: input.clientVersion },
      capabilities: input.capabilities,
    });
  } catch (error) {
    await engine.close();
    throw new EngineStartError(
      `The engine did not answer: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return engine;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
