import { basename } from "node:path";
import type { ResultRow } from "./results.ts";

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1
    ? (s[mid] as number)
    : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

const DASH = "-";

function fmtInt(n: number | null): string {
  return n === null ? DASH : String(Math.round(n));
}
function fmtSeconds(ms: number | null): string {
  return ms === null ? DASH : (ms / 1000).toFixed(1);
}
export function fmtSpeed(perSecond: number | null): string {
  return perSecond === null ? DASH : perSecond.toFixed(1);
}
function fmtRatio(r: number | null): string {
  return r === null ? DASH : r.toFixed(2);
}
function fmtRate(passed: number, total: number): string {
  return total === 0 ? DASH : `${Math.round((passed / total) * 100)}%`;
}

function nums(rows: readonly ResultRow[], pick: (r: ResultRow) => number | null): number[] {
  const out: number[] = [];
  for (const r of rows) {
    const v = pick(r);
    if (typeof v === "number" && Number.isFinite(v)) out.push(v);
  }
  return out;
}

interface Stats {
  passed: number;
  total: number;
  errors: number;
  wall: number | null;
  requests: number | null;
  prefix: number | null;
  prompt: number | null;
  completion: number | null;
  malformed: number;
  cache: number | null;
}

/**
 * Pass rate counts errors as failures. Cost figures come only from runs that completed (pass or
 * fail): an errored run's zero requests and near-zero wall time would drag the medians down.
 */
function stats(rows: readonly ResultRow[]): Stats {
  const done = rows.filter((r) => r.status === "pass" || r.status === "fail");
  return {
    passed: rows.filter((r) => r.status === "pass").length,
    total: rows.length,
    errors: rows.filter((r) => r.status === "error").length,
    wall: median(nums(done, (r) => r.wall_ms)),
    requests: median(nums(done, (r) => r.metrics.requests)),
    prefix: median(nums(done, (r) => r.metrics.prefix_tokens)),
    prompt: median(nums(done, (r) => r.metrics.prompt_tokens)),
    completion: median(nums(done, (r) => r.metrics.completion_tokens)),
    malformed: done.reduce((a, r) => a + r.metrics.malformed_tool_calls, 0),
    cache: median(nums(done, (r) => r.metrics.cache_reuse_ratio)),
  };
}

function statCells(s: Stats): string[] {
  return [
    `${s.passed}/${s.total}`,
    fmtRate(s.passed, s.total),
    fmtSeconds(s.wall),
    fmtInt(s.requests),
    fmtInt(s.prefix),
    fmtInt(s.prompt),
    fmtInt(s.completion),
    String(s.malformed),
    fmtRatio(s.cache),
  ];
}

const WAIT_HEADER = [
  "Task",
  "First read (s)",
  "First token (s)",
  "First answer (s)",
  "Read (tokens/s)",
  "Generate (tokens/s)",
  "Reading (s)",
  "Generating (s)",
];

/** Medians of the waits and speeds, over the runs that completed, as for the cost figures. */
function waitCells(rows: readonly ResultRow[]): string[] {
  const done = rows.filter((r) => r.status === "pass" || r.status === "fail");
  const mid = (pick: (m: ResultRow["metrics"]) => number | null) =>
    median(nums(done, (r) => pick(r.metrics)));
  return [
    fmtSeconds(mid((m) => m.first_read_ms)),
    fmtSeconds(mid((m) => m.first_token_ms)),
    fmtSeconds(mid((m) => m.first_answer_ms)),
    fmtSpeed(mid((m) => m.read_tokens_per_second)),
    fmtSpeed(mid((m) => m.gen_tokens_per_second)),
    fmtSeconds(mid((m) => m.read_ms)),
    fmtSeconds(mid((m) => m.gen_ms)),
  ];
}

/** The levels these rows were run at: one, unless the task's level changed between runs. */
function levelsOf(rows: readonly ResultRow[]): number[] {
  return [...new Set(nums(rows, (r) => r.level))].sort((a, b) => a - b);
}

const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A group's agent, model, prompt set and place of the project's text; "" where it has none. */
const partsOf = (key: string) => key.split("\u0000") as [string, string, string, string];

export interface ReportInput {
  rows: readonly ResultRow[];
  /** Source file paths; only their base names are printed. */
  sources?: readonly string[];
}

/**
 * Aggregates result rows into a Markdown scoreboard: one section per agent, model, prompt set and
 * place of the project's text, with the pass rate per task, per level and overall, per-run medians
 * for the cost metrics, the waits and the speeds, and skipped tasks and errors listed. Output depends only on the rows (sorted), never on time or input order.
 */
