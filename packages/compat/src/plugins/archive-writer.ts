/**
 * Round 9: small zip and gzipped tar writers, for tests that make bundles and npm packages at run
 * time (here and in the engine). They write whatever they are given, damaged entries included, so
 * a test can check what ./archive.ts refuses.
 */
import { crc32, deflateRawSync, gzipSync } from "node:zlib";

export interface TestArchiveEntry {
  name: string;
  /** Text or bytes; absent for a folder (a name ending in "/"). */
  data?: string | Buffer;
  /** Unix mode with its type bits: 0o100644 a file, 0o100755 an executable, 0o120777 a link. */
  mode?: number;
  /** A zip entry's claimed size, when a test wants it to lie. */
  claimedSize?: number;
}

/** A zip file: deflated entries, Unix modes in the external attributes. */
export function buildZip(entries: readonly TestArchiveEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = entry.data === undefined ? Buffer.alloc(0) : Buffer.from(entry.data);
    const packed = data.length === 0 ? data : deflateRawSync(data);
    const method = data.length === 0 ? 0 : 8;
    const crc = crc32(data) >>> 0;
    const size = entry.claimedSize ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    const mode = entry.mode ?? (entry.name.endsWith("/") ? 0o040755 : 0o100644);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function tarHeader(name: string, size: number, mode: number, flag: string, link = ""): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 100), 0, "utf8");
  header.write(`${(mode & 0o7777).toString(8).padStart(7, "0")}\0`, 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write(flag, 156);
  header.write(link.slice(0, 100), 157);
  header.write("ustar\0", 257);
  header.write("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

/** A gzipped tar, each name under "package/" unless it already has a folder of its own. */
export function buildTarGz(entries: readonly TestArchiveEntry[], prefix = "package/"): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const name = `${prefix}${entry.name}`;
    const mode = entry.mode ?? 0o100644;
    if ((mode & 0o170000) === 0o120000) {
      parts.push(tarHeader(name, 0, mode, "2", String(entry.data ?? "")));
      continue;
    }
    if (entry.name.endsWith("/")) {
      parts.push(tarHeader(name, 0, 0o755, "5"));
      continue;
    }
    const data = Buffer.from(entry.data ?? "");
    parts.push(tarHeader(name, data.length, mode, "0"), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}
