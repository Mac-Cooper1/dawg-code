/**
 * Writes the app's third-party notices: one plain-text file covering every package that ships
 * (the production dependency closure of apps/desktop, through the workspace packages it bundles)
 * and every bundled program (llama.cpp, ripgrep, node-pty's native module, Electron, Chromium).
 *
 *   node scripts/generate-notices.ts [--arch arm64|x64] [--out <file>] [--check]
 *
 * Fails, and writes nothing, when a shipped package's licence is outside PLAN.md's list
 * (section 12); a package offering a choice passes when one option is allowed, and the file says
 * which licence it is used under. `--check` only runs that check. Every text comes from disk:
 * the packages' own licence files, Electron's distribution (its LICENSE and Chromium's
 * LICENSES.chromium.html), and the folders `pnpm fetch-runtime` and `pnpm fetch-ripgrep` fill
 * for the architecture. The packaging scripts run it (apps/desktop/packaging/package.ts); the
 * app opens the file from its menu (dawg-code → Third-party notices).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  ALLOWED_LICENCES,
  collectShippedPackages,
  judgeLicence,
  licenceFiles,
  licenceProblems,
  parseChromiumCredits,
  type ShippedPackage,
} from "../apps/desktop/packaging/licences.ts";
import { hostArch, isRuntimeArch, type RuntimeArch } from "../packages/models/src/runtime/arch.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const appDir = path.join(repoRoot, "apps", "desktop");
export const DEFAULT_NOTICES_FILE = path.join(appDir, "dist", "stage", "THIRD-PARTY-NOTICES.txt");

const RULE = "=".repeat(80);
const THIN = "-".repeat(80);

/** The standard MIT terms, for a package that declares MIT but ships no licence file. */
const MIT_TERMS = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

export class NoticesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoticesError";
  }
}

interface Program {
  title: string;
  usedUnder: string;
  source: string;
  files: string[];
}

async function readText(file: string): Promise<string> {
  return (await readFile(file, "utf8")).replace(/\r\n/g, "\n").trimEnd();
}

/** llama.cpp and ripgrep, from the folders the fetch scripts fill for `arch`. */
async function bundledPrograms(arch: RuntimeArch): Promise<Program[]> {
  const runtimeLock = JSON.parse(await readFile(path.join(repoRoot, "runtime.lock.json"), "utf8"));
  const ripgrepLock = JSON.parse(await readFile(path.join(repoRoot, "ripgrep.lock.json"), "utf8"));
  const runtimeDir = path.join(appDir, "resources", "runtime", arch);
  const ripgrepDir = path.join(appDir, "resources", "bin", `darwin-${arch}`);

  const llamaLicence = path.join(runtimeDir, "LICENSE");
  if (!existsSync(llamaLicence)) {
    throw new NoticesError(
      `No llama.cpp licence at ${llamaLicence}. Run: pnpm fetch-runtime --arch ${arch}`,
    );
  }
  // llama.cpp is MIT; a bump that changed that must be looked at before it ships.
  if (!(await readText(llamaLicence)).includes("Permission is hereby granted, free of charge")) {
    throw new NoticesError(`${llamaLicence} is no longer the MIT licence; check llama.cpp's terms`);
  }

  const ripgrepFiles: string[] = ripgrepLock.ripgrep.licenceFiles.map((name: string) =>
    path.join(ripgrepDir, name),
  );
  const missing = ripgrepFiles.filter((file) => !existsSync(file));
  if (missing.length > 0) {
    throw new NoticesError(
      `No ripgrep licence at ${missing.join(", ")}. Run: pnpm fetch-ripgrep --target darwin-${arch}`,
    );
  }
  const ripgrep = judgeLicence(ripgrepLock.ripgrep.licence);
  if (!ripgrep.ok) throw new NoticesError(`ripgrep: ${ripgrep.reason}`);

  return [
    {
      title: `llama.cpp ${runtimeLock.llamaCpp.tag} (llama-server and the libraries it loads)`,
      usedUnder: "MIT",
      source: `https://github.com/${runtimeLock.llamaCpp.repo}`,
      files: [llamaLicence],
    },
    {
      title: `ripgrep ${ripgrepLock.ripgrep.version} (rg)`,
      usedUnder: `${ripgrep.usedUnder} (offered as ${ripgrepLock.ripgrep.licence})`,
      source: `https://github.com/${ripgrepLock.ripgrep.repo}`,
      files: ripgrepFiles,
    },
  ];
}

