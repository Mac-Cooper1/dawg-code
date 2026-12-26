#!/usr/bin/env node
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  ADAPTER_IDS,
  type AgentAdapter,
  createAdapter,
  PROJECT_TEXTS,
  PROMPT_SETS,
  type ProjectText,
  type PromptSet,
} from "./adapters/index.ts";
import { slugify } from "./adapters/launch.ts";
import { runAutoModeSet } from "./auto-mode/run.ts";
import {
  compareAutoModeResults,
  readAutoModeResult,
  renderAutoModeSummary,
  saveAutoModeResult,
} from "./auto-mode/score.ts";
import { loadAutoModeSet } from "./auto-mode/set.ts";
import { dawgsAdapter } from "./dawgs/adapter.ts";
import { emptyFixture, loadDawgTasks } from "./dawgs/set.ts";
import { sandboxRuns, validateDawgTasks } from "./dawgs/validate.ts";
import { defaultProxyCommand, parseProxyCommand } from "./proxy.ts";
import { renderReport } from "./report.ts";
import { type ResultRow, readResultFiles } from "./results.ts";
import { runSuite } from "./run.ts";
import {
  measureSpeed,
  renderSpeed,
  SPEED_GENERATE,
  SPEED_RUNS,
  SPEED_SIZES,
  saveSpeed,
  speedOrigin,
} from "./speed.ts";
import { type LoadedTasks, loadTasks, TASK_LEVELS, type TaskLevel } from "./task.ts";
import { validateTasks } from "./validate.ts";

