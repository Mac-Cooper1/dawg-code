/**
 * The person's repositories in the tests of a dawg's workspace (Phase 6, milestone 17): one made
 * with git as the person would, and a fingerprint of a folder that changes when anything in it
 * does (a file's bytes or mode, a link, a name).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

/** Every entry under `folder`, its kind, mode, size and content, as one hash; `skip` left out. */
export async function treeHash(folder: string, skip: readonly string[] = []): Promise<string> {
  const lines: string[] = [];
  async function walk(relative: string): Promise<void> {
    const at = path.join(folder, relative);
    for (const name of (await readdir(at)).sort()) {
      const inside = path.join(relative, name);
      if (skip.includes(inside)) continue;
      const full = path.join(folder, inside);
      const info = await lstat(full);
      const kind = info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : info.isFile() ? "f" : "o";
      const content =
        kind === "f"
          ? createHash("sha256")
              .update(await readFile(full))
              .digest("hex")
          : kind === "l"
            ? await readlink(full)
            : "";
      lines.push(`${inside}\t${kind}\t${info.mode.toString(8)}\t${info.size}\t${content}`);
      if (kind === "d") await walk(inside);
    }
  }
  await walk("");
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** Git as the person, with none of the machine's own settings. */
export function personsGit(repo: string, home: string) {
  return (...args: string[]): string =>
    execFileSync("git", ["-C", repo, ...args], {
      env: {
        ...process.env,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig-none"),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
}

/**
 * A repository of the person's at `<home>/code/<name>`, on `main`, with these files in one commit.
 * Its real path.
 */
export async function personsRepository(
  home: string,
  files: Record<string, string>,
  name = "tally",
): Promise<string> {
  const repo = path.join(await realpath(home), "code", name);
  await mkdir(repo, { recursive: true });
  const git = personsGit(repo, home);
  git("init", "-q", "-b", "main");
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), content);
  }
  git("add", "-A");
  git("-c", "user.name=Person", "-c", "user.email=person@example.invalid", "commit", "-qm", "First");
  return repo;
}