export function renderReport(input: ReportInput): string {
  const groups = new Map<string, ResultRow[]>();
  for (const r of input.rows) {
    const key = [r.agent, r.model, r.prompt_set ?? "", r.project_text ?? ""].join("\u0000");
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const keys = [...groups.keys()].sort(cmp);

  const out: string[] = ["# Eval scoreboard", ""];
  if (input.sources && input.sources.length > 0) {
    const names = [...new Set(input.sources.map((s) => basename(s)))].sort(cmp);
    out.push(`Sources: ${names.map((n) => `\`${n}\``).join(", ")}`, "");
  }
  if (keys.length === 0) {
    out.push("No results.", "");
    return out.join("\n");
  }

  out.push(
    row([
      "Agent",
      "Model",
      "Prompt set",
      "Project text",
      "Passed",
      "Pass rate",
      "Tasks",
      "Skipped",
      "Errors",
    ]),
  );
  out.push(row(Array(9).fill("---")));
  for (const key of keys) {
    const rows = groups.get(key) as ResultRow[];
    const ran = rows.filter((r) => r.status !== "skipped");
    const s = stats(ran);
    const taskCount = new Set(ran.map((r) => r.task)).size;
    const skipped = new Set(rows.filter((r) => r.status === "skipped").map((r) => r.task)).size;
    const [agent, model, promptSet, projectText] = partsOf(key);
    out.push(
      row([
        agent,
        model,
        promptSet || DASH,
        projectText || DASH,
        `${s.passed}/${s.total}`,
        fmtRate(s.passed, s.total),
        String(taskCount),
        String(skipped),
        String(s.errors),
      ]),
    );
  }
  out.push("");

  const header = [
    "Task",
    "Level",
    "Passed",
    "Pass rate",
    "Wall (s)",
    "Requests",
    "Prefix tokens",
    "Prompt tokens",
    "Completion tokens",
    "Malformed tool calls (total)",
    "Cache reuse",
  ];

  for (const key of keys) {
    const rows = groups.get(key) as ResultRow[];
    const [agent, model, promptSet, projectText] = partsOf(key);
    const start = promptSet ? ` / ${promptSet} set` : "";
    const place = projectText ? ` / project text: ${projectText}` : "";
    out.push(`## ${agent} / ${model}${start}${place}`, "");

    const meta = (vals: (string | null)[]) =>
      [...new Set(vals.filter((v): v is string => v !== null))].sort(cmp);
    const endpoints = meta(rows.map((r) => r.endpoint));
    const labels = meta(rows.map((r) => r.label));
    if (endpoints.length > 0) out.push(`Endpoint: ${endpoints.map((e) => `\`${e}\``).join(", ")}`);
    if (labels.length > 0) out.push(`Label: ${labels.join(", ")}`);
    if (endpoints.length > 0 || labels.length > 0) out.push("");

    const ran = rows.filter((r) => r.status !== "skipped");
    if (ran.length > 0) {
      out.push("Cost columns are medians per run.", "");
      out.push(row(header));
      out.push(row(Array(header.length).fill("---")));
      const byTask = new Map<string, ResultRow[]>();
      for (const r of ran) byTask.set(r.task, [...(byTask.get(r.task) ?? []), r]);
      for (const task of [...byTask.keys()].sort(cmp)) {
        const runs = byTask.get(task) as ResultRow[];
        const level = levelsOf(runs).join(", ") || DASH;
        out.push(row([`\`${task}\``, level, ...statCells(stats(runs))]));
      }
      out.push(row(["**Overall**", "", ...statCells(stats(ran))]));
      out.push("");

      const levels = levelsOf(ran);
      if (levels.length > 0) {
        out.push(row(["Level", "Tasks", "Passed", "Pass rate"]));
        out.push(row(Array(4).fill("---")));
        for (const level of [...levels, null]) {
          const runs = ran.filter((r) => r.level === level);
          if (runs.length === 0) continue;
          const s = stats(runs);
          const tasks = new Set(runs.map((r) => r.task)).size;
          out.push(
            row([
              level === null ? "not recorded" : String(level),
              String(tasks),
              `${s.passed}/${s.total}`,
              fmtRate(s.passed, s.total),
            ]),
          );
        }
        out.push("");
      }

      // Left out when no run has any: rows from before the waits were kept, or no model server.
      if (waitCells(ran).some((cell) => cell !== DASH)) {
        out.push("Waits and speeds, medians per run.", "");
        out.push(row(WAIT_HEADER));
        out.push(row(Array(WAIT_HEADER.length).fill("---")));
        for (const task of [...byTask.keys()].sort(cmp)) {
          out.push(row([`\`${task}\``, ...waitCells(byTask.get(task) as ResultRow[])]));
        }
        out.push(row(["**Overall**", ...waitCells(ran)]));
        out.push("");
      }
    }

    const skipped = new Map<string, string>();
    for (const r of rows) {
      if (r.status === "skipped") skipped.set(r.task, r.reason ?? "skipped");
    }
    if (skipped.size > 0) {
      out.push("Skipped:", "");
      for (const task of [...skipped.keys()].sort(cmp)) {
        out.push(`- \`${task}\`: ${skipped.get(task)}`);
      }
      out.push("");
    }

    const errors = ran
      .filter((r) => r.status === "error")
      .sort((a, b) => cmp(a.task, b.task) || a.trial - b.trial || cmp(a.run_id, b.run_id));
    if (errors.length > 0) {
      out.push("Errors (counted as failures):", "");
      for (const r of errors) {
        out.push(`- \`${r.task}\` trial ${r.trial}: ${r.reason ?? "unknown error"}`);
      }
      out.push("");
    }
  }
  return out.join("\n");
}
