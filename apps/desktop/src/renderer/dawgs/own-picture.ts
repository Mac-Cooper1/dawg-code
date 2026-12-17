/**
 * A picture of the person's own for a dawg (Phase 6, milestone 4): a PNG or a JPEG, never an SVG,
 * cut square from its middle, scaled to 256 pixels and drawn again as a PNG. Only that drawing
 * leaves here: not the file, its name, or anything it carried beside the picture (where a photo was
 * taken, a thumbnail). The engine checks it once more before it keeps it.
 */
import { DAWG_IMAGE_PIXELS } from "@dawg/protocol";
import { base64Of, canvasOf, MAX_IMAGE_BYTES } from "../composer/images.ts";
import { WORDS } from "./words.ts";

/** For the file picker's `accept`. */
export const PICTURE_ACCEPT = "image/png,image/jpeg";

/** Why a file was not taken, as a sentence for the form. */
export class PictureRefused extends Error {
  override name = "PictureRefused";
}

/** How the two kinds begin. What a file calls itself counts for nothing. */
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];

/** The most pixels on a side decoded: past that, a small file can still take a great deal. */
export const MAX_PICTURE_SIDE = 8192;

type Kind = "image/png" | "image/jpeg";

function kindOf(bytes: Uint8Array): Kind | null {
  const begins = (head: readonly number[]) => head.every((byte, index) => bytes[index] === byte);
  return begins(PNG) ? "image/png" : begins(JPEG) ? "image/jpeg" : null;
}

const u16 = (bytes: Uint8Array, at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
const u32 = (bytes: Uint8Array, at: number) => u16(bytes, at) * 65_536 + u16(bytes, at + 2);

/**
 * The picture's size as its header gives it, read before anything decodes it. Null when the header
 * cannot be read: a PNG's IHDR comes first, a JPEG's frame header after its other segments.
 */
export function sizeOf(bytes: Uint8Array, kind: Kind): { width: number; height: number } | null {
  if (kind === "image/png") {
    const ihdr = String.fromCharCode(...bytes.subarray(12, 16));
    return bytes.length < 24 || ihdr !== "IHDR"
      ? null
      : { width: u32(bytes, 16), height: u32(bytes, 20) };
  }
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1] ?? 0;
    // Fill bytes, and markers that stand alone.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // A start of frame (any but the three that are not): height, then width.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) return null;
      return { width: u16(bytes, at + 7), height: u16(bytes, at + 5) };
    }
    // The pixels begin, or the file ends, before any frame says its size.
    if (marker === 0xda || marker === 0xd9) return null;
    at += 2 + u16(bytes, at + 2);
  }
  return null;
}

/** The picture in base64, as `dawg.setPicture` takes it. Rejects with `PictureRefused`. */
export async function preparePicture(file: Blob): Promise<string> {
  if (file.size > MAX_IMAGE_BYTES) throw new PictureRefused(WORDS.pictureTooLarge);
  const bytes = await file
    .arrayBuffer()
    .then((buffer) => new Uint8Array(buffer))
    .catch(() => null);
  const type = bytes === null ? null : kindOf(bytes);
  if (bytes === null || type === null) throw new PictureRefused(WORDS.pictureKinds);
  // Its size from its header, before anything decodes it.
  const size = sizeOf(bytes, type);
  if (size === null || size.width === 0 || size.height === 0) {
    throw new PictureRefused(WORDS.pictureBroken);
  }
  if (size.width > MAX_PICTURE_SIDE || size.height > MAX_PICTURE_SIDE) {
    throw new PictureRefused(WORDS.pictureTooWide);
  }
  let bitmap: ImageBitmap;
  try {
    // Named by what it is, so the browser decodes it as that and nothing else.
    bitmap = await createImageBitmap(new Blob([bytes], { type }));
  } catch {
    throw new PictureRefused(WORDS.pictureBroken);
  }
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = canvasOf(DAWG_IMAGE_PIXELS, DAWG_IMAGE_PIXELS);
    canvas.context.imageSmoothingQuality = "high";
    canvas.context.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      DAWG_IMAGE_PIXELS,
      DAWG_IMAGE_PIXELS,
    );
    return await base64Of(await canvas.encode("image/png"));
  } catch {
    throw new PictureRefused(WORDS.pictureBroken);
  } finally {
    bitmap.close();
  }
}
