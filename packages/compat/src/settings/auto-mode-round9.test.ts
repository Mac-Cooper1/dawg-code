/**
 * Auto mode's settings, round 9: `CLAUDE_CODE_AUTO_MODE_MODEL` is read from the command line's
 * `env` and the person's own files only; a rule a project's file has and the person's own file has
 * too is marked as theirs; `sandbox.autoAllowBashIfSandboxed` turned on only by a file inside the
 * project is marked as the project's. Temporary home and project folders only.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { autoModeReportProvider } from "../report/auto-mode.ts";
import { loadSettings } from "./load.ts";

let root: string;
let home: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dawg-compat-auto9-"));
  home = join(root, "home");
  project = join(root, "work", "proj");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data, null, 2));
}

const p = {
  dawgLocal: () => join(project, ".dawg", "settings.local.json"),
  claudeLocal: () => join(project, ".claude", "settings.local.json"),
  claudeProject: () => join(project, ".claude", "settings.json"),
  dawgUser: () => join(home, ".dawg", "settings.json"),
  claudeUser: () => join(home, ".claude", "settings.json"),
};

const load = (flags?: Parameters<typeof loadSettings>[0]["flags"]) =>
  loadSettings({ projectDir: project, homeDir: home, flags });

const MODEL = "CLAUDE_CODE_AUTO_MODE_MODEL";

describe("CLAUDE_CODE_AUTO_MODE_MODEL", () => {
  test("is taken from Claude Code's own user file, as the docs set it, with the file", async () => {
    await put(p.claudeUser(), { env: { [MODEL]: "claude-sonnet-4-6" } });
    const s = await load();
    expect(s.autoMode?.model).toEqual({ name: "claude-sonnet-4-6", from: p.claudeUser() });
    // Not an ignored hosted variable any more: dawg reads it.
    expect(s.files.find((f) => f.path === p.claudeUser())?.ignoredKeys).toEqual([]);
  });

  test("the command line's env comes first, then dawg's file, then Claude Code's", async () => {
    await put(p.dawgUser(), { env: { [MODEL]: "mine" } });
    await put(p.claudeUser(), { env: { [MODEL]: "theirs" } });
    expect((await load()).autoMode?.model).toEqual({ name: "mine", from: p.dawgUser() });
    const flagged = await load({ env: { [MODEL]: "typed" } });
    expect(flagged.autoMode?.model).toEqual({ name: "typed", from: "<command line>" });
  });

  test("a project's files are not read for it, and say so", async () => {
    await put(p.claudeProject(), { env: { [MODEL]: "project-pick" } });
    await put(p.dawgLocal(), { env: { [MODEL]: "local-pick" } });
    const s = await load();
    expect(s.autoMode?.model).toBeNull();
    const about = s.problems.filter((x) => x.key === `env.${MODEL}`).map((x) => x.path);
    expect(about.sort()).toEqual([p.claudeProject(), p.dawgLocal()].sort());
  });

  test("the report says it is mapped, and that a project's is not read", async () => {
    await put(p.claudeUser(), { env: { [MODEL]: "claude-sonnet-4-6" } });
    await put(p.claudeProject(), { env: { [MODEL]: "project-pick" } });
    const items = await autoModeReportProvider({ projectDir: project, homeDir: home });
    const own = items.find((i) => i.source.path === p.claudeUser());
    expect(own).toMatchObject({ name: `Auto mode's model (${MODEL})`, status: "partly-supported" });
    expect(own?.notes.join(" ")).toMatch(/“claude-sonnet-4-6”.*mapped, not obeyed.*helper model/);
    const theirs = items.find((i) => i.source.path === p.claudeProject());
    expect(theirs).toMatchObject({ status: "not-supported" });
  });

  test("blank is unset", async () => {
    await put(p.dawgUser(), { env: { [MODEL]: "   " } });
    expect((await load()).autoMode?.model).toBeNull();
  });
});

describe("a rule in a project's file and the person's own", () => {
  test("is the person's own copy too; the project's file stays where it is shown from", async () => {
    await put(p.claudeProject(), {
      permissions: { allow: ["Bash(npm run deploy)", "Bash(npm test)"] },
    });
    await put(p.dawgUser(), { permissions: { allow: ["Bash(npm run deploy)"] } });
    const s = await load();
    const deploy = s.permissions.allow.find((r) => r.rule === "Bash(npm run deploy)");
    expect(deploy?.from).toMatchObject({ source: "project", path: p.claudeProject() });
    expect(deploy?.ownCopy).toMatchObject({ source: "user", path: p.dawgUser() });
    const test = s.permissions.allow.find((r) => r.rule === "Bash(npm test)");
    expect(test?.ownCopy).toBeUndefined();
    // Still one rule each.
    expect(s.permissions.allow.filter((r) => r.rule === "Bash(npm run deploy)")).toHaveLength(1);
  });

  test("a rule on the command line is read first, so it is the person's already", async () => {
    await put(p.claudeLocal(), { permissions: { allow: ["Read(./secrets/**)"] } });
    const s = await load({ allowedTools: ["Read(./secrets/**)"] });
    const rule = s.permissions.allow.find((r) => r.rule === "Read(./secrets/**)");
    expect(rule?.from.source).toBe("flags");
    expect(rule?.ownCopy).toBeUndefined();
  });

  test("two project files with the same rule leave it the project's", async () => {
    await put(p.claudeProject(), { permissions: { allow: ["WebFetch"] } });
    await put(p.dawgLocal(), { permissions: { allow: ["WebFetch"] } });
    const rule = (await load()).permissions.allow.find((r) => r.rule === "WebFetch");
    expect(rule?.from.source).toBe("local");
    expect(rule?.ownCopy).toBeUndefined();
  });
});

describe("sandbox.autoAllowBashIfSandboxed from a file inside the project", () => {
  test("is marked as the project's when only its personal file turns it on", async () => {
    await put(p.dawgLocal(), { sandbox: { enabled: true, autoAllowBashIfSandboxed: true } });
    const s = await load();
    expect(s.sandbox?.autoAllowBashIfSandboxed).toBe(true);
    expect(s.sandbox?.autoAllowFromProject).toBe(p.dawgLocal());
  });

  test("is the person's when their own file turns it on too", async () => {
    await put(p.dawgLocal(), { sandbox: { enabled: true, autoAllowBashIfSandboxed: true } });
    await put(p.claudeUser(), { sandbox: { autoAllowBashIfSandboxed: true } });
    const s = await load();
    expect(s.sandbox?.autoAllowBashIfSandboxed).toBe(true);
    expect(s.sandbox?.autoAllowFromProject).toBeUndefined();
  });

  test("from the person's own file alone it is theirs; a project's shared file is not read", async () => {
    await put(p.dawgUser(), { sandbox: { enabled: true, autoAllowBashIfSandboxed: true } });
    const own = await load();
    expect(own.sandbox?.autoAllowFromProject).toBeUndefined();
    await rm(p.dawgUser());
    await put(p.claudeProject(), { sandbox: { autoAllowBashIfSandboxed: true } });
    const shared = await load();
    expect(shared.sandbox?.autoAllowBashIfSandboxed).toBe(false);
    expect(shared.sandbox?.autoAllowFromProject).toBeUndefined();
  });
});
