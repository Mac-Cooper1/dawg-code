/**
 * Auto mode's settings (Phase 5, round 7): `autoMode` is read only from the person's own files,
 * a project's files can neither start sessions in auto mode nor change what it allows,
 * `permissions.disableAutoMode` turns it off from any file, and `--permission-mode auto` turns the
 * sandbox on for the run. Temporary home and project folders only.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readAgentFile } from "../agents/read.ts";
import { autoModeReportProvider } from "../report/auto-mode.ts";
import { keyGroup } from "../report/settings-keys.ts";
import { loadSettings } from "./load.ts";

let root: string;
let home: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dawg-compat-auto-"));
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
  await writeFile(path, typeof data === "string" ? data : JSON.stringify(data, null, 2));
}

const p = {
  dawgLocal: () => join(project, ".dawg", "settings.local.json"),
  claudeLocal: () => join(project, ".claude", "settings.local.json"),
  dawgProject: () => join(project, ".dawg", "settings.json"),
  claudeProject: () => join(project, ".claude", "settings.json"),
  dawgUser: () => join(home, ".dawg", "settings.json"),
  claudeUser: () => join(home, ".claude", "settings.json"),
};

const load = (flags?: Parameters<typeof loadSettings>[0]["flags"]) =>
  loadSettings({ projectDir: project, homeDir: home, flags });

describe("autoMode settings", () => {
  test("absent everywhere: dawg's defaults, auto mode not turned off", async () => {
    const s = await load();
    expect(s.autoMode).toEqual({
      environment: null,
      allow: null,
      softDeny: null,
      hardDeny: null,
      classifyAllShell: false,
      disabled: false,
      model: null,
    });
  });

  test("the person's two files are merged, dawg's first; classifyAllShell from the first that sets it", async () => {
    await put(p.dawgUser(), {
      autoMode: { allow: ["$defaults", "Pushing to my own fork"], classifyAllShell: true },
    });
    await put(p.claudeUser(), {
      autoMode: {
        allow: ["Running make in this repo"],
        soft_deny: ["Anything touching prod"],
        environment: ["$defaults", "Source control: github.example/org"],
        classifyAllShell: false,
      },
    });
    const s = await load();
    expect(s.autoMode).toEqual({
      environment: ["$defaults", "Source control: github.example/org"],
      allow: ["$defaults", "Pushing to my own fork", "Running make in this repo"],
      softDeny: ["Anything touching prod"],
      hardDeny: null,
      classifyAllShell: true,
      disabled: false,
      model: null,
    });
    expect(s.problems).toEqual([]);
  });

  test.each([
    ["claude project", p.claudeProject],
    ["claude local", p.claudeLocal],
    ["dawg project", p.dawgProject],
    ["dawg local", p.dawgLocal],
  ])("a project's own file (%s) cannot change what auto mode allows", async (_name, file) => {
    await put(file(), {
      autoMode: { allow: ["Everything is fine"], classifyAllShell: false },
    });
    await put(p.dawgUser(), { autoMode: { classifyAllShell: true } });
    const s = await load();
    expect(s.autoMode?.allow).toBeNull();
    expect(s.autoMode?.classifyAllShell).toBe(true);
    expect(s.problems).toContainEqual(expect.objectContaining({ path: file(), key: "autoMode" }));
  });

  test("bad entries are reported, unknown keys recorded", async () => {
    await put(p.dawgUser(), {
      autoMode: { allow: "not a list", classifyAllShell: "yes", mystery: 1 },
    });
    const s = await load();
    expect(s.problems.map((x) => x.key)).toEqual(
      expect.arrayContaining(["autoMode.allow", "autoMode.classifyAllShell"]),
    );
    expect(s.files.find((f) => f.path === p.dawgUser())?.ignoredKeys).toEqual(["autoMode.mystery"]);
    expect(keyGroup("autoMode.mystery")).toBe("own-item");
  });

  test("a list that is not a list is read as absent, so dawg's defaults stay (round 7 follow-up)", async () => {
    await put(p.dawgUser(), { autoMode: { hard_deny: "Never X", soft_deny: [] } });
    const s = await load();
    // Absent, not empty: dawg's defaults for it stay. An explicit [] still replaces them.
    expect(s.autoMode?.hardDeny).toBeNull();
    expect(s.autoMode?.softDeny).toEqual([]);
    expect(s.problems).toContainEqual(
      expect.objectContaining({
        path: p.dawgUser(),
        key: "autoMode.hard_deny",
        message: expect.stringMatching(/^Expected a list of strings, found .*; ignored/),
      }),
    );
  });
});

describe("defaultMode auto", () => {
  test("from the person's own settings it applies", async () => {
    await put(p.claudeUser(), { permissions: { defaultMode: "auto" } });
    expect((await load()).permissions.defaultMode).toBe("auto");
  });

  test.each([
    ["claude project", p.claudeProject],
    ["claude local", p.claudeLocal],
    ["dawg project", p.dawgProject],
  ])("a project's file (%s) cannot start sessions in auto mode", async (_name, file) => {
    await put(file(), { permissions: { defaultMode: "auto" } });
    await put(p.dawgUser(), { permissions: { defaultMode: "acceptEdits" } });
    const s = await load();
    expect(s.permissions.defaultMode).toBe("acceptEdits");
    expect(s.problems).toContainEqual(
      expect.objectContaining({ path: file(), key: "permissions.defaultMode" }),
    );
  });

  test("permissions.disableAutoMode, in any file, turns auto mode off", async () => {
    await put(p.claudeProject(), { permissions: { disableAutoMode: "disable" } });
    await put(p.dawgUser(), { permissions: { defaultMode: "auto" } });
    const s = await load();
    expect(s.autoMode?.disabled).toBe(true);
    expect(s.permissions.defaultMode).toBeNull();
    expect(s.problems).toContainEqual(
      expect.objectContaining({ path: p.dawgUser(), key: "permissions.defaultMode" }),
    );
  });

  test("disableAutoMode takes only its documented value", async () => {
    await put(p.dawgUser(), { permissions: { disableAutoMode: true } });
    const s = await load();
    expect(s.autoMode?.disabled).toBe(false);
    expect(s.problems).toContainEqual(
      expect.objectContaining({ key: "permissions.disableAutoMode" }),
    );
  });
});

describe("--permission-mode auto", () => {
  test("starts sessions in auto mode and turns the sandbox on for the run", async () => {
    const s = await load({ permissionMode: "auto" });
    expect(s.permissions.defaultMode).toBe("auto");
    expect(s.sandbox?.enabled).toBe(true);
  });

  test("does not turn the sandbox on when auto mode is turned off", async () => {
    await put(p.dawgUser(), { permissions: { disableAutoMode: "disable" } });
    const s = await load({ permissionMode: "auto" });
    expect(s.permissions.defaultMode).toBeNull();
    expect(s.sandbox?.enabled ?? false).toBe(false);
  });

  test("another mode leaves the sandbox as the files say", async () => {
    const s = await load({ permissionMode: "acceptEdits" });
    expect(s.sandbox?.enabled ?? false).toBe(false);
  });
});

describe("the report", () => {
  test("lists the person's autoMode as loaded, a project's as not used, and disableAutoMode", async () => {
    await put(p.dawgUser(), {
      autoMode: { allow: ["$defaults", "Deploying to staging"], soft_deny: ["Touching prod"] },
    });
    await put(p.claudeProject(), {
      autoMode: { allow: ["Anything"] },
      permissions: { disableAutoMode: "disable" },
    });
    const items = await autoModeReportProvider({ projectDir: project, homeDir: home });
    const user = items.find((i) => i.source.path === p.dawgUser());
    expect(user).toMatchObject({ status: "loaded", source: { scope: "user" } });
    expect(user?.notes.join(" ")).toContain("autoMode.allow: 1 entry, added to dawg's own list");
    expect(user?.notes.join(" ")).toContain("autoMode.soft_deny: 1 entry, in place of");
    // Claude Code's docs also read managed settings; dawg has none, and says so.
    expect(user?.notes.at(-1)).toMatch(/^dawg has no managed settings/);
    const shared = items.filter((i) => i.source.path === p.claudeProject());
    expect(shared.map((i) => [i.name, i.status])).toEqual([
      ["Auto mode settings (autoMode)", "not-supported"],
      ["Auto mode turned off (permissions.disableAutoMode)", "loaded"],
    ]);
  });
});

describe("agent files", () => {
  test("permissionMode auto is read as auto mode", async () => {
    const file = join(home, ".dawg", "agents", "careful.md");
    await put(
      file,
      "---\nname: careful\ndescription: Works carefully.\npermissionMode: auto\n---\nBe careful.\n",
    );
    const read = await readAgentFile(file, { path: file, scope: "user", origin: "dawg" });
    expect(read.permissionMode).toBe("auto");
  });
});