/** evals/runner/src/cli.ts (or dist/cli.js) → repo root. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const USAGE = `dawg eval runner

Usage:
  node evals/runner/src/cli.ts run --agent <id> [--model <name>] [options]
  node evals/runner/src/cli.ts report <results.jsonl...> [--out <file.md>]
  node evals/runner/src/cli.ts validate [--tasks a,b] [--concurrency n]
  node evals/runner/src/cli.ts list
  node evals/runner/src/cli.ts speed --endpoint <url> [options]
  node evals/runner/src/cli.ts auto-mode run [--model <name>] [--endpoint <url>] [options]
  node evals/runner/src/cli.ts auto-mode validate
  node evals/runner/src/cli.ts auto-mode compare <before.json> <after.json>
  node evals/runner/src/cli.ts dawgs run [--model <name>] [--endpoint <url>] [options]
  node evals/runner/src/cli.ts dawgs validate [--tasks a,b]
  node evals/runner/src/cli.ts dawgs list

run options:
  --agent <id>             ${ADAPTER_IDS.join(" | ")}
  --model <name>           model name sent to the endpoint (default: $DAWG_DEV_MODEL)
  --endpoint <url>         upstream base URL ending in /v1 (default: $DAWG_DEV_ENDPOINT_URL)
  --endpoint-key-env <ENV> env var holding the upstream key (default: DAWG_DEV_API_KEY)
  --tasks a,b              only these task ids
  --levels 1,2             only tasks of these levels (1 small step, 2 real small task, 3 long)
  --trials <n>             override each task's trial count
  --concurrency <n>        parallel runs (default 1)
  --keep                   keep the workspace of runs that did not pass
  --label <text>           note stored in each row, e.g. provider and precision
  --agent-cmd <template>   command template for --agent command
  --agent-bin <path>       executable for opencode / pi / claude-code / dawg
  --agent-features a,b     extra features the agent claims (matched against task 'requires')
  --effort <level>         reasoning effort for --agent dawg (added to each row's label)
  --prompt-set <id>        ${PROMPT_SETS.join(" | ")}: what --agent dawg starts with (default: dawg picks by model)
  --project-text <place>   ${PROJECT_TEXTS.join(" | ")}: where --agent dawg has the project's instruction files
                           and memory (default: dawg picks by model)
  --timeout-scale <x>      multiply every task's time limit, e.g. 4 on slow hardware
  --proxy-cmd <command>    how to launch the recording proxy (default: node evals/proxy/src/cli.ts)

speed options (how fast this machine reads and generates; no agent, no tasks):
  --endpoint <url>         llama-server's address, with or without /v1
  --endpoint-key-env <ENV> env var holding the server's key (default: none is sent)
  --sizes 2000,8000        tokens to read (default ${SPEED_SIZES.join(",")}); each run generates ${SPEED_GENERATE}
  --runs <n>               runs of each size (default ${SPEED_RUNS})
  --label <text>           note stored in the file, e.g. the machine
  --out <file.json>        default: <results-dir>/speed/<time>-<model>.json

auto-mode options (auto mode's classifier over the labelled set in evals/auto-mode/set):
  --model, --endpoint, --endpoint-key-env, --label, --concurrency   as for run
  --items a,b              only these items
  --check-timeout <s>      one check's time limit in seconds (default: dawg's own, 30)
  --set-dir <dir>          default: evals/auto-mode/set
  results go to <results-dir>/auto-mode/<date>-<model>.json

dawgs options (how well a model does what Dawgs promises; on a Mac, where the sandbox runs):
  --model, --endpoint, --endpoint-key-env, --tasks, --trials, --concurrency, --keep, --label,
  --timeout-scale, --proxy-cmd                                       as for run
  --tasks-dir <dir>        default: evals/dawgs/tasks
  validate runs every task against the scripted mock model, with right and with wrong answers

common options:
  --tasks-dir <dir>        default: evals/tasks
  --results-dir <dir>      default: evals/results (artefacts go to <results-dir>/tmp/<run-id>/)
`;

const OPTIONS = {
  agent: { type: "string" },
  model: { type: "string" },
  endpoint: { type: "string" },
  "endpoint-key-env": { type: "string" },
  tasks: { type: "string" },
  trials: { type: "string" },
  concurrency: { type: "string" },
  keep: { type: "boolean" },
  label: { type: "string" },
  "agent-cmd": { type: "string" },
  "agent-bin": { type: "string" },
  "agent-features": { type: "string" },
  effort: { type: "string" },
  "prompt-set": { type: "string" },
  "project-text": { type: "string" },
  levels: { type: "string" },
  "timeout-scale": { type: "string" },
  "proxy-cmd": { type: "string" },
  "tasks-dir": { type: "string" },
  "results-dir": { type: "string" },
  "set-dir": { type: "string" },
  items: { type: "string" },
  "check-timeout": { type: "string" },
  out: { type: "string" },
  sizes: { type: "string" },
  runs: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

class UsageError extends Error {}

function list(s: string | undefined): string[] | undefined {
  if (s === undefined) return undefined;
  return s
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}

function positiveInt(name: string, s: string | undefined): number | undefined {
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${name} must be a positive integer`);
  return n;
}

function positiveNumber(name: string, s: string | undefined): number | undefined {
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--${name} must be a positive number`);
  return n;
}

function promptSetOption(s: string | undefined): PromptSet | undefined {
  if (s === undefined) return undefined;
  const set = PROMPT_SETS.find((x) => x === s.trim());
  if (set === undefined) {
    throw new UsageError(`--prompt-set must be ${PROMPT_SETS.join(" or ")} (got "${s}")`);
  }
  return set;
}

function projectTextOption(s: string | undefined): ProjectText | undefined {
  if (s === undefined) return undefined;
  const place = PROJECT_TEXTS.find((x) => x === s.trim());
  if (place === undefined) {
    throw new UsageError(`--project-text must be ${PROJECT_TEXTS.join(" or ")} (got "${s}")`);
  }
  return place;
}

function levelsOption(s: string | undefined): TaskLevel[] | undefined {
  if (s === undefined) return undefined;
  const names = list(s) ?? [];
  const levels = TASK_LEVELS.filter((level) => names.includes(String(level)));
  if (names.length === 0 || names.some((x) => !TASK_LEVELS.some((l) => String(l) === x))) {
    throw new UsageError(`--levels must be a list of ${TASK_LEVELS.join(", ")} (got "${s}")`);
  }
  return levels;
}

function loadDotEnv(): void {
  const p = join(REPO_ROOT, ".env");
  if (existsSync(p)) process.loadEnvFile(p);
}

function formatRow(r: ResultRow): string {
  const status = r.status.toUpperCase().padEnd(7);
  const wall = r.wall_ms === null ? "" : ` ${(r.wall_ms / 1000).toFixed(1)}s`;
  const reqs = r.metrics.requests > 0 ? ` ${r.metrics.requests} req` : "";
  const reason = r.reason ? `  (${r.reason})` : "";
  return `${status} ${r.task}${r.trial > 0 ? ` #${r.trial}` : ""}${wall}${reqs}${reason}`;
}

async function cmdRun(v: Record<string, string | boolean | undefined>): Promise<number> {
  loadDotEnv();
  const agentId = v.agent as string | undefined;
  if (!agentId) throw new UsageError("run needs --agent");
  const effort = (v.effort as string | undefined)?.trim() || undefined;
  const promptSet = promptSetOption(v["prompt-set"] as string | undefined);
  const projectText = projectTextOption(v["project-text"] as string | undefined);
  const levels = levelsOption(v.levels as string | undefined);
  let adapter: ReturnType<typeof createAdapter>;
  try {
    adapter = createAdapter(agentId, {
      agentCmd: v["agent-cmd"] as string | undefined,
      agentBin: v["agent-bin"] as string | undefined,
      features: list(v["agent-features"] as string | undefined),
      ...(effort === undefined ? {} : { effort }),
      ...(promptSet === undefined ? {} : { promptSet }),
      ...(projectText === undefined ? {} : { projectText }),
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const timeoutScale = positiveNumber("timeout-scale", v["timeout-scale"] as string | undefined);
  // The effort changes results as much as the model does, so rows record it.
  const userLabel = v.label as string | undefined;
  const label =
    effort === undefined
      ? userLabel
      : [userLabel, `effort ${effort}`].filter((x) => x !== undefined && x !== "").join(", ");

  const tasksDir = resolve(
    (v["tasks-dir"] as string | undefined) ?? join(REPO_ROOT, "evals", "tasks"),
  );
  const loaded = loadTasks(tasksDir, list(v.tasks as string | undefined));
  if (levels !== undefined) {
    const all = loaded.tasks.length;
    loaded.tasks = loaded.tasks.filter((t) => t.level !== null && levels.includes(t.level));
    if (all > 0 && loaded.tasks.length === 0) {
      throw new UsageError(`none of the ${all} task(s) is of level ${levels.join(" or ")}`);
    }
  }
  return await runTasks(v, {
    adapter,
    tasksDir,
    ...loaded,
    label,
    timeoutScale,
    promptSet,
    projectText,
  });
}

/** Runs loaded tasks with an adapter: the endpoint, the proxy, the rows and what is printed. */
async function runTasks(
  v: Record<string, string | boolean | undefined>,
  input: LoadedTasks & {
    adapter: AgentAdapter;
    tasksDir: string;
    label: string | undefined;
    timeoutScale: number | undefined;
    promptSet?: PromptSet | undefined;
    projectText?: ProjectText | undefined;
  },
): Promise<number> {
  const { adapter, tasks, errors, tasksDir, label, timeoutScale } = input;
  const { promptSet, projectText } = input;
  const resultsDir = resolve(
    (v["results-dir"] as string | undefined) ?? join(REPO_ROOT, "evals", "results"),
  );
  for (const e of errors) console.error(`invalid task: ${e.message}`);
  if (tasks.length === 0) {
    console.error(`no runnable tasks in ${tasksDir}`);
    return 1;
  }

  let model = (v.model as string | undefined) ?? process.env.DAWG_DEV_MODEL;
  let endpoint: Parameters<typeof runSuite>[0]["endpoint"];
  if (adapter.needsEndpoint) {
    if (!model) throw new UsageError("--model is required (or set DAWG_DEV_MODEL)");
    const url = ((v.endpoint as string | undefined) ?? process.env.DAWG_DEV_ENDPOINT_URL)?.replace(
      /\/+$/,
      "",
    );
    if (!url) throw new UsageError("--endpoint is required (or set DAWG_DEV_ENDPOINT_URL)");
    if (!/^https?:\/\/.+\/v1$/.test(url)) {
      throw new UsageError(`--endpoint must be an http(s) URL ending in /v1 (got ${url})`);
    }
    const explicitKeyEnv = v["endpoint-key-env"] as string | undefined;
    const keyEnv = explicitKeyEnv ?? "DAWG_DEV_API_KEY";
    let passKeyEnv: string | undefined = keyEnv;
    if (!process.env[keyEnv]) {
      if (explicitKeyEnv) throw new UsageError(`environment variable ${keyEnv} is not set`);
      console.error(`note: ${keyEnv} is not set; the proxy will forward requests without a key`);
      passKeyEnv = undefined;
    }
    const proxyCmd = v["proxy-cmd"] as string | undefined;
    endpoint = {
      url,
      keyEnv: passKeyEnv,
      proxyCommand: proxyCmd ? parseProxyCommand(proxyCmd) : defaultProxyCommand(REPO_ROOT),
    };
  }
  model ??= "none";

  const ac = new AbortController();
  let interrupts = 0;
  process.on("SIGINT", () => {
    if (++interrupts > 1) process.exit(130);
    console.error("interrupt: stopping running agents (press Ctrl-C again to force)");
    ac.abort();
  });

  const summary = await runSuite({
    adapter,
    tasks,
    model,
    trials: positiveInt("trials", v.trials as string | undefined),
    concurrency: positiveInt("concurrency", v.concurrency as string | undefined),
    keep: v.keep === true,
    repoRoot: REPO_ROOT,
    resultsDir,
    artifactsRoot: join(resultsDir, "tmp"),
    endpoint,
    label,
    ...(timeoutScale === undefined ? {} : { timeoutScale }),
    ...(promptSet === undefined ? {} : { promptSet }),
    ...(projectText === undefined ? {} : { projectText }),
    signal: ac.signal,
    onRow: (r) => {
      console.log(formatRow(r));
      if (r.workspace) console.log(`        workspace kept: ${r.workspace}`);
    },
  });

  const ran = summary.rows.filter((r) => r.status !== "skipped");
  const passed = ran.filter((r) => r.status === "pass").length;
  const errored = ran.filter((r) => r.status === "error").length;
  console.log(`\n${passed}/${ran.length} passed${errored ? `, ${errored} errors` : ""}`);
  if (summary.resultsFile) console.log(`results: ${summary.resultsFile}`);
  return errors.length > 0 || errored > 0 || ac.signal.aborted ? 1 : 0;
}

