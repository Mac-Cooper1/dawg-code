/** The speed command against a made-up llama-server: no model, and nothing leaves this machine. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { tempDir } from "./__fixtures__/paths.ts";
import { main } from "./cli.ts";
import { type SpeedResult, speedOrigin } from "./speed.ts";

interface Completion {
  prompt: number[];
  n_predict: number;
  cache_prompt: boolean;
}

interface FakeServer {
  origin: string;
  completions: Completion[];
  /** The authorization header of every request. */
  keys: (string | undefined)[];
}

let dir: string;
let cleanup: () => void;
let out: string[];
let server: http.Server | null = null;
beforeEach(() => {
  ({ dir, cleanup } = tempDir());
  out = [];
  const print = (...a: unknown[]) => void out.push(a.join(" "));
  vi.spyOn(console, "log").mockImplementation(print);
  vi.spyOn(console, "error").mockImplementation(print);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  server?.closeAllConnections();
  server?.close();
  server = null;
  cleanup();
});

/**
 * Reads 1,000 tokens a second and generates 20, except where `slow` says how many times slower a
 * run is, by its place in the order. A token is one word.
 */
async function startServer(
  options: {
    window?: number;
    slow?: number[];
    completion?: (res: http.ServerResponse, authorization: string) => void;
  } = {},
): Promise<FakeServer> {
  const fake: FakeServer = { origin: "", completions: [], keys: [] };
  const vocabulary = new Map<string, number>();
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  server = http.createServer(async (req, res) => {
    let text = "";
    for await (const piece of req) text += (piece as Buffer).toString("utf8");
    fake.keys.push(req.headers.authorization);
    if (req.url === "/props") {
      json(res, 200, {
        default_generation_settings: { n_ctx: options.window ?? 32768 },
        total_slots: 2,
        model_path: "/Users/someone/models/tiny-q4.gguf",
        model_alias: "tiny-4b-q4",
        build_info: "b12359-fake",
      });
    } else if (req.url === "/tokenize") {
      const words = (JSON.parse(text) as { content: string }).content.split(" ");
      const tokens = words.map((word) => {
        if (!vocabulary.has(word)) vocabulary.set(word, vocabulary.size);
        return vocabulary.get(word);
      });
      json(res, 200, { tokens });
    } else if (req.url === "/completion") {
      const slow = options.slow?.[fake.completions.length] ?? 1;
      const body = JSON.parse(text) as Completion;
      fake.completions.push(body);
      if (options.completion) {
        options.completion(res, req.headers.authorization ?? "");
        return;
      }
      json(res, 200, {
        content: "x",
        timings: {
          cache_n: 0,
          prompt_n: body.prompt.length,
          prompt_ms: body.prompt.length * slow,
          predicted_n: body.n_predict,
          predicted_ms: body.n_predict * 50 * slow,
        },
      });
    } else {
      json(res, 404, { error: { message: "File Not Found" } });
    }
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  fake.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

test("measures each size, prints medians and writes every run", async () => {
  // The second size's first run is 4 times slower: the median leaves it out.
  const fake = await startServer({ slow: [1, 1, 1, 4, 1, 1] });
  const file = join(dir, "new-folder", "speed.json");
  const args = ["--endpoint", `${fake.origin}/v1/`, "--sizes", "50,200", "--label", "test Mac"];
  expect(await main(["speed", ...args, "--out", file])).toBe(0);

  const text = out.join("\n");
  expect(text).toContain("Model: tiny-4b-q4; build: b12359-fake; window: 32768 tokens");
  expect(text).toContain("Medians over 3 run(s) of each size, generating 64 tokens in each.");
  expect(text).toContain("| 50 | 1000.0 | 20.0 |");
  expect(text).toContain("| 200 | 1000.0 | 20.0 |");

  const saved = JSON.parse(readFileSync(file, "utf8")) as SpeedResult;
  expect(saved).toMatchObject({
    schema: 1,
    endpoint: fake.origin,
    label: "test Mac",
    // The file's name only: its folder is the person's.
    server: { model: "tiny-q4.gguf", alias: "tiny-4b-q4", build: "b12359-fake", window: 32768 },
    generate: 64,
  });
  expect(saved.sizes.map((s) => [s.size, s.runs.length])).toEqual([
    [50, 3],
    [200, 3],
  ]);
  expect(saved.sizes[1]?.runs[0]).toEqual({
    prompt_n: 200,
    prompt_ms: 800,
    cache_n: 0,
    predicted_n: 64,
    predicted_ms: 12800,
    read_tokens_per_second: 250,
    gen_tokens_per_second: 5,
  });

  // Nothing can be reused: no caching, and no two prompts begin alike.
  expect(fake.completions.map((c) => c.prompt.length)).toEqual([50, 50, 50, 200, 200, 200]);
  expect(fake.completions.every((c) => c.cache_prompt === false && c.n_predict === 64)).toBe(true);
  expect(new Set(fake.completions.map((c) => c.prompt[0])).size).toBe(6);
  // No key was named, so none was sent.
  expect(fake.keys.every((key) => key === undefined)).toBe(true);
});

test("without --out the runs go to the results folder", async () => {
  const fake = await startServer();
  const args = ["--endpoint", fake.origin, "--sizes", "10", "--runs", "1", "--results-dir", dir];
  expect(await main(["speed", ...args])).toBe(0);
  const files = readdirSync(join(dir, "speed"));
  expect(files).toHaveLength(1);
  expect(files[0]).toMatch(/^\d{8}T\d{6}Z-tiny-4b-q4\.json$/);
});

test("refuses a size the window cannot hold before it measures anything", async () => {
  const fake = await startServer({ window: 8192 });
  const file = join(dir, "speed.json");
  expect(await main(["speed", "--endpoint", fake.origin, "--out", file])).toBe(1);
  expect(out.join("\n")).toContain(
    "the server's window is 8192 tokens, too small to read 16000 and generate 64. Use --sizes 2000,8000",
  );
  expect(fake.completions).toEqual([]);
  expect(existsSync(file)).toBe(false);

  // The reply needs room too: 8128 + 64 would fill the window to the last token.
  expect(await main(["speed", "--endpoint", fake.origin, "--sizes", "8128"])).toBe(1);
  const smaller = ["--endpoint", fake.origin, "--sizes", "8127", "--runs", "1", "--out", file];
  expect(await main(["speed", ...smaller])).toBe(0);
});

test("the key is sent, and never printed or written", async () => {
  const key = ["made", "up", "key", "4711"].join("-");
  vi.stubEnv("SPEED_TEST_KEY", key);
  const fake = await startServer();
  const file = join(dir, "speed.json");
  const args = ["--endpoint-key-env", "SPEED_TEST_KEY", "--sizes", "10", "--runs", "1"];
  expect(await main(["speed", "--endpoint", fake.origin, ...args, "--out", file])).toBe(0);
  expect(new Set(fake.keys)).toEqual(new Set([`Bearer ${key}`]));
  expect(readFileSync(file, "utf8")).not.toContain(key);
  server?.closeAllConnections();
  server?.close();

  // A server that repeats what it was sent.
  const rude = await startServer({
    completion: (res, authorization) => {
      res.writeHead(401);
      res.end(`no entry with ${authorization}`);
    },
  });
  expect(await main(["speed", "--endpoint", rude.origin, ...args])).toBe(1);
  expect(out.join("\n")).toContain("/completion answered HTTP 401: no entry with Bearer [key]");
  expect(out.join("\n")).not.toContain(key);

  expect(await main(["speed", "--endpoint", rude.origin, "--endpoint-key-env", "NOT_SET"])).toBe(2);
});

test("says so when the server is not llama-server, or not there", async () => {
  const fake = await startServer({ completion: (res) => res.end('{"choices":[]}') });
  expect(await main(["speed", "--endpoint", fake.origin, "--sizes", "10"])).toBe(1);
  expect(out.join("\n")).toContain("/completion did not answer as llama-server does");

  // An address that nothing ever answered at. The closed server's own address will not do: a
  // connection kept alive from the request above can be handed out once more, and the failure
  // is then ECONNRESET.
  const gone = http.createServer();
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  const { port } = gone.address() as AddressInfo;
  await new Promise((resolve) => gone.close(resolve));
  expect(await main(["speed", "--endpoint", `http://127.0.0.1:${port}`])).toBe(1);
  expect(out.join("\n")).toContain("could not reach the server: ECONNREFUSED");
});

test("the address: an origin or its /v1 URL, with nothing else in it", async () => {
  expect(speedOrigin("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
  expect(speedOrigin("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
  expect(speedOrigin("https://mac.local/v1/")).toBe("https://mac.local");
  for (const bad of [
    "127.0.0.1:8080",
    "ftp://x",
    "http://x/v1/chat",
    "http://me:hunter2@x/v1",
    "http://x/v1?key=hunter2",
  ]) {
    expect(await main(["speed", "--endpoint", bad])).toBe(2);
  }
  expect(out.join("\n")).not.toContain("hunter2");
  expect(await main(["speed"])).toBe(2);
  expect(await main(["speed", "--endpoint", "http://x", "--sizes", "2k"])).toBe(2);
  expect(await main(["speed", "--endpoint", "http://x", "--sizes", ","])).toBe(2);
});
