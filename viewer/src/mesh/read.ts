// Stage 1, one unit per view: decode the stripe paints into where each paint cell appears.
import { join } from "node:path";

import { decodePng, type Picture } from "../capture/image";
import { PAINT_NAMES } from "../capture/paints";

export const GRID = 256; // paint cells per axis, one per stripe
export const CELLS = GRID * GRID;
const MIN_CONTRAST = 24;
const MIN_CELL_PIXELS = 12; // in a cell and its eight neighbors
const MAX_CELL_FIT = 2.0; // pixels
const MAX_CELL_STEP = 4; // cells between neighboring pixels, beyond which they are on different panels

export interface View {
  name: string;
  orbit: string;
  width: number;
  height: number;
  /** Per pixel, whether the paint shows there. */
  painted: Uint8Array;
  /** x, y of each paint cell's center in the picture, NaN where not seen. */
  cells: Float64Array;
  /** The car painted black, for its outline and shadow. */
  black: Picture;
}

/** Per pixel the paint cell it shows as v * GRID + u, or -1. Pictures are named as PAINT_NAMES. */
export function decodeCells(pictures: Map<string, Picture>): Int32Array {
  const white = pictures.get("white")!.data;
  const black = pictures.get("black")!.data;
  const codes = PAINT_NAMES.filter((name) => name.startsWith("code")).map((name) => pictures.get(name)!.data);
  const cells = new Int32Array(white.length / 3);
  for (let i = 0; i < cells.length; i++) {
    const at = i * 3;
    if (
      white[at]! - black[at]! < MIN_CONTRAST ||
      white[at + 1]! - black[at + 1]! < MIN_CONTRAST ||
      white[at + 2]! - black[at + 2]! < MIN_CONTRAST
    ) {
      cells[i] = -1;
      continue;
    }
    // Gray code bits from the coarsest, alternating u and v, three to a paint.
    let u = 0;
    let v = 0;
    for (let plane = 0; plane < 16; plane++) {
      const channel = at + (plane % 3);
      const on = codes[(plane / 3) | 0]![channel]! * 2 > white[channel]! + black[channel]! ? 1 : 0;
      if (plane & 1) v = (v << 1) | on;
      else u = (u << 1) | on;
    }
    for (let shift = 1; shift < 8; shift *= 2) {
      u ^= u >> shift;
      v ^= v >> shift;
    }
    cells[i] = v * GRID + u;
  }
  return cells;
}

/**
 * The image position of each paint cell's center, from a fit of pixel = affine(cell) over each
 * 3x3 block of cells, for subpixel accuracy.
 */
export function locateCells(cellOf: Int32Array, width: number): Float64Array {
  // Per cell: 1, u, v, uu, uv, vv, x, ux, vx, y, uy, vy, xx + yy, summed over its pixels.
  const TERMS = 13;
  const sums = new Float64Array(CELLS * TERMS);
  const same = (at: number, u: number, v: number) => {
    const other = cellOf[at] ?? -1;
    return (
      other >= 0 && Math.abs((other % GRID) - u) < MAX_CELL_STEP && Math.abs(((other / GRID) | 0) - v) < MAX_CELL_STEP
    );
  };
  for (let i = 0; i < cellOf.length; i++) {
    const cell = cellOf[i]!;
    if (cell < 0) continue;
    const column = i % width;
    const u = cell % GRID;
    const v = (cell / GRID) | 0;
    // Pixels on a panel edge would bend the fit.
    if (!column || column === width - 1 || !same(i - 1, u, v) || !same(i + 1, u, v)) continue;
    if (!same(i - width, u, v) || !same(i + width, u, v)) continue;
    const x = column + 0.5;
    const y = ((i / width) | 0) + 0.5;
    const a = u / GRID; // normalized to keep the fit well conditioned
    const b = v / GRID;
    const terms = [1, a, b, a * a, a * b, b * b, x, a * x, b * x, y, a * y, b * y, x * x + y * y];
    for (let t = 0; t < TERMS; t++) sums[cell * TERMS + t]! += terms[t]!;
  }

  const positions = new Float64Array(CELLS * 2).fill(NaN);
  const block = new Float64Array(TERMS);
  for (let cell = 0; cell < CELLS; cell++) {
    if (sums[cell * TERMS]! < 2) continue;
    const u = cell % GRID;
    const v = (cell / GRID) | 0;
    block.fill(0);
    for (let dv = -1; dv <= 1; dv++) {
      for (let du = -1; du <= 1; du++) {
        if (u + du < 0 || u + du >= GRID || v + dv < 0 || v + dv >= GRID) continue;
        const from = (cell + dv * GRID + du) * TERMS;
        for (let t = 0; t < TERMS; t++) block[t]! += sums[from + t]!;
      }
    }
    const [n, a, b, aa, ab, bb, x, ax, bx, y, ay, by, squares] = block as unknown as number[];
    if (n! < MIN_CELL_PIXELS) continue;
    // Fit around the means: the raw normal equations lose too much precision.
    const suu = aa! - (a! * a!) / n!;
    const svv = bb! - (b! * b!) / n!;
    const suv = ab! - (a! * b!) / n!;
    const det = suu * svv - suv * suv;
    // Pixels in a line of cells cannot be fitted.
    if (!(det > (1e-6 * n! * n!) / GRID ** 4)) continue;
    const slope = (su: number, sv: number) => [(svv * su - suv * sv) / det, (suu * sv - suv * su) / det];
    const sux = ax! - (a! * x!) / n!;
    const svx = bx! - (b! * x!) / n!;
    const suy = ay! - (a! * y!) / n!;
    const svy = by! - (b! * y!) / n!;
    const [xu, xv] = slope(sux, svx);
    const [yu, yv] = slope(suy, svy);
    const residual = squares! - (x! * x! + y! * y!) / n! - (xu! * sux + xv! * svx) - (yu! * suy + yv! * svy);
    if (!(Math.sqrt(Math.max(residual, 0) / n!) < MAX_CELL_FIT)) continue;
    const du = u / GRID - a! / n!;
    const dv = v / GRID - b! / n!;
    positions[cell * 2] = x! / n! + xu! * du + xv! * dv;
    positions[cell * 2 + 1] = y! / n! + yu! * du + yv! * dv;
  }
  return positions;
}

export async function readView(captures: string, name: string): Promise<View> {
  const pictures = new Map<string, Picture>();
  for (const paint of PAINT_NAMES) {
    pictures.set(paint, decodePng(await Bun.file(join(captures, name, `${paint}.png`)).bytes()));
  }
  const black = pictures.get("black")!;
  const { width, height } = black;
  const cellOf = decodeCells(pictures);
  return {
    name,
    orbit: name.split("_")[0]!,
    width,
    height,
    painted: Uint8Array.from(cellOf, (cell) => (cell < 0 ? 0 : 1)),
    cells: locateCells(cellOf, width),
    black,
  };
}
