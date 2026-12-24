/**
 * Spec maps in the preview: a small network, fitted to Paint Shop by `bun run spec-fit`,
 * turns a painted pixel's light under no spec map into its light under the spec map's value.
 */
import model from "./spec-model.json";
import { GAMMA } from "./scene.ts";

/** A spec map: red metallic, green roughness, blue clear coat, alpha the specular mask. */
export interface SpecMap {
  width: number;
  height: number;
  data: Uint8Array; // RGBA
}

/**
 * Weights then biases, one row per input and a last one of biases, with outputs padded to
 * whole texels of four for the GPU.
 */
export interface ModelLayer {
  inputs: number;
  outputs: number;
  data: string;
}

/** Decode a model file's layers, padding outputs to whole texels of four for the GPU. */
export function decodeLayers(layers: ModelLayer[]) {
  return layers.map(({ inputs, outputs, data }) => {
    const raw = new Float32Array(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)).buffer);
    const padded = Math.ceil(outputs / 4) * 4;
    const weights = new Float32Array((inputs + 1) * padded);
    for (let row = 0; row <= inputs; row++) weights.set(raw.subarray(row * outputs, (row + 1) * outputs), row * padded);
    return { inputs, outputs: padded, weights };
  });
}

export const LAYERS = decodeLayers(model.layers);

/** Area-weighted normal of every vertex. */
export function vertexNormals(position: Float32Array, index: Uint32Array): Float32Array {
  const normals = new Float32Array(position.length);
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t] * 3,
      b = index[t + 1] * 3,
      c = index[t + 2] * 3;
    const ux = position[b] - position[a],
      uy = position[b + 1] - position[a + 1],
      uz = position[b + 2] - position[a + 2];
    const vx = position[c] - position[a],
      vy = position[c + 1] - position[a + 1],
      vz = position[c + 2] - position[a + 2];
    const x = uy * vz - uz * vy,
      y = uz * vx - ux * vz,
      z = ux * vy - uy * vx;
    for (const i of [a, b, c]) {
      normals[i] += x;
      normals[i + 1] += y;
      normals[i + 2] += z;
    }
  }
  for (let i = 0; i < normals.length; i += 3) {
    const length = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= length;
    normals[i + 1] /= length;
    normals[i + 2] /= length;
  }
  return normals;
}

/** Bilinear sample at paint coordinates (0 to 1, origin top left), as fractions of 255. */
export function sampleSpec({ width, height, data }: SpecMap, u: number, v: number, out: Float32Array) {
  const x = Math.max(0, Math.min(width - 1, u * width - 0.5));
  const y = Math.max(0, Math.min(height - 1, v * height - 0.5));
  const x0 = x | 0,
    y0 = y | 0;
  const fx = x - x0,
    fy = y - y0;
  const x1 = Math.min(width - 1, x0 + 1),
    y1 = Math.min(height - 1, y0 + 1);
  for (let c = 0; c < 4; c++)
    out[c] =
      ((data[(y0 * width + x0) * 4 + c] * (1 - fx) + data[(y0 * width + x1) * 4 + c] * fx) * (1 - fy) +
        (data[(y1 * width + x0) * 4 + c] * (1 - fx) + data[(y1 * width + x1) * 4 + c] * fx) * fy) /
      255;
}

const activations = LAYERS.map((layer) => new Float32Array(layer.outputs));
const input = new Float32Array(LAYERS[0].inputs);

function network(): Float32Array {
  let values = input;
  for (let l = 0; l < LAYERS.length; l++) {
    const { inputs, outputs, weights } = LAYERS[l];
    const next = activations[l];
    next.set(weights.subarray(inputs * outputs));
    for (let i = 0; i < inputs; i++) {
      const value = values[i];
      if (!value) continue;
      for (let j = 0; j < outputs; j++) next[j] += value * weights[i * outputs + j];
    }
    if (l < LAYERS.length - 1) for (let j = 0; j < outputs; j++) if (next[j] < 0) next[j] = 0;
    values = next;
  }
  return values;
}

const encode = (linear: number) => Math.max(linear, 0) ** (1 / GAMMA);

/**
 * Relight one painted pixel. `light` and `shade` are its linear light under white and black
 * paint, and are replaced. `normal` and `ray` (camera to surface) are in world space, of any
 * length; `forward` is the camera's viewing direction.
 */
export function shadeSpec(
  light: Float32Array,
  shade: Float32Array,
  normal: ArrayLike<number>,
  ray: ArrayLike<number>,
  forward: ArrayLike<number>,
  spec: Float32Array,
) {
  const flat = Math.hypot(forward[0], forward[1]) || 1;
  const fx = forward[0] / flat,
    fy = forward[1] / flat;
  const rayLength = Math.hypot(ray[0], ray[1], ray[2]);
  const dx = ray[0] / rayLength,
    dy = ray[1] / rayLength,
    dz = ray[2] / rayLength;
  const normalLength = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  let nx = normal[0] / normalLength,
    ny = normal[1] / normalLength,
    nz = normal[2] / normalLength;
  let facing = -(nx * dx + ny * dy + nz * dz);
  if (facing < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
    facing = -facing;
  }
  const rx = dx + 2 * facing * nx,
    ry = dy + 2 * facing * ny,
    rz = dz + 2 * facing * nz;
  for (let c = 0; c < 3; c++) {
    input[c] = encode(light[c]);
    input[3 + c] = encode(shade[c]);
  }
  input[6] = nx * fy - ny * fx;
  input[7] = nx * fx + ny * fy;
  input[8] = nz;
  input[9] = rx * fy - ry * fx;
  input[10] = rx * fx + ry * fy;
  input[11] = rz;
  input[12] = facing;
  input[13] = spec[0];
  input[14] = spec[1];
  input[15] = spec[2];
  input[16] = spec[2] > 0.5 / 255 ? 1 : 0;
  input[17] = spec[3];
  const change = network();
  for (let c = 0; c < 3; c++) {
    light[c] = Math.min(1, Math.max(0, input[c] + change[c])) ** GAMMA;
    shade[c] = Math.min(1, Math.max(0, input[3 + c] + change[3 + c])) ** GAMMA;
  }
}
