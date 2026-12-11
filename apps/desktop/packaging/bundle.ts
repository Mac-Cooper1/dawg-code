/**
 * What a packaged dawg-code.app holds besides Electron, and the checks that it is all there and
 * built for the right Mac. electron-builder.config.ts runs `checkBundle` after packing (a build
 * that fails it fails), and e2e/packaged.spec.ts runs the bundled programs it lists.
 *
 * Inside `dawg-code.app/Contents/Resources`:
 *
 *   app.asar                          out/ (main, preload, engine host, watchdog, workflow
 *                                     worker, renderer),
 *                                     package.json and node-pty's JavaScript
 *   app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-<arch>/
 *                                     pty.node and spawn-helper: loaded and run from disk
 *   runtime/<arch>/                   llama-server, the libraries it loads (with their version
 *                                     links), its LICENSE and the fetch manifest
 *   bin/darwin-<arch>/rg              ripgrep, with its licence files
 *   catalog.json                      the model catalog shipped with the app
 *   THIRD-PARTY-NOTICES.txt           scripts/generate-notices.ts's file, opened from the menu
 *
 * The paths match what main and the engine host look for (`resolveResourcesDir`, the model
 * manager's `runtime` folder, `bundledRipgrepPath`), so they must change together.
 */
import { constants } from "node:fs";
import { access, lstat, readdir, readlink, stat } from "node:fs/promises";
import path from "node:path";
import {
  bundledLibraryName,
  cpuTypeForArch,
  isSystemLibrary,
  readMachO,
} from "../../../packages/models/src/runtime/macho.ts";
import { NOTICES_FILE_NAME } from "../src/main/notices.ts";

export type PackageArch = "arm64" | "x64";

export const PACKAGE_ARCHES: readonly PackageArch[] = ["arm64", "x64"];

export function isPackageArch(value: string): value is PackageArch {
  return value === "arm64" || value === "x64";
}

// Main opens it from the menu (src/main/notices.ts), so the name is kept there.
export { NOTICES_FILE_NAME };

/** Paths inside `Contents/Resources`, for one architecture. */
export function bundleLayout(arch: PackageArch) {
  const nodePty = path.join(
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
    "prebuilds",
    `darwin-${arch}`,
  );
  return {
    asar: "app.asar",
    runtimeDir: path.join("runtime", arch),
    llamaServer: path.join("runtime", arch, "llama-server"),
    ripgrep: path.join("bin", `darwin-${arch}`, "rg"),
    ptyModule: path.join(nodePty, "pty.node"),
    spawnHelper: path.join(nodePty, "spawn-helper"),
    catalog: "catalog.json",
    notices: NOTICES_FILE_NAME,
  };
}

/** `<app>/Contents/Resources`. */
export function resourcesOf(appPath: string): string {
  return path.join(appPath, "Contents", "Resources");
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Everything wrong with a packed app's resources for `arch`, as sentences; empty when it is
 * right. Checks that each bundled program and native module is there, is a Mach-O image for
 * `arch`, and (for programs) is executable; that every library llama-server loads, directly or
 * through another library, is beside it; and that the catalog and the notices are there.
 */
export async function checkBundle(resourcesDir: string, arch: PackageArch): Promise<string[]> {
  const layout = bundleLayout(arch);
  const at = (relative: string) => path.join(resourcesDir, relative);
  const problems: string[] = [];
  const cpuType = cpuTypeForArch(arch);

  async function machO(relative: string, executable: boolean): Promise<void> {
    const file = at(relative);
    if (!(await exists(file))) {
      problems.push(`${relative} is missing`);
      return;
    }
    try {
      await stat(file);
    } catch {
      problems.push(`${relative} is a link to nothing`);
      return;
    }
    if ((await readMachO(file, cpuType)) === null) {
      problems.push(`${relative} is not a Mach-O image for ${arch}`);
    }
    if (executable && !(await isExecutable(file))) problems.push(`${relative} is not executable`);
  }

  for (const relative of [layout.asar, layout.catalog, layout.notices]) {
    if (!(await exists(at(relative)))) problems.push(`${relative} is missing`);
  }
  await machO(layout.llamaServer, true);
  await machO(layout.ripgrep, true);
  await machO(layout.ptyModule, false);
  await machO(layout.spawnHelper, true);

  // llama-server's libraries: each one it (or a library) loads must be beside it, under the
  // name it is loaded by (often a version link, which must still point at its file).
  const runtimeDir = at(layout.runtimeDir);
  if (await exists(at(layout.llamaServer))) {
    const seen = new Set<string>();
    const queue = ["llama-server"];
    while (queue.length > 0) {
      const name = queue.shift();
      if (name === undefined || seen.has(name)) continue;
      seen.add(name);
      const file = path.join(runtimeDir, name);
      if (!(await exists(file))) {
        problems.push(
          `${path.join(layout.runtimeDir, name)}, which llama-server loads, is missing`,
        );
        continue;
      }
      const info = await lstat(file);
      if (info.isSymbolicLink()) {
        const target = await readlink(file);
        if (path.isAbsolute(target) || target.includes("/")) {
          problems.push(`${path.join(layout.runtimeDir, name)} links outside its folder`);
          continue;
        }
        queue.push(target);
        continue;
      }
      const image = await readMachO(file, cpuType);
      if (image === null) {
        problems.push(`${path.join(layout.runtimeDir, name)} is not a Mach-O image for ${arch}`);
        continue;
      }
      for (const dylib of image.dylibs) {
        if (isSystemLibrary(dylib.name)) continue;
        const bundled = bundledLibraryName(dylib.name);
        if (bundled === null) {
          if (!dylib.weak) problems.push(`${name} loads ${dylib.name}, which is not bundled`);
          continue;
        }
        queue.push(bundled);
      }
    }
  }

  // Only this Mac's node-pty build ships; another architecture's would be dead weight that
  // signing would have to cover.
  const prebuilds = path.dirname(at(layout.ptyModule));
  if (await exists(path.dirname(prebuilds))) {
    for (const entry of await readdir(path.dirname(prebuilds))) {
      if (entry !== `darwin-${arch}`) {
        problems.push(`node-pty's prebuild for ${entry} is in the ${arch} app`);
      }
    }
  }
  return problems;
}