/** Electron's distribution folder, installed on first use as Electron itself does. */
async function electronDist(): Promise<{ dir: string; version: string }> {
  const packageDir = path.join(appDir, "node_modules", "electron");
  const { version } = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
  const dir = path.join(packageDir, "dist");
  if (!existsSync(path.join(dir, "LICENSES.chromium.html"))) {
    // Electron downloads its binary the first time it is asked for it (from its cache when it
    // has one); its licence files come with it.
    const install = spawnSync(process.execPath, [path.join(packageDir, "install.js")], {
      stdio: "inherit",
    });
    if (install.status !== 0 || !existsSync(path.join(dir, "LICENSES.chromium.html"))) {
      throw new NoticesError(`Electron's licence files are not in ${dir}, and installing failed`);
    }
  }
  return { dir, version };
}

function heading(title: string): string {
  return `${RULE}\n${title}\n${RULE}\n`;
}

async function packageSection(pkg: ShippedPackage): Promise<string> {
  const verdict = judgeLicence(pkg.declared);
  const usedUnder = verdict.ok ? verdict.usedUnder : "(not allowed)";
  const lines = [THIN, `${pkg.name} ${pkg.version}`];
  lines.push(
    usedUnder === pkg.declared
      ? `Licence: ${usedUnder}`
      : `Licence: used under ${usedUnder} (offered as ${pkg.declared})`,
  );
  if (pkg.homepage) lines.push(`Source: ${pkg.homepage}`);
  const files = await licenceFiles(pkg.dir);
  const texts: string[] = [];
  for (const file of files) {
    texts.push(`${files.length > 1 ? `[${path.basename(file)}]\n` : ""}${await readText(file)}`);
  }
  if (texts.length === 0) {
    const by = pkg.author ? ` Author: ${pkg.author}.` : "";
    texts.push(
      `The package includes no licence file; its package.json declares ${pkg.declared}.${by}` +
        (usedUnder === "MIT" ? `\n\nThe MIT licence's terms:\n\n${MIT_TERMS}` : ""),
    );
  }
  return `${lines.join("\n")}\n\n${texts.join("\n\n")}\n`;
}

export interface NoticesResult {
  file: string;
  /** Third-party packages listed (the workspace's own are not counted). */
  packageCount: number;
  chromiumCount: number;
  bytes: number;
}

/** Checks the shipped packages' licences; throws `NoticesError` naming any outside the list. */
export async function checkShippedLicences(): Promise<ShippedPackage[]> {
  const packages = await collectShippedPackages(appDir);
  const problems = licenceProblems(packages);
  if (problems.length > 0) {
    throw new NoticesError(
      `These packages ship with a licence outside PLAN.md's list (${ALLOWED_LICENCES.join(", ")}):\n` +
        problems.map((problem) => `  ${problem.package}: ${problem.reason}`).join("\n"),
    );
  }
  return packages;
}

