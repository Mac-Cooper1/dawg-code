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

async function kindOf(file: Blob): Promise<"image/png" | "image/jpeg" | null> {
  const head = new Uint8Array(await file.slice(0, PNG.length).arrayBuffer());
  const begins = (bytes: readonly number[]) => bytes.every((byte, index) => head[index] === byte);
  return begins(PNG) ? "image/png" : begins(JPEG) ? "image/jpeg" : null;
}

/** The picture in base64, as `dawg.setPicture` takes it. Rejects with `PictureRefused`. */
export async function preparePicture(file: Blob): Promise<string> {
  if (file.size > MAX_IMAGE_BYTES) throw new PictureRefused(WORDS.pictureTooLarge);
  const type = await kindOf(file).catch(() => null);
  if (type === null) throw new PictureRefused(WORDS.pictureKinds);
  let bitmap: ImageBitmap;
  try {
    // Named by what it is, so the browser decodes it as that and nothing else.
    bitmap = await createImageBitmap(new Blob([file], { type }));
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
