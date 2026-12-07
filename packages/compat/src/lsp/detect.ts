/**
 * Which well-known language servers (servers.ts) apply to a project, and where their programs
 * are. A server applies when the project shows its language: one of its marker files at the
 * project's root, or a file of one of its types at the root or in `src/`. Its program is looked
 * up on PATH and then in the folders installers commonly use, since an app opened from the Finder
 * gets a short PATH. Only regular, executable files count.
 */
import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import path from "node:path";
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

async function fileNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .slice(0, MAX_ENTRIES)
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Where the project shows a server's language, or null when it does not. */
function evidenceFor(
  server: KnownServer,
  root: string,
  rootFiles: readonly string[],
  srcFiles: readonly string[],
): string | null {
  for (const marker of server.markers) {
    if (rootFiles.includes(marker)) return path.join(root, marker);
  }
  const ofType = (name: string) =>
    Object.hasOwn(server.extensions, path.extname(name).toLowerCase());
  const atRoot = rootFiles.find(ofType);
  if (atRoot !== undefined) return path.join(root, atRoot);
  const inSrc = srcFiles.find(ofType);
  return inSrc === undefined ? null : path.join(root, "src", inSrc);
}

/** The well-known servers a project's languages call for, in the table's order. */
export async function detectLanguageServers(options: {
  projectDir: string;
  homeDir: string;
  find?: ProgramFinder;
  /** The table to look in; tests give their own. */
  servers?: readonly KnownServer[];
}): Promise<DetectedServer[]> {
  const root = path.resolve(options.projectDir);
  const [rootFiles, srcFiles] = await Promise.all([
    fileNames(root),
    fileNames(path.join(root, "src")),
  ]);
  const find = options.find ?? programFinder({ homeDir: options.homeDir });
  const out: DetectedServer[] = [];
  for (const server of options.servers ?? KNOWN_SERVERS) {
    const evidence = evidenceFor(server, root, rootFiles, srcFiles);
    if (evidence === null) continue;
    out.push({ server, command: await find(server.name), evidence });
  }
  return out;
}
