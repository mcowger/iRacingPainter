// Stage: register a capture view onto the shot of the same view, a similarity transform.
import { extractFeatures, type Features } from "colmap-wasm";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

import { decodeImage } from "../core/image.ts";
import type { Affine } from "./warp.ts";

export interface Pixels {
  width: number;
  height: number;
  /** RGB, row-major. */
  data: Uint8Array | Uint8ClampedArray;
}

interface KeypointPair {
  i: number;
  j: number;
}

/**
 * COLMAP's SIFT extractor, with the browser globals its worker expects supplied by a preload.
 * Images are passed as raw RGB pixels, so nothing is decoded again inside the worker.
 */
export async function siftFeatures(images: Pixels[], workers = extractionWorkers()): Promise<Features[]> {
  const globals = fileURLToPath(new URL("./worker-globals.ts", import.meta.url));
  const WorkerClass = globalThis.Worker;
  class FeatureWorker extends WorkerClass {
    constructor(url: string | URL, options: WorkerOptions = {}) {
      super(url, { ...options, preload: [globals] });
    }
  }
  (globalThis as { Worker: typeof Worker }).Worker = FeatureWorker as unknown as typeof Worker;
  try {
    return await extractFeatures(
      images.map((data, i) => ({ name: `image${i}`, data: { ...data } as unknown as Blob })),
      { workers },
    );
  } finally {
    (globalThis as { Worker: typeof Worker }).Worker = WorkerClass;
  }
}

export function extractionWorkers(): number {
  return Math.max(1, Math.min(4, availableParallelism() - 1));
}

/** Match descriptors from A to B with Lowe's ratio test, then fit the similarity robustly. */
export function registerPair(a: Features, b: Features): Affine {
  const good = matchDescriptors(a, b);
  if (good.length < 2) throw new Error(`only ${good.length} matches between images`);
  return ransacSimilarity(good, a.keypoints, b.keypoints, 1);
}

function matchDescriptors(a: Features, b: Features, ratio = 0.75): KeypointPair[] {
  if (a.count === 0 || b.count === 0) return [];
  const d = 128;
  const ad = a.descriptors,
    bd = b.descriptors;
  const good: KeypointPair[] = [];
  const limit = ratio * ratio;
  for (let i = 0; i < a.count; i++) {
    const ai = i * d;
    let best = 0xffffffff,
      second = 0xffffffff,
      at = -1;
    for (let j = 0; j < b.count; j++) {
      const bj = j * d;
      let sum = 0;
      for (let k = 0; k < d; k++) {
        const diff = ad[ai + k]! - bd[bj + k]!;
        sum += diff * diff;
      }
      if (sum < best) {
        second = best;
        best = sum;
        at = j;
      } else if (sum < second) second = sum;
    }
    if (best < limit * second) good.push({ i, j: at });
  }
  return good;
}

/** Least-squares similarity: q = [a*x - b*y + tx, b*x + a*y + ty]. */
function fitSimilarity(pairs: number[][]): Affine {
  let pMeanX = 0,
    pMeanY = 0,
    qMeanX = 0,
    qMeanY = 0;
  for (const [px, py, qx, qy] of pairs) {
    pMeanX += px!;
    pMeanY += py!;
    qMeanX += qx!;
    qMeanY += qy!;
  }
  const n = pairs.length;
  pMeanX /= n;
  pMeanY /= n;
  qMeanX /= n;
  qMeanY /= n;
  let denominator = 0,
    real = 0,
    imaginary = 0;
  for (const [px, py, qx, qy] of pairs) {
    const x = px! - pMeanX,
      y = py! - pMeanY,
      u = qx! - qMeanX,
      v = qy! - qMeanY;
    denominator += x * x + y * y;
    real += x * u + y * v;
    imaginary += x * v - y * u;
  }
  if (denominator < 1e-12) return [NaN, NaN, NaN, NaN, NaN, NaN];
  const a = real / denominator,
    b = imaginary / denominator;
  return [a, -b, qMeanX - (a * pMeanX - b * pMeanY), b, a, qMeanY - (b * pMeanX + a * pMeanY)];
}

