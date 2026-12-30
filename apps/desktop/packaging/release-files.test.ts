/**
 * A release's files and the README's download buttons: the release workflow's `draft` job names
 * the files, and the README links to them by name. The two steps that name the files and write
 * the notes are run here as GitHub runs them (`bash -e`), on stand-in files.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ARTIFACT_NAME } from "../electron-builder.config.ts";
import { PROJECT_URL } from "../src/shared/bridge.ts";
import {
  CHECKSUMS_FILE_NAME,
  downloadFileName,
  latestDownloadUrl,
  releaseDownloadUrl,
} from "./release-files.ts";
import { ARCHES, artifactFileName } from "./update-feed.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const workflow = path.join(root, ".github/workflows/release.yml");

const NAME_STEP = "Check that both Macs' files are here, name the downloads, and sum them";
const NOTES_STEP = "Write the notes that go above the generated ones";
const DRAFT_STEP = "Draft the release";

/** The `run` script of one of the `draft` job's steps, without the YAML's indentation. */
async function stepScript(name: string): Promise<string> {
  const text = await readFile(workflow, "utf8");
  const job = text.slice(text.indexOf("\n  draft:\n"));
  expect(job, "the draft job").not.toBe("");
  const start = job.indexOf(`\n      - name: ${name}\n`);
  expect(start, `the step "${name}"`).toBeGreaterThan(-1);
  const step = job.slice(start + 1);
  const marker = "\n        run: |\n";
  const run = step.indexOf(marker);
  expect(run, `the script of "${name}"`).toBeGreaterThan(-1);
  // No other step starts before this one's script.
  expect(step.slice(1, run)).not.toContain("\n      - ");
  const lines: string[] = [];
  for (const line of step.slice(run + marker.length).split("\n")) {
    if (line.trim() === "") lines.push("");
    else if (line.startsWith("          ")) lines.push(line.slice(10));
    else break;
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});

function sha256(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}

/**
 * A temporary folder with a `release` folder for the files, and a `sha256sum` of its own on the
 * PATH: the runner's prints `<sum>  <name>`, and not every Mac has the command.
 */
async function workspace(): Promise<{ dir: string; release: string; env: NodeJS.ProcessEnv }> {
  const dir = await mkdtemp(path.join(tmpdir(), "dawg-release-files-"));
  folders.push(dir);
  const release = path.join(dir, "release");
  const bin = path.join(dir, "bin");
  await mkdir(release);
  await mkdir(bin);
  await writeFile(
    path.join(bin, "sha256sum.mjs"),
    [
      'import { createHash } from "node:crypto";',
      'import { readFileSync } from "node:fs";',
      "for (const file of process.argv.slice(2)) {",
      '  const sum = createHash("sha256").update(readFileSync(file)).digest("hex");',
      '  console.log(sum + "  " + file);',
      "}",
      "",
    ].join("\n"),
  );
  const command = path.join(bin, "sha256sum");
  await writeFile(
    command,
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, "sha256sum.mjs")}" "$@"\n`,
  );
  await chmod(command, 0o755);
  return {
    dir,
    release,
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      RUNNER_TEMP: dir,
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: PROJECT_URL.replace("https://github.com/", ""),
    },
  };
}

