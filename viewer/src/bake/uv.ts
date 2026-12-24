// Stage: read a view's stripe paints and decode them into paint coordinates.
import { join } from "node:path";

import { decodePng, type Picture } from "../capture/image";
import { PAINT_NAMES } from "../capture/paints";
import { decodeCells, GRID } from "../mesh/read";

export const SMOOTH_RADIUS = 5; // pixels
export const SMOOTH_RANGE = 2.5 / 2 ** 8; // larger UV differences are treated as panel edges

export type PaintPictures = Map<string, Picture>;

export async function loadPaints(captures: string, name: string): Promise<PaintPictures> {
  const pictures: PaintPictures = new Map();
  for (const paint of PAINT_NAMES) {
    pictures.set(paint, decodePng(await Bun.file(join(captures, name, `${paint}.png`)).bytes()));
  }
  return pictures;
}

export interface DecodedUv {
  uv: Float32Array;
  valid: Uint8Array;
  width: number;
  height: number;
}

/** Per pixel paint coordinates (stripe centers, 0-1, origin top left) and validity. */
export function decodeUv(pictures: PaintPictures): DecodedUv {
  const { width, height } = pictures.get("black")!;
  const cells = decodeCells(pictures);
  const uv = new Float32Array(cells.length * 2);
  const valid = new Uint8Array(cells.length);
  // Invalid pixels keep their decoded stripe values too: the gradient fit and its outline
  // read them along panel edges, as the Python decoder did before discarding the mask.
  const white = pictures.get("white")!.data;
  const black = pictures.get("black")!.data;
  const codes = PAINT_NAMES.filter((name) => name.startsWith("code")).map((name) => pictures.get(name)!.data);
  for (let i = 0; i < cells.length; i++) {
    let cell = cells[i]!;
    if (cell >= 0) {
      valid[i] = 1;
    } else {
      let u = 0;
      let v = 0;
      const at = i * 3;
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
      cell = v * GRID + u;
    }
    uv[i * 2] = ((cell % GRID) + 0.5) / GRID;
    uv[i * 2 + 1] = (((cell / GRID) | 0) + 0.5) / GRID;
  }
  return { uv, valid, width, height };
}

/** Average out stripe quantization without blending across panel edges. */
export function smoothUv(uv: Float32Array, valid: Uint8Array, width: number, height: number): Float32Array {
  let top = -1;
  let bottom = -1;
  let left = width;
  let right = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (!valid[row + x]) continue;
      if (top < 0) top = y;
      bottom = y + 1;
      if (x < left) left = x;
      if (x + 1 > right) right = x + 1;
    }
  }
  const whole = uv.slice();
  if (top < 0) return whole;
  const w = right - left;
  const h = bottom - top;
  const totalU = new Float32Array(w * h);
  const totalV = new Float32Array(w * h);
  const count = new Float32Array(w * h);
  const sourceU = new Float32Array(w * h);
  const sourceV = new Float32Array(w * h);
  const sourceValid = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const from = (top + y) * width + left + x;
      const to = y * w + x;
      sourceU[to] = uv[from * 2]!;
      sourceV[to] = uv[from * 2 + 1]!;
      sourceValid[to] = valid[from]!;
    }
  }
  for (let dy = -SMOOTH_RADIUS; dy <= SMOOTH_RADIUS; dy++) {
    const y0 = Math.max(0, -dy);
    const y1 = Math.min(h, h - dy);
    for (let dx = -SMOOTH_RADIUS; dx <= SMOOTH_RADIUS; dx++) {
      const x0 = Math.max(0, -dx);
      const x1 = Math.min(w, w - dx);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const to = y * w + x;
          if (!sourceValid[to]) continue;
          const near = to + dy * w + dx;
          if (!sourceValid[near]) continue;
          if (
            Math.abs(sourceU[near]! - sourceU[to]!) <= SMOOTH_RANGE &&
            Math.abs(sourceV[near]! - sourceV[to]!) <= SMOOTH_RANGE
          ) {
            totalU[to]! += sourceU[near]!;
            totalV[to]! += sourceV[near]!;
            count[to]! += 1;
          }
        }
      }
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const from = y * w + x;
      if (!sourceValid[from]) continue;
      const to = (top + y) * width + left + x;
      const divisor = Math.max(count[from]!, 1);
      whole[to * 2] = totalU[from]! / divisor;
      whole[to * 2 + 1] = totalV[from]! / divisor;
    }
  }
  return whole;
}
