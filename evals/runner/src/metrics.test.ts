import { join } from "node:path";
import { expect, test } from "vitest";
import { RECORDS } from "./__fixtures__/paths.ts";
import { computeMetrics, emptyMetrics, parseRecords, readRecordFile } from "./metrics.ts";

test("metrics from a mixed record file", () => {
  const parsed = readRecordFile(join(RECORDS, "mixed.jsonl"));
  expect(parsed.invalidLines).toBe(2);
  expect(parsed.records.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
  // Unknown fields survive parsing.
  expect(parsed.records[1]?.future_field).toEqual({ anything: true });

  const m = computeMetrics(parsed);
  expect(m).toEqual({
    requests: 3, // the GET /v1/models record (api "other") is not a model request
    prefix_tokens: 1000, // first generation request with usage
    prompt_tokens: 2100,
    completion_tokens: 80,
    tool_calls: 5,
    malformed_tool_calls: 2, // one invalid JSON, one schema_valid === false; null is not malformed
    cache_reuse_ratio: 1000 / 2100, // sum(cache_n) / sum(cache_n + prompt_n)
    // Written before the proxy noted when a reply started, and with no reading time.
    first_read_ms: null,
    first_token_ms: null,
    first_answer_ms: null,
    read_tokens_per_second: null,
    gen_tokens_per_second: null,
    read_ms: null,
    gen_ms: null,
    failed_edits: null,
    invalid_records: 2,
  });
});

test("cache reuse is null when no record has timings (hosted endpoints)", () => {
  const m = computeMetrics(readRecordFile(join(RECORDS, "no-timings.jsonl")));
  expect(m.cache_reuse_ratio).toBeNull();
  expect(m.requests).toBe(2);
  expect(m.prefix_tokens).toBe(5000);
  expect(m.prompt_tokens).toBe(10200);
  expect(m.completion_tokens).toBe(100);
  expect(m.malformed_tool_calls).toBe(0);
});

test("prefix tokens skip a first request without usage", () => {
  const text = [
    { seq: 1, api: "openai.chat", status: 500, usage: null },
    { seq: 2, api: "openai.chat", status: 200, usage: { prompt_tokens: 42, completion_tokens: 1 } },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  expect(computeMetrics(parseRecords(text)).prefix_tokens).toBe(42);
});

test("waits come from the first request, speeds from the whole run", () => {
  const records = [
    // Not a model request, so not the first one.
    { seq: 1, api: "other", first_token_ms: 1, timings: { prompt_n: 9, prompt_ms: 9 } },
    { seq: 2, api: "openai.chat", first_token_ms: 41_000, first_answer_ms: 55_000 },
    {
      seq: 3,
      api: "openai.chat",
      first_token_ms: 900,
      first_answer_ms: 950,
      timings: {
        cache_n: 0,
        prompt_n: 9000,
        prompt_ms: 40_000,
        predicted_n: 100,
        predicted_ms: 10_000,
      },
    },
    {
      seq: 4,
      api: "openai.chat",
      timings: {
        cache_n: 9000,
        prompt_n: 1000,
        prompt_ms: 10_000,
        predicted_n: 20,
        predicted_ms: 5000,
      },
    },
    // Tokens without a time say nothing about speed.
    { seq: 5, api: "openai.chat", timings: { cache_n: 0, prompt_n: 5000, predicted_n: 70 } },
  ];
  // Records are written as requests finish, so the first one may not be the first line.
  const text = [...records]
    .reverse()
    .map((r) => JSON.stringify(r))
    .join("\n");
  expect(computeMetrics(parseRecords(text))).toMatchObject({
    first_read_ms: 40_000, // the first request with timings
    first_token_ms: 41_000, // the first request
    first_answer_ms: 55_000,
    read_tokens_per_second: 200, // 10,000 tokens in 50 s
    gen_tokens_per_second: 8, // 120 tokens in 15 s
    read_ms: 50_000,
    gen_ms: 15_000,
    cache_reuse_ratio: 9000 / 24_000,
  });
});

test("no records, or a missing file, give empty metrics", () => {
  expect(computeMetrics(parseRecords(""))).toEqual(emptyMetrics());
  expect(computeMetrics(readRecordFile("/nonexistent/proxy.jsonl"))).toEqual(emptyMetrics());
});

test("zero-token timings do not divide by zero", () => {
  const text = JSON.stringify({ seq: 1, api: "openai.chat", timings: { cache_n: 0, prompt_n: 0 } });
  expect(computeMetrics(parseRecords(text)).cache_reuse_ratio).toBeNull();
  const noTime = { prompt_n: 1, prompt_ms: 0, predicted_n: 0, predicted_ms: 0 };
  const m = computeMetrics(
    parseRecords(JSON.stringify({ seq: 1, api: "openai.chat", timings: noTime })),
  );
  expect(m).toMatchObject({
    read_ms: 0,
    gen_ms: 0,
    read_tokens_per_second: null,
    gen_tokens_per_second: null,
  });
});
