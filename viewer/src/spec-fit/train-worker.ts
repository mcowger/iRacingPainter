// One data-parallel worker: computes the gradients of one slice of each batch.
import { BATCH, LAYERS, OUTPUTS, PARAMETERS } from "./network.ts";

interface Configuration {
  inputs: SharedArrayBuffer;
  targets: SharedArrayBuffer;
  params: SharedArrayBuffer;
  grads: SharedArrayBuffer;
  control: SharedArrayBuffer;
  rows: number;
  workers: number;
  index: number;
  seed: number;
}

const EPOCH = 0;
const READY = 1;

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

self.onmessage = (event: MessageEvent) => {
  const config = event.data as Configuration;
  const inputs = new Float32Array(config.inputs);
  const targets = new Float32Array(config.targets);
  const params = new Float32Array(config.params);
  const grads = new Float32Array(config.grads, config.index * PARAMETERS * 4, PARAMETERS);
  const control = new Int32Array(config.control);
  const workers = config.workers;
  const start = Math.floor((BATCH * config.index) / workers);
  const end = Math.floor((BATCH * (config.index + 1)) / workers);
  const count = end - start;
  const random = mulberry32(config.seed + config.index * 7919 + 1);

  const w0 = params.subarray(
    LAYERS[0].weight.offset,
    LAYERS[0].weight.offset + LAYERS[0].weight.rows * LAYERS[0].weight.columns,
  );
  const b0 = params.subarray(LAYERS[0].bias.offset, LAYERS[0].bias.offset + LAYERS[0].bias.length);
  const w1 = params.subarray(
    LAYERS[1].weight.offset,
    LAYERS[1].weight.offset + LAYERS[1].weight.rows * LAYERS[1].weight.columns,
  );
  const b1 = params.subarray(LAYERS[1].bias.offset, LAYERS[1].bias.offset + LAYERS[1].bias.length);
  const w2 = params.subarray(
    LAYERS[2].weight.offset,
    LAYERS[2].weight.offset + LAYERS[2].weight.rows * LAYERS[2].weight.columns,
  );
  const b2 = params.subarray(LAYERS[2].bias.offset, LAYERS[2].bias.offset + LAYERS[2].bias.length);

  const g0 = grads.subarray(
    LAYERS[0].weight.offset,
    LAYERS[0].weight.offset + LAYERS[0].weight.rows * LAYERS[0].weight.columns,
  );
  const gb0 = grads.subarray(LAYERS[0].bias.offset, LAYERS[0].bias.offset + LAYERS[0].bias.length);
  const g1 = grads.subarray(
    LAYERS[1].weight.offset,
    LAYERS[1].weight.offset + LAYERS[1].weight.rows * LAYERS[1].weight.columns,
  );
  const gb1 = grads.subarray(LAYERS[1].bias.offset, LAYERS[1].bias.offset + LAYERS[1].bias.length);
  const g2 = grads.subarray(
    LAYERS[2].weight.offset,
    LAYERS[2].weight.offset + LAYERS[2].weight.rows * LAYERS[2].weight.columns,
  );
  const gb2 = grads.subarray(LAYERS[2].bias.offset, LAYERS[2].bias.offset + LAYERS[2].bias.length);

  const bx = new Float32Array(count * 18);
  const by = new Float32Array(count * OUTPUTS);
  const z1 = new Float32Array(count * 32);
  const h1 = new Float32Array(count * 32);
  const z2 = new Float32Array(count * 32);
  const h2 = new Float32Array(count * 32);
  const d2 = new Float32Array(count * 32);
  const d1 = new Float32Array(count * 32);
  const slope = new Float32Array(count * OUTPUTS);

  self.postMessage("ready");
  let epoch = 0;
  for (;;) {
    while (Atomics.load(control, EPOCH) === epoch) Atomics.wait(control, EPOCH, epoch);
    epoch = Atomics.load(control, EPOCH);
    if (epoch < 0) break;

    // Sample this slice of the batch.
    for (let n = 0; n < count; n++) {
      const row = Math.floor(random() * config.rows);
      const from = row * 18,
        to = n * 18;
      for (let i = 0; i < 18; i++) bx[to + i] = inputs[from + i];
      const fromT = row * OUTPUTS,
        toT = n * OUTPUTS;
      for (let i = 0; i < OUTPUTS; i++) by[toT + i] = targets[fromT + i];
    }

    // Forward: 18 -> 32 -> 32 -> 6.
    for (let n = 0; n < count; n++) {
      const ho = n * 32,
        io = n * 18;
      for (let j = 0; j < 32; j++) {
        let s = b0[j];
        for (let i = 0; i < 18; i++) s += bx[io + i] * w0[i * 32 + j];
        z1[ho + j] = s;
        h1[ho + j] = s > 0 ? s : 0;
      }
    }
    for (let n = 0; n < count; n++) {
      const ho = n * 32;
      for (let j = 0; j < 32; j++) {
        let s = b1[j];
        for (let i = 0; i < 32; i++) s += h1[ho + i] * w1[i * 32 + j];
        z2[ho + j] = s;
        h2[ho + j] = s > 0 ? s : 0;
      }
    }
    for (let n = 0; n < count; n++) {
      const ho = n * 32,
        oo = n * 6;
      for (let j = 0; j < 6; j++) {
        let s = b2[j];
        for (let i = 0; i < 32; i++) s += h2[ho + i] * w2[i * 6 + j];
        const error = s - by[oo + j];
        // A gentle Huber loss: highlights a pixel out of place should not dominate.
        slope[oo + j] = Math.max(-1, Math.min(1, error / 0.04)) / BATCH;
      }
    }

    grads.fill(0);
    // Output layer.
    for (let n = 0; n < count; n++) {
      const ho = n * 32,
        oo = n * 6;
      for (let j = 0; j < 6; j++) {
        const s = slope[oo + j];
        gb2[j] += s;
        for (let i = 0; i < 32; i++) g2[i * 6 + j] += h2[ho + i] * s;
      }
      for (let i = 0; i < 32; i++) {
        let s = 0;
        for (let j = 0; j < 6; j++) s += slope[oo + j] * w2[i * 6 + j];
        d2[ho + i] = h2[ho + i] > 0 ? s : 0;
      }
    }
    // Second hidden layer.
    for (let n = 0; n < count; n++) {
      const ho = n * 32;
      for (let j = 0; j < 32; j++) {
        const s = d2[ho + j];
        gb1[j] += s;
        for (let i = 0; i < 32; i++) g1[i * 32 + j] += h1[ho + i] * s;
      }
      for (let i = 0; i < 32; i++) {
        let s = 0;
        for (let j = 0; j < 32; j++) s += d2[ho + j] * w1[i * 32 + j];
        d1[ho + i] = h1[ho + i] > 0 ? s : 0;
      }
    }
    // First layer.
    for (let n = 0; n < count; n++) {
      const ho = n * 32,
        io = n * 18;
      for (let j = 0; j < 32; j++) {
        const s = d1[ho + j];
        gb0[j] += s;
        for (let i = 0; i < 18; i++) g0[i * 32 + j] += bx[io + i] * s;
      }
    }

    const done = Atomics.add(control, READY, 1) + 1;
    if (done === workers) Atomics.notify(control, READY);
  }
};
