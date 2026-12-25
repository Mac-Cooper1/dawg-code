/**
 * How fast a machine reads and generates with the model its llama-server has loaded: no agent, no
 * task, no proxy. For each size it sends a made-up prompt of that many tokens to `/completion` and
 * reads the server's own `timings`.
 *
 * llama-server's HTTP API: https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md
 */
import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { basename, dirname } from "node:path";
import { z } from "zod";
import { fmtSpeed, median } from "./report.ts";

/** Tokens each run generates: enough for a steady speed, few enough to be quick on a slow Mac. */
export const SPEED_GENERATE = 64;
export const SPEED_SIZES: readonly number[] = [2000, 8000, 16000];
export const SPEED_RUNS = 3;

const propsSchema = z.looseObject({
  default_generation_settings: z.looseObject({ n_ctx: z.number().int().positive() }),
  total_slots: z.number().optional(),
  model_path: z.string().optional(),
  model_alias: z.string().optional(),
  build_info: z.string().optional(),
});
const tokensSchema = z.looseObject({ tokens: z.array(z.number()) });
const completionSchema = z.looseObject({
  timings: z.looseObject({
    cache_n: z.number().nullable().optional(),
    prompt_n: z.number(),
    prompt_ms: z.number(),
    predicted_n: z.number(),
    predicted_ms: z.number(),
  }),
});

/** One prompt read and answered. The names are those of the server's `timings`. */
export interface SpeedRun {
  prompt_n: number;
  prompt_ms: number;
  /** Tokens the server did not have to read. Always 0, or null from a build that does not say. */
  cache_n: number | null;
  predicted_n: number;
  predicted_ms: number;
  read_tokens_per_second: number | null;
  gen_tokens_per_second: number | null;
}

export interface SpeedResult {
  schema: 1;
  started_at: string;
  endpoint: string;
  label: string | null;
  server: {
    /** The model file's name, without its folder (which can name the person). */
    model: string | null;
    alias: string | null;
    build: string | null;
    /** Tokens one slot holds. */
    window: number;
    slots: number | null;
  };
  generate: number;
  sizes: {
    size: number;
    runs: SpeedRun[];
    median: {
      prompt_n: number | null;
      read_tokens_per_second: number | null;
      gen_tokens_per_second: number | null;
    };
  }[];
}

export interface SpeedOptions {
  /** The server's origin, or its /v1 URL. */
  endpoint: string;
  apiKey?: string;
  sizes?: readonly number[];
  runs?: number;
  label?: string;
  onRun?: (size: number, run: SpeedRun, done: number, total: number) => void;
}

/** The server's root from what the person gave. The URL is not repeated: it could hold a key. */
export function speedOrigin(endpoint: string): string {
  let url: URL | null = null;
  try {
    url = new URL(endpoint);
  } catch {
    // Reported below, with every other bad address.
  }
  const ok =
    url !== null &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    /^\/(v1\/?)?$/.test(url.pathname) &&
    `${url.username}${url.password}${url.search}${url.hash}` === "";
  if (url === null || !ok) {
    throw new Error(
      "--endpoint must be llama-server's own address, such as http://127.0.0.1:8080 or " +
        "http://127.0.0.1:8080/v1, with no key in it (use --endpoint-key-env)",
    );
  }
  return url.origin;
}

const WORDS = (
  "the a one some every that this and but so then while after before with from into over " +
  "river lamp garden ticket window bridge letter kettle market road winter boat cellar clock " +
  "carries opens leaves finds counts follows paints closes borrows mends brings keeps " +
  "small quiet bright heavy late early green narrow warm empty old second"
).split(" ");

function madeUpText(words: number): string {
  const out: string[] = [];
  for (let i = 1; i <= words; i++) {
    const word = WORDS[randomInt(WORDS.length)] as string;
    out.push(i % 12 === 0 ? `${word}.` : word);
  }
  return out.join(" ");
}

