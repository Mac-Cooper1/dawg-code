/**
 * The export's compatibility report reads plugins from the app's data root, not from `~/.dawg`
 * when DAWG_HOME points elsewhere. Everything is under temporary folders.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compatReportSource } from "./compat-report.ts";

let root: string;
let home: string;
let dataRoot: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-compat-report-"));
  home = path.join(root, "home");
  dataRoot = path.join(root, "data");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A plugin installed by dawg under `store`, as `dawg plugin install` records it. */
async function install(store: string, name: string): Promise<void> {
  const dir = path.join(store, "plugins", "cache", "market", name, "1.0.0");
  await mkdir(path.join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(
    path.join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name, version: "1.0.0", description: `${name} tools` }),
  );
  await writeFile(
    path.join(store, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: { [`${name}@market`]: [{ scope: "user", installPath: dir, version: "1.0.0" }] },
    }),
  );
}

function pluginNames(items: { name: string }[]): string[] {
  return items.map((item) => item.name).filter((name) => name.startsWith("Plugin: "));
}

describe("compatReportSource", () => {
  it("lists the plugins under the data root, not under ~/.dawg", async () => {
    await install(dataRoot, "chosen");
    await install(path.join(home, ".dawg"), "decoy");
    const report = await compatReportSource({ homeDir: home, dataRoot })(null);
    expect(pluginNames(report.items)).toEqual(["Plugin: chosen@market (1.0.0)"]);
  });

  it("reads ~/.dawg when that is the data root", async () => {
    await install(path.join(home, ".dawg"), "usual");
    const report = await compatReportSource({ homeDir: home, dataRoot: path.join(home, ".dawg") })(
      null,
    );
    expect(pluginNames(report.items)).toEqual(["Plugin: usual@market (1.0.0)"]);
  });
});
