/**
 * Importing Claude Code's auto memory for a project into dawg's (Phase 4, round 4; the spec's
 * "Memory" open question, which the lead settled: offer it, in one explicit step).
 *
 * Claude Code keeps the notes it saves about a project in `~/.claude/projects/<project>/memory/`:
 * a `MEMORY.md` index and topic files (code.claude.com/docs: memory). Its docs say the folder is
 * derived from the git repository, so worktrees and subfolders share it; the claude-directory docs
 * key a project's folder by its path with everything but letters and digits turned into "-". So
 * the folder is found from the project's main working tree (`memoryProjectRoot`, as dawg's own
 * memory is), trying that key first and then the one with only "/" turned into "-". No folder:
 * nothing is offered.
 *
 * The step first shows what it would do (`planMemoryImport`): every file with its size and what
 * happens to it, and the index lines it would add; then it does exactly that (`importMemory`, which
 * refuses when either folder changed since). It never writes under `.claude`, and never
 * overwrites one of dawg's memory files:
 *
 * - a file dawg does not have is copied under the same name;
 * - one dawg has with the same bytes is left alone;
 * - one dawg has that differs stays as it is, and the copy takes `<name>.claude-code.md` (then
 *   `-2`, `-3`, ...), which the plan says;
 * - `MEMORY.md` is merged: Claude Code's lines are appended to dawg's under a heading that says
 *   where they came from, with links to renamed copies pointing to them. Lines dawg's index has
 *   already, blank lines and a top-level title are left out.
 *
 * What was imported is kept beside dawg's memory folder (`claude-memory-import.json`), so a file
 * or line imported once is not offered again, and the compatibility report can say it was.
 */
import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MemoryImportFile, MemoryImportPlan, MemoryImportResult } from "@dawg/protocol";
import { RuntimeError } from "../runtime/errors.ts";
import { MEMORY_INDEX, memoryDirectory, memoryProjectRoot } from "./memory.ts";

/** The record of what was imported, beside the memory folder (not in it: it is not a note). */
const RECORD = "claude-memory-import.json";
/** Files larger than this are not copied: memory notes are short. */
const MAX_FILE_BYTES = 1024 * 1024;
/** At most this many files are looked at. */
const MAX_FILES = 500;

export interface MemoryImportOptions {
  /** The person's home: Claude Code's folder is `<homeDir>/.claude`. */
  homeDir: string;
  /** dawg's data root, where its memory folders are. */
  storeRoot: string;
  /** The project (absolute). */
  projectDir: string;
  /** For the heading's date; defaults to now. */
  now?: () => Date;
}

interface ImportRecord {
  v: 1;
  from: string;
  /** Milliseconds since the epoch, as the protocol's timestamps are. */
  importedAt: number;
  /** Claude Code's files imported, by name, with the hash of what was copied. */
  files: Record<string, string>;
  /** Claude Code's index lines imported, as they were written there. */
  indexLines: string[];
}

interface Planned {
  plan: MemoryImportPlan;
  /** The bytes of each file to copy, by name. */
  contents: Map<string, Buffer>;
  /** Claude Code's index lines behind `plan.indexLines`, as written there, for the record. */
  sourceLines: string[];
  record: ImportRecord | null;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Claude Code's possible folder names for a project root, the documented rule first. */
export function claudeProjectKeys(root: string): string[] {
  const absolute = path.resolve(root);
  return [...new Set([absolute.replace(/[^A-Za-z0-9]/g, "-"), absolute.replaceAll("/", "-")])];
}

/**
 * Claude Code's memory folder for the project, or null when it has none. The root's real path
 * is tried too: Claude Code keys the folder it runs in, which a shell gives with links resolved
 * (macOS's /tmp is /private/tmp).
 */
export async function claudeMemoryFolder(
  homeDir: string,
  projectDir: string,
): Promise<string | null> {
  const root = memoryProjectRoot(projectDir);
  const real = await realpath(root).catch(() => root);
  const keys = [...new Set([...claudeProjectKeys(root), ...claudeProjectKeys(real)])];
  for (const key of keys) {
    const folder = path.join(homeDir, ".claude", "projects", key, "memory");
    const info = await lstat(folder).catch(() => null);
    if (info?.isDirectory()) return folder;
  }
  return null;
}

/** The regular files of a folder, as paths inside it with "/", hidden ones and links left out. */
async function filesIn(folder: string): Promise<{ name: string; bytes: number; link: boolean }[]> {
  const out: { name: string; bytes: number; link: boolean }[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_FILES) return;
      if (entry.name.startsWith(".")) continue;
      const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, name);
      else if (entry.isSymbolicLink()) out.push({ name, bytes: 0, link: true });
      else if (entry.isFile()) {
        const info = await lstat(full).catch(() => null);
        if (info !== null) out.push({ name, bytes: info.size, link: false });
      }
    }
  };
  await walk(folder, "");
  return out;
}

