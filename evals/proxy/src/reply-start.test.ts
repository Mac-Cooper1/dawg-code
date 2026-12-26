/** When the reply started: `first_token_ms` and `first_answer_ms`, for both kinds of request. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { replyPart } from "./chat-accumulator.ts";
import {
  chunk,
  completion,
  type FakeHandler,
  openRequest,
  sendJson,
  sendSse,
  sleep,
  startFakeUpstream,
} from "./fake-upstream.ts";
import { startProxy } from "./proxy.ts";
import { type ProxyRecord, ProxyRecordSchema } from "./record.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

type Route = "/v1/chat/completions" | "/v1/messages";
const ROUTES: Route[] = ["/v1/chat/completions", "/v1/messages"];

/** Sends one request through a proxy to `handler`, reads the reply and returns the record. */
async function recordOf(
  route: Route,
  handler: FakeHandler,
  options: { stream?: boolean; onData?: (text: string) => void } = {},
): Promise<ProxyRecord> {
  const upstream = await startFakeUpstream(handler);
  const dir = await mkdtemp(path.join(os.tmpdir(), "eval-proxy-reply-"));
  const recordPath = path.join(dir, "records.jsonl");
  const proxy = await startProxy({ upstream: upstream.url, recordPath, log: () => {} });
  cleanups.push(async () => {
    await proxy.close();
    await upstream.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { res } = await openRequest(`${proxy.url}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "m",
      max_tokens: 100,
      stream: options.stream ?? true,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  let text = "";
  for await (const piece of res) {
    text += (piece as Buffer).toString("utf8");
    options.onData?.(text);
  }
  await proxy.close();
  return ProxyRecordSchema.parse(JSON.parse(await readFile(recordPath, "utf8")));
}

const GAP_MS = 40;

describe.each(ROUTES)("%s", (route) => {
  test("reasoning is the first token, content the first answer", async () => {
    let reasoningSeen: () => void = () => {};
    const seen = new Promise<void>((resolve) => {
      reasoningSeen = resolve;
    });
    const record = await recordOf(
      route,
      async (_req, res) => {
        const write = (c: unknown) => res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.writeHead(200, { "content-type": "text/event-stream" });
        // The role alone is not reply text, so the wait goes on past it.
        write(chunk({ role: "assistant", content: null }));
        await sleep(GAP_MS);
        write(chunk({ reasoning_content: "Let me see." }));
        await seen; // the client has it, so the proxy has noted it
        await sleep(GAP_MS);
        write(chunk({ content: "Hello." }));
        write(chunk({}, {}, "stop"));
        res.end("data: [DONE]\n\n");
      },
      {
        onData: (text) => {
          if (text.includes("Let me see.")) reasoningSeen();
        },
      },
    );
    const { ttfb_ms: headers, first_token_ms: token, first_answer_ms: answer } = record;
    expect(headers).not.toBeNull();
    expect(token).not.toBeNull();
    expect(answer).not.toBeNull();
    // A timer may fire a moment early, hence the few ms of slack.
    expect((answer as number) - (token as number)).toBeGreaterThan(GAP_MS - 5);
    expect(token as number).toBeGreaterThanOrEqual(headers as number);
    expect(answer as number).toBeLessThanOrEqual(record.duration_ms);
  });

  test("a tool call with no text before it is both", async () => {
    const call = { index: 0, id: "c1", function: { name: "Read", arguments: "" } };
    const record = await recordOf(route, (_req, res) =>
      sendSse(res, [
        chunk({ role: "assistant", content: "" }),
        chunk({ tool_calls: [call] }),
        chunk({}, {}, "tool_calls"),
      ]),
    );
    expect(record.first_token_ms).not.toBeNull();
    expect(record.first_answer_ms).toBe(record.first_token_ms);
  });

  test("reasoning alone has no first answer", async () => {
    const record = await recordOf(route, (_req, res) =>
      sendSse(res, [chunk({ reasoning_content: "Hmm." }), chunk({}, {}, "length")]),
    );
    expect(record.first_token_ms).not.toBeNull();
    expect(record.first_answer_ms).toBeNull();
  });

  test("null for an empty reply, a failed request and one that was not streamed", async () => {
    const empty = await recordOf(route, (_req, res) =>
      sendSse(res, [chunk({ role: "assistant" }), chunk({}, {}, "stop")]),
    );
    const failed = await recordOf(route, (_req, res) =>
      sendJson(res, 500, { error: { message: "no" } }),
    );
    const whole: FakeHandler = (_req, res) =>
      sendJson(res, 200, completion({ content: "Hello." }, "stop"));
    const notStreamed = await recordOf(route, whole, { stream: false });
    // Asked to stream, but the server sent the whole reply at once: there was no first chunk.
    const ignoredStream = await recordOf(route, whole);
    for (const record of [empty, failed, notStreamed, ignoredStream]) {
      expect(record).toMatchObject({ first_token_ms: null, first_answer_ms: null });
    }
  });
});

test("what a chunk adds to the reply", () => {
  expect(replyPart(chunk({ role: "assistant", content: "" }))).toBeNull();
  expect(replyPart({ choices: [], usage: { prompt_tokens: 1 } })).toBeNull();
  expect(replyPart(chunk({ reasoning: "x" }))).toBe("reasoning");
  expect(replyPart(chunk({ reasoning_content: "x", content: "y" }))).toBe("answer");
  expect(replyPart(chunk({ tool_calls: [] }))).toBeNull();
  expect(replyPart(chunk({ function_call: { name: "Read" } }))).toBe("answer");
  expect(replyPart("nonsense")).toBeNull();
});
