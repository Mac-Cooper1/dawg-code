import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { tempDir } from "./__fixtures__/paths.ts";
import { REPO_ROOT } from "./cli.ts";
import { readResultFiles, resultFileName, sanitizeEndpoint } from "./results.ts";

test("result file names: UTC date, agent, model slug", () => {
  const d = new Date("2026-11-20T23:30:00-05:00");
  expect(resultFileName(d, "claude-code", "Qwen/Qwen3.8-27B")).toBe(
    "2026-11-21-claude-code-qwen-qwen3.8-27b.jsonl",
  );
  expect(resultFileName(d, "reference", "none")).toBe("2026-11-21-reference-none.jsonl");
});

test("endpoints are written without credentials, query or fragment", () => {
  expect(sanitizeEndpoint("https://user:sk-123@api.example:8443/v1?key=sk-456#x")).toBe(
    "https://api.example:8443/v1",
  );
  expect(sanitizeEndpoint("not a url")).toBe("<invalid url>");
});

test("rows written before waits, prompt sets and levels still load, and read as null", () => {
  // The suite's first real run.
  const file = join(REPO_ROOT, "docs", "measurements", "mac-mini", "coding-baseline.jsonl");
  const { rows, errors } = readResultFiles([file]);
  expect(errors).toEqual([]);
  expect(rows).toHaveLength(10);
  expect(rows.filter((r) => r.status === "pass").map((r) => r.task)).toEqual([
    "answer-repo-question",
  ]);
  for (const row of rows) {
    expect(row).toMatchObject({ prompt_set: null, project_text: null, level: null });
    expect(row.metrics.cache_reuse_ratio).not.toBeNull();
    expect(row.metrics).toMatchObject({
      first_read_ms: null,
      first_token_ms: null,
      first_answer_ms: null,
      read_tokens_per_second: null,
      gen_tokens_per_second: null,
      read_ms: null,
      gen_ms: null,
    });
  }
});

test("unreadable rows are reported with file and line, not thrown", () => {
  const { dir, cleanup } = tempDir();
  try {
    const p = join(dir, "r.jsonl");
    writeFileSync(p, '{"schema":1}\nnot json\n\n');
    const { rows, errors } = readResultFiles([p]);
    expect(rows).toEqual([]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/r\.jsonl:1: /);
    expect(errors[1]).toMatch(/r\.jsonl:2: /);
  } finally {
    cleanup();
  }
});
