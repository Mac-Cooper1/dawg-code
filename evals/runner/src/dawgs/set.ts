/**
 * The evals for dawgs (Phase 6, milestone 20): how well a model does what Dawgs promises. A task is
 * a folder in evals/dawgs/tasks:
 *
 *   task.yaml      id, title, tags, timeout_seconds, trials: as the coding tasks have them, with no
 *                  prompt, since a task is more than one message
 *   steps.sh       the setup and what the person does, with the real `dawg dawgs` commands
 *   check.ts       the only judge: exit 0 is a pass. It reads the data folder the run left
 *   answers.yaml   a model's answers that must pass (`right`, and others by name in `also_right`),
 *                  and those that must fail (`wrong`, by name), for `dawgs validate`
 *
 * Each becomes a `Task` of the ordinary runner, so the time limits, the recording proxy, the trials,
 * the result rows and the scoreboard are the ones the coding tasks have.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { listTaskDirs, type Task, TaskError } from "../task.ts";

const yamlSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be kebab-case"),
  title: z.string().trim().min(1),
  tags: z.array(z.string().min(1)).default([]),
  timeout_seconds: z.number().int().positive().default(1200),
  trials: z.number().int().positive().default(5),
});

/** What the mock model answers each dawg, by handle, in order: replies of packages/mock-model. */
const answersSchema = z.record(z.string(), z.array(z.record(z.string(), z.unknown())).min(1));
export type DawgAnswers = z.infer<typeof answersSchema>;

const answersFileSchema = z.strictObject({
  right: answersSchema,
  also_right: z.record(z.string(), answersSchema).default({}),
  wrong: z
    .record(z.string(), answersSchema)
    .refine((wrong) => Object.keys(wrong).length > 0, "needs at least one wrong answer"),
});

export interface DawgTask extends Task {
  right: DawgAnswers;
  /** Other right answers, by name: ways of saying it that the check once refused. */
  also_right: Record<string, DawgAnswers>;
  wrong: Record<string, DawgAnswers>;
}

function readYaml<T>(id: string, file: string, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(file, "utf8"));
  } catch (error) {
    throw new TaskError(id, basename(file), (error as Error).message);
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue?.path.map(String).join(".") ?? "";
  throw new TaskError(id, basename(file), `${where ? `${where}: ` : ""}${issue?.message}`);
}

/** An empty folder: these tasks start from nothing, and steps.sh makes what they need. */
export function emptyFixture(): { dir: string; remove(): void } {
  const dir = mkdtempSync(join(tmpdir(), "dawg-eval-empty-"));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export function loadDawgTask(dirPath: string, fixtureDir: string): DawgTask {
  const dir = resolve(dirPath);
  const id = basename(dir);
  for (const name of ["task.yaml", "steps.sh", "check.ts", "answers.yaml"]) {
    if (!existsSync(join(dir, name))) throw new TaskError(id, null, `missing ${name}`);
  }
  const t = readYaml(id, join(dir, "task.yaml"), yamlSchema);
  if (t.id !== id) throw new TaskError(id, "id", `must equal the directory name "${id}"`);
  const answers = readYaml(id, join(dir, "answers.yaml"), answersFileSchema);
  return {
    id,
    title: t.title,
    prompt: "",
    tags: t.tags,
    level: null,
    timeoutSeconds: t.timeout_seconds,
    trials: t.trials,
    requires: ["dawgs"],
    dir,
    fixtureDir,
    solutionDir: fixtureDir,
    setupScript: null,
    checkScript: join(dir, "check.ts"),
    solutionScript: null,
    ...answers,
  };
}

/** Every task, or only `ids`. One that does not load is an error beside the others. */
export function loadDawgTasks(
  root: string,
  fixtureDir: string,
  ids?: readonly string[],
): { tasks: DawgTask[]; errors: TaskError[] } {
  const tasks: DawgTask[] = [];
  const errors: TaskError[] = [];
  for (const id of ids && ids.length > 0 ? ids : listTaskDirs(root)) {
    try {
      tasks.push(loadDawgTask(join(root, id), fixtureDir));
    } catch (error) {
      errors.push(error instanceof TaskError ? error : new TaskError(id, null, String(error)));
    }
  }
  return { tasks, errors };
}
