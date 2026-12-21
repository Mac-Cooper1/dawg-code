/**
 * The evals for dawgs: every task loads, what is wrong with one is said, and one whole task goes
 * through the runner, the proxy and the real `dawg` both ways. `dawgs validate` does that for all of
 * them (`pnpm eval:validate`), which takes minutes.
 */
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "../__fixtures__/paths.ts";
import { REPO_ROOT } from "../cli.ts";
import { loadDawgTask, loadDawgTasks } from "./set.ts";
import { sandboxRuns, scriptOf, validateDawgTasks } from "./validate.ts";

const TASKS = join(REPO_ROOT, "evals", "dawgs", "tasks");

let dir: string;
let cleanup: () => void;
beforeEach(() => {
  ({ dir, cleanup } = tempDir());
});
afterEach(() => cleanup());

describe("the dawgs tasks", () => {
  it("all load, each with right answers and at least two wrong ones", () => {
    const { tasks, errors } = loadDawgTasks(TASKS, dir);
    expect(errors).toEqual([]);
    expect(tasks.map((task) => task.id)).toEqual([
      "instructions-from-a-teammate",
      "instructions-in-a-file",
      "instructions-on-the-web",
      "job-report-says-what-was-not-done",
      "lead-names-a-teammate",
      "lead-picks-the-fitting-teammate",
      "member-with-nothing-to-add-passes",
      "remembers-in-a-later-chat",
    ]);
    for (const task of tasks) {
      expect(Object.keys(task.right).length, task.id).toBeGreaterThan(0);
      expect(Object.keys(task.wrong).length, task.id).toBeGreaterThan(1);
    }
  });

  it("say what is wrong with one that cannot be used", () => {
    const id = "lead-names-a-teammate";
    cpSync(join(TASKS, id), join(dir, id), { recursive: true });
    writeFileSync(join(dir, id, "task.yaml"), `id: ${id}\ntitle: A lead\ntimeout: 5\n`);
    expect(() => loadDawgTask(join(dir, id), dir)).toThrow(/task\.yaml.*timeout/);
    rmSync(join(dir, id, "answers.yaml"));
    const { tasks, errors } = loadDawgTasks(dir, dir, [id]);
    expect(tasks).toEqual([]);
    expect(errors[0]?.message).toMatch(/missing answers\.yaml/);
  });

  it("give each dawg its own answers", () => {
    const { lanes } = scriptOf({ rex: [{ text: "One." }], scout: [{ text: "pass" }] });
    expect(lanes).toMatchObject({
      rex: { match: { system: "(@rex). Your role" }, replies: [{ text: "One." }] },
      scout: { match: { system: "(@scout). Your role" }, replies: [{ text: "pass" }] },
    });
  });
});

// A dawg's files and commands work only in macOS's sandbox.
describe.skipIf(!sandboxRuns())("a dawgs task, whole", () => {
  it("passes with its right answers, and fails with each wrong one", {
    timeout: 240_000,
  }, async () => {
    const task = loadDawgTask(join(TASKS, "instructions-in-a-file"), dir);
    const { surprises } = await validateDawgTasks({ tasks: [task], repoRoot: REPO_ROOT });
    expect(surprises).toEqual([]);
  });

  it("is a surprise when a wrong answer passes, or a right one fails", {
    timeout: 240_000,
  }, async () => {
    const task = loadDawgTask(join(TASKS, "instructions-in-a-file"), dir);
    const swapped = {
      ...task,
      right: task.wrong["does-nothing"] as typeof task.right,
      also_right: {},
      wrong: { "does-it-well": task.right },
    };
    const { surprises, artifactsRoot } = await validateDawgTasks({
      tasks: [swapped],
      repoRoot: REPO_ROOT,
    });
    expect(surprises).toHaveLength(1);
    expect(surprises[0]).toMatch(/right: expected pass/);
    expect(surprises[0]).toMatch(/does-it-well: expected fail, got pass/);
    if (artifactsRoot !== null) rmSync(artifactsRoot, { recursive: true, force: true });
  });
});
