/**
 * Round 9: structured output's checker worker inside the built app's engine host.
 *
 * The engine host is an Electron utility process; the checker compiles schemas and checks answers
 * in a worker thread started from `out/main/structured-output-worker.js` (round 8). This launches
 * the built app, and from its main process starts the built `out/main/engine-host.js` as main
 * does (`utilityProcess.fork`, the real engine, a data root and home of its own), answers its
 * model requests with the scripted mock model server (`packages/mock-model`), and speaks the
 * engine protocol to it over a `MessageChannelMain` port, as a window does. The app's own engine
 * host runs the mock engine and is not used.
 *
 * It shows that in the utility process the worker compiles a schema (and refuses one that does
 * not compile), checks answers, and stops a backtracking `pattern` after 1 s while the host keeps
 * answering requests.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { type ElectronApplication, _electron as electron, expect, test } from "@playwright/test";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");
const hostPath = path.join(appDir, "out", "main", "engine-host.js");

/** An answer whose check backtracks without end on `^(a+)+$`, then one that matches. */
const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  replies: [
    { toolCalls: [{ name: "StructuredOutput", arguments: { s: `${"a".repeat(40)}!` } }] },
    { toolCalls: [{ name: "StructuredOutput", arguments: { s: "aaa" } }] },
  ],
  lanes: { title: { match: { system: "short title" }, replies: [{ text: "Checking" }] } },
};

const SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { s: { type: "string", pattern: "^(a+)+$" } },
  required: ["s"],
};

let root: string;
let mock: ChildProcess | null = null;
let app: ElectronApplication | null = null;

async function startMockServer(scriptFile: string): Promise<string> {
  const child = spawn(process.execPath, [mockCli, "--script", scriptFile, "--port", "0"], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  mock = child;
  createInterface({ input: child.stderr as NodeJS.ReadableStream }).on("line", (line) => {
    process.stdout.write(`[mock-model] ${line}\n`);
  });
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The mock model server did not start")),
      15_000,
    );
    child.once("exit", (code) => reject(new Error(`The mock model server exited (${code})`)));
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).once("line", (line) => {
      clearTimeout(timer);
      const listening = JSON.parse(line) as { event: string; baseUrl: string };
      if (listening.event === "listening") resolve(listening.baseUrl);
      else reject(new Error(`Unexpected first line from the mock model server: ${line}`));
    });
  });
}

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-output-host-"));
  await mkdir(path.join(root, "project"));
  await mkdir(path.join(root, "home"));
  await mkdir(path.join(root, "app-home"));
});

