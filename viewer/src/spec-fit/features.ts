// Stage: sample each shot's paint pixels and build the network's inputs and targets.
import { availableParallelism } from "node:os";

import { GAMMA } from "../core/scene.ts";
import { decodeImage } from "../core/image.ts";
import { loadMesh, viewGeometry } from "./geometry.ts";
import { erode, type Affine, type FloatImage, warpBilinear } from "./warp.ts";

export interface PairData {
  spec: [number, number, number, number];
  /** One row per pixel: 18 inputs. */
  inputs: Float32Array;
  /** One row per pixel: 6 light changes (white RGB, black RGB). */
  targets: Float32Array;
}

export interface ViewOptions {
  captureDir: string;
  shotsDir: string;
  view: string;
  shots: { name: string; spec: [number, number, number, number] }[];
  matrix: Affine;
  seed?: number;
  pixelsPerShot?: number;
}

export const PIXELS_PER_SHOT = 4000;
export const INPUTS = 18;
export const OUTPUTS = 6;

async function loadRgb(path: string) {
  try {
    return await decodeImage(new Uint8Array(await Bun.file(path).arrayBuffer()));
  } catch (error) {
    throw new Error(`cannot read ${path}`, { cause: error });
  }
}

function toFloat(image: { width: number; height: number; data: Uint8Array }): FloatImage {
  const data = new Float32Array(image.data.length);
  for (let i = 0; i < data.length; i++) data[i] = image.data[i]! / 255;
  return { width: image.width, height: image.height, data };
}

/** Write one pixel's 18 inputs into `out` at `o`. */
export function fillFeatures(
  out: Float32Array,
  o: number,
  white: ArrayLike<number>,
  wo: number,
  black: ArrayLike<number>,
  bo: number,
  normal: ArrayLike<number>,
  no: number,
  ray: ArrayLike<number>,
  ro: number,
  rotation: ArrayLike<number>,
  rto: number,
  spec: ArrayLike<number>,
) {
  const nx0 = normal[no]!,
    ny0 = normal[no + 1]!,
    nz0 = normal[no + 2]!;
  const rx0 = ray[ro]!,
    ry0 = ray[ro + 1]!,
    rz0 = ray[ro + 2]!;
  const normalLength = Math.max(Math.hypot(nx0, ny0, nz0), 1e-12);
  const rayLength = Math.hypot(rx0, ry0, rz0);
  const dx = rx0 / rayLength,
    dy = ry0 / rayLength,
    dz = rz0 / rayLength;
  let nx = nx0 / normalLength,
    ny = ny0 / normalLength,
    nz = nz0 / normalLength;
  let facing = -(nx * dx + ny * dy + nz * dz);
  if (facing < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
    facing = -facing;
  }
  const reflX = dx + 2 * facing * nx,
    reflY = dy + 2 * facing * ny,
    reflZ = dz + 2 * facing * nz;
  const flat = Math.hypot(rotation[rto + 6]!, rotation[rto + 7]!) || 1;
  const fx = rotation[rto + 6]! / flat,
    fy = rotation[rto + 7]! / flat;
  out[o] = white[wo]!;
  out[o + 1] = white[wo + 1]!;
  out[o + 2] = white[wo + 2]!;
  out[o + 3] = black[bo]!;
  out[o + 4] = black[bo + 1]!;
  out[o + 5] = black[bo + 2]!;
  out[o + 6] = nx * fy - ny * fx;
  out[o + 7] = nx * fx + ny * fy;
  out[o + 8] = nz;
  out[o + 9] = reflX * fy - reflY * fx;
  out[o + 10] = reflX * fx + reflY * fy;
  out[o + 11] = reflZ;
  out[o + 12] = facing;
  out[o + 13] = spec[0]! / 255;
  out[o + 14] = spec[1]! / 255;
  out[o + 15] = spec[2]! / 255;
  out[o + 16] = spec[2]! > 0 ? 1 : 0;
  out[o + 17] = spec[3]! / 255;
}

/** One pixel's inputs, for tests and callers with a few pixels. */
export function pixelFeatures(
  white: ArrayLike<number>,
  black: ArrayLike<number>,
  normal: ArrayLike<number>,
  ray: ArrayLike<number>,
  rotation: ArrayLike<number>,
  spec: ArrayLike<number>,
): Float32Array {
  const out = new Float32Array(INPUTS);
  fillFeatures(out, 0, white, 0, black, 0, normal, 0, ray, 0, rotation, 0, spec);
  return out;
}

