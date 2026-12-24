/**
 * iRacing `.mip` spec maps: BC2 (DXT3) levels from 1x1 up to the full size, each deflated.
 * Red is metallic, green roughness, blue clear coat and alpha the specular mask.
 */
import { deflateRawSync } from "node:zlib";
import { decodeTga } from "@lunapaint/tga-codec";
import type { SpecMap } from "./spec.ts";

export const SPEC_SIZES = [1024, 2048];

const DEFLATE = 0x0b;
const BC2 = 0x0b;

export async function decodeSpec(tga: Uint8Array): Promise<SpecMap> {
  const width = tga[12] | (tga[13] << 8);
  const height = tga[14] | (tga[15] << 8);
  // Checked before decoding, so that a huge file is not expanded in memory.
  if (tga.length <= 18 || width !== height || !SPEC_SIZES.includes(width))
    throw new Error(`a spec map must be a ${SPEC_SIZES.join(" or ")} pixel square TGA`);
  const { image } = await decodeTga(tga);
  return { width, height, data: image.data as Uint8Array };
}

export async function specToMip(tga: Uint8Array): Promise<Uint8Array> {
  return encodeMip(await decodeSpec(tga));
}

export function encodeMip(image: SpecMap): Uint8Array {
  const levels = [image];
  while (levels[0].width > 1) levels.unshift(halve(levels[0]));

  // Version 13, as the sim writes now. Downloaded files have the older version 10 header, which holds no size.
  const header = Buffer.alloc(64);
  header.set([13, 0, BC2, 3]);
  header.writeUInt32LE(image.width, 8);
  header.writeUInt32LE(image.height, 12);
  header.writeUInt32LE(1, 16);
  header[23] = 0xff;
  header.writeUInt32LE(levels.length, 24);
  header.writeFloatLE(0.9, 32);
  header.writeUInt32LE(1, 40);
  for (const at of [52, 56, 60]) header.writeFloatLE(-1, at);
  return Buffer.concat([header, ...levels.map(chunk)]);
}

function chunk(level: SpecMap): Buffer {
  const data = deflateRawSync(compressBc2(level));
  const padded = (data.length + 3) & ~3;
  const out = Buffer.alloc(12 + 40 + padded, " ");
  out.write("PAMB", 0);
  out.writeUInt32LE(0, 4);
  out.writeUInt32LE(40 + padded, 8);
  out.write("DHMB", 12);
  out.writeUInt32LE(0, 16);
  out.writeUInt32LE(14, 20);
  out[24] = BC2;
  out.writeUInt32LE(level.width, 25);
  out.writeUInt32LE(level.height, 29);
  out.writeUInt32LE(Math.max(level.width, 4), 33);
  out[37] = DEFLATE;
  out.write("  ATAD", 38);
  out.writeUInt32LE(0, 44);
  out.writeUInt32LE(data.length, 48);
  out.set(data, 52);
  return out;
}

/** Box filter to half the size. */
function halve({ width, data }: SpecMap): SpecMap {
  const size = width / 2;
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const from = (y * width + x) * 8;
      for (let c = 0; c < 4; c++)
        out[(y * size + x) * 4 + c] =
          (data[from + c] + data[from + 4 + c] + data[from + width * 4 + c] + data[from + width * 4 + 4 + c] + 2) >> 2;
    }
  return { width: size, height: size, data: out };
}

function compressBc2({ width, height, data }: SpecMap): Uint8Array {
  const across = Math.ceil(width / 4);
  const out = new Uint8Array(across * Math.ceil(height / 4) * 16);
  const block = new Uint8Array(64);
  for (let at = 0; at < out.length; at += 16) {
    const left = ((at / 16) % across) * 4;
    const top = Math.floor(at / 16 / across) * 4;
    for (let i = 0; i < 16; i++) {
      // Levels under 4 pixels repeat their edge to fill a block.
      const x = Math.min(left + (i & 3), width - 1);
      const y = Math.min(top + (i >> 2), height - 1);
      const from = (y * width + x) * 4;
      for (let c = 0; c < 4; c++) block[i * 4 + c] = data[from + c];
    }
    alphaBlock(block, out.subarray(at, at + 8));
    colorBlock(block, out.subarray(at + 8, at + 16));
  }
  return out;
}

/** Sixteen explicit 4-bit alphas, the first pixel lowest; the top bits of each, as the sim takes them. */
function alphaBlock(block: Uint8Array, out: Uint8Array): void {
  for (let i = 0; i < 8; i++) out[i] = (block[i * 8 + 3] >> 4) | (block[i * 8 + 7] & 0xf0);
}