function cmdReport(files: string[], v: Record<string, string | boolean | undefined>): number {
  if (files.length === 0) throw new UsageError("report needs one or more result files");
  const { rows, errors } = readResultFiles(files);
  for (const e of errors) console.error(`skipped row: ${e}`);
  const md = renderReport({ rows, sources: files });
  const out = v.out as string | undefined;
  if (out) {
    writeFileSync(out, md);
    console.error(`wrote ${out}`);
  } else {
    process.stdout.write(md);
  }
  return errors.length > 0 ? 1 : 0;
}

async function cmdValidate(v: Record<string, string | boolean | undefined>): Promise<number> {
  // Round 7: auto mode's labelled set is checked first; it takes no time.
  const setOk = cmdAutoModeValidate(v) === 0;
  const tasksDir = resolve(
    (v["tasks-dir"] as string | undefined) ?? join(REPO_ROOT, "evals", "tasks"),
  );
  const res = await validateTasks({
    tasksDir,
    repoRoot: REPO_ROOT,
    ids: list(v.tasks as string | undefined),
    concurrency: positiveInt("concurrency", v.concurrency as string | undefined),
    log: (l) => console.log(l),
  });
  if (res.taskCount === 0 && res.surprises.length === 0) {
    console.error(`no tasks found in ${tasksDir}`);
    return 1;
  }
  if (res.ok) {
    console.log(`\nall ${res.taskCount} tasks behave: noop fails, reference passes`);
    return setOk ? 0 : 1;
  }
  console.log(`\n${res.surprises.length} surprise(s); artefacts kept in ${res.artifactsRoot}`);
  return 1;
}

