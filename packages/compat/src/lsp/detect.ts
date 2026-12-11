/**
 * Which well-known language servers (servers.ts) apply to a project, and where their programs
 * are. A server applies when the project shows its language: one of its marker files, or a file
 * of one of its types, anywhere in the project. Round 9: the search goes deeper than `src/`, within
 * bounds (`SCAN_LIMITS`): it keeps to what git would track (./gitignore.ts), skips dependency,
 * build and hidden folders, never follows links, and stops at a depth, a number of entries and a
 * time, whichever comes first. It looks at names only and reads no file but `.gitignore`.
 *
 * Its program is looked up on PATH and then in the folders installers commonly use, since an app
 * opened from the Finder gets a short PATH. Only regular, executable files count.
 */
import { constants, type Dirent } from "node:fs";
import { access, lstat, open, opendir, stat } from "node:fs/promises";
import path from "node:path";
import {
  IgnoreDeadlineError,
  type IgnoreFile,
  ignored,
  MAX_GITIGNORE_CHARS,
  parseGitignore,
} from "./gitignore.ts";
import { KNOWN_SERVERS, type KnownServer } from "./servers.ts";

export interface DetectedServer {
  server: KnownServer;
  /** The program (absolute), or null when it is not installed. */
  command: string | null;
  /** What showed the language: a marker file or a source file (absolute). */
  evidence: string;
}

/** Finds a program by name: its absolute path, or null. */
export type ProgramFinder = (name: string) => Promise<string | null>;

/** Entries of a folder looked at for file types; a huge folder is not read further. */
const MAX_ENTRIES = 5000;

/**
 * Round 9: how far the search for a project's languages goes. Folders deeper than `maxDepth`
 * below the project's are not read; it stops after `maxEntries` names or `maxMs`, keeping what it
 * found by then.
 */
export const SCAN_LIMITS = { maxDepth: 8, maxEntries: 20_000, maxMs: 1500 } as const;
export type ScanLimits = { maxDepth: number; maxEntries: number; maxMs: number };

/**
 * Folders never searched: other people's code (dependencies), what builds write, and caches.
 * Hidden folders (".git", ".venv"...) are skipped as well.
 */
const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  "bower_components",
  "jspm_packages",
  "vendor",
  "Pods",
  "Carthage",
  "DerivedData",
  "target",
  "dist",
  "build",
  "out",
  "_build",
  "obj",
  "coverage",
  "venv",
  "site-packages",
  "__pycache__",
  "elm-stuff",
  "zig-cache",
  "zig-out",
]);

