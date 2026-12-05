/**
 * Packages dawg-code.app, unsigned, for one architecture:
 *
 *   node packaging/package.ts [--arch arm64|x64] [--dir]
 *
 * (`pnpm package` is this Mac's architecture; `pnpm package:arm64` and `pnpm package:x64` name
 * one.) In order:
 *
 * 1. checks that the bundled programs for the architecture are fetched and intact
 *    (llama-server and its libraries, ripgrep) and that node-pty has a build for it, and stops
 *    naming the fetch command when one is not;
 * 2. builds main, the engine host, the preload and the page with electron-vite into
 *    dist/stage/out (never out/, which the end-to-end tests use);
 * 3. writes the third-party notices (scripts/generate-notices.ts), which fails on a shipped
 *    licence outside PLAN.md's list;
 * 4. runs electron-builder with electron-builder.config.ts: the .app, checked after packing,
 *    then a .dmg and a .zip in dist/ (`--dir` stops at the .app, in dist/mac or dist/mac-arm64).
 *
 * `--sign` (the release workflow only) signs and notarizes instead, with the credentials in
 * electron-builder's environment variables, and stops first when any is missing (signing.ts).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Arch, build, Platform } from "electron-builder";
import { verifyInstalledRipgrep } from "../../../packages/engine/src/tools/ripgrep/install.ts";
import { hostArch } from "../../../packages/models/src/runtime/arch.ts";
import { verifyInstalledRuntime } from "../../../packages/models/src/runtime/install.ts";
import { generateNotices } from "../../../scripts/generate-notices.ts";
import config, { PRODUCT_NAME, STAGE_DIR } from "../electron-builder.config.ts";
import { isPackageArch, NOTICES_FILE_NAME, type PackageArch } from "./bundle.ts";
import {
  missingSigningVariables,
  notaryCredentials,
  signedConfig,
  unusedNotaryVariables,
} from "./signing.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const usage = "usage: node packaging/package.ts [--arch arm64|x64] [--dir] [--sign]";

function log(message: string): void {
  console.log(`[package] ${message}`);
}

class PackageError extends Error {}

/** Step 1: the programs bundled for `arch`, as the fetch scripts left them. */
async function checkBundledPrograms(arch: PackageArch): Promise<void> {
  const problems: string[] = [];

  const runtimeLock = JSON.parse(await readFile(path.join(repoRoot, "runtime.lock.json"), "utf8"));
  const runtimeDir = path.join(appDir, "resources", "runtime", arch);
  const runtime = await verifyInstalledRuntime(runtimeDir, {
    tag: runtimeLock.llamaCpp.tag,
    arch,
    archive: runtimeLock.llamaCpp.archives[arch],
  });
  if (!runtime.ok) {
    problems.push(
      `llama-server for ${arch} in ${runtimeDir} is ${runtime.reason === "missing" ? "missing" : `not right (${runtime.reason})`}. ` +
        `Run from the repository root: pnpm fetch-runtime --arch ${arch}`,
    );
  }

  const ripgrepLock = JSON.parse(await readFile(path.join(repoRoot, "ripgrep.lock.json"), "utf8"));
  const target = `darwin-${arch}`;
  const ripgrepDir = path.join(appDir, "resources", "bin", target);
  const ripgrep = await verifyInstalledRipgrep(ripgrepDir, {
    version: ripgrepLock.ripgrep.version,
    target,
    archiveSha256: ripgrepLock.ripgrep.archives[target].sha256,
    files: ["rg", ...ripgrepLock.ripgrep.licenceFiles],
  });
  if (!ripgrep.ok) {
    problems.push(
      `ripgrep for ${arch} in ${ripgrepDir} is ${ripgrep.reason === "missing" ? "missing" : `not right (${ripgrep.reason})`}. ` +
        `Run from the repository root: pnpm fetch-ripgrep --target ${target}`,
    );
  }

  const prebuild = path.join(appDir, "node_modules", "node-pty", "prebuilds", target, "pty.node");
  if (!existsSync(prebuild)) {
    problems.push(`node-pty has no build for ${target} (${prebuild}). Run: pnpm install`);
  }

  if (problems.length > 0) throw new PackageError(problems.join("\n"));
  log(
    `llama.cpp ${runtimeLock.llamaCpp.tag} and ripgrep ${ripgrepLock.ripgrep.version} for ${arch} are fetched and verified.`,
  );
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: appDir, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new PackageError(`${command} ${args.join(" ")} failed (${signal ?? code})`));
    });
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      arch: { type: "string" },
      dir: { type: "boolean", default: false },
      sign: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (process.platform !== "darwin") throw new PackageError("dawg-code is packaged on macOS only.");
  const arch = values.arch ?? hostArch();
  if (!isPackageArch(arch)) throw new PackageError(`unknown --arch ${arch}\n${usage}`);
  if (values.sign) {
    const missing = missingSigningVariables(process.env);
    if (missing.length > 0) {
      throw new PackageError(`--sign needs these environment variables: ${missing.join("; ")}`);
    }
  }

  await checkBundledPrograms(arch);

  const stage = path.join(appDir, STAGE_DIR);
  await rm(stage, { recursive: true, force: true });
  log(`Building with electron-vite into ${path.relative(appDir, stage)}/out`);
  // An absolute folder: electron-vite resolves a relative one against each build's root (the
  // page's is src/renderer).
  await run(path.join(appDir, "node_modules", ".bin", "electron-vite"), [
    "build",
    "--outDir",
    path.join(stage, "out"),
  ]);

  const notices = await generateNotices({ arch, out: path.join(stage, NOTICES_FILE_NAME) });
  log(
    `Wrote the third-party notices: ${notices.packageCount} packages and ${notices.chromiumCount} ` +
      "Chromium components, every licence on PLAN.md's list.",
  );

  if (values.sign) {
    const notary =
      notaryCredentials(process.env) === "api-key" ? "an App Store Connect API key" : "an Apple ID";
    log(`Signing with CSC_LINK's certificate and notarizing with ${notary}.`);
    // electron-builder would choose for itself between two sets: it sees only the one used.
    for (const name of unusedNotaryVariables(process.env)) delete process.env[name];
  } else {
    // Unsigned unless --sign: never look for a certificate in the Keychain.
    process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  }
  const artifacts = await build({
    projectDir: appDir,
    targets: Platform.MAC.createTarget(
      values.dir ? ["dir"] : ["dmg", "zip"],
      arch === "arm64" ? Arch.arm64 : Arch.x64,
    ),
    config: values.sign ? signedConfig(config) : config,
  });
  const appFolder = arch === "arm64" ? "mac-arm64" : "mac";
  log(`Built ${path.join(appDir, "dist", appFolder, `${PRODUCT_NAME}.app`)}`);
  for (const artifact of artifacts) {
    if (!artifact.endsWith(".blockmap")) log(`Built ${artifact}`);
  }
}

main().catch((error: unknown) => {
  console.error(`[package] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
