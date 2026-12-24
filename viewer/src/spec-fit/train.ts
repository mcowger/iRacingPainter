// Stage: train the small network with Adam, data-parallel across workers.
import { availableParallelism } from "node:os";

import type { PairData } from "./features.ts";
import { BATCH, HIDDEN, INPUTS, LAYERS, OUTPUTS, PARAMETERS, STEPS } from "./network.ts";

export interface SpecModel {
  mean: Float32Array;
  spread: Float32Array;
  weights: Float32Array[];
  biases: Float32Array[];
}

export interface TrainOptions {
  steps?: number;
  batch?: number;
  workers?: number;
  seed?: number;
}

export function trainingWorkers(): number {
  return Math.max(1, Math.min(8, availableParallelism() - 1));
}

function normalRandom(seed: number) {
  const random = mulberry32(seed);
  return () => {
    const u = Math.max(random(), 1e-12);
    const v = random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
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

const EPOCH = 0;
const READY = 1;

export async function train(pairs: PairData[], options: TrainOptions = {}): Promise<SpecModel> {
  const steps = options.steps ?? STEPS;
  const batch = options.batch ?? BATCH;
  const workers = Math.max(1, Math.min(options.workers ?? trainingWorkers(), batch));
  const rows = pairs.reduce((sum, pair) => sum + pair.inputs.length / INPUTS, 0);
  if (rows === 0) throw new Error("no training pixels");

  // Input scaling: the mean and spread every input is normalized by.
  const sum = new Float64Array(INPUTS);
  for (const pair of pairs) {
    const { inputs } = pair;
    for (let o = 0; o < inputs.length; o += INPUTS) for (let i = 0; i < INPUTS; i++) sum[i] += inputs[o + i];
  }
  const mean = new Float32Array(INPUTS);
  for (let i = 0; i < INPUTS; i++) mean[i] = sum[i] / rows;
  const squares = new Float64Array(INPUTS);
  for (const pair of pairs) {
    const { inputs } = pair;
    for (let o = 0; o < inputs.length; o += INPUTS)
      for (let i = 0; i < INPUTS; i++) {
        const difference = inputs[o + i] - mean[i];
        squares[i] += difference * difference;
      }
  }
  const spread = new Float32Array(INPUTS);
  for (let i = 0; i < INPUTS; i++) spread[i] = Math.sqrt(squares[i] / rows) + 1e-6;

  const inputsBuffers = new SharedArrayBuffer(rows * INPUTS * 4);
  const targetsBuffers = new SharedArrayBuffer(rows * OUTPUTS * 4);
  const paramsBuffer = new SharedArrayBuffer(PARAMETERS * 4);
  const gradsBuffer = new SharedArrayBuffer(workers * PARAMETERS * 4);
  const controlBuffer = new SharedArrayBuffer(16);
  const inputs = new Float32Array(inputsBuffers);
  const targets = new Float32Array(targetsBuffers);
  const params = new Float32Array(paramsBuffer);
  const grads = new Float32Array(gradsBuffer);
  const control = new Int32Array(controlBuffer);
  control[2] = workers;

  let at = 0;
  for (const pair of pairs) {
    const pairRows = pair.inputs.length / INPUTS;
    for (let r = 0; r < pairRows; r++) {
      const source = r * INPUTS,
        target = (at + r) * INPUTS;
      for (let i = 0; i < INPUTS; i++) inputs[target + i] = (pair.inputs[source + i] - mean[i]) / spread[i];
    }
    targets.set(pair.targets, at * OUTPUTS);
    at += pairRows;
  }

  // Weights and biases, initialized He-style with the last layer damped.
  const next = normalRandom(options.seed ?? 0);
  const layerShapes = [
    [INPUTS, HIDDEN],
    [HIDDEN, HIDDEN],
    [HIDDEN, OUTPUTS],
  ] as const;
  for (let l = 0; l < LAYERS.length; l++) {
    const [input, output] = layerShapes[l]!;
    const { weight, bias } = LAYERS[l];
    const scale = Math.sqrt(2 / input);
    for (let i = 0; i < input; i++)
      for (let j = 0; j < output; j++) {
        const value = Math.fround(next() * scale);
        params[weight.offset + i * output + j] = l === LAYERS.length - 1 ? Math.fround(value * 0.1) : value;
      }
    for (let j = 0; j < output; j++) params[bias.offset + j] = 0;
  }

  const url = new URL("./train-worker.ts", import.meta.url);
  const threads = Array.from({ length: workers }, (_, index) => {
    const worker = new Worker(url, { type: "module" });
    const ready = new Promise<void>((resolve, reject) => {
      worker.onmessage = (event) => (event.data === "ready" ? resolve() : reject(new Error(String(event.data))));
      worker.onerror = (error) => reject(new Error(`training worker: ${error.message}`));
    });
    worker.postMessage({
      inputs: inputsBuffers,
      targets: targetsBuffers,
      params: paramsBuffer,
      grads: gradsBuffer,
      control: controlBuffer,
      rows,
      workers,
      index,
      seed: options.seed ?? 0,
    });
    return { worker, ready };
  });
  await Promise.all(threads.map(({ ready }) => ready));

  const firstMoment = new Float32Array(PARAMETERS);
  const secondMoment = new Float32Array(PARAMETERS);
  try {
    for (let step = 1; step <= steps; step++) {
      Atomics.store(control, READY, 0);
      Atomics.add(control, EPOCH, 1);
      Atomics.notify(control, EPOCH, workers);
      for (;;) {
        const done = Atomics.load(control, READY);
        if (done >= workers) break;
        Atomics.wait(control, READY, done);
      }
      const rate = 0.004 * (0.5 + 0.5 * Math.cos((Math.PI * step) / steps)) + 2e-5;
      const momentScale1 = 1 - 0.9 ** step;
      const momentScale2 = 1 - 0.999 ** step;
      for (let p = 0; p < PARAMETERS; p++) {
        let gradient = 0;
        for (let w = 0; w < workers; w++) gradient += grads[w * PARAMETERS + p];
        firstMoment[p] = firstMoment[p]! + 0.1 * (gradient - firstMoment[p]!);
        secondMoment[p] = secondMoment[p]! + 0.001 * (gradient * gradient - secondMoment[p]!);
        const m = firstMoment[p]!;
        const v = secondMoment[p]!;
        params[p] = params[p]! - rate * (m / momentScale1 / (Math.sqrt(v / momentScale2) + 1e-8));
      }
    }
  } finally {
    for (const { worker } of threads) worker.terminate();
  }

  const weights: Float32Array[] = [];
  const biases: Float32Array[] = [];
  for (const { weight, bias } of LAYERS) {
    weights.push(params.slice(weight.offset, weight.offset + weight.rows * weight.columns));
    biases.push(params.slice(bias.offset, bias.offset + bias.length));
  }
  return { mean, spread, weights, biases };
}