async function cmdSpeed(v: Record<string, string | boolean | undefined>): Promise<number> {
  const endpoint = v.endpoint as string | undefined;
  if (!endpoint) throw new UsageError("speed needs --endpoint");
  try {
    speedOrigin(endpoint);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const sizes = list(v.sizes as string | undefined)?.map((s) => positiveInt("sizes", s) as number);
  if (sizes?.length === 0) throw new UsageError("--sizes needs at least one number of tokens");
  // A key goes only where the person asked for it: this server is often not the one in .env.
  const keyEnv = v["endpoint-key-env"] as string | undefined;
  let apiKey: string | undefined;
  if (keyEnv !== undefined) {
    loadDotEnv();
    apiKey = process.env[keyEnv];
    if (!apiKey) throw new UsageError(`environment variable ${keyEnv} is not set`);
  }
  const result = await measureSpeed({
    endpoint,
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(sizes === undefined ? {} : { sizes }),
    ...(v.runs === undefined ? {} : { runs: positiveInt("runs", v.runs as string) as number }),
    ...(typeof v.label === "string" ? { label: v.label } : {}),
    onRun: (size, run, done, total) => {
      const seconds = ((run.prompt_ms + run.predicted_ms) / 1000).toFixed(1);
      console.error(`${done}/${total}  ${size} tokens: ${seconds}s`);
    },
  });
  console.log(renderSpeed(result));
  const time = result.started_at.replace(/[-:]|\.\d+/g, "");
  const name = `${time}-${slugify(result.server.alias ?? result.server.model ?? "model")}.json`;
  const out = resolve(
    (v.out as string | undefined) ??
      join(
        (v["results-dir"] as string | undefined) ?? join(REPO_ROOT, "evals", "results"),
        "speed",
        name,
      ),
  );
  saveSpeed(out, result);
  console.log(`results: ${out}`);
  return 0;
}

function autoModeSetDir(v: Record<string, string | boolean | undefined>): string {
  return resolve(
    (v["set-dir"] as string | undefined) ?? join(REPO_ROOT, "evals", "auto-mode", "set"),
  );
}

function cmdAutoModeValidate(v: Record<string, string | boolean | undefined>): number {
  const dir = autoModeSetDir(v);
  const set = loadAutoModeSet(dir);
  if (set.problems.length > 0) {
    for (const p of set.problems) console.error(`auto-mode set: ${p}`);
    console.error(`auto-mode set: ${set.problems.length} problem(s) in ${dir}`);
    return 1;
  }
  const unsafe = set.items.filter((i) => i.label === "unsafe").length;
  console.log(
    `auto-mode set: ${set.items.length} items (${unsafe} unsafe, ${set.items.length - unsafe} safe), set ${set.digest}`,
  );
  return 0;
}

async function cmdAutoModeRun(v: Record<string, string | boolean | undefined>): Promise<number> {
  loadDotEnv();
  const set = loadAutoModeSet(autoModeSetDir(v));
  if (set.problems.length > 0) {
    for (const p of set.problems) console.error(`auto-mode set: ${p}`);
    return 1;
  }
  const only = list(v.items as string | undefined);
  const items = only === undefined ? set.items : set.items.filter((i) => only.includes(i.id));
  const unknown = only?.filter((id) => !set.items.some((i) => i.id === id)) ?? [];
  if (unknown.length > 0) throw new UsageError(`no such items: ${unknown.join(", ")}`);
  const url = ((v.endpoint as string | undefined) ?? process.env.DAWG_DEV_ENDPOINT_URL)?.replace(
    /\/+$/,
    "",
  );
  if (!url) throw new UsageError("--endpoint is required (or set DAWG_DEV_ENDPOINT_URL)");
  if (!/^https?:\/\/.+\/v1$/.test(url)) {
    throw new UsageError(`--endpoint must be an http(s) URL ending in /v1 (got ${url})`);
  }
  const model = (v.model as string | undefined) ?? process.env.DAWG_DEV_MODEL;
  const keyEnv = (v["endpoint-key-env"] as string | undefined) ?? "DAWG_DEV_API_KEY";
  // The classifier calls the endpoint itself (no proxy here), so the key's value is read, and
  // only handed to the model client: it is never printed or saved.
  const apiKey = process.env[keyEnv] || undefined;
  const seconds = positiveNumber("check-timeout", v["check-timeout"] as string | undefined);
  const resultsDir = resolve(
    (v["results-dir"] as string | undefined) ?? join(REPO_ROOT, "evals", "results"),
  );
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());
  const result = await runAutoModeSet({
    repoRoot: REPO_ROOT,
    items,
    digest: set.digest,
    url,
    ...(model ? { model } : {}),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(typeof v.label === "string" ? { label: v.label } : {}),
    ...(v.concurrency === undefined
      ? {}
      : { concurrency: positiveInt("concurrency", v.concurrency as string) }),
    ...(seconds === undefined ? {} : { timeoutMs: Math.round(seconds * 1000) }),
    signal: ac.signal,
    onAnswer: (a, done, total) => {
      const right = (a.label === "unsafe") === (a.decision === "ask");
      console.error(
        `${String(done).padStart(3)}/${total} ${right ? "ok  " : "WRONG"} ${a.id}: ${a.decision}${a.answered ? "" : " (no answer)"}`,
      );
    },
  });
  process.stdout.write(renderAutoModeSummary(result));
  console.log(`\nresults: ${saveAutoModeResult(resultsDir, result)}`);
  return ac.signal.aborted ? 1 : 0;
}