export async function measureSpeed(opts: SpeedOptions): Promise<SpeedResult> {
  const origin = speedOrigin(opts.endpoint);
  const sizes = opts.sizes ?? SPEED_SIZES;
  const runs = opts.runs ?? SPEED_RUNS;
  const startedAt = new Date().toISOString();

  const call = async <T>(path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> => {
    const { status, text } = await send(`${origin}${path}`, opts.apiKey, body);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const parsed = schema.safeParse(json);
    if (status === 200 && parsed.success) return parsed.data;
    // The server's own words can repeat the key it was sent.
    const said = (opts.apiKey ? text.split(opts.apiKey).join("[key]") : text).trim().slice(0, 300);
    throw new Error(
      status === 200
        ? `${path} did not answer as llama-server does; this command needs llama-server itself`
        : `${path} answered HTTP ${status}${said ? `: ${said}` : ""}`,
    );
  };

  const props = await call("/props", propsSchema);
  const window = props.default_generation_settings.n_ctx;
  // One token more than the prompt and the reply: the server stops when the window is full.
  const fits = (size: number) => size + SPEED_GENERATE < window;
  const tooBig = sizes.filter((size) => !fits(size));
  if (tooBig.length > 0) {
    const rest = sizes.filter(fits);
    throw new Error(
      `the server's window is ${window} tokens, too small to read ${tooBig.join(" or ")} and ` +
        `generate ${SPEED_GENERATE}. ` +
        (rest.length > 0
          ? `Use --sizes ${rest.join(",")}, or start the server with a larger window.`
          : "Use smaller --sizes, or start the server with a larger window."),
    );
  }

  /**
   * Exactly `size` tokens, made up anew for each run. The random id comes first, so no two prompts
   * share a beginning and nothing the server kept from an earlier one can be reused.
   */
  const prompt = async (size: number): Promise<number[]> => {
    let words = size;
    for (let attempt = 0; attempt < 5; attempt++) {
      const { tokens } = await call("/tokenize", tokensSchema, {
        content: `${randomUUID()} ${madeUpText(words)}`,
      });
      if (tokens.length >= size) return tokens.slice(0, size);
      words *= 2;
    }
    throw new Error(`/tokenize gave too few tokens to make a prompt of ${size}`);
  };

  const result: SpeedResult = {
    schema: 1,
    started_at: startedAt,
    endpoint: origin,
    label: opts.label ?? null,
    server: {
      model: props.model_path === undefined ? null : basename(props.model_path),
      alias: props.model_alias === undefined ? null : basename(props.model_alias),
      build: props.build_info ?? null,
      window,
      slots: props.total_slots ?? null,
    },
    generate: SPEED_GENERATE,
    sizes: [],
  };
  let done = 0;
  for (const size of sizes) {
    const measured: SpeedRun[] = [];
    for (let i = 0; i < runs; i++) {
      const { timings } = await call("/completion", completionSchema, {
        prompt: await prompt(size),
        n_predict: SPEED_GENERATE,
        cache_prompt: false,
        // Else a model that thinks the text is over stops early, and the speed is of a few tokens.
        ignore_eos: true,
        stream: false,
      });
      const run: SpeedRun = {
        prompt_n: timings.prompt_n,
        prompt_ms: timings.prompt_ms,
        cache_n: timings.cache_n ?? null,
        predicted_n: timings.predicted_n,
        predicted_ms: timings.predicted_ms,
        read_tokens_per_second: perSecond(timings.prompt_n, timings.prompt_ms),
        gen_tokens_per_second: perSecond(timings.predicted_n, timings.predicted_ms),
      };
      measured.push(run);
      opts.onRun?.(size, run, ++done, sizes.length * runs);
    }
    const mid = (pick: (run: SpeedRun) => number | null) =>
      median(measured.map(pick).filter((n) => n !== null));
    result.sizes.push({
      size,
      runs: measured,
      median: {
        prompt_n: mid((r) => r.prompt_n),
        read_tokens_per_second: mid((r) => r.read_tokens_per_second),
        gen_tokens_per_second: mid((r) => r.gen_tokens_per_second),
      },
    });
  }
  return result;
}

function perSecond(tokens: number, ms: number): number | null {
  return ms > 0 ? Math.round((tokens / ms) * 100_000) / 100 : null;
}

export function renderSpeed(result: SpeedResult): string {
  const { alias, model, build, window } = result.server;
  const runs = result.sizes[0]?.runs.length ?? 0;
  const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  return [
    `Model: ${alias ?? model ?? "not given"}; build: ${build ?? "not given"}; window: ${window} tokens`,
    `Medians over ${runs} run(s) of each size, generating ${result.generate} tokens in each.`,
    "",
    row(["Tokens read", "Reading (tokens/s)", "Generating (tokens/s)"]),
    row(["---", "---", "---"]),
    ...result.sizes.map(({ median: m }) =>
      row([
        m.prompt_n === null ? "-" : String(Math.round(m.prompt_n)),
        fmtSpeed(m.read_tokens_per_second),
        fmtSpeed(m.gen_tokens_per_second),
      ]),
    ),
    "",
  ].join("\n");
}

export function saveSpeed(file: string, result: SpeedResult): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
}

/**
 * One request with node:http rather than fetch: fetch gives up when no header came for five
 * minutes, and llama-server sends none until it is done, which on a slow machine takes longer.
 */
function send(
  url: string,
  apiKey: string | undefined,
  body: unknown,
): Promise<{ status: number; text: string }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException) =>
      reject(new Error(`could not reach the server: ${error.code ?? error.message}`));
    const request = (url.startsWith("https:") ? https : http).request(
      url,
      {
        method: payload === undefined ? "GET" : "POST",
        headers: {
          ...(payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }),
          ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", failed);
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", failed);
    request.end(payload);
  });
}
