/** Finding saved workflows, which one a name runs, and their consent definitions. */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildCompatReport } from "@dawg/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectDefinitions, readDefinitionsIn } from "../trust/definitions.ts";
import { withApproval } from "../trust/report.ts";
import { createTrustStore } from "../trust/store.ts";
import { withSavedWorkflows } from "./report.ts";
import { isWorkflowFile, loadSavedWorkflows } from "./saved.ts";
import { workflowsOff } from "./settings.ts";
import { workflowDefinitions, workflowId } from "./trust.ts";

let root: string;
let home: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "dawg-saved-workflows-"));
  home = path.join(root, "home");
  project = path.join(root, "repo");
  await mkdir(path.join(project, ".git"), { recursive: true });
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(file: string, name: string, description = `From ${file}`): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    `export const meta = { name: '${name}', description: '${description}' }\nreturn 1\n`,
  );
}

describe("loadSavedWorkflows", () => {
  it("lets the nearest project folder win, the project over the person, .dawg over .claude", async () => {
    const pkg = path.join(project, "packages", "web");
    await put(path.join(home, ".claude", "workflows", "a.js"), "shared");
    await put(path.join(home, ".dawg", "workflows", "mine.js"), "mine");
    await put(path.join(project, ".claude", "workflows", "shared.js"), "shared");
    await put(path.join(project, ".claude", "workflows", "deep.js"), "deep", "top");
    await put(path.join(pkg, ".claude", "workflows", "deep.js"), "deep", "near");
    await put(path.join(pkg, ".dawg", "workflows", "deep.js"), "deep", "dawg");
    const set = await loadSavedWorkflows({ homeDir: home, cwd: pkg, projectDir: pkg });
    expect(set.byName.get("mine")?.source.scope).toBe("user");
    expect(set.byName.get("shared")?.path).toBe(
      path.join(project, ".claude", "workflows", "shared.js"),
    );
    expect(set.byName.get("deep")?.path).toBe(path.join(pkg, ".dawg", "workflows", "deep.js"));
    expect(set.all.filter((s) => s.name === "deep" && s.shadowedBy !== null)).toHaveLength(2);
  });

  it("lists a file it cannot use, with why, and does not follow links", async () => {
    await mkdir(path.join(project, ".dawg", "workflows"), { recursive: true });
    await writeFile(path.join(project, ".dawg", "workflows", "bad.js"), "return 1\n");
    await put(path.join(root, "elsewhere.js"), "linked");
    await symlink(
      path.join(root, "elsewhere.js"),
      path.join(project, ".dawg", "workflows", "linked.js"),
    );
    const set = await loadSavedWorkflows({ homeDir: home, cwd: project, projectDir: project });
    expect(set.byName.size).toBe(0);
    expect(set.all.find((s) => s.name === "bad")?.problem).toMatch(/must begin with/);
    expect(set.all.find((s) => s.name === "linked")?.problem).toMatch(/symbolic link/);
  });

  it("knows a saved workflow file", () => {
    expect(isWorkflowFile("/p/.claude/workflows/x.js")).toBe(true);
    expect(isWorkflowFile("/p/.dawg/workflows/x.js")).toBe(true);
    expect(isWorkflowFile("/p/workflows/x.js")).toBe(false);
    expect(isWorkflowFile("/p/.claude/workflows/x.md")).toBe(false);
  });
});

