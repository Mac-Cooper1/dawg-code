/**
 * Round 9: unpacking archives a plugin brings, without a dependency: zip files (MCP bundles,
 * `.mcpb` and the older `.dxt`) and gzipped tar files (npm packages, as `npm pack` writes them).
 * Both are someone else's files, so every entry is checked before anything is written:
 *
 * - Names: relative, "/" between parts, no "." or ".." part, no backslash, no NUL or other
 *   control character, no drive letter, at most 1,024 characters. Two names this Mac's disk
 *   would take for one (letter case, Unicode normal form) refuse the archive.
 * - No links of any kind, no devices: an entry that is one refuses the archive.
 * - Bounded: the archive's own size, the number of entries, each entry's size and the total, all
 *   checked against what is actually inflated (a zip's sizes are only claims; inflating stops at
 *   the claimed size, and the CRC must match).
 * - Written only into a new, empty folder this code makes, each file created anew (`wx`), so
 *   nothing can land outside it or replace something already there. That folder is renamed into
 *   place once every entry is written, so a refused archive leaves nothing behind.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, gunzipSync, inflateRawSync } from "node:zlib";

export interface ArchiveLimits {
  /** The archive file itself. */
  maxArchiveBytes: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}

/** dawg's bounds for a plugin's archive (decided: the docs give none). */
export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxArchiveBytes: 256 * 1024 * 1024,
  maxEntries: 20_000,
  maxEntryBytes: 256 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
};

export class ArchiveError extends Error {
  override name = "ArchiveError";
}

/** One entry, checked: a folder or a file. */
export interface ArchiveEntry {
  /** As checked: "server/index.js", without a trailing "/". */
  name: string;
  kind: "file" | "dir";
  /** True when the archive marks the file executable. */
  executable: boolean;
  size: number;
}

/** Why `name` cannot be unpacked, or null. */
export function entryNameProblem(name: string): string | null {
  if (name === "" || name.length > 1024) return "an empty or overlong name";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f]/.test(name)) return "a control character in a name";
  if (name.includes("\\")) return `a backslash in “${name.slice(0, 80)}”`;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name))
    return `an absolute name “${name.slice(0, 80)}”`;
  const parts = name.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return `a name that leaves the folder or is empty in part: “${name.slice(0, 80)}”`;
  }
  return null;
}

/** The key two names share when this Mac's disk takes them for one. */
function diskKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Checks a list of entries as a whole: names, duplicates, count and sizes. */
function checkEntries(entries: readonly ArchiveEntry[], limits: ArchiveLimits): void {
  if (entries.length > limits.maxEntries) {
    throw new ArchiveError(`It holds more than ${limits.maxEntries} entries.`);
  }
  const seen = new Map<string, ArchiveEntry>();
  let total = 0;
  for (const entry of entries) {
    const problem = entryNameProblem(entry.name);
    if (problem !== null) throw new ArchiveError(`It holds ${problem}.`);
    if (entry.size > limits.maxEntryBytes) {
      throw new ArchiveError(`${entry.name.slice(0, 80)} is larger than dawg unpacks.`);
    }
    total += entry.size;
    if (total > limits.maxTotalBytes) {
      throw new ArchiveError("It unpacks to more than dawg allows.");
    }
    const key = diskKey(entry.name);
    const before = seen.get(key);
    if (before !== undefined && !(before.kind === "dir" && entry.kind === "dir")) {
      throw new ArchiveError(
        `It holds “${entry.name.slice(0, 80)}” twice (letter case aside), which this Mac's disk does not tell apart.`,
      );
    }
    seen.set(key, entry);
  }
  // A file may not also be a folder of other entries.
  for (const entry of entries) {
    const parts = entry.name.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = seen.get(diskKey(parts.slice(0, i).join("/")));
      if (parent !== undefined && parent.kind === "file") {
        throw new ArchiveError(`${parent.name.slice(0, 80)} is both a file and a folder.`);
      }
    }
  }
}

async function readBounded(file: string, max: number): Promise<Buffer> {
  const info = await stat(file);
  if (!info.isFile()) throw new ArchiveError("It is not a file.");
  if (info.size > max) throw new ArchiveError("The archive is larger than dawg reads.");
  return readFile(file);
}

/** Writes checked entries into `dest`, which must not exist yet. */
async function writeEntries(
  dest: string,
  entries: readonly { entry: ArchiveEntry; data: () => Buffer }[],
): Promise<void> {
  if (await pathExists(dest)) throw new ArchiveError("Its folder exists already.");
  await mkdir(path.dirname(dest), { recursive: true });
  const partial = `${dest}.partial-${randomUUID()}`;
  try {
    await writeInto(partial, entries);
    await rename(partial, dest);
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    throw error;
  }
}

async function writeInto(
  dest: string,
  entries: readonly { entry: ArchiveEntry; data: () => Buffer }[],
): Promise<void> {
  // Fails when it exists: the folder is new and empty, so nothing in it can be a link.
  await mkdir(dest);
  const base = path.resolve(dest);
  for (const { entry, data } of entries) {
    const target = path.resolve(base, ...entry.name.split("/"));
    const rel = path.relative(base, target);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new ArchiveError(`${entry.name.slice(0, 80)} would land outside the folder.`);
    }
    if (entry.kind === "dir") {
      await mkdir(target, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data(), { flag: "wx", mode: entry.executable ? 0o755 : 0o644 });
  }
}