async function readRecord(file: string): Promise<ImportRecord | null> {
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as Partial<ImportRecord>;
    if (typeof data.importedAt !== "number" || typeof data.from !== "string") return null;
    return {
      v: 1,
      from: data.from,
      importedAt: data.importedAt,
      files: typeof data.files === "object" && data.files !== null ? data.files : {},
      indexLines: Array.isArray(data.indexLines) ? data.indexLines.map(String) : [],
    };
  } catch {
    return null;
  }
}

async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch {
    return null;
  }
}

/** `notes.md` → `notes.claude-code.md`, then `notes.claude-code-2.md`, ... */
function renamed(name: string, n: number): string {
  const ext = path.posix.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  return `${stem}.claude-code${n === 1 ? "" : `-${n}`}${ext}`;
}

/** A date as YYYY-MM-DD, in local time. */
export function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Links to files that were copied under another name point to the copies. */
function relink(line: string, renames: ReadonlyMap<string, string>): string {
  if (renames.size === 0) return line;
  return line.replace(
    /\]\((\.\/)?([^)\s]+)\)/g,
    (whole, dot: string | undefined, target: string) => {
      const to = renames.get(target);
      return to === undefined ? whole : `](${dot ?? ""}${to})`;
    },
  );
}

async function makePlan(options: MemoryImportOptions): Promise<Planned> {
  const projectDir = path.resolve(options.projectDir);
  const to = await memoryDirectory(options.storeRoot, projectDir);
  const recordPath = path.join(path.dirname(to), RECORD);
  const record = await readRecord(recordPath);
  const heading = `## Imported from Claude Code's memory (${localDate((options.now ?? (() => new Date()))())})`;
  const from = await claudeMemoryFolder(options.homeDir, projectDir);
  const empty: Planned = {
    plan: {
      projectDir,
      from,
      to,
      hash: null,
      files: [],
      indexLines: [],
      heading,
      importedAt: record?.importedAt ?? null,
    },
    contents: new Map(),
    sourceLines: [],
    record,
  };
  if (from === null) return empty;

  const listed = await filesIn(from);
  // MEMORY.md first, then by name.
  listed.sort((a, b) =>
    a.name === MEMORY_INDEX ? -1 : b.name === MEMORY_INDEX ? 1 : a.name.localeCompare(b.name),
  );
  const files: MemoryImportFile[] = [];
  const contents = new Map<string, Buffer>();
  const renames = new Map<string, string>();
  const claimed = new Set<string>();
  const skip = (name: string, bytes: number, reason: string) =>
    files.push({ name, bytes, action: "skip", target: null, reason });

  for (const file of listed) {
    if (file.name === MEMORY_INDEX) continue;
    if (file.link) {
      skip(file.name, file.bytes, "It is a link, which dawg does not follow.");
      continue;
    }
    if (file.bytes > MAX_FILE_BYTES) {
      skip(file.name, file.bytes, "It is larger than 1 MB, more than a memory note should be.");
      continue;
    }
    const content = await readOrNull(path.join(from, ...file.name.split("/")));
    if (content === null) {
      skip(file.name, file.bytes, "It could not be read.");
      continue;
    }
    const hash = sha256(content);
    if (record?.files[file.name] === hash) {
      skip(file.name, content.length, "It was imported before.");
      continue;
    }
    // Never over one of dawg's files: the same bytes are left alone, different ones kept.
    let target = file.name;
    let n = 0;
    let same = false;
    for (;;) {
      if (!claimed.has(target)) {
        const at = path.join(to, ...target.split("/"));
        const there = await readOrNull(at);
        if (there === null && (await lstat(at).catch(() => null)) === null) break;
        if (there?.equals(content) === true) {
          same = true;
          break;
        }
      }
      n += 1;
      target = renamed(file.name, n);
    }
    if (same) {
      if (target !== file.name) renames.set(file.name, target);
      skip(
        file.name,
        content.length,
        target === file.name
          ? "dawg's memory has the same file already."
          : `dawg's memory has the same file already, as ${target}.`,
      );
      continue;
    }
    claimed.add(target);
    contents.set(file.name, content);
    if (target === file.name) {
      files.push({ name: file.name, bytes: content.length, action: "copy", target, reason: null });
    } else {
      renames.set(file.name, target);
      files.push({
        name: file.name,
        bytes: content.length,
        action: "keep-both",
        target,
        reason: `dawg's memory has a different ${file.name}, which stays as it is; the copy is named ${target}.`,
      });
    }
  }

  // The index: Claude Code's lines dawg's does not have yet, after its own heading.
  const index = listed.find((f) => f.name === MEMORY_INDEX);
  const indexLines: string[] = [];
  const sourceLines: string[] = [];
  if (index !== undefined) {
    const theirs = (await readOrNull(path.join(from, MEMORY_INDEX)))?.toString("utf8") ?? "";
    const ours = (await readOrNull(path.join(to, MEMORY_INDEX)))?.toString("utf8") ?? "";
    const present = new Set(
      ours
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l !== ""),
    );
    const before = new Set(record?.indexLines ?? []);
    for (const raw of theirs.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (line.trim() === "" || /^#\s/.test(line) || before.has(line)) continue;
      const linked = relink(line, renames);
      if (present.has(linked.trim()) || indexLines.includes(linked)) continue;
      indexLines.push(linked);
      sourceLines.push(line);
    }
    files.unshift({
      name: MEMORY_INDEX,
      bytes: Buffer.byteLength(theirs),
      action: indexLines.length > 0 ? "merge" : "skip",
      target: indexLines.length > 0 ? MEMORY_INDEX : null,
      reason:
        indexLines.length > 0
          ? null
          : theirs.trim() === ""
            ? "It is empty."
            : "dawg's index has its lines already.",
    });
  }

  const doing = files.filter((f) => f.action !== "skip");
  const hash =
    doing.length === 0
      ? null
      : sha256(
          JSON.stringify({
            from,
            to,
            files: files.map((f) => [
              f.name,
              f.action,
              f.target,
              sha256(contents.get(f.name) ?? ""),
            ]),
            indexLines,
          }),
        ).slice(0, 16);
  return {
    plan: { ...empty.plan, hash, files, indexLines },
    contents,
    sourceLines,
    record,
  };
}