describe("consent", () => {
  it("offers the project's saved workflows for approval, hashed with their script", async () => {
    const file = path.join(project, ".claude", "workflows", "audit.js");
    await put(file, "audit");
    await put(path.join(home, ".claude", "workflows", "mine.js"), "mine");
    await put(path.join(home, ".dawg", "workflows", "own.js"), "own");
    const found = await workflowDefinitions({ projectDir: project, homeDir: home });
    // Review (round 7): Claude Code's folder at home needs one approval, for every project;
    // dawg's own needs none.
    expect(found.map((d) => [d.item.name, d.scope])).toEqual([
      ["Workflow: mine", "user"],
      ["Workflow: audit", "project"],
    ]);
    expect(found[1]?.item).toMatchObject({ kind: "other", status: "needs-approval" });
    // The person's file never shares a project file's identity, even with the same name and text.
    const script = "return 1\n";
    expect(
      workflowId({
        path: path.join(home, ".claude", "workflows", "mine.js"),
        script,
        source: { scope: "user" },
      }),
    ).not.toBe(
      workflowId({
        path: path.join(project, ".claude", "workflows", "mine.js"),
        script,
        source: { scope: "project" },
      }),
    );
    // Without a project, the person's own still wait for approval.
    expect(
      (await workflowDefinitions({ projectDir: null, homeDir: home })).map((d) => d.item.name),
    ).toEqual(["Workflow: mine"]);
    const audit = found[1];
    const all = await collectDefinitions({ projectDir: project, homeDir: home });
    expect(all.map((d) => d.hash)).toContain(audit?.hash);
    const source = { path: file, origin: "claude" as const, scope: "project" as const };
    expect((await readDefinitionsIn(source)).hashes).toEqual(new Set([audit?.hash]));
    // Any change to the script is a new definition.
    await writeFile(
      file,
      `${"export const meta = { name: 'audit', description: 'x' }"}\nreturn 2\n`,
    );
    expect((await readDefinitionsIn(source)).hashes.has(audit?.hash as string)).toBe(false);
  });
});

describe("the compatibility report", () => {
  it("names each by the name it runs by, marks what cannot run, and asks consent for the project's", async () => {
    await put(path.join(project, ".claude", "workflows", "audit-file.js"), "audit");
    await put(path.join(project, ".dawg", "workflows", "other.js"), "audit");
    await mkdir(path.join(project, ".dawg", "workflows"), { recursive: true });
    await writeFile(path.join(project, ".dawg", "workflows", "bad.js"), "return 1\n");
    await put(path.join(home, ".claude", "workflows", "mine.js"), "mine");
    await put(path.join(home, ".dawg", "workflows", "own.js"), "own");
    const report = await buildCompatReport({ projectDir: project, homeDir: home });
    const items = await withSavedWorkflows(report.items, { homeDir: home, projectDir: project });
    const trust = createTrustStore({ storeRoot: path.join(root, "store"), homeDir: home });
    const shown = withApproval(items, await trust.approval(project));
    const named = (name: string, file: string) =>
      shown.find((item) => item.name === name && item.source.path.endsWith(file));
    // The .dawg file of the same name wins and waits for consent; the other never runs, and
    // says so.
    expect(named("Workflow: audit", "other.js")?.status).toBe("needs-approval");
    expect(named("Workflow: audit", "audit-file.js")?.status).toBe("loaded");
    expect(named("Workflow: audit", "audit-file.js")?.notes.join(" ")).toContain(
      "Not used: .dawg/workflows/other.js has the name “audit” too",
    );
    expect(named("Workflow: bad", "bad.js")).toMatchObject({ status: "invalid" });
    // Claude Code's folder at home waits for one approval (review, round 7); dawg's needs none.
    expect(named("Workflow: mine", "mine.js")?.status).toBe("needs-approval");
    expect(named("Workflow: own", "own.js")?.status).toBe("loaded");
  });
});

describe("the off switch", () => {
  it("reads disableWorkflows and enableWorkflows from any settings file", async () => {
    const a = path.join(root, "a.json");
    const b = path.join(root, "b.json");
    await writeFile(a, JSON.stringify({ permissions: {} }));
    await writeFile(b, JSON.stringify({ disableWorkflows: true }));
    expect(workflowsOff([{ path: a, exists: true }])).toBeNull();
    expect(
      workflowsOff([
        { path: a, exists: true },
        { path: b, exists: true },
      ]),
    ).toContain("disableWorkflows");
    await writeFile(b, JSON.stringify({ enableWorkflows: false }));
    expect(workflowsOff([{ path: b, exists: true }])).toContain("enableWorkflows");
  });
});
