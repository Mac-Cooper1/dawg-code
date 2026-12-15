/**
 * Phase 6, milestone 4: a picture of the person's own is measured from its header, and nothing is
 * decoded that is larger than a picture can be on a side.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_PICTURE_SIDE, PictureRefused, preparePicture, sizeOf } from "./own-picture.ts";
import { WORDS } from "./words.ts";

function be32(value: number): number[] {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
}

const bytesOf = (parts: number[][]) => new Uint8Array(parts.flat());

/** A PNG's signature and header: all that is read before decoding. */
function pngHead(width: number, height: number): Uint8Array<ArrayBuffer> {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const header = [8, 6, 0, 0, 0, 0, 0, 0, 0];
  return bytesOf([
    signature,
    be32(13),
    [0x49, 0x48, 0x44, 0x52],
    be32(width),
    be32(height),
    header,
  ]);
}

/** A JPEG with an APP1 segment (as a photo's details are) before its frame header. */
function jpegHead(width: number, height: number, frame = 0xc0): Uint8Array<ArrayBuffer> {
  const app1 = [0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66, 0, 0];
  const sof = [
    0xff,
    frame,
    0,
    11,
    8,
    height >> 8,
    height & 255,
    width >> 8,
    width & 255,
    1,
    1,
    17,
    0,
  ];
  return bytesOf([[0xff, 0xd8], app1, [0xff, 0xff], sof, [0xff, 0xda, 0, 2]]);
}

const fileOf = (bytes: Uint8Array<ArrayBuffer>) => new Blob([bytes]);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a picture's size, from its header", () => {
  it("is read from a PNG and from a JPEG, past what comes before the frame", () => {
    expect(sizeOf(pngHead(640, 480), "image/png")).toEqual({ width: 640, height: 480 });
    expect(sizeOf(jpegHead(1200, 900), "image/jpeg")).toEqual({ width: 1200, height: 900 });
    expect(sizeOf(jpegHead(300, 200, 0xc2), "image/jpeg")).toEqual({ width: 300, height: 200 });
  });

  it("is unknown when the header is cut short or out of order", () => {
    expect(sizeOf(pngHead(640, 480).subarray(0, 20), "image/png")).toBeNull();
    expect(sizeOf(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]), "image/jpeg")).toBeNull();
    expect(sizeOf(new Uint8Array([0xff, 0xd8, 0x00, 0x00]), "image/jpeg")).toBeNull();
  });
});

describe("a picture too large on a side", () => {
  it.each([
    ["a PNG", pngHead(MAX_PICTURE_SIDE + 1, 10)],
    ["a tall PNG", pngHead(10, 30_000)],
    ["a JPEG", jpegHead(9000, 9000)],
  ])("is refused before it is decoded: %s", async (_, bytes) => {
    const decode = vi.fn(async () => {
      throw new Error("decoded");
    });
    vi.stubGlobal("createImageBitmap", decode);
    const refusal = await preparePicture(fileOf(bytes)).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(PictureRefused);
    expect((refusal as Error).message).toBe(WORDS.pictureTooWide);
    expect(decode).not.toHaveBeenCalled();
  });

  it("is not a refusal at the limit itself: that one is decoded", async () => {
    const decode = vi.fn(async () => {
      throw new Error("decoded");
    });
    vi.stubGlobal("createImageBitmap", decode);
    const refusal = await preparePicture(fileOf(pngHead(MAX_PICTURE_SIDE, 1))).catch(
      (error: unknown) => error,
    );
    expect(decode).toHaveBeenCalledOnce();
    expect((refusal as Error).message).toBe(WORDS.pictureBroken);
  });
});