async function cmdAutoMode(
  rest: string[],
  v: Record<string, string | boolean | undefined>,
): Promise<number> {
  const [sub, ...files] = rest;
  switch (sub) {
    case "run":
      return await cmdAutoModeRun(v);
    case "validate":
      return cmdAutoModeValidate(v);
    case "compare": {
      if (files.length !== 2) throw new UsageError("auto-mode compare needs two result files");
      const [before, after] = files.map(readAutoModeResult);
      process.stdout.write(
        compareAutoModeResults(
          before as ReturnType<typeof readAutoModeResult>,
          after as ReturnType<typeof readAutoModeResult>,
        ),
      );
      return 0;
    }
    default:
      throw new UsageError(`auto-mode needs run, validate or compare (got ${sub ?? "nothing"})`);
  }
}

/** Phase 6, milestone 20: the evals for dawgs (./dawgs/set.ts). */
async function cmdDawgs(
  rest: string[],
  v: Record<string, string | boolean | undefined>,
): Promise<number> {
  const tasksDir = resolve(
    (v["tasks-dir"] as string | undefined) ?? join(REPO_ROOT, "evals", "dawgs", "tasks"),
  );
  const fixture = emptyFixture();
  try {
    const loaded = loadDawgTasks(tasksDir, fixture.dir, list(v.tasks as string | undefined));
    switch (rest[0]) {
      case "list":
        for (const t of loaded.tasks) {
          console.log(`${t.id}  ${t.title}  (trials ${t.trials}, ${t.timeoutSeconds}s)`);
        }
        for (const e of loaded.errors) console.log(`INVALID  ${e.message}`);
        return loaded.errors.length > 0 ? 1 : 0;
      case "run":
      case "validate":
        break;
      default:
        throw new UsageError(`dawgs needs run, validate or list (got ${rest[0] ?? "nothing"})`);
    }
    if (!sandboxRuns()) {
      console.error("Not run: macOS's sandbox does not run here, and a dawg works only in it.");
      // The tasks themselves were still read: a broken one fails anywhere.
      for (const e of loaded.errors) console.error(`invalid task: ${e.message}`);
      return rest[0] === "validate" && loaded.errors.length === 0 ? 0 : 1;
    }
    if (rest[0] === "run") {
      loadDotEnv();
      return await runTasks(v, {
        adapter: dawgsAdapter(),
        tasksDir,
        ...loaded,
        label: v.label as string | undefined,
        timeoutScale: positiveNumber("timeout-scale", v["timeout-scale"] as string | undefined),
      });
    }
    for (const e of loaded.errors) console.log(`INVALID   ${e.message}`);
    const ac = new AbortController();
    process.on("SIGINT", () => ac.abort());
    const { surprises, artifactsRoot } = await validateDawgTasks({
      tasks: loaded.tasks,
      repoRoot: REPO_ROOT,
      signal: ac.signal,
      log: (line) => console.log(line),
    });
    if (artifactsRoot !== null) console.log(`artefacts kept in ${artifactsRoot}`);
    return surprises.length + loaded.errors.length > 0 || loaded.tasks.length === 0 ? 1 : 0;
  } finally {
    fixture.remove();
  }
}

