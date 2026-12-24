// Stages: report a model's error and write it in the viewer's format.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { INPUTS, OUTPUTS } from "./features.ts";
import type { SpecModel } from "./train.ts";

export interface Scratch {
  normalized: Float32Array;
  hidden1: Float32Array;
  hidden2: Float32Array;
}

export const scratch = (): Scratch => ({
  normalized: new Float32Array(INPUTS),
  hidden1: new Float32Array(32),
  hidden2: new Float32Array(32),
});

/** Predicted light change for one input row. */
export function predictRow(model: SpecModel, input: Float32Array, offset: number, out: Float32Array, work = scratch()) {
  const { mean, spread, weights, biases } = model;
  const { normalized, hidden1, hidden2 } = work;
  for (let i = 0; i < INPUTS; i++) normalized[i] = (input[offset + i]! - mean[i]!) / spread[i]!;
  const w0 = weights[0]!,
    w1 = weights[1]!,
    w2 = weights[2]!;
  for (let j = 0; j < 32; j++) hidden1[j] = biases[0]![j]!;
  for (let i = 0; i < 32; i++) hidden2[i] = biases[1]![i]!;
  for (let i = 0; i < INPUTS; i++) {
    const value = normalized[i]!;
    for (let j = 0; j < 32; j++) hidden1[j] += value * w0[i * 32 + j]!;
  }
  for (let j = 0; j < 32; j++) if (hidden1[j]! < 0) hidden1[j] = 0;
  for (let i = 0; i < 32; i++) {
    const value = hidden1[i]!;
    for (let j = 0; j < 32; j++) hidden2[j] += value * w1[i * 32 + j]!;
  }
  for (let j = 0; j < 32; j++) if (hidden2[j]! < 0) hidden2[j] = 0;
  for (let j = 0; j < OUTPUTS; j++) {
    let value = biases[2]![j]!;
    for (let i = 0; i < 32; i++) value += hidden2[i]! * w2[i * OUTPUTS + j]!;
    out[j] = value;
  }
}

export interface ErrorReport {
  fitted: number;
  ignored: number;
}

/** Mean error in 8-bit levels, against leaving the light as it is. */
export function errorReport(
  model: SpecModel,
  pairs: { inputs: Float32Array; targets: Float32Array }[],
): ErrorReport | undefined {
  if (!pairs.length) return undefined;
  const prediction = new Float32Array(OUTPUTS);
  const work = scratch();
  let fitted = 0;
  let ignored = 0;
  for (const { inputs, targets } of pairs) {
    const rows = targets.length / OUTPUTS;
    let pairFitted = 0;
    let pairIgnored = 0;
    for (let row = 0; row < rows; row++) {
      predictRow(model, inputs, row * INPUTS, prediction, work);
      const target = row * OUTPUTS;
      for (let j = 0; j < OUTPUTS; j++) {
        pairFitted += Math.abs(prediction[j]! - targets[target + j]!);
        pairIgnored += Math.abs(targets[target + j]!);
      }
    }
    fitted += pairFitted / (rows * OUTPUTS);
    ignored += pairIgnored / (rows * OUTPUTS);
  }
  return { fitted: (fitted / pairs.length) * 255, ignored: (ignored / pairs.length) * 255 };
}

export interface ViewerLayer {
  inputs: number;
  outputs: number;
  /** Base64 of little-endian float32: weight rows, then a bias row. */
  data: string;
}

export interface ViewerModel {
  layers: ViewerLayer[];
}

function encodeLayer(weights: Float32Array, biases: Float32Array): ViewerLayer {
  const outputs = biases.length;
  const inputs = weights.length / outputs;
  const bytes = new Uint8Array((inputs + 1) * outputs * 4);
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (let i = 0; i < inputs; i++)
    for (let j = 0; j < outputs; j++) {
      view.setFloat32(at, weights[i * outputs + j]!, true);
      at += 4;
    }
  for (let j = 0; j < outputs; j++) {
    view.setFloat32(at, biases[j]!, true);
    at += 4;
  }
  return { inputs, outputs, data: Buffer.from(bytes).toString("base64") };
}

/** Fold input scaling into the first layer, so the viewer only multiplies and adds. */
export function viewerModel(model: SpecModel): ViewerModel {
  const { mean, spread, weights, biases } = model;
  const outputs = biases[0]!.length;
  const inputs = weights[0]!.length / outputs;
  const w0 = weights[0]!;
  const b0 = biases[0]!;
  const foldedWeights = new Float32Array(w0.length);
  for (let i = 0; i < inputs; i++)
    for (let j = 0; j < outputs; j++) foldedWeights[i * outputs + j] = w0[i * outputs + j]! / spread[i]!;
  const foldedBiases = new Float32Array(b0.length);
  for (let j = 0; j < outputs; j++) {
    let value = b0[j]!;
    for (let i = 0; i < inputs; i++) value -= (mean[i]! / spread[i]!) * w0[i * outputs + j]!;
    foldedBiases[j] = value;
  }
  const layers = [encodeLayer(foldedWeights, foldedBiases)];
  for (let l = 1; l < weights.length; l++) layers.push(encodeLayer(weights[l]!, biases[l]!));
  return { layers };
}

export async function writeModel(model: SpecModel, path: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  await Bun.write(path, `${JSON.stringify(viewerModel(model))}\n`);
}