export async function generateNotices(options: {
  arch: RuntimeArch;
  out?: string;
}): Promise<NoticesResult> {
  const out = options.out ?? DEFAULT_NOTICES_FILE;
  const shipped = await checkShippedLicences();
  const ownPackages = shipped.filter((pkg) => pkg.workspace);
  const packages = shipped.filter((pkg) => !pkg.workspace);
  const programs = await bundledPrograms(options.arch);
  const electron = await electronDist();
  const credits = parseChromiumCredits(
    await readFile(path.join(electron.dir, "LICENSES.chromium.html"), "utf8"),
  );
  const nodePty = packages.find((pkg) => pkg.name === "node-pty");
  const appVersion = JSON.parse(await readFile(path.join(appDir, "package.json"), "utf8")).version;

  const parts: string[] = [];
  parts.push(
    `dawg-code ${appVersion}: third-party notices\n\n` +
      "dawg-code is licensed under the Apache License, Version 2.0 (its text and dawg-code's own\n" +
      "notice are at the end of this file). It includes the software below, each under its own\n" +
      "licence. This file was generated by scripts/generate-notices.ts for macOS on " +
      `${options.arch}.\n\n` +
      "Contents\n" +
      "  1. Bundled programs: llama.cpp, ripgrep, node-pty's native module\n" +
      `  2. Packages (${packages.length}), compiled into the app or shipped beside it\n` +
      `  3. Electron ${electron.version}\n` +
      `  4. Chromium and its components (${credits.length}), as Electron credits them\n` +
      "  5. dawg-code's own licence and notice\n",
  );

  parts.push(heading("1. Bundled programs"));
  for (const program of programs) {
    const texts: string[] = [];
    for (const file of program.files) {
      texts.push(
        `${program.files.length > 1 ? `[${path.basename(file)}]\n` : ""}${await readText(file)}`,
      );
    }
    parts.push(
      `${THIN}\n${program.title}\nLicence: ${program.usedUnder}\nSource: ${program.source}\n\n` +
        `${texts.join("\n\n")}\n`,
    );
  }
  if (nodePty) {
    parts.push(
      `${THIN}\nnode-pty ${nodePty.version} (the terminal's native module, pty.node and ` +
        `spawn-helper)\nLicence: ${nodePty.declared}. Its text is under "2. Packages".\n`,
    );
  }

  parts.push(heading(`2. Packages (${packages.length})`));
  parts.push(
    `Also bundled, as dawg-code's own: ${ownPackages.map((pkg) => pkg.name).join(", ")} ` +
      "(Apache-2.0).\n",
  );
  for (const pkg of packages) parts.push(await packageSection(pkg));

  parts.push(heading(`3. Electron ${electron.version}`));
  parts.push(
    `Licence: MIT\nSource: https://github.com/electron/electron\n\n` +
      `${await readText(path.join(electron.dir, "LICENSE"))}\n`,
  );

  parts.push(heading(`4. Chromium and its components (${credits.length})`));
  parts.push(
    "Electron includes Chromium. These are the credits Electron ships for it\n" +
      "(LICENSES.chromium.html), as plain text. Chromium's source: https://source.chromium.org/chromium\n",
  );
  for (const credit of credits) {
    parts.push(
      `${THIN}\n${credit.title}${credit.homepage ? `\n${credit.homepage}` : ""}\n\n${credit.licence}\n`,
    );
  }

  parts.push(heading("5. dawg-code"));
  parts.push(
    `${await readText(path.join(repoRoot, "NOTICE"))}\n\n${THIN}\n` +
      `${await readText(path.join(repoRoot, "LICENSE"))}\n`,
  );

  const text = parts.join("\n");
  await mkdir(path.dirname(out), { recursive: true });
  const partial = `${out}.partial`;
  await writeFile(partial, text, "utf8");
  await rename(partial, out);
  return {
    file: out,
    packageCount: packages.length,
    chromiumCount: credits.length,
    bytes: Buffer.byteLength(text),
  };
}

const usage = "usage: node scripts/generate-notices.ts [--arch arm64|x64] [--out <file>] [--check]";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      arch: { type: "string" },
      out: { type: "string" },
      check: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values.check) {
    const packages = await checkShippedLicences();
    console.log(`[notices] ${packages.length} shipped packages, every licence on PLAN.md's list.`);
    return;
  }
  const arch = values.arch ?? hostArch();
  if (!isRuntimeArch(arch)) throw new NoticesError(`unknown --arch ${arch}\n${usage}`);
  const result = await generateNotices({
    arch,
    ...(values.out === undefined ? {} : { out: path.resolve(values.out) }),
  });
  console.log(
    `[notices] Wrote ${result.file}: ${result.packageCount} packages, ${result.chromiumCount} ` +
      `Chromium components, ${Math.round(result.bytes / 1024)} KB.`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[notices] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
