import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FIXTURES, TASKS, tempDir } from "./__fixtures__/paths.ts";
import { main } from "./cli.ts";
import { readResultFiles } from "./results.ts";

let dir: string;
let cleanup: () => void;
let out: string[];
beforeEach(() => {
  ({ dir, cleanup } = tempDir());
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

test("report writes the scoreboard", async () => {
  const files = [
    join(FIXTURES, "report", "2026-11-20-opencode-qwen3.8-27b.jsonl"),
    join(FIXTURES, "report", "2026-11-20-claude-code-qwen3.8-27b.jsonl"),
  ];
  const target = join(dir, "report.md");
  expect(await main(["report", ...files, "--out", target])).toBe(0);
  expect(readFileSync(target, "utf8")).toBe(
    readFileSync(join(FIXTURES, "report", "expected.md"), "utf8"),
  );
});

test("run --agent reference writes rows without any endpoint", async () => {
  const code = await main([
    "run",
    "--agent",
    "reference",
    "--tasks",
    "edit-greeting",
    "--trials",
    "1",
    "--tasks-dir",
    TASKS,
    "--results-dir",
    dir,
  ]);
  expect(code).toBe(0);
  expect(out.join("\n")).toMatch(/PASS\s+edit-greeting #1/);
  const file = out.find((l) => l.startsWith("results: "))?.slice("results: ".length) as string;
  expect(file).toMatch(/-reference-none\.jsonl$/);
  expect(readResultFiles([file]).rows[0]?.status).toBe("pass");
});

test("validate and list over the fixture tasks", async () => {
  expect(await main(["validate", "--tasks-dir", TASKS])).toBe(0);
  expect(out.join("\n")).toContain("all 3 tasks behave");
  out.length = 0;
  expect(await main(["list", "--tasks-dir", TASKS])).toBe(0);
  expect(out[0]).toMatch(/^edit-greeting {2}Change the greeting {2}\(level 2, trials 2, 30s\)/);
});

test("--levels keeps the tasks of those levels, and rows carry the level", async () => {
  const run = (...args: string[]) =>
    main(["run", "--agent", "reference", "--trials", "1", "--tasks-dir", TASKS, ...args]);
  // needs-mcp is level 3, the others 2.
  expect(await run("--results-dir", dir, "--levels", "1,3")).toBe(0);
  const file = out.find((l) => l.startsWith("results: "))?.slice("results: ".length) as string;
  const { rows } = readResultFiles([file]);
  expect(rows.map((r) => [r.task, r.level, r.prompt_set, r.project_text])).toEqual([
    ["needs-mcp", 3, null, null],
  ]);

  out.length = 0;
  expect(await run("--results-dir", dir, "--levels", "1")).toBe(2);
  expect(out.join("\n")).toContain("none of the 3 task(s) is of level 1");
  for (const bad of ["4", "1,x", ""]) {
    expect(await run("--results-dir", dir, "--levels", bad)).toBe(2);
  }
  expect(out.join("\n")).toContain('--levels must be a list of 1, 2, 3 (got "1,x")');
});

test("--prompt-set and --project-text are refused where they would do nothing", async () => {
  const refused = async (...args: string[]) => {
    out.length = 0;
    expect(await main(args)).toBe(2);
    return out.join("\n");
  };
  expect(await refused("run", "--agent", "opencode", "--prompt-set", "lean")).toContain(
    "--prompt-set is only for --agent dawg",
  );
  expect(await refused("run", "--agent", "dawg", "--prompt-set", "tiny")).toContain(
    '--prompt-set must be full or lean (got "tiny")',
  );
  expect(await refused("dawgs", "run", "--prompt-set", "lean")).toContain(
    "--prompt-set is only for `run`",
  );
  expect(await refused("run", "--agent", "opencode", "--project-text", "note")).toContain(
    "--project-text is only for --agent dawg",
  );
  expect(await refused("run", "--agent", "dawg", "--project-text", "top")).toContain(
    '--project-text must be start or note (got "top")',
  );
  for (const command of [["dawgs", "run"], ["validate"]]) {
    expect(await refused(...command, "--project-text", "note")).toContain(
      "--project-text is only for `run`",
    );
  }
  expect(await refused("validate", "--levels", "1")).toContain("--levels is only for `run`");
});

test("usage errors exit 2", async () => {
  expect(await main([])).toBe(2);
  expect(await main(["run"])).toBe(2);
  expect(
    await main([
      "run",
      "--agent",
      "pi",
      "--tasks-dir",
      TASKS,
      "--model",
      "m",
      "--endpoint",
      "http://x.example/api",
    ]),
  ).toBe(2);
  expect(out.join("\n")).toContain("must be an http(s) URL ending in /v1");
  expect(await main(["bogus"])).toBe(2);
  expect(await main(["run", "--nope"])).toBe(2);
});
