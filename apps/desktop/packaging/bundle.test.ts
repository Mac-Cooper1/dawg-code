/**
 * The check run on every packed app (electron-builder.config.ts's afterPack). The packaged-app
 * end-to-end test (e2e/packaged.spec.ts) checks a real bundle; these check what it reports.
 */
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundleLayout, checkBundle, isPackageArch, resourcesOf } from "./bundle.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-bundle-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(relative: string, text = "not a program\n", mode = 0o644): Promise<void> {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  await chmod(file, mode);
}

describe("the bundle check", () => {
  it("names everything missing from an empty app", async () => {
    const layout = bundleLayout("arm64");
    expect(await checkBundle(root, "arm64")).toEqual([
      `${layout.asar} is missing`,
      `${layout.catalog} is missing`,
      `${layout.notices} is missing`,
      `${layout.llamaServer} is missing`,
      `${layout.ripgrep} is missing`,
      `${layout.ptyModule} is missing`,
      `${layout.spawnHelper} is missing`,
    ]);
  });

  it("refuses files that are not programs for the architecture, or not executable", async () => {
    const layout = bundleLayout("x64");
    for (const file of [layout.asar, layout.catalog, layout.notices, layout.ptyModule]) {
      await put(file);
    }
    await put(layout.llamaServer, "#!/bin/sh\n", 0o755);
    await put(layout.ripgrep, "#!/bin/sh\n", 0o644);
    await put(layout.spawnHelper, "#!/bin/sh\n", 0o644);
    // Another architecture's node-pty build, which would be dead weight.
    await put(path.join(path.dirname(path.dirname(layout.ptyModule)), "darwin-arm64", "pty.node"));
    expect(await checkBundle(root, "x64")).toEqual([
      `${layout.llamaServer} is not a Mach-O image for x64`,
      `${layout.ripgrep} is not a Mach-O image for x64`,
      `${layout.ripgrep} is not executable`,
      `${layout.ptyModule} is not a Mach-O image for x64`,
      `${layout.spawnHelper} is not a Mach-O image for x64`,
      `${layout.spawnHelper} is not executable`,
      `${layout.llamaServer} is not a Mach-O image for x64`,
      "node-pty's prebuild for darwin-arm64 is in the x64 app",
    ]);
  });

  it("refuses a library link that leaves the runtime's folder", async () => {
    const layout = bundleLayout("arm64");
    await mkdir(path.join(root, layout.runtimeDir), { recursive: true });
    await symlink("/usr/local/bin/llama-server", path.join(root, layout.llamaServer));
    const problems = await checkBundle(root, "arm64");
    expect(problems).toContain(`${layout.llamaServer} is a link to nothing`);
    expect(problems).toContain(`${layout.llamaServer} links outside its folder`);
  });
});

describe("the layout", () => {
  it("puts each architecture's programs where main and the engine host look", () => {
    expect(bundleLayout("arm64")).toMatchObject({
      runtimeDir: "runtime/arm64",
      llamaServer: "runtime/arm64/llama-server",
      ripgrep: "bin/darwin-arm64/rg",
      spawnHelper: "app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
      notices: "THIRD-PARTY-NOTICES.txt",
    });
    expect(resourcesOf("/Applications/dawg-code.app")).toBe(
      "/Applications/dawg-code.app/Contents/Resources",
    );
    expect(isPackageArch("x64")).toBe(true);
    expect(isPackageArch("ia32")).toBe(false);
  });
});
