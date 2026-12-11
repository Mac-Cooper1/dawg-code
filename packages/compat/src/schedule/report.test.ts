import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCompatReport } from "../report/index.ts";
import { loadSettings } from "../settings/load.ts";
import { readSettingsFile } from "../settings/parse.ts";
import { envSwitchOn, scheduleReportItems } from "./report.ts";

let root: string;
let project: string;
let home: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dawg-schedule-report-"));
  project = join(root, "project");
  home = join(root, "home");
  await mkdir(join(project, ".claude"), { recursive: true });
  await mkdir(join(home, ".claude"), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const write = async (path: string, text: string) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
};

describe("scheduled prompts in the report", () => {
  it("lists the settings that turn scheduled prompts off or keep loops alive", async () => {
    await write(
      join(project, ".claude", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_DISABLE_CRON: "1" } }),
    );
    await write(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_LOOP_KEEPALIVE: "false" } }),
    );
    const items = await scheduleReportItems({ projectDir: project, homeDir: home });
    expect(items).toEqual([
      expect.objectContaining({
        name: "CLAUDE_CODE_DISABLE_CRON in .claude/settings.json",
        status: "loaded",
        source: expect.objectContaining({ origin: "claude", scope: "project" }),
        notes: [expect.stringMatching(/CronCreate and \/loop are unavailable/)],
      }),
      expect.objectContaining({
        name: expect.stringMatching(/^CLAUDE_CODE_LOOP_KEEPALIVE in /),
        notes: ["Set, but to a value that leaves the keep-alive off."],
      }),
    ]);
    // Both reach sessions from Claude Code's files, and the settings item does not call them
    // ignored.
    const read = await readSettingsFile(join(project, ".claude", "settings.json"), "claude");
    expect(read.env).toEqual({ CLAUDE_CODE_DISABLE_CRON: "1" });
    expect(read.ignoredKeys).toEqual([]);
  });

  it("lets any level turn scheduling off, and only the person keep loops alive (review)", async () => {
    await write(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_DISABLE_CRON: "1" } }),
    );
    // A project cannot turn the person's kill switch back off, nor keep loops going.
    await write(
      join(project, ".claude", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_DISABLE_CRON: "0", CLAUDE_CODE_LOOP_KEEPALIVE: "1" } }),
    );
    await write(
      join(project, ".dawg", "settings.local.json"),
      JSON.stringify({ env: { CLAUDE_CODE_LOOP_KEEPALIVE: "yes" } }),
    );
    const settings = await loadSettings({ projectDir: project, homeDir: home });
    // The merged env still says what the highest level wrote...
    expect(settings.env.CLAUDE_CODE_DISABLE_CRON).toBe("0");
    // ...but the switches are read level by level.
    expect(settings.scheduling).toEqual({ cronDisabled: true, loopKeepalive: null });
    // A project's own switch turns scheduling off too; the person's keep-alive is theirs.
    await write(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_LOOP_KEEPALIVE: "1" } }),
    );
    await write(
      join(project, ".claude", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_DISABLE_CRON: "true" } }),
    );
    expect((await loadSettings({ projectDir: project, homeDir: home })).scheduling).toEqual({
      cronDisabled: true,
      loopKeepalive: "1",
    });
    const flagged = await loadSettings({
      projectDir: project,
      homeDir: home,
      flags: { env: { CLAUDE_CODE_LOOP_KEEPALIVE: "0" } },
    });
    expect(flagged.scheduling?.loopKeepalive).toBe("0");
    // The report says a project's keep-alive is not used.
    const items = await scheduleReportItems({ projectDir: project, homeDir: home });
    expect(
      items.find((i) =>
        i.name.startsWith("CLAUDE_CODE_LOOP_KEEPALIVE in .dawg/settings.local.json"),
      ),
    ).toMatchObject({
      status: "not-supported",
      notes: [expect.stringMatching(/a project's settings cannot keep loops going/)],
    });
  });

  it("names the loop.md /loop uses, and the ones it does not", async () => {
    await write(join(project, ".claude", "loop.md"), "Keep the release branch green.\n");
    await write(join(home, ".dawg", "loop.md"), `${"x".repeat(26_000)}\n`);
    const items = await scheduleReportItems({ projectDir: project, homeDir: home });
    expect(items.map((i) => [i.name, i.status, i.notes])).toEqual([
      [
        "Loop prompt: .claude/loop.md",
        "loaded",
        ["/loop with no prompt runs this file, read again at each run."],
      ],
      [
        expect.stringMatching(/^Loop prompt: ~\/\.dawg\/loop\.md$/),
        "loaded",
        ["Not used: /loop takes the first one it finds, .claude/loop.md."],
      ],
    ]);
    const alone = await scheduleReportItems({ projectDir: null, homeDir: home });
    expect(alone[0]?.notes).toEqual([
      "/loop with no prompt runs this file, read again at each run.",
      "Only its first 25,000 bytes are used.",
    ]);
  });

  it("says durable tasks are not read, as part of the whole report", async () => {
    await write(join(project, ".claude", "scheduled_tasks.json"), "[]");
    const report = await buildCompatReport({ projectDir: project, homeDir: home });
    const item = report.items.find((i) => i.name.startsWith("Durable scheduled tasks"));
    expect(item).toMatchObject({ kind: "other", status: "not-supported" });
  });

  it("lists a task file the repository ships as never run or imported, .dawg's too (round 8)", async () => {
    await write(join(project, ".claude", "scheduled_tasks.json"), '{"tasks":[]}');
    await write(join(project, ".dawg", "scheduled_tasks.json"), "not even JSON");
    const items = (await scheduleReportItems({ projectDir: project, homeDir: home })).filter((i) =>
      i.name.startsWith("Durable scheduled tasks"),
    );
    expect(items.map((i) => [i.name, i.source.origin, i.source.scope, i.status])).toEqual([
      [
        "Durable scheduled tasks: .claude/scheduled_tasks.json",
        "claude",
        "project",
        "not-supported",
      ],
      ["Durable scheduled tasks: .dawg/scheduled_tasks.json", "dawg", "project", "not-supported"],
    ]);
    expect(items[0]?.notes).toEqual([
      expect.stringMatching(/^Not run: a task file in the repository is project-supplied/),
      "Not imported: Claude Code's documentation does not describe this file's fields.",
    ]);
  });

  it("reads the switches as the engine does", () => {
    for (const on of ["1", "true", "yes", " TRUE "]) expect(envSwitchOn(on)).toBe(true);
    for (const off of [undefined, "", "0", "false", "No", "off"])
      expect(envSwitchOn(off)).toBe(false);
  });
});
