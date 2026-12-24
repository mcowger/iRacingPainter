import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Features } from "colmap-wasm";

import { decodeLayers } from "../src/core/spec.ts";
import { pixelFeatures, type PairData } from "../src/spec-fit/features.ts";
import { errorReport, predictRow, viewerModel, writeModel } from "../src/spec-fit/model.ts";
import { registerPair } from "../src/spec-fit/register.ts";
import { type SpecModel, train } from "../src/spec-fit/train.ts";
import { warpBilinear } from "../src/spec-fit/warp.ts";

test("pixel features agree with the Python fitter's inputs", () => {
  const actual = pixelFeatures(
    [0.2, 0.4, 0.6],
    [0.1, 0.3, 0.5],
    [0.2, 0.9, 0.3],
    [0.1, -0.2, 0.97],
    [1, 0, 0, 0, 1, 0, 0.6, 0.8, 0],
    [51, 102, 153, 204],
  );
  const expected = [
    0.2, 0.4, 0.6, 0.1, 0.3, 0.5, 0.39194006, -0.86639386, -0.3094264, 0.30731642, -0.33565846, 0.89044374, 0.13573523,
    0.2, 0.4, 0.6, 1, 0.8,
  ];
  for (let i = 0; i < expected.length; i++) expect(actual[i]).toBeCloseTo(expected[i]!, 5);
});

test("affine warping matches OpenCV bilinear sampling and destination size", () => {
  const source = {
    width: 3,
    height: 3,
    data: Float32Array.from({ length: 27 }, (_, i) => i / 3),
  };
  const warped = warpBilinear(source, [1, 0, 0.75, 0, 1, 0.75], 4, 4);
  expect([warped.width, warped.height]).toEqual([4, 4]);
  const expected = [0, 0.0625, 0.3125, 0.375, 0.1875, 1, 2, 2.0625, 0.9375, 4, 5, 4.3125, 1.125, 4.6875, 5.4375, 4.5];
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < 4; x++) expect(warped.data[(y * 4 + x) * 3]).toBeCloseTo(expected[y * 4 + x]!, 5);
});

test("registration recovers a similarity despite outliers", () => {
  const count = 12;
  const keypointsA = new Float32Array(count * 6);
  const keypointsB = new Float32Array(count * 6);
  const descriptorsA = new Uint8Array(count * 128);
  const descriptorsB = new Uint8Array(count * 128);
  const angle = 0.2,
    scale = 0.7,
    a = scale * Math.cos(angle),
    b = scale * Math.sin(angle),
    tx = 12,
    ty = -7;
  let state = 7;
  for (let i = 0; i < count; i++) {
    const x = 40 + i * 17,
      y = 30 + ((i * 29) % 73);
    keypointsA.set([x, y, 1, 0, 0, 1], i * 6);
    keypointsB.set([a * x - b * y + tx, b * x + a * y + ty, a, b, -b, a], i * 6);
    for (let k = 0; k < 128; k++) {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      descriptorsA[i * 128 + k] = state >>> 24;
    }
    descriptorsB.set(descriptorsA.subarray(i * 128, (i + 1) * 128), i * 128);
  }
  // Swap the last two descriptors so one match is wrong and RANSAC must reject it.
  const last = descriptorsB.subarray((count - 1) * 128, count * 128);
  descriptorsB.set(descriptorsB.subarray((count - 2) * 128, (count - 1) * 128), (count - 1) * 128);
  descriptorsB.set(last, (count - 2) * 128);
  const features = (keypoints: Float32Array, descriptors: Uint8Array): Features => ({
    width: 400,
    height: 300,
    count,
    keypoints,
    descriptors,
    colors: new Uint8Array(count * 3),
  });
  const matrix = registerPair(features(keypointsA, descriptorsA), features(keypointsB, descriptorsB));
  expect(matrix[0]).toBeCloseTo(a, 2);
  expect(matrix[1]).toBeCloseTo(-b, 2);
  expect(matrix[3]).toBeCloseTo(b, 2);
  expect(matrix[4]).toBeCloseTo(a, 2);
  expect(matrix[2]).toBeCloseTo(tx, 1);
  expect(matrix[5]).toBeCloseTo(ty, 1);
});

test("written models load through spec.ts and predict the same change", async () => {
  const model: SpecModel = {
    mean: Float32Array.from({ length: 18 }, (_, i) => i * 0.01),
    spread: Float32Array.from({ length: 18 }, (_, i) => 0.5 + i * 0.02),
    weights: [new Float32Array(18 * 32), new Float32Array(32 * 32), new Float32Array(32 * 6)],
    biases: [new Float32Array(32), new Float32Array(32), new Float32Array(6)],
  };
  let state = 3;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296 - 0.5;
  };
  for (const layer of model.weights) for (let i = 0; i < layer.length; i++) layer[i] = random() * 0.4;
  for (const layer of model.biases) for (let i = 0; i < layer.length; i++) layer[i] = random() * 0.1;
  const directory = mkdtempSync(join(tmpdir(), "irpaint-spec-fit-"));
  try {
    const path = join(directory, "model.json");
    await writeModel(model, path);
    const written = JSON.parse(readFileSync(path, "utf8")) as {
      layers: { inputs: number; outputs: number; data: string }[];
    };
    expect(viewerModel(model)).toEqual(written);
    const decoded = decodeLayers(written.layers);
    expect(decoded.map(({ inputs, outputs }) => [inputs, outputs])).toEqual([
      [18, 32],
      [32, 32],
      [32, 8],
    ]);
    const input = Float32Array.from({ length: 18 }, () => random() * 2);
    const expected = new Float32Array(6);
    predictRow(model, input, 0, expected);
    let values = input;
    for (let l = 0; l < decoded.length; l++) {
      const { inputs, outputs, weights } = decoded[l]!;
      const next = new Float32Array(outputs);
      for (let j = 0; j < outputs; j++) next[j] = weights[inputs * outputs + j]!;
      for (let i = 0; i < inputs; i++)
        for (let j = 0; j < outputs; j++) next[j] += values[i]! * weights[i * outputs + j]!;
      if (l < decoded.length - 1) for (let j = 0; j < outputs; j++) next[j] = Math.max(0, next[j]!);
      values = next;
    }
    for (let j = 0; j < 6; j++) expect(values[j]).toBeCloseTo(expected[j]!, 4);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("parallel training reduces error on a small sample", async () => {
  const pairs: PairData[] = [];
  let state = 11;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let s = 0; s < 2; s++) {
    const inputs = new Float32Array(128 * 18);
    const targets = new Float32Array(128 * 6);
    for (let r = 0; r < 128; r++) {
      for (let i = 0; i < 18; i++) inputs[r * 18 + i] = random() * 0.5;
      for (let j = 0; j < 6; j++) targets[r * 6 + j] = 0.08;
    }
    pairs.push({ spec: [0, 128, 64, 255], inputs, targets });
  }
  const model = await train(pairs, { steps: 80, batch: 128, workers: 2, seed: 5 });
  const fitted = errorReport(model, pairs)!;
  expect(fitted.fitted).toBeLessThan(fitted.ignored * 0.8);
});