/** Sample all of one view's shots, warping the capture through its registration. */
export async function extractView(options: ViewOptions): Promise<PairData[]> {
  const { captureDir, shotsDir, view, shots, matrix, pixelsPerShot = PIXELS_PER_SHOT } = options;
  const random = mulberry32(options.seed ?? 0);
  const [whiteImage, blackImage] = await Promise.all([
    loadRgb(`${captureDir}/${view}/white.png`),
    loadRgb(`${captureDir}/${view}/black.png`),
  ]);
  const sample = await loadRgb(`${shotsDir}/${view}/${shots[0]!.name}-white.png`);
  const size = { width: sample.width, height: sample.height };
  const base = [
    warpBilinear(toFloat(whiteImage), matrix, size.width, size.height),
    warpBilinear(toFloat(blackImage), matrix, size.width, size.height),
  ];
  const mesh = await loadMesh(captureDir);
  const geometry = viewGeometry(mesh, view, matrix, size);
  const pixels = size.width * size.height;

  // Only pixels well inside the paint, away from edges that registration may misplace.
  const painted = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i++) {
    if (!geometry.on[i]) continue;
    const o = i * 3;
    let least = Infinity;
    for (let k = 0; k < 3; k++) {
      const difference = Math.pow(base[0]!.data[o + k]!, GAMMA) - Math.pow(base[1]!.data[o + k]!, GAMMA);
      if (difference < least) least = difference;
    }
    if (least > 0.05) painted[i] = 1;
  }
  const inside = erode(painted, size.width, size.height);
  const where: number[] = [];
  for (let i = 0; i < pixels; i++) if (inside[i]) where.push(i);
  if (!where.length) throw new Error(`no painted pixels in ${view}`);

  const pairs: PairData[] = [];
  for (let s = 0; s < shots.length; s++) {
    const shot = shots[s]!;
    const [shotWhite, shotBlack] = await Promise.all([
      loadRgb(`${shotsDir}/${view}/${shot.name}-white.png`),
      loadRgb(`${shotsDir}/${view}/${shot.name}-black.png`),
    ]);
    const inputs = new Float32Array(pixelsPerShot * INPUTS);
    const targets = new Float32Array(pixelsPerShot * OUTPUTS);
    const picked = new Int32Array(pixelsPerShot);
    for (let k = 0; k < pixelsPerShot; k++) picked[k] = where[Math.floor(random() * where.length)]!;
    for (let k = 0; k < pixelsPerShot; k++) {
      const at = picked[k]!;
      const o = k * INPUTS;
      const baseAt = at * 3;
      fillFeatures(
        inputs,
        o,
        base[0]!.data,
        baseAt,
        base[1]!.data,
        baseAt,
        geometry.normal,
        baseAt,
        geometry.rays,
        baseAt,
        geometry.rotation,
        0,
        shot.spec,
      );
      const targetAt = k * OUTPUTS;
      for (let c = 0; c < 3; c++) {
        targets[targetAt + c] = shotWhite.data[baseAt + c]! / 255 - base[0]!.data[baseAt + c]!;
        targets[targetAt + 3 + c] = shotBlack.data[baseAt + c]! / 255 - base[1]!.data[baseAt + c]!;
      }
    }
    pairs.push({ spec: shot.spec, inputs, targets });
  }
  return pairs;
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ViewPairs {
  view: string;
  pairs: PairData[];
}

/** Extract every view's pairs in parallel workers. */
export async function extractAllViews(
  dataset: {
    captureDir: string;
    shotsDir: string;
    views: {
      view: string;
      shots: { name: string; spec: [number, number, number, number] }[];
    }[];
  },
  matrices: Map<string, Affine>,
  seed = 0,
): Promise<ViewPairs[]> {
  const url = new URL("./view-worker.ts", import.meta.url);
  const results: ViewPairs[] = new Array(dataset.views.length);
  let next = 0;
  const run = (index: number) => {
    const view = dataset.views[index]!;
    return new Promise<ViewPairs>((resolve, reject) => {
      const worker = new Worker(url, { type: "module" });
      worker.onmessage = (event) => {
        worker.terminate();
        const message = event.data as { pairs?: PairData[]; error?: string };
        if (message.error) reject(new Error(`view ${view.view}: ${message.error}`));
        else resolve({ view: view.view, pairs: message.pairs! });
      };
      worker.onerror = (error) => {
        worker.terminate();
        reject(new Error(`view ${view.view}: ${error.message}`));
      };
      worker.postMessage({
        captureDir: dataset.captureDir,
        shotsDir: dataset.shotsDir,
        view: view.view,
        shots: view.shots,
        matrix: matrices.get(view.view),
        seed: seed + index * 1009,
      });
    });
  };
  const limit = Math.max(1, Math.min(4, availableParallelism() - 1));
  await Promise.all(
    Array.from({ length: Math.min(limit, dataset.views.length) }, async () => {
      while (next < dataset.views.length) {
        const index = next++;
        results[index] = await run(index);
      }
    }),
  );
  return results;
}
