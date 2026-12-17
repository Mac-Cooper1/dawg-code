/** PNGs for the tests of a dawg's picture: whole ones, and ones with something more in them. */
import { crc32, deflateSync } from "node:zlib";
import { DAWG_IMAGE_PIXELS } from "@dawg/protocol";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function pngChunk(type: string, data: Uint8Array = Buffer.alloc(0)): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 4 + body.length);
  return out;
}

export interface PngOptions {
  width?: number;
  height?: number;
  /** The colour type's byte: 6 is RGBA. */
  color?: number;
  depth?: number;
  interlace?: number;
  /** The rows before they are packed. */
  rows?: Buffer;
  /** Chunks between the header and the pixels. */
  before?: Buffer[];
  /** Bytes after the pixels, inside the same chunk. */
  behind?: Buffer;
  /** Bytes after the end. */
  after?: Buffer;
  /** Fills every pixel with it, so two pictures differ. */
  shade?: number;
}

/** An RGBA picture of the size a dawg's has, unless told otherwise. */
export function png(options: PngOptions = {}): Buffer {
  const { width = DAWG_IMAGE_PIXELS, height = DAWG_IMAGE_PIXELS } = options;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(options.depth ?? 8, 8);
  header.writeUInt8(options.color ?? 6, 9);
  header.writeUInt8(options.interlace ?? 0, 12);
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.alloc(Math.min(width, 1024) * 4, options.shade ?? 0x7f),
  ]);
  const rows = options.rows ?? Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    SIGNATURE,
    pngChunk("IHDR", header),
    ...(options.before ?? []),
    pngChunk("IDAT", Buffer.concat([deflateSync(rows), options.behind ?? Buffer.alloc(0)])),
    pngChunk("IEND"),
    options.after ?? Buffer.alloc(0),
  ]);
}
