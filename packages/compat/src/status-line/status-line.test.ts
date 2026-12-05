/** The `statusLine` setting: each field, invalid values, precedence and `disableAllHooks`. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { statusLineReportItems } from "./report.ts";
import { parseStatusLine, readStatusLineSetting } from "./setting.ts";

let root: string;
let home: string;
let project: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "dawg-status-line-")));
  home = join(root, "home");
  project = join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

const source: CompatSource = { path: "/s.json", origin: "dawg", scope: "user" };

describe("one statusLine", () => {
  it("reads the documented fields", () => {
    expect(
      parseStatusLine(
        { type: "command", command: " ~/bin/line.sh ", padding: 2, refreshInterval: 5 },
        source,
      ),
    ).toEqual({
      command: "~/bin/line.sh",
      padding: 2,
      refreshInterval: 5,
      hideVimModeIndicator: false,
      source,
      status: "loaded",
      notes: [],
    });
  });

  it("is invalid without a command, as anything but an object, or with another type", () => {
    expect(parseStatusLine({ type: "command" }, source).status).toBe("invalid");
    expect(parseStatusLine("echo hi", source).status).toBe("invalid");
    expect(parseStatusLine({ type: "static", command: "x" }, source).notes[0]).toMatch(
      /only "command"/,
    );
  });

  it("names what it ignores or changes", () => {
    const config = parseStatusLine(
      { command: "x", padding: "wide", refreshInterval: 0.2, hideVimModeIndicator: true, theme: 1 },
      source,
    );
    expect(config.status).toBe("partly-supported");
    expect(config.padding).toBe(0);
    expect(config.refreshInterval).toBe(1);
    expect(config.notes).toEqual([
      'It has no type; it is run as type "command".',
      "padding is not a number of characters, so it is taken as 0.",
      "refreshInterval is below the minimum of 1 second, so it is taken as 1.",
      "hideVimModeIndicator changes nothing: dawg has no vim mode.",
      "Ignored fields: theme.",
    ]);
  });

  it("keeps refreshInterval to an hour, and a number too large to hold to events only", () => {
    const huge = parseStatusLine({ type: "command", command: "x", refreshInterval: 3e6 }, source);
    expect(huge.refreshInterval).toBe(3600);
    expect(huge.notes).toEqual([
      "refreshInterval is above dawg's maximum of 3600 seconds, so it is taken as 3600.",
    ]);
    // JSON reads 1e400 as Infinity.
    const endless = parseStatusLine(JSON.parse('{"command":"x","refreshInterval":1e400}'), source);
    expect(endless.refreshInterval).toBeNull();
  });
});

describe("the setting", () => {
  it("uses the highest-precedence usable one", async () => {
    await put(join(home, ".claude", "settings.json"), {
      statusLine: { type: "command", command: "a" },
    });
    await put(join(project, ".claude", "settings.json"), { statusLine: { type: "command" } });
    const setting = await readStatusLineSetting({ projectDir: project, homeDir: home });
    expect(setting.active?.command).toBe("a");
    expect(setting.all.map((c) => c.status)).toEqual(["invalid", "loaded"]);
  });

  it("is off while disableAllHooks is true where it counts", async () => {
    await put(join(home, ".dawg", "settings.json"), {
      statusLine: { type: "command", command: "a" },
      disableAllHooks: true,
    });
    const off = await readStatusLineSetting({ projectDir: project, homeDir: home });
    expect(off.active).toBeNull();
    expect(off.disabledBy?.path).toBe(join(home, ".dawg", "settings.json"));
    // A higher file that sets it false decides.
    await put(join(project, ".dawg", "settings.json"), { disableAllHooks: false });
    const on = await readStatusLineSetting({ projectDir: project, homeDir: home });
    expect(on.active?.command).toBe("a");
  });

  it("gives the report one item per file", async () => {
    await put(join(home, ".claude", "settings.json"), {
      statusLine: { type: "command", command: "a" },
    });
    await put(join(project, ".dawg", "settings.json"), {
      statusLine: { type: "command", command: "b" },
    });
    const items = await statusLineReportItems({ homeDir: home, projectDir: project });
    expect(items.map((i) => [i.source.scope, i.status, i.notes])).toEqual([
      ["project", "loaded", ["Runs b."]],
      ["user", "loaded", ["Runs a.", "Not used: .dawg/settings.json sets statusLine too."]],
    ]);
  });
});
