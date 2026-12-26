import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { FIXTURES } from "./__fixtures__/paths.ts";
import { median, renderReport } from "./report.ts";
import { type ResultRow, readResultFiles } from "./results.ts";

const DIR = join(FIXTURES, "report");
const FILES = [
  join(DIR, "2026-11-20-opencode-qwen3.8-27b.jsonl"),
  join(DIR, "2026-11-20-claude-code-qwen3.8-27b.jsonl"),
];

describe("renderReport", () => {
  test("matches the committed scoreboard snapshot", () => {
    const { rows, errors } = readResultFiles(FILES);
    expect(errors).toEqual([]);
    const md = renderReport({ rows, sources: FILES });
    expect(md).toBe(readFileSync(join(DIR, "expected.md"), "utf8"));
  });

  test("is independent of row and file order", () => {
    const { rows } = readResultFiles(FILES);
    const a = renderReport({ rows, sources: FILES });
    const b = renderReport({ rows: [...rows].reverse(), sources: [...FILES].reverse() });
    expect(b).toBe(a);
  });

  test("two prompt sets on one model are two sections, with levels and waits", () => {
    const { rows } = readResultFiles(FILES);
    const base = rows.find((r) => r.agent === "claude-code") as ResultRow;
    const variant = (
      set: "full" | "lean" | null,
      task: string,
      level: 1 | 2 | null,
      status: "pass" | "fail" | "error",
      firstToken: number | null,
    ): ResultRow => ({
      ...base,
      agent: "dawg",
      model: "qwen3.5-4b-q4",
      prompt_set: set,
      task,
      level,
      status,
      metrics: {
        ...base.metrics,
        first_read_ms: firstToken === null ? null : firstToken - 1000,
        first_token_ms: firstToken,
        first_answer_ms: firstToken === null ? null : firstToken + 500,
        read_tokens_per_second: firstToken === null ? null : 250.04,
        gen_tokens_per_second: firstToken === null ? null : 21.55,
        read_ms: firstToken === null ? null : 60_000,
        gen_ms: firstToken === null ? null : 30_000,
      },
    });
    const md = renderReport({
      rows: [
        variant("lean", "fix-typo", 1, "pass", 10_000),
        variant("lean", "fix-typo", 1, "fail", 12_000),
        variant("lean", "fix-typo", 1, "error", 99_000),
        variant("lean", "rename", 2, "fail", 20_000),
        variant("full", "fix-typo", 1, "fail", 40_000),
        variant(null, "rename", null, "fail", null),
        variant(null, "rename", null, "pass", null),
        variant(null, "fix-typo", 1, "pass", null),
      ],
    });
    expect(md.split("\n").filter((l) => l.startsWith("## "))).toEqual([
      "## dawg / qwen3.5-4b-q4",
      "## dawg / qwen3.5-4b-q4 / full set",
      "## dawg / qwen3.5-4b-q4 / lean set",
    ]);
    expect(md).toContain("| dawg | qwen3.5-4b-q4 | full | - | 0/1 | 0% | 1 | 0 | 0 |");
    expect(md).toContain("| dawg | qwen3.5-4b-q4 | lean | - | 1/4 | 25% | 2 | 0 | 1 |");

    const [, unset, full, lean] = md.split("\n## ") as [string, string, string, string];
    expect(lean).toContain("| `fix-typo` | 1 | 1/3 | 33% |");
    expect(lean).toContain("| 1 | 1 | 1/3 | 33% |\n| 2 | 1 | 0/1 | 0% |\n");
    // Medians, without the run that ended in an error.
    expect(lean).toContain("| `fix-typo` | 10.0 | 11.0 | 11.5 | 250.0 | 21.6 | 60.0 | 30.0 |");
    expect(lean).toContain("| **Overall** | 11.0 | 12.0 | 12.5 | 250.0 | 21.6 | 60.0 | 30.0 |");
    expect(full).toContain("| `fix-typo` | 39.0 | 40.0 | 40.5 |");
    // Rows with no level or waits, as every row was before: said, and no empty table.
    expect(unset).toContain("| `rename` | - | 1/2 | 50% |");
    expect(unset).toContain("| 1 | 1 | 1/1 | 100% |\n| not recorded | 1 | 1/2 | 50% |\n");
    expect(unset).not.toContain("Waits and speeds");
  });

  test("two places of the project's text are never mixed, whatever the prompt set", () => {
    const { rows } = readResultFiles(FILES);
    const base = rows.find((r) => r.agent === "claude-code") as ResultRow;
    const variant = (
      prompt_set: "full" | "lean" | null,
      project_text: "start" | "note" | null,
      status: "pass" | "fail",
    ): ResultRow => ({ ...base, agent: "dawg", model: "m", prompt_set, project_text, status });
    const md = renderReport({
      rows: [
        variant("full", "note", "pass"),
        variant("full", "start", "fail"),
        variant("full", "note", "pass"),
        variant("lean", "note", "fail"),
        variant("full", null, "pass"),
        variant(null, "note", "pass"),
      ],
    });
    expect(md.split("\n").filter((l) => l.startsWith("## "))).toEqual([
      "## dawg / m / project text: note",
      "## dawg / m / full set",
      "## dawg / m / full set / project text: note",
      "## dawg / m / full set / project text: start",
      "## dawg / m / lean set / project text: note",
    ]);
    expect(md).toContain("| dawg | m | full | note | 2/2 | 100% | 1 | 0 | 0 |");
    expect(md).toContain("| dawg | m | full | start | 0/1 | 0% | 1 | 0 | 0 |");
    expect(md).toContain("| dawg | m | full | - | 1/1 | 100% | 1 | 0 | 0 |");
    expect(md).toContain("| dawg | m | - | note | 1/1 | 100% | 1 | 0 | 0 |");
  });

  test("no rows", () => {
    expect(renderReport({ rows: [] })).toBe("# Eval scoreboard\n\nNo results.\n");
  });
});

test("median", () => {
  expect(median([])).toBeNull();
  expect(median([3])).toBe(3);
  expect(median([5, 1, 3])).toBe(3);
  expect(median([4, 1, 3, 2])).toBe(2.5);
});