/** Runs a step's script as GitHub does: `bash -e`, in the step's folder, with its variables. */
async function runStep(
  name: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; output: string }> {
  const script = path.join(env.RUNNER_TEMP as string, "step.sh");
  await writeFile(script, await stepScript(name));
  const result = spawnSync("bash", ["-e", script], { cwd, env, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** What electron-builder hands the job for one version: a .dmg and a .zip for each Mac. */
function builtFiles(version: string): string[] {
  return ARCHES.flatMap((arch) => [
    artifactFileName(version, arch, "dmg"),
    artifactFileName(version, arch, "zip"),
  ]);
}

describe("a release's files", () => {
  for (const version of ["1.2.0", "1.3.0-beta.1"]) {
    it(`names the disk images without the version and keeps the zips' names (${version})`, async () => {
      const { release, env } = await workspace();
      for (const file of builtFiles(version)) {
        await writeFile(path.join(release, file), `contents of ${file}`);
      }

      const result = await runStep(NAME_STEP, release, { ...env, VERSION: version });
      expect(result.status, result.output).toBe(0);

      const downloads = ARCHES.map((arch) => downloadFileName(arch));
      // The update feeds find a release's zip by this name (hasZip in update-feed.ts).
      const zips = ARCHES.map((arch) => artifactFileName(version, arch, "zip"));
      expect((await readdir(release)).sort()).toEqual(
        [...downloads, ...zips, CHECKSUMS_FILE_NAME].sort(),
      );

      // Every file is in the list of sums under the name it is uploaded with, and renaming
      // changed no contents.
      const sums = new Map(
        (await readFile(path.join(release, CHECKSUMS_FILE_NAME), "utf8"))
          .trimEnd()
          .split("\n")
          .map((line) => {
            const [sum, name] = line.split("  ");
            return [name, sum] as const;
          }),
      );
      expect([...sums.keys()].sort()).toEqual([...downloads, ...zips].sort());
      for (const arch of ARCHES) {
        expect(sums.get(downloadFileName(arch))).toBe(
          sha256(`contents of ${artifactFileName(version, arch, "dmg")}`),
        );
        const zip = artifactFileName(version, arch, "zip");
        expect(sums.get(zip)).toBe(sha256(`contents of ${zip}`));
      }
    });
  }

  it("stops when one of the four files is missing", async () => {
    for (const missing of builtFiles("1.2.0")) {
      const { release, env } = await workspace();
      for (const file of builtFiles("1.2.0")) {
        if (file !== missing) await writeFile(path.join(release, file), "x");
      }
      const result = await runStep(NAME_STEP, release, { ...env, VERSION: "1.2.0" });
      expect(result.status, missing).toBe(1);
      expect(result.output).toContain(`::error::${missing} is missing.`);
      expect(existsSync(path.join(release, CHECKSUMS_FILE_NAME)), missing).toBe(false);
    }
  });

  it("uploads every file it named", async () => {
    const script = await stepScript(DRAFT_STEP);
    const pattern = `release/${ARTIFACT_NAME}-* release/${CHECKSUMS_FILE_NAME}`;
    // Once for a new draft, once for a draft that is already there.
    expect(script.split(pattern).length - 1).toBe(2);
    for (const arch of ARCHES) {
      expect(downloadFileName(arch).startsWith(`${ARTIFACT_NAME}-`)).toBe(true);
      expect(artifactFileName("1.2.0", arch, "zip").startsWith(`${ARTIFACT_NAME}-`)).toBe(true);
    }
  });
});

describe("a release's notes", () => {
  async function notes(signed: boolean, tag: string): Promise<string> {
    const { dir, env } = await workspace();
    const result = await runStep(NOTES_STEP, dir, { ...env, SIGNED: String(signed), TAG: tag });
    expect(result.status, result.output).toBe(0);
    return readFile(path.join(dir, "notes.md"), "utf8");
  }

  it("start with a download link to this release's own disk image for each Mac", async () => {
    const text = await notes(false, "v1.2.0");
    expect(text.split("\n")[0]).toBe(
      `**Download:** [Mac with Apple silicon](${releaseDownloadUrl("v1.2.0", "arm64")}) · [Intel Mac](${releaseDownloadUrl("v1.2.0", "x64")})`,
    );
    expect(releaseDownloadUrl("v1.2.0", "arm64")).toBe(
      `${PROJECT_URL}/releases/download/v1.2.0/dawg-code-arm64.dmg`,
    );
  });

  it("say that an unsigned build is unsigned, and link to the README's steps for opening it", async () => {
    const text = await notes(false, "v1.2.0");
    expect(text).toContain("**This build is not signed or notarized.**");
    expect(text).toContain(`(${PROJECT_URL}#opening-an-unsigned-build)`);
    const readme = await readFile(path.join(root, "README.md"), "utf8");
    expect(readme).toContain("\n### Opening an unsigned build\n");
  });

  it("say that a signed build is signed", async () => {
    const text = await notes(true, "v1.2.0");
    expect(text).toContain("Signed with a Developer ID and notarized by Apple.");
    expect(text).not.toContain("not signed");
  });
});

describe("the README's downloads", () => {
  it("fetch the newest release's disk image for each Mac, from the buttons and the Install table", async () => {
    const readme = await readFile(path.join(root, "README.md"), "utf8");
    for (const arch of ARCHES) {
      const url = latestDownloadUrl(arch);
      expect(url).toBe(`${PROJECT_URL}/releases/latest/download/dawg-code-${arch}.dmg`);
      // A button at the top, and a row of the Install table.
      expect(readme, `the ${arch} button`).toContain(`<a href="${url}"><img `);
      expect(readme, `the ${arch} row`).toContain(`[\`${downloadFileName(arch)}\`](${url})`);
    }
  });

  it("name only files that every release has", async () => {
    const readme = await readFile(path.join(root, "README.md"), "utf8");
    const named = [...readme.matchAll(/\/releases\/latest\/download\/([^\s"')]+)/g)].map(
      (match) => match[1],
    );
    expect(named.length).toBeGreaterThan(0);
    const allowed = new Set([...ARCHES.map((arch) => downloadFileName(arch)), CHECKSUMS_FILE_NAME]);
    for (const name of named) expect(allowed.has(name as string), name).toBe(true);
  });

  it("show buttons that are in the repository", async () => {
    const readme = await readFile(path.join(root, "README.md"), "utf8");
    const images = [...readme.matchAll(/<img src="(docs\/images\/download-[^"]+)"/g)].map(
      (match) => match[1] as string,
    );
    expect(images.sort()).toEqual([
      "docs/images/download-apple-silicon.svg",
      "docs/images/download-intel.svg",
    ]);
    for (const image of images) expect(existsSync(path.join(root, image)), image).toBe(true);
  });
});