const random = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
};

function ransacSimilarity(good: KeypointPair[], kpA: Float32Array, kpB: Float32Array, threshold: number): Affine {
  const next = random(1);
  const limit = threshold * threshold;
  let bestInliers: number[] = [];
  let bestError = Infinity;
  for (let iteration = 0; iteration < 4000; iteration++) {
    const i1 = Math.floor(next() * good.length);
    const i2 = Math.floor(next() * good.length);
    if (i1 === i2) continue;
    const g1 = good[i1]!,
      g2 = good[i2]!;
    const matrix = fitSimilarity([
      [kpA[g1.i * 6]!, kpA[g1.i * 6 + 1]!, kpB[g1.j * 6]!, kpB[g1.j * 6 + 1]!],
      [kpA[g2.i * 6]!, kpA[g2.i * 6 + 1]!, kpB[g2.j * 6]!, kpB[g2.j * 6 + 1]!],
    ]);
    if (!Number.isFinite(matrix[0])) continue;
    const inliers: number[] = [];
    let error = 0;
    for (let k = 0; k < good.length; k++) {
      const g = good[k]!;
      const x = kpA[g.i * 6]!,
        y = kpA[g.i * 6 + 1]!;
      const dx = matrix[0] * x + matrix[1] * y + matrix[2] - kpB[g.j * 6]!;
      const dy = matrix[3] * x + matrix[4] * y + matrix[5] - kpB[g.j * 6 + 1]!;
      const squared = dx * dx + dy * dy;
      if (squared <= limit) {
        inliers.push(k);
        error += squared;
      }
    }
    if (inliers.length > bestInliers.length || (inliers.length === bestInliers.length && error < bestError)) {
      bestInliers = inliers;
      bestError = error;
    }
  }
  if (bestInliers.length < 2) throw new Error("registration failed");
  let matrix: Affine = [NaN, NaN, NaN, NaN, NaN, NaN];
  let inliers = bestInliers;
  for (let round = 0; round < 5; round++) {
    matrix = fitSimilarity(
      inliers.map((k) => {
        const g = good[k]!;
        return [kpA[g.i * 6]!, kpA[g.i * 6 + 1]!, kpB[g.j * 6]!, kpB[g.j * 6 + 1]!];
      }),
    );
    const refined: number[] = [];
    for (let k = 0; k < good.length; k++) {
      const g = good[k]!;
      const x = kpA[g.i * 6]!,
        y = kpA[g.i * 6 + 1]!;
      const dx = matrix[0] * x + matrix[1] * y + matrix[2] - kpB[g.j * 6]!;
      const dy = matrix[3] * x + matrix[4] * y + matrix[5] - kpB[g.j * 6 + 1]!;
      if (dx * dx + dy * dy <= limit) refined.push(k);
    }
    if (refined.length === inliers.length) break;
    inliers = refined;
  }
  return matrix;
}

/** Register every view of the dataset; the same images are extracted in one worker pool. */
export async function registerViews(
  views: { view: string; captureWhite: string; reference: string }[],
): Promise<Map<string, Affine>> {
  const images: Pixels[] = [];
  for (const view of views) {
    for (const path of [view.captureWhite, view.reference]) {
      try {
        images.push(await decodeImage(new Uint8Array(await Bun.file(path).arrayBuffer())));
      } catch (error) {
        throw new Error(`cannot read ${path}`, { cause: error });
      }
    }
  }
  const features = await siftFeatures(images);
  const matrices = new Map<string, Affine>();
  for (let i = 0; i < views.length; i++) {
    try {
      matrices.set(views[i]!.view, registerPair(features[i * 2]!, features[i * 2 + 1]!));
    } catch (error) {
      throw new Error(`cannot register ${views[i]!.view}: ${(error as Error).message}`, { cause: error });
    }
  }
  return matrices;
}