/** What importing Claude Code's memory for the project would do (`memory.importPreview`). */
export async function planMemoryImport(options: MemoryImportOptions): Promise<MemoryImportPlan> {
  return (await makePlan(options)).plan;
}

/**
 * Does the plan the person saw (`memory.import`): InvalidState when there is nothing to import,
 * or either folder changed since and the plan's hash is no longer `hash`.
 */
export async function importMemory(
  options: MemoryImportOptions & { hash: string },
): Promise<MemoryImportResult> {
  const { plan, contents, sourceLines, record } = await makePlan(options);
  if (plan.from === null || plan.hash === null) {
    throw new RuntimeError("InvalidState", "There is nothing of Claude Code's memory to import.");
  }
  if (plan.hash !== options.hash) {
    throw new RuntimeError(
      "InvalidState",
      "Claude Code's memory or dawg's changed since it was shown. Look at the import again.",
    );
  }
  const to = plan.to;
  // Belt and braces: dawg's memory lives in its data root, never in a Claude Code folder.
  if (path.resolve(to).split(path.sep).includes(".claude")) {
    throw new RuntimeError("InvalidState", "dawg never writes under a .claude folder.");
  }
  await mkdir(to, { recursive: true });
  let copied = 0;
  let renamedCount = 0;
  const files: Record<string, string> = { ...(record?.files ?? {}) };
  for (const file of plan.files) {
    if (file.action !== "copy" && file.action !== "keep-both") continue;
    const content = contents.get(file.name);
    if (content === undefined || file.target === null) continue;
    const target = path.join(to, ...file.target.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    try {
      // "wx": never over a file, even one that appeared since the plan was made.
      await writeFile(target, content, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new RuntimeError(
          "InvalidState",
          `dawg's memory got a file named ${file.target} meanwhile, so it was not copied. Look at the import again.`,
        );
      }
      throw error;
    }
    files[file.name] = sha256(content);
    copied += 1;
    if (file.action === "keep-both") renamedCount += 1;
  }
  if (plan.indexLines.length > 0) {
    const index = path.join(to, MEMORY_INDEX);
    const ours = (await readOrNull(index))?.toString("utf8") ?? "";
    const gap = ours === "" || ours.endsWith("\n\n") ? "" : ours.endsWith("\n") ? "\n" : "\n\n";
    // Appended: dawg's own lines stay as they are, above.
    await appendFile(index, `${gap}${plan.heading}\n\n${plan.indexLines.join("\n")}\n`);
  }
  const next: ImportRecord = {
    v: 1,
    from: plan.from,
    importedAt: (options.now ?? (() => new Date()))().getTime(),
    files,
    indexLines: [...(record?.indexLines ?? []), ...sourceLines],
  };
  await writeFile(path.join(path.dirname(to), RECORD), `${JSON.stringify(next, null, 2)}\n`);
  return { copied, renamed: renamedCount, indexLines: plan.indexLines.length, path: to };
}

/**
 * Whether Claude Code has memory for the project, and if dawg has it all: for `/memory` and the
 * compatibility report. Null when Claude Code has none.
 */
export async function claudeMemoryOffer(
  options: MemoryImportOptions,
): Promise<{ from: string; pending: number; importedAt: number | null } | null> {
  const plan = await planMemoryImport(options);
  if (plan.from === null) return null;
  const pending =
    plan.files.filter((f) => f.action === "copy" || f.action === "keep-both").length +
    plan.indexLines.length;
  return { from: plan.from, pending, importedAt: plan.importedAt };
}