// ---------------------------------------------------------------------------------------------
// Zip
// ---------------------------------------------------------------------------------------------

interface ZipItem extends ArchiveEntry {
  method: number;
  compressedSize: number;
  crc: number;
  localOffset: number;
}

export interface ZipRead {
  entries: ArchiveEntry[];
  /** The bytes of one file entry, inflated and checked. */
  read(name: string): Buffer;
  /** "sha256:<hex>" of the archive file. */
  digest: string;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** Reads a zip's directory and checks every entry, writing nothing. */
export async function readZip(
  file: string,
  limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
): Promise<ZipRead> {
  const buf = await readBounded(file, limits.maxArchiveBytes);
  const digest = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
  let end = -1;
  for (let at = buf.length - 22; at >= Math.max(0, buf.length - 22 - 65535); at--) {
    if (buf.readUInt32LE(at) === EOCD) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new ArchiveError("It is not a zip file.");
  const disk = buf.readUInt16LE(end + 4);
  const cdDisk = buf.readUInt16LE(end + 6);
  const count = buf.readUInt16LE(end + 10);
  const cdSize = buf.readUInt32LE(end + 12);
  const cdOffset = buf.readUInt32LE(end + 16);
  if (disk !== 0 || cdDisk !== 0) throw new ArchiveError("Zip files split over disks are refused.");
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ArchiveError("Zip64 archives are refused.");
  }
  if (count > limits.maxEntries) {
    throw new ArchiveError(`It holds more than ${limits.maxEntries} entries.`);
  }
  if (cdOffset + cdSize > end) throw new ArchiveError("Its directory is damaged.");
  const items: ZipItem[] = [];
  let at = cdOffset;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || buf.readUInt32LE(at) !== CENTRAL) {
      throw new ArchiveError("Its directory is damaged.");
    }
    const madeBy = buf.readUInt16LE(at + 4);
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const compressedSize = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const external = buf.readUInt32LE(at + 38);
    const localOffset = buf.readUInt32LE(at + 42);
    const nameBytes = buf.subarray(at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (at > end) throw new ArchiveError("Its directory is damaged.");
    if ((flags & 0x1) !== 0) throw new ArchiveError("Encrypted entries are refused.");
    // Bit 11: the name is UTF-8; otherwise it is read as Latin-1, which never fails.
    const raw = nameBytes.toString((flags & 0x800) !== 0 ? "utf8" : "latin1");
    const isDir = raw.endsWith("/");
    const name = isDir ? raw.slice(0, -1) : raw;
    const unixMode = madeBy >> 8 === 3 ? external >>> 16 : 0;
    const type = unixMode & 0o170000;
    if (type === 0o120000)
      throw new ArchiveError(`${name.slice(0, 80)} is a link, which is refused.`);
    if (type !== 0 && type !== 0o100000 && type !== 0o040000) {
      throw new ArchiveError(`${name.slice(0, 80)} is not a file or a folder.`);
    }
    if (!isDir && method !== 0 && method !== 8) {
      throw new ArchiveError(`${name.slice(0, 80)} uses a compression dawg does not read.`);
    }
    items.push({
      name,
      kind: isDir || type === 0o040000 ? "dir" : "file",
      executable: (unixMode & 0o111) !== 0,
      size: isDir ? 0 : size,
      method,
      compressedSize,
      crc,
      localOffset,
    });
  }
  checkEntries(items, limits);
  const byName = new Map(items.map((item) => [item.name, item]));
  const read = (name: string): Buffer => {
    const item = byName.get(name);
    if (item === undefined || item.kind !== "file") throw new ArchiveError(`No file ${name}.`);
    const local = item.localOffset;
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL) {
      throw new ArchiveError(`${name.slice(0, 80)} is damaged.`);
    }
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const stop = start + item.compressedSize;
    if (stop > buf.length) throw new ArchiveError(`${name.slice(0, 80)} is damaged.`);
    const packed = buf.subarray(start, stop);
    let data: Buffer;
    if (item.method === 0) data = Buffer.from(packed);
    else {
      try {
        // Never more than the size it claims: a bomb stops at the claim, then fails the checks.
        data = inflateRawSync(packed, { maxOutputLength: Math.max(1, item.size) });
      } catch {
        throw new ArchiveError(`${name.slice(0, 80)} could not be inflated within its size.`);
      }
    }
    if (data.length !== item.size || crc32(data) >>> 0 !== item.crc >>> 0) {
      throw new ArchiveError(`${name.slice(0, 80)} does not match its size or checksum.`);
    }
    return data;
  };
  return {
    entries: items.map(({ name, kind, executable, size }) => ({ name, kind, executable, size })),
    read,
    digest,
  };
}

