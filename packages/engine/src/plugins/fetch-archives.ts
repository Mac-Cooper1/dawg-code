/**
 * Round 9: what plugins bring as archives.
 *
 * - npm packages (a marketplace entry's `npm` source): fetched with the person's own `npm`, as
 *   documented, run as a program with a list of arguments (never a shell line), with
 *   `--ignore-scripts` so nothing in the package runs, and no dependencies installed. Its tarball
 *   is unpacked with @dawg/compat's guarded reader.
 * - MCP bundles (`.mcpb`, `.dxt`): unpacked into `<data root>/plugins/mcpb/<plugin>/<digest>`
 *   before their server starts, only for a plugin that is on and approved. The folder is named by
 *   the bundle's digest, so a changed bundle is unpacked anew and an unpacked one is never reused
 *   for other bytes.
 */
import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { ArchiveError, bundleDir, extractTarGz, readZip, writeZip } from "@dawg/compat";

/** How long `npm pack` may take before it is stopped. */
export const NPM_TIMEOUT_MS = 120_000;

export interface NpmOptions {
  /** The program; default `npm`, found on the PATH of `env`. Tests give a fake one. */
  command?: string;
  /** The environment npm runs in, so the person's registry settings apply. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export class NpmError extends Error {
  override name = "NpmError";
}

function npmMessage(stderr: string, fallback: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.replace(/^npm (ERR!|error)\s*/i, "").trim())
    .filter((line) => line !== "" && !/^(npm )?(warn|notice)/i.test(line));
  return lines.slice(0, 3).join(" ").slice(0, 400) || fallback;
}

/**
 * Fetches `spec` ("name@range", or an https tarball link) into the new folder `into`, through
 * `npm pack`. Answers the package's version from its package.json, when it has one.
 */
export async function fetchNpmPackage(
  spec: string,
  registry: string | null,
  into: string,
  options: NpmOptions = {},
): Promise<string | null> {
  if (spec.startsWith("-")) throw new NpmError("The package cannot be given to npm.");
  // No test reaches a registry: tests give a fake npm.
  if (process.env.VITEST !== undefined && options.command === undefined) {
    throw new NpmError("The real npm is never run while tests run; give a fake one.");
  }
  const work = `${into}.npm`;
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  const timeout = options.timeoutMs ?? NPM_TIMEOUT_MS;
  const args = [
    "pack",
    "--ignore-scripts",
    "--json",
    "--pack-destination",
    work,
    ...(registry === null ? [] : ["--registry", registry]),
    "--",
    spec,
  ];
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        options.command ?? "npm",
        args,
        { cwd: work, timeout, maxBuffer: 4 * 1024 * 1024, env: options.env ?? process.env },
        (error, _stdout, stderr) => {
          if (error === null) return resolve();
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            reject(new NpmError("npm is not installed. Install Node.js with npm, then try again."));
          } else if ((error as { killed?: boolean }).killed === true) {
            reject(
              new NpmError(
                `npm took longer than ${Math.round(timeout / 1000)} seconds and was stopped.`,
              ),
            );
          } else reject(new NpmError(npmMessage(String(stderr), error.message)));
        },
      );
    });
    const tarballs = (await readdir(work)).filter((name) => name.endsWith(".tgz"));
    if (tarballs.length !== 1) throw new NpmError("npm did not give back one package.");
    const tarball = path.join(work, tarballs[0] as string);
    if (!(await lstat(tarball)).isFile()) throw new NpmError("npm did not give back a file.");
    try {
      await extractTarGz(tarball, into);
    } catch (error) {
      if (error instanceof ArchiveError)
        throw new NpmError(`The package was refused: ${error.message}`);
      throw error;
    }
    try {
      const pkg: unknown = JSON.parse(await readFile(path.join(into, "package.json"), "utf8"));
      const version = (pkg as { version?: unknown }).version;
      return typeof version === "string" && version.length <= 64 ? version : null;
    } catch {
      return null;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Unpacks a plugin's MCP bundle where its server expects it, unless that is done already.
 * Checks the bundle's digest against the folder's name first, so the folder always holds the
 * bytes the plugin's approval covers. Throws with why it cannot.
 */
export async function ensureBundle(
  storeRoot: string,
  pluginId: string,
  bundle: { file: string; dir: string; digest: string },
): Promise<void> {
  if (path.resolve(bundle.dir) !== bundleDir(storeRoot, pluginId, bundle.digest)) {
    throw new ArchiveError("The bundle's folder is not where dawg keeps it.");
  }
  const there = await lstat(bundle.dir).catch(() => null);
  if (there !== null) {
    if (there.isDirectory() && !there.isSymbolicLink()) return;
    throw new ArchiveError("Something other than the bundle's folder is in its place.");
  }
  const zip = await readZip(bundle.file);
  if (zip.digest !== bundle.digest) {
    throw new ArchiveError("The bundle changed since the plugin was read.");
  }
  try {
    // From the bytes just checked, never a second read of the file.
    await writeZip(zip, bundle.dir);
  } catch (error) {
    // Another session unpacked the same bundle first. Its folder is named by the same digest
    // and was written the same way, so it is the folder this one would have made.
    const now = await lstat(bundle.dir).catch(() => null);
    if (now?.isDirectory() === true && !now.isSymbolicLink()) return;
    throw error;
  }
}