test.afterAll(async () => {
  await app?.close();
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

interface Outcome {
  refused: string | null;
  created: boolean;
  finished: Record<string, unknown> | null;
  results: string[];
  /** The slow check's time, from its call starting to its result. */
  checkMs: number | null;
  /** Round trips of `session.list` sent every 100 ms while the slow check ran. */
  probes: number[];
  log: string;
}

test("the engine host runs the checker's worker, which stops a backtracking pattern", async () => {
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const baseUrl = await startMockServer(scriptFile);

  // The app itself, with the mock engine and a home of its own.
  const appEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) appEnv[key] = value;
  }
  delete appEnv.ELECTRON_RENDERER_URL;
  appEnv.DAWG_ENGINE = "mock";
  appEnv.HOME = path.join(root, "app-home");
  appEnv.DAWG_HOME = path.join(root, "app-data");
  app = await electron.launch({ args: [appDir], cwd: appDir, env: appEnv, timeout: 30_000 });
  app.process().stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));

  // The host under test: the real engine, in a utility process started as main starts its own.
  const hostEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: path.join(root, "home"),
    DAWG_HOME: path.join(root, "data"),
    DAWG_CREDENTIAL_STORE: "file",
  };
  const outcome = (await app.evaluate(
    async ({ utilityProcess, MessageChannelMain }, args): Promise<Outcome> => {
      const child = utilityProcess.fork(args.hostPath, [], {
        serviceName: "dawg-engine-host-test",
        stdio: "pipe",
        env: args.env,
      });
      let log = "";
      child.stdout?.on("data", (chunk) => {
        log += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        log += String(chunk);
      });
      // Main's part: every model request is granted the mock server's model.
      child.on("message", (message: { type?: string; requestId?: string }) => {
        if (message?.type !== "model-request") return;
        child.postMessage({
          type: "model-grant",
          requestId: message.requestId,
          grant: {
            modelId: "e2e-model",
            endpoint: {
              kind: "remote",
              baseUrl: args.baseUrl,
              model: "e2e-model",
              contextWindow: 32_768,
              capabilities: { tools: true, vision: false, reasoning: false, cacheControl: false },
            },
            generation: 1,
          },
        });
      });

      // A window's part: the engine protocol over a fresh channel.
      const { port1, port2 } = new MessageChannelMain();
      child.postMessage({ type: "connect" }, [port2]);
      let nextId = 1;
      const pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      const events: { method: string; params: Record<string, unknown> }[] = [];
      let onEvent = () => {};
      port1.on("message", ({ data }) => {
        const message = (typeof data === "string" ? JSON.parse(data) : data) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: { message: string };
        };
        if (message.method !== undefined && message.id === undefined) {
          events.push({ method: message.method, params: message.params ?? {} });
          onEvent();
          return;
        }
        const waiting = message.id === undefined ? undefined : pending.get(message.id);
        if (waiting === undefined) return;
        pending.delete(message.id as number);
        if (message.error) waiting.reject(new Error(message.error.message));
        else waiting.resolve(message.result);
      });
      port1.start();
      const request = (method: string, params: unknown) =>
        new Promise<unknown>((resolve, reject) => {
          const id = nextId++;
          pending.set(id, { resolve, reject });
          port1.postMessage({ jsonrpc: "2.0", id, method, params });
        });
      const until = async (check: () => boolean, ms: number) => {
        const end = Date.now() + ms;
        while (!check()) {
          if (Date.now() > end) throw new Error(`timed out; host log:\n${log}`);
          await new Promise<void>((resolve) => {
            onEvent = resolve;
            setTimeout(resolve, 50);
          });
        }
      };

      const outcome: Outcome = {
        refused: null,
        created: false,
        finished: null,
        results: [],
        checkMs: null,
        probes: [],
        log: "",
      };
      try {
        await request("initialize", {
          protocolVersion: 3,
          client: { name: "structured-output-host-e2e", version: "0" },
          capabilities: {
            permissionPrompts: false,
            questions: false,
            planApproval: false,
            elicitation: false,
          },
        });
        // A schema that does not compile is refused by the worker's compile.
        await request("session.create", {
          cwd: args.project,
          outputFormat: {
            type: "json_schema",
            schema: { type: "object", properties: { a: { type: "strng" } } },
          },
        }).catch((error: Error) => {
          outcome.refused = error.message;
        });
        const snapshot = (await request("session.create", {
          cwd: args.project,
          outputFormat: { type: "json_schema", schema: args.schema },
        })) as { session: { id: string } };
        outcome.created = true;
        const sessionId = snapshot.session.id;
        const of = (method: string) =>
          events.filter((e) => e.method === method && e.params.sessionId === sessionId);
        await request("session.prompt", {
          sessionId,
          prompt: { content: [{ type: "text", text: "Give the string." }] },
        });
        // While the first answer's check runs, the host keeps answering.
        await until(() => of("tool.started").length > 0, 30_000);
        const started = Date.now();
        while (of("tool.finished").length === 0 && Date.now() - started < 10_000) {
          const sent = Date.now();
          await request("session.list", { projectDir: args.project });
          outcome.probes.push(Date.now() - sent);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await until(() => of("tool.finished").length > 0, 10_000);
        outcome.checkMs = Date.now() - started;
        await until(() => of("turn.finished").length > 0, 30_000);
        outcome.finished = of("turn.finished")[0]?.params ?? null;
        outcome.results = of("tool.finished").map((e) => JSON.stringify(e.params.content));
      } finally {
        port1.close();
        child.kill();
        outcome.log = log;
      }
      return outcome;
    },
    { hostPath, env: hostEnv, baseUrl, project: path.join(root, "project"), schema: SCHEMA },
  )) as Outcome;

  // The worker compiled the schema, and refused the one that does not compile.
  expect(outcome.refused).toContain("The output schema (outputFormat) cannot be used");
  expect(outcome.created).toBe(true);
  // The backtracking check was stopped after its second, and the next answer matched.
  expect(outcome.results[0]).toContain("took longer than 1 second");
  expect(outcome.checkMs).toBeGreaterThanOrEqual(900);
  expect(outcome.checkMs).toBeLessThan(8_000);
  expect(outcome.finished).toMatchObject({
    stopReason: "completed",
    structuredOutput: { output: { s: "aaa" }, rejected: 1, limitReached: false },
  });
  // The host answered all along: several requests during the check, each promptly.
  expect(outcome.probes.length).toBeGreaterThanOrEqual(4);
  expect(Math.max(...outcome.probes)).toBeLessThan(500);
  expect(outcome.log).not.toContain("Uncaught exception");
});