/** PATH's folders, then the usual install folders, without repeats. */
export function programDirs(homeDir: string, pathValue: string | undefined): string[] {
  const home = path.resolve(homeDir);
  const dirs = [
    ...(pathValue ?? "").split(path.delimiter),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, "go", "bin"),
    path.join(home, ".npm-global", "bin"),
    "/usr/bin",
  ];
  const out: string[] = [];
  for (const dir of dirs) {
    if (dir === "" || !path.isAbsolute(dir)) continue;
    const resolved = path.resolve(dir);
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

async function executable(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Looks programs up in `programDirs`. A name with a slash is taken as a path (absolute, or it is
 * not found). Names are never run through a shell.
 */
export function programFinder(options: { homeDir: string; path?: string }): ProgramFinder {
  const dirs = programDirs(options.homeDir, options.path ?? process.env.PATH);
  return async (name) => {
    if (name === "" || name.includes("\0")) return null;
    if (name.includes("/")) {
      return path.isAbsolute(name) && (await executable(name)) ? path.resolve(name) : null;
    }
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (await executable(candidate)) return candidate;
    }
    return null;
  };
}

function ofTypes(server: KnownServer, name: string): boolean {
  return Object.hasOwn(server.extensions, path.extname(name).toLowerCase());
}

/**
 * A folder's `.gitignore`, when it is a regular file of its own. Review (round 9): never through a
 * link (which could lead to a huge file, or a device, outside the project), and only its first
 * `MAX_GITIGNORE_CHARS` bytes are read, whatever its size.
 */
async function readIgnore(dir: string): Promise<IgnoreFile | null> {
  const file = path.join(dir, ".gitignore");
  try {
    if (!(await lstat(file)).isFile()) return null;
    // O_NOFOLLOW: a link put in its place since the look above is not followed either.
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) return null;
      const buffer = Buffer.alloc(MAX_GITIGNORE_CHARS);
      const { bytesRead } = await handle.read(buffer, 0, MAX_GITIGNORE_CHARS, 0);
      return parseGitignore(dir, buffer.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * A folder's first `MAX_ENTRIES` entries. Review (round 9): read one by one and stopped there, so
 * a folder of a hundred thousand files is not listed whole.
 */
async function firstEntries(dir: string): Promise<Dirent[]> {
  const out: Dirent[] = [];
  const handle = await opendir(dir, { bufferSize: 256 });
  try {
    for await (const entry of handle) {
      out.push(entry);
      if (out.length >= MAX_ENTRIES) break;
    }
  } finally {
    // Breaking out of the loop closes it already; closing twice throws, which is ignored.
    await handle.close().catch(() => {});
  }
  return out;
}

/**
 * Where the project shows each server's language, searched breadth first so that what is nearer
 * the root is found first; in each folder its marker files count before other files. Stops once
 * every server has its evidence.
 */
async function findEvidence(
  root: string,
  servers: readonly KnownServer[],
  limits: ScanLimits,
): Promise<Map<KnownServer, string>> {
  const found = new Map<KnownServer, string>();
  const deadline = Date.now() + limits.maxMs;
  let seen = 0;
  let queue: { dir: string; depth: number; ignores: readonly IgnoreFile[] }[] = [
    { dir: root, depth: 0, ignores: [] },
  ];
  while (queue.length > 0) {
    const next: typeof queue = [];
    for (const { dir, depth, ignores } of queue) {
      if (found.size === servers.length) return found;
      if (seen >= limits.maxEntries || Date.now() > deadline) return found;
      let entries: Dirent[];
      try {
        entries = await firstEntries(dir);
      } catch {
        continue;
      }
      seen += entries.length;
      // Looked for whether or not it is among the entries read: a big folder's may be past them.
      const own = await readIgnore(dir);
      const rules = own === null ? ignores : [...ignores, own];
      const files: string[] = [];
      try {
        for (const entry of entries) {
          // Review (round 9): the time is looked at for each entry (and within its rules), not
          // only between folders.
          if (Date.now() > deadline) return found;
          const full = path.join(dir, entry.name);
          // Links are not followed, so the search stays inside the project.
          if (entry.isDirectory()) {
            if (depth + 1 > limits.maxDepth) continue;
            if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue;
            if (ignored(rules, full, true, deadline)) continue;
            next.push({ dir: full, depth: depth + 1, ignores: rules });
          } else if (entry.isFile() && !ignored(rules, full, false, deadline)) {
            files.push(entry.name);
          }
        }
      } catch (error) {
        if (error instanceof IgnoreDeadlineError) return found;
        throw error;
      }
      for (const server of servers) {
        if (found.has(server)) continue;
        const marker = server.markers.find((m) => files.includes(m));
        const file = marker ?? files.find((name) => ofTypes(server, name));
        if (file !== undefined) found.set(server, path.join(dir, file));
      }
    }
    queue = next;
  }
  return found;
}

/** The well-known servers a project's languages call for, in the table's order. */
export async function detectLanguageServers(options: {
  projectDir: string;
  homeDir: string;
  find?: ProgramFinder;
  /** The table to look in; tests give their own. */
  servers?: readonly KnownServer[];
  /** Round 9: how far to search; tests give their own. */
  limits?: Partial<ScanLimits>;
}): Promise<DetectedServer[]> {
  const root = path.resolve(options.projectDir);
  const servers = options.servers ?? KNOWN_SERVERS;
  const evidence = await findEvidence(root, servers, { ...SCAN_LIMITS, ...options.limits });
  const find = options.find ?? programFinder({ homeDir: options.homeDir });
  const out: DetectedServer[] = [];
  for (const server of servers) {
    const where = evidence.get(server);
    if (where === undefined) continue;
    out.push({ server, command: await find(server.name), evidence: where });
  }
  return out;
}
