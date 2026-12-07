/**
 * Finds `gh` and `git` for the lookup, and the PATH they run with. The app starts with macOS's
 * short PATH, so the usual install folders (Homebrew's, MacPorts', Nix's) are tried after the
 * PATH. A PATH entry that is not absolute, that does not exist, or that lies inside one of the
 * session's folders (its working folder, its project and the folders added to it) is skipped: a
 * program found there would be the project's, and the lookup must never run code a project
 * supplies. Folders are compared as real paths (links resolved) and without case, since macOS's
 * disks usually ignore it; skipping a folder too many is the safe side.
 *
 * gh and git get the same list as their PATH (./tracker.ts), so a program they start in turn (gh
 * runs git) is never the project's either.
 */
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

/** Where gh and git are installed when the PATH does not say. */
export function wellKnownDirs(home: string | undefined): string[] {
  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/local/bin",
    "/run/current-system/sw/bin",
    ...(home !== undefined && path.isAbsolute(home)
      ? [path.join(home, ".nix-profile", "bin"), path.join(home, ".local", "bin")]
      : []),
    "/usr/bin",
  ];
}

/** A folder's real path, compared without case; null when it does not exist. */
async function realKey(dir: string): Promise<string | null> {
  try {
    return (await realpath(dir)).toLowerCase();
  } catch {
    return null;
  }
}

function inside(dir: string, root: string): boolean {
  const relative = path.relative(root, dir);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * The folders searched, in order: the PATH's own, then the usual install folders; each absolute,
 * there, and outside `exclude` (the session's folders) however it is spelled.
 */
export async function searchDirs(
  env: NodeJS.ProcessEnv,
  exclude: readonly string[],
): Promise<string[]> {
  const roots: string[] = [];
  for (const dir of exclude) {
    if (!path.isAbsolute(dir)) continue;
    // As written too, in case the real path cannot be read now.
    roots.push(path.resolve(dir).toLowerCase());
    const real = await realKey(dir);
    if (real !== null) roots.push(real);
  }
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const entry of [...(env.PATH ?? "").split(path.delimiter), ...wellKnownDirs(env.HOME)]) {
    if (entry === "" || !path.isAbsolute(entry)) continue;
    const dir = path.resolve(entry);
    const key = await realKey(dir);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    if (roots.some((root) => inside(dir.toLowerCase(), root) || inside(key, root))) continue;
    dirs.push(dir);
  }
  return dirs;
}

/** The first executable file called `name` in `dirs`, or null. */
export async function findProgram(name: string, dirs: readonly string[]): Promise<string | null> {
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      const info = await stat(candidate);
      // Executable by someone: what the shell would take. A folder of that name is not.
      if (info.isFile() && (info.mode & 0o111) !== 0) return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}