/** Unpacks a zip into `dest` (which must not exist). Throws `ArchiveError` and writes nothing usable. */
export async function extractZip(
  file: string,
  dest: string,
  limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
): Promise<ArchiveEntry[]> {
  return writeZip(await readZip(file, limits), dest);
}

/**
 * Round 9 review: unpacks a zip already read (its digest checked by the caller) into `dest`,
 * which must not exist yet, so the bytes written are the bytes that were checked.
 */
export async function writeZip(zip: ZipRead, dest: string): Promise<ArchiveEntry[]> {
  await writeEntries(
    dest,
    zip.entries.map((entry) => ({ entry, data: () => zip.read(entry.name) })),
  );
  return zip.entries;
}

// ---------------------------------------------------------------------------------------------
// Gzipped tar (npm packages)
// ---------------------------------------------------------------------------------------------

function cString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul < 0 ? slice : slice.subarray(0, nul)).toString("utf8");
}

function octal(block: Buffer, start: number, length: number): number {
  const slice = block.subarray(start, start + length);
  // The high bit marks a base-256 size, which is refused.
  if ((slice[0] ?? 0) & 0x80) throw new ArchiveError("A tar entry is too large.");
  const textValue = cString(block, start, length).trim();
  if (textValue === "") return 0;
  if (!/^[0-7]+$/.test(textValue)) throw new ArchiveError("A tar header is damaged.");
  return Number.parseInt(textValue, 8);
}

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space < 0) break;
    const length = Number.parseInt(data.subarray(at, space).toString("utf8"), 10);
    if (!Number.isInteger(length) || length <= 0 || at + length > data.length) break;
    const record = data.subarray(space + 1, at + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    at += length;
  }
  return out;
}

/**
 * Unpacks a gzipped tar (an npm package) into `dest` (which must not exist), dropping the one
 * folder every entry sits in ("package/"), as npm does.
 */
export async function extractTarGz(
  file: string,
  dest: string,
  limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
): Promise<ArchiveEntry[]> {
  const packed = await readBounded(file, limits.maxArchiveBytes);
  let tar: Buffer;
  try {
    // The tar's headers add to its files' sizes; a little room is left for them.
    tar = gunzipSync(packed, { maxOutputLength: limits.maxTotalBytes + 64 * 1024 * 1024 });
  } catch {
    throw new ArchiveError("It is not a gzipped tar file, or it unpacks to more than dawg allows.");
  }
  const found: { entry: ArchiveEntry; start: number }[] = [];
  let at = 0;
  let longName: string | null = null;
  let pax: Record<string, string> = {};
  while (at + 512 <= tar.length) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    if (found.length > limits.maxEntries) {
      throw new ArchiveError(`It holds more than ${limits.maxEntries} entries.`);
    }
    const size = octal(header, 124, 12);
    const flag = String.fromCharCode(header[156] ?? 0);
    const dataStart = at + 512;
    const next = dataStart + Math.ceil(size / 512) * 512;
    if (dataStart + size > tar.length) throw new ArchiveError("The tar file is cut short.");
    const data = tar.subarray(dataStart, dataStart + size);
    at = next;
    if (flag === "x") {
      pax = paxRecords(data);
      continue;
    }
    if (flag === "g") continue;
    if (flag === "L") {
      longName = cString(data, 0, data.length);
      continue;
    }
    const magic = cString(header, 257, 6);
    const prefix = magic.startsWith("ustar") ? cString(header, 345, 155) : "";
    const plainName = cString(header, 0, 100);
    let name = pax.path ?? longName ?? (prefix === "" ? plainName : `${prefix}/${plainName}`);
    longName = null;
    pax = {};
    if (flag === "1" || flag === "2") {
      throw new ArchiveError(`${name.slice(0, 80)} is a link, which is refused.`);
    }
    if (flag !== "0" && flag !== "\0" && flag !== "5" && flag !== "7") {
      throw new ArchiveError(`${name.slice(0, 80)} is not a file or a folder.`);
    }
    const isDir = flag === "5" || name.endsWith("/");
    if (name.endsWith("/")) name = name.slice(0, -1);
    const mode = octal(header, 100, 8);
    found.push({
      entry: {
        name,
        kind: isDir ? "dir" : "file",
        executable: (mode & 0o111) !== 0,
        size: isDir ? 0 : size,
      },
      start: dataStart,
    });
  }
  // npm packs under one folder ("package"); that folder is dropped.
  const tops = new Set(found.map((f) => f.entry.name.split("/")[0]));
  if (tops.size !== 1) throw new ArchiveError("The package is not in one folder, as npm packs it.");
  const stripped = found.flatMap((f) => {
    const rest = f.entry.name.split("/").slice(1).join("/");
    return rest === "" ? [] : [{ entry: { ...f.entry, name: rest }, start: f.start }];
  });
  checkEntries(
    stripped.map((s) => s.entry),
    limits,
  );
  await writeEntries(
    dest,
    stripped.map(({ entry, start }) => ({
      entry,
      data: () => Buffer.from(tar.subarray(start, start + entry.size)),
    })),
  );
  return stripped.map((s) => s.entry);
}

/** Whether something is at `file`, a link included. */
async function pathExists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}
