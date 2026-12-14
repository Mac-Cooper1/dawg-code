/**
 * Checking a dawg's picture (Phase 6, milestone 4). The app decodes the image a person chose and
 * draws it afresh as a PNG of 256 by 256 pixels; this makes sure that is what arrives, and what is
 * read back later from a file anything may have written.
 *
 * What is kept is what makes up the image: the header, the palette, transparency and the pixels,
 * each put down again with a checksum of its own. Text, times, a colour profile or a place a photo
 * was taken never get through, and neither does anything after the end.
 */
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { DAWG_IMAGE_MAX_BYTES, DAWG_IMAGE_PIXELS } from "@dawg/protocol";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** What each colour type may have: its channels, and the bit depths a PNG allows it. */
const COLOR_TYPES: Readonly<Record<number, { channels: number; depths: readonly number[] }>> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
}

/** The picture's own bytes, written afresh, or null when they are not a picture as the app draws it. */
export function checkedPicture(bytes: Uint8Array): Buffer | null {
  if (bytes.length > DAWG_IMAGE_MAX_BYTES) return null;
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  if (!png.subarray(0, SIGNATURE.length).equals(SIGNATURE)) return null;

  let header: Buffer | null = null;
  let palette: Buffer | null = null;
  let transparency: Buffer | null = null;
  const pixels: Buffer[] = [];
  let at = SIGNATURE.length;
  let ended = false;
  while (!ended) {
    if (at + 12 > png.length) return null;
    const length = png.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > png.length) return null;
    const body = png.subarray(at + 4, end - 4);
    if (crc32(body) !== png.readUInt32BE(end - 4)) return null;
    const type = body.toString("latin1", 0, 4);
    const data = body.subarray(4);
    if ((type === "IHDR") !== (header === null)) return null;
    if (type === "IHDR") header = data;
    else if (type === "PLTE") palette = data;
    else if (type === "tRNS") transparency = data;
    else if (type === "IDAT") pixels.push(data);
    else if (type === "IEND") ended = true;
    at = end;
  }

  if (header === null || header.length !== 13) return null;
  const size = DAWG_IMAGE_PIXELS;
  if (header.readUInt32BE(0) !== size || header.readUInt32BE(4) !== size) return null;
  const depth = header.readUInt8(8);
  const color = COLOR_TYPES[header.readUInt8(9)];
  if (color === undefined || !color.depths.includes(depth)) return null;
  // Compression, filter and interlacing: the app writes none of the others.
  if (header.readUInt8(10) !== 0 || header.readUInt8(11) !== 0 || header.readUInt8(12) !== 0) {
    return null;
  }
  if (header.readUInt8(9) === 3 && palette === null) return null;
  if (palette !== null && (palette.length === 0 || palette.length > 768 || palette.length % 3 > 0))
    return null;
  if (transparency !== null && transparency.length > 256) return null;

  // Every row: a filter's byte, then its pixels. Nothing less, and never more than that.
  const row = 1 + Math.ceil((size * color.channels * depth) / 8);
  let rows: Buffer;
  try {
    rows = inflateSync(Buffer.concat(pixels), { maxOutputLength: row * size });
  } catch {
    return null;
  }
  if (rows.length !== row * size) return null;
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    ...(palette === null ? [] : [chunk("PLTE", palette)]),
    ...(transparency === null ? [] : [chunk("tRNS", transparency)]),
    // Packed again, so nothing can ride along behind the pixels.
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