const to565 = (r: number, g: number, b: number) =>
  (clamp((r * 31) / 255, 31) << 11) | (clamp((g * 63) / 255, 63) << 5) | clamp((b * 31) / 255, 31);
const clamp = (value: number, max: number) => Math.max(0, Math.min(max, Math.round(value)));
const from565 = (c: number) => [
  ((c >> 11) << 3) | (c >> 13),
  (((c >> 5) & 63) << 2) | ((c >> 9) & 3),
  ((c & 31) << 3) | ((c >> 2) & 7),
];
/** How much of the first endpoint each index stands for. */
const WEIGHTS = [1, 0, 2 / 3, 1 / 3];

/** The nearest of the four colors between two endpoints, for every pixel, and the total squared error. */
function match(block: Uint8Array, c0: number, c1: number) {
  const a = from565(c0),
    b = from565(c1);
  const palette = WEIGHTS.map((w) => a.map((value, c) => value * w + b[c] * (1 - w)));
  let bits = 0,
    error = 0;
  for (let i = 0; i < 16; i++) {
    let best = 0,
      distance = Infinity;
    for (let k = 0; k < 4; k++) {
      const [r, g, bl] = palette[k];
      const d = (block[i * 4] - r) ** 2 + (block[i * 4 + 1] - g) ** 2 + (block[i * 4 + 2] - bl) ** 2;
      if (d < distance) [best, distance] = [k, d];
    }
    bits |= best << (i * 2);
    error += distance;
  }
  return { c0, c1, bits: bits >>> 0, error };
}

/**
 * Endpoints from the two pixels farthest apart along the block's main axis, then refitted by least squares.
 * The channels are unrelated data here, so no perceptual weighting.
 */
function colorBlock(block: Uint8Array, out: Uint8Array): void {
  const mean = [0, 0, 0];
  for (let i = 0; i < 64; i += 4) for (let c = 0; c < 3; c++) mean[c] += block[i + c] / 16;
  const spread = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 64; i += 4)
    for (let r = 0; r < 3; r++)
      for (let c = 0; c < 3; c++) spread[r * 3 + c] += (block[i + r] - mean[r]) * (block[i + c] - mean[c]);
  // Power iteration, starting along the channel that varies most.
  const widest = [0, 1, 2].reduce((best, c) => (spread[c * 4] > spread[best * 4] ? c : best), 0);
  let axis = [0, 1, 2].map((c) => spread[widest * 3 + c]);
  for (let step = 0; step < 4; step++) {
    const next = [0, 1, 2].map(
      (r) => spread[r * 3] * axis[0] + spread[r * 3 + 1] * axis[1] + spread[r * 3 + 2] * axis[2],
    );
    const length = Math.hypot(...next);
    if (!length) break;
    axis = next.map((v) => v / length);
  }
  let first = 0,
    last = 0,
    low = Infinity,
    high = -Infinity;
  for (let i = 0; i < 64; i += 4) {
    const along = block[i] * axis[0] + block[i + 1] * axis[1] + block[i + 2] * axis[2];
    if (along > high) [high, first] = [along, i];
    if (along < low) [low, last] = [along, i];
  }
  const at = (i: number) => to565(block[i], block[i + 1], block[i + 2]);
  let best = match(block, at(first), at(last));

  if (best.error) {
    let aa = 0,
      ab = 0,
      bb = 0;
    const ax = [0, 0, 0],
      bx = [0, 0, 0];
    for (let i = 0; i < 16; i++) {
      const a = WEIGHTS[(best.bits >>> (i * 2)) & 3],
        b = 1 - a;
      aa += a * a;
      ab += a * b;
      bb += b * b;
      for (let c = 0; c < 3; c++) {
        ax[c] += a * block[i * 4 + c];
        bx[c] += b * block[i * 4 + c];
      }
    }
    const determinant = aa * bb - ab * ab;
    if (determinant > 1e-6) {
      const solve = (p: number[], q: number[], pp: number) =>
        [0, 1, 2].map((c) => (p[c] * pp - q[c] * ab) / determinant) as [number, number, number];
      const refitted = match(block, to565(...solve(ax, bx, bb)), to565(...solve(bx, ax, aa)));
      if (refitted.error < best.error) best = refitted;
    }
  }
  out.set([
    best.c0 & 255,
    best.c0 >> 8,
    best.c1 & 255,
    best.c1 >> 8,
    best.bits & 255,
    (best.bits >> 8) & 255,
    (best.bits >> 16) & 255,
    best.bits >>> 24,
  ]);
}
