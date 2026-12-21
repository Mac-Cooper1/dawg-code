/**
 * Phase 6, milestone 16: the menu bar item's picture, drawn here from a few shapes: a dog's head
 * with floppy ears, its eyes and nose cut out, and a dot at its corner while a run works. dawg-code's
 * own drawing, copied from no one.
 *
 * It is a template image: black, with only its alpha meaning anything, so macOS colours it for a
 * light or dark menu bar, and for the item being clicked. Drawn at 18 by 18 points, at one and two
 * pixels a point, four by four samples a pixel for smooth edges. Pixels are BGRA, as
 * `nativeImage.createFromBuffer` takes them.
 */

export const TRAY_POINTS = 18;

export interface TrayBitmap {
  width: number;
  height: number;
  scaleFactor: number;
  /** BGRA, top row first. */
  pixels: Buffer;
}

interface Ellipse {
  x: number;
  y: number;
  rx: number;
  ry: number;
  /** Turned this many radians, clockwise. */
  turn?: number;
}

function inside(e: Ellipse, x: number, y: number): boolean {
  const dx = x - e.x;
  const dy = y - e.y;
  const cos = Math.cos(e.turn ?? 0);
  const sin = Math.sin(e.turn ?? 0);
  const u = dx * cos + dy * sin;
  const v = -dx * sin + dy * cos;
  return (u * u) / (e.rx * e.rx) + (v * v) / (e.ry * e.ry) <= 1;
}

/** In points, on the 18-point square. */
const HEAD: Ellipse = { x: 9, y: 9.6, rx: 4.6, ry: 5.2 };
/** Floppy: they hang from the top of the head down past the eyes. */
const EARS: readonly Ellipse[] = [
  { x: 3.7, y: 9.4, rx: 1.75, ry: 4.3, turn: 0.28 },
  { x: 14.3, y: 9.4, rx: 1.75, ry: 4.3, turn: -0.28 },
];
const EYES: readonly Ellipse[] = [
  { x: 7.1, y: 9.3, rx: 0.85, ry: 0.95 },
  { x: 10.9, y: 9.3, rx: 0.85, ry: 0.95 },
];
const NOSE: Ellipse = { x: 9, y: 12.4, rx: 1.4, ry: 1 };
/** A gap around the dot, so it stands apart from the head. */
const DOT_GAP: Ellipse = { x: 14.6, y: 14.6, rx: 3.4, ry: 3.4 };
const DOT: Ellipse = { x: 14.6, y: 14.6, rx: 2.3, ry: 2.3 };

/** Whether a point of the square is drawn. */
export function drawn(x: number, y: number, busy: boolean): boolean {
  if (busy && inside(DOT, x, y)) return true;
  if (busy && inside(DOT_GAP, x, y)) return false;
  const shape = inside(HEAD, x, y) || EARS.some((ear) => inside(ear, x, y));
  if (!shape) return false;
  // The eyes and the nose are holes in the head.
  return !EYES.some((eye) => inside(eye, x, y)) && !inside(NOSE, x, y);
}

const SAMPLES = 4;

export function trayBitmap(scaleFactor: 1 | 2, busy: boolean): TrayBitmap {
  const size = TRAY_POINTS * scaleFactor;
  const pixels = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      let covered = 0;
      for (let sy = 0; sy < SAMPLES; sy += 1) {
        for (let sx = 0; sx < SAMPLES; sx += 1) {
          const x = (column + (sx + 0.5) / SAMPLES) / scaleFactor;
          const y = (row + (sy + 0.5) / SAMPLES) / scaleFactor;
          if (drawn(x, y, busy)) covered += 1;
        }
      }
      // Black, with the coverage as alpha (premultiplied: black stays zero).
      pixels[(row * size + column) * 4 + 3] = Math.round((covered / (SAMPLES * SAMPLES)) * 255);
    }
  }
  return { width: size, height: size, scaleFactor, pixels };
}