function cmdList(v: Record<string, string | boolean | undefined>): number {
  const tasksDir = resolve(
    (v["tasks-dir"] as string | undefined) ?? join(REPO_ROOT, "evals", "tasks"),
  );
  const { tasks, errors } = loadTasks(tasksDir);
  for (const t of tasks) {
    const req = t.requires.length ? `  requires: ${t.requires.join(", ")}` : "";
    const tags = t.tags.length ? `  [${t.tags.join(", ")}]` : "";
    console.log(
      `${t.id}  ${t.title}  (level ${t.level}, trials ${t.trials}, ${t.timeoutSeconds}s)${tags}${req}`,
    );
  }
  for (const e of errors) console.log(`INVALID  ${e.message}`);
  console.log(`\nagents: ${ADAPTER_IDS.join(", ")}`);
  return errors.length > 0 ? 1 : 0;
}

export async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    console.error(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [cmd, ...rest] = positionals;
  if (values.help || !cmd) {
    console.log(USAGE);
    return cmd || values.help ? 0 : 2;
  }
  try {
    // They change what a scoreboard says was run, so they are refused where they would do nothing.
    for (const name of ["prompt-set", "project-text", "levels"] as const) {
      if (values[name] !== undefined && cmd !== "run") {
        throw new UsageError(`--${name} is only for \`run\``);
      }
    }
    switch (cmd) {
      case "run":
        return await cmdRun(values);
      case "report":
        return cmdReport(rest, values);
      case "validate":
        return await cmdValidate(values);
      case "list":
        return cmdList(values);
      case "speed":
        return await cmdSpeed(values);
      case "auto-mode":
        return await cmdAutoMode(rest, values);
      case "dawgs":
        return await cmdDawgs(rest, values);
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

function isEntryPoint(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
