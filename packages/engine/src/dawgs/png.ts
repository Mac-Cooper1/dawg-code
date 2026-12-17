/**
 * Checking a dawg's picture (Phase 6, milestone 4). The app decodes the image a person chose and
 * draws it afresh as a PNG of 256 by 256 pixels; this makes sure that is what arrives, and what is
 * read back later from a file anything may have written.
 *
 * Only what the window's canvas writes is taken: 8 bits a channel, colour with or without alpha,
 * no palette, not interlaced, and every row's filter one of the five PNG has. What is kept is the
 * header and the pixels, each put down again with a checksum of its own. Text, times, a colour
 * profile, a place a photo was taken, frames of an animation, and anything after the end never
 * get through.
 */
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { DAWG_IMAGE_MAX_BYTES, DAWG_IMAGE_PIXELS } from "@dawg/protocol";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The colour types a canvas writes, by their channels: RGB and RGBA, 8 bits each. */
const CHANNELS: Readonly<Record<number, number>> = { 2: 3, 6: 4 };
const DEPTH = 8;
/** None, Sub, Up, Average, Paeth. */
const FILTERS = 5;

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
    else if (type === "IDAT") pixels.push(data);
    else if (type === "IEND") ended = true;
    // A palette, transparency, or any other chunk the image cannot be shown without: a canvas
    // writes none. The rest (text, times, profiles) is left behind.
    else if (isCritical(type) || type === "tRNS") return null;
    at = end;
  }

  if (header === null || header.length !== 13 || pixels.length === 0) return null;
  const size = DAWG_IMAGE_PIXELS;
  if (header.readUInt32BE(0) !== size || header.readUInt32BE(4) !== size) return null;
  const channels = CHANNELS[header.readUInt8(9)];
  if (header.readUInt8(8) !== DEPTH || channels === undefined) return null;
  // Compression, filter method and interlacing: the app writes none of the others.
  if (header.readUInt8(10) !== 0 || header.readUInt8(11) !== 0 || header.readUInt8(12) !== 0) {
    return null;
  }

  // Every row: a filter's byte, then its pixels. Nothing less, and never more than that.
  const row = 1 + size * channels;
  let rows: Buffer;
  try {
    rows = inflateSync(Buffer.concat(pixels), { maxOutputLength: row * size });
  } catch {
    return null;
  }
  if (rows.length !== row * size) return null;
  for (let at = 0; at < rows.length; at += row) {
    if ((rows[at] ?? FILTERS) >= FILTERS) return null;
  }
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    // Packed again, so nothing can ride along behind the pixels.
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A chunk whose name starts with a capital is one a reader must understand to show the image. */
function isCritical(type: string): boolean {
  const first = type.charCodeAt(0);
  return first >= 0x41 && first <= 0x5a;
}
