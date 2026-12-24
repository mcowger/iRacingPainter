// Replace a car's captured lighting with averages laid out on its surface. The stages are:
// measure each view, fit the shadow and shell colors, average light maps and paint-sheet
// textures, then draw each view from those textures alone.
import { solve, Matrix } from "ml-matrix";

import { type Camera, project, rasterize, rasterizeValues, rays, type Vec3 } from "../mesh/camera";
import { dilate, erode } from "../mesh/mask";
import {
  cameraFor,
  castShadow,
  fillGaps,
  GAMMA,
  type CarModel,
  type ModelInfo,
  outlineOf,
  sampleBilinear,
  scene,
  surfaces,
  toLinear,
} from "./model";
import {
  blur,
  blurSoft,
  closeEllipse,
  makeRandom,
  roundEven,
  remapBilinear,
  remapNearest,
  resizeArea,
  sobel,
  type Size,
} from "./numeric";
import { decodeUv, loadPaints, smoothUv } from "./uv";
import { drawWheel, type WheelData } from "./wheels";

export const SHEET = 1024;
export const FACINGS = 48;
export const MIN_FACING_WEIGHT = 5;
export const FIT_ROUNDS = 3;
const DARK = 0.004;
const DIM = 0.05;
const NORMAL_SMOOTHING = 12;
const FILL_ROUNDS = 60;
const SHELL_SPLITS = 2;
const GLASS_VARIATION: [number, number] = [0.07, 0.11];
const GLASS_HEIGHT: [number, number] = [0.64, 0.72];
const GLASS_SMOOTHING = 25;
const GLASS_TINT = [0.006, 0.007, 0.009];
const GAP = 15;
const HOLE = 41;
const SHADOW_SLOPES: [number, number][] = [
  [0, 0],
  [-0.35, 0],
  [0.35, 0],
  [0, -0.35],
  [0, 0.35],
  [-0.8, 0],
  [0.8, 0],
  [0, -0.8],
  [0, 0.8],
];
export const SHADOW_SOFTNESS = [2.5, 8, 24, 64];
const SHADOW_SAMPLES = 3000;
const SHADOW_SCALE = 2;
const EDGE_BLUR = 0.7;
const CHANNELS = 6;

export interface PaintedView {
  ring: string;
  /** Per painted pixel: u, v. */
  uv: Float32Array;
  /** Per painted pixel: sideways and up in the light map. */
  facing: Float32Array;
  weight: Float32Array;
  /** Per painted pixel: black (3), then white - black (3). */
  light: Float32Array;
}

export interface ShellSums {
  indices: Int32Array;
  values: Float32Array; // 7 per index
}

export interface ShadowSample {
  basis: Float32Array; // rows * 40
  ratio: Float32Array; // rows * 3
  rows: number;
}

export interface MeasuredView {
  painted: PaintedView;
  sums: ShellSums;
  shadow: ShadowSample;
  width: number;
  height: number;
}

export interface LightingContext {
  model: CarModel;
  normals: Float64Array;
  shell: Float64Array;
  shellFaces: Int32Array;
  shellNormals: Float64Array;
  views: string[];
  rings: string[];
  castPoints: Float64Array;
  castFaces: Int32Array;
  adjacency: { offsets: Int32Array; neighbors: Int32Array; vertexCount: number };
}

export interface LightingState {
  sheet: Float32Array;
  lightMaps: Record<string, Float32Array>;
  shellColor: Float32Array;
  shadowWeights: Float32Array;
  wheels: WheelData[];
}

export const ringOf = (view: string) => view.split("_")[0]!;

interface Adjacency {
  offsets: Int32Array;
  neighbors: Int32Array;
  vertexCount: number;
}

function adjacencyOf(vertexCount: number, faces: Int32Array): Adjacency {
  const degrees = new Int32Array(vertexCount);
  for (let f = 0; f < faces.length; f += 3) {
    const a = faces[f]!;
    const b = faces[f + 1]!;
    const c = faces[f + 2]!;
    degrees[a]!++;
    degrees[b]!++;
    degrees[b]!++;
    degrees[c]!++;
    degrees[c]!++;
    degrees[a]!++;
  }
  const offsets = new Int32Array(vertexCount + 1);
  for (let i = 0; i < vertexCount; i++) offsets[i + 1] = offsets[i]! + degrees[i]!;
  const cursor = offsets.slice(0, vertexCount);
  const neighbors = new Int32Array(offsets[vertexCount]!);
  const add = (a: number, b: number) => {
    neighbors[cursor[a]!++] = b;
  };
  for (let f = 0; f < faces.length; f += 3) {
    const a = faces[f]!;
    const b = faces[f + 1]!;
    const c = faces[f + 2]!;
    add(a, b);
    add(b, a);
    add(b, c);
    add(c, b);
    add(c, a);
    add(a, c);
  }
  return { offsets, neighbors, vertexCount };
}

/** Smooth vertex values over the surface, or only fill the unknown ones from their neighbors. */
function spread(
  input: Float64Array,
  channels: number,
  adjacency: Adjacency,
  rounds: number,
  knownInput: Uint8Array | null = null,
): Float64Array {
  const values = input.slice();
  const { offsets, neighbors, vertexCount } = adjacency;
  if (!knownInput) {
    let source = values;
    let target = new Float64Array(values.length);
    for (let round = 0; round < rounds; round++) {
      for (let v = 0; v < vertexCount; v++) {
        const count = offsets[v + 1]! - offsets[v]!;
        const from = v * channels;
        for (let c = 0; c < channels; c++) {
          let total = 0;
          for (let k = offsets[v]!; k < offsets[v + 1]!; k++) total += source[neighbors[k]! * channels + c]!;
          const mean = total / Math.max(count, 1e-9);
          target[from + c] = (source[from + c]! + mean) / 2;
        }
      }
      [source, target] = [target, source];
    }
    return source;
  }
  const known = knownInput.slice();
  const pendingIndex = new Int32Array(vertexCount);
  const pendingValues = new Float64Array(vertexCount * channels);
  for (let round = 0; round < rounds; round++) {
    let pending = 0;
    for (let v = 0; v < vertexCount; v++) {
      if (known[v]) continue;
      let count = 0;
      const first = offsets[v]!;
      const end = offsets[v + 1]!;
      for (let k = first; k < end; k++) {
        if (known[neighbors[k]!]) count++;
      }
      if (!count) continue;
      pendingIndex[pending] = v;
      for (let c = 0; c < channels; c++) {
        let total = 0;
        for (let k = first; k < end; k++) {
          const neighbor = neighbors[k]!;
          if (known[neighbor]) total += values[neighbor * channels + c]!;
        }
        pendingValues[pending * channels + c] = total / count;
      }
      pending++;
    }
    if (!pending) break;
    for (let p = 0; p < pending; p++) {
      const v = pendingIndex[p]!;
      known[v] = 1;
      for (let c = 0; c < channels; c++) values[v * channels + c] = pendingValues[p * channels + c]!;
    }
  }
  return values;
}

/** Smooth vertex normals over the surface, pointing outwards from the car's center. */
function outwardNormals(vertices: Float64Array, faces: Int32Array, rounds: number): Float64Array {
  const count = vertices.length / 3;
  const normals = new Float64Array(count * 3);
  const a: Vec3 = [0, 0, 0];
  const b: Vec3 = [0, 0, 0];
  const c: Vec3 = [0, 0, 0];
  const crossTax: Vec3 = [0, 0, 0];
  for (let corner = 0; corner < 3; corner++) {
    for (let f = 0; f < faces.length; f += 3) {
      const ia = faces[f]! * 3;
      const ib = faces[f + 1]! * 3;
      const ic = faces[f + 2]! * 3;
      for (let k = 0; k < 3; k++) {
        a[k] = vertices[ia + k]!;
        b[k] = vertices[ib + k]!;
        c[k] = vertices[ic + k]!;
      }
      const ux = b[0] - a[0];
      const uy = b[1] - a[1];
      const uz = b[2] - a[2];
      const vx = c[0] - a[0];
      const vy = c[1] - a[1];
      const vz = c[2] - a[2];
      crossTax[0] = uy * vz - uz * vy;
      crossTax[1] = uz * vx - ux * vz;
      crossTax[2] = ux * vy - uy * vx;
      const target = faces[f + corner]! * 3;
      normals[target]! += crossTax[0]!;
      normals[target + 1]! += crossTax[1]!;
      normals[target + 2]! += crossTax[2]!;
    }
  }
  for (let i = 0; i < count; i++) {
    const length = Math.max(Math.hypot(normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!), 1e-12);
    normals[i * 3]! /= length;
    normals[i * 3 + 1]! /= length;
    normals[i * 3 + 2]! /= length;
  }
  if (rounds) {
    const adjacency = adjacencyOf(count, faces);
    const smoothed = spread(normals, 3, adjacency, rounds);
    for (let i = 0; i < count; i++) {
      const length = Math.max(Math.hypot(smoothed[i * 3]!, smoothed[i * 3 + 1]!, smoothed[i * 3 + 2]!), 1e-12);
      smoothed[i * 3]! /= length;
      smoothed[i * 3 + 1]! /= length;
      smoothed[i * 3 + 2]! /= length;
    }
    normals.set(smoothed);
  }
  const mean = [0, 0, 0];
  for (let i = 0; i < count; i++) {
    mean[0]! += vertices[i * 3]!;
    mean[1]! += vertices[i * 3 + 1]!;
    mean[2]! += vertices[i * 3 + 2]!;
  }
  mean[0]! /= count;
  mean[1]! /= count;
  mean[2]! /= count;
  let total = 0;
  for (let i = 0; i < count; i++) {
    total +=
      normals[i * 3]! * (vertices[i * 3]! - mean[0]!) +
      normals[i * 3 + 1]! * (vertices[i * 3 + 1]! - mean[1]!) +
      normals[i * 3 + 2]! * (vertices[i * 3 + 2]! - mean[2]!);
  }
  const sign = total > 0 ? 1 : total < 0 ? -1 : 0;
  for (let i = 0; i < normals.length; i++) normals[i]! *= sign;
  return normals;
}

/** Halve every edge, making four triangles of each, with the same ordering as numpy. */
function split(vertices: Float64Array, faces: Int32Array): { vertices: Float64Array; faces: Int32Array } {
  const faceCount = faces.length / 3;
  const edgeCount = faceCount * 3;
  const keys = new Float64Array(edgeCount);
  const vertexCount = vertices.length / 3;
  const base = vertexCount + 1;
  const edgeKey = (a: number, b: number) => (a < b ? a * base + b : b * base + a);
  for (let f = 0; f < faceCount; f++) {
    const a = faces[f * 3]!;
    const b = faces[f * 3 + 1]!;
    const c = faces[f * 3 + 2]!;
    keys[f] = edgeKey(a, b);
    keys[faceCount + f] = edgeKey(b, c);
    keys[2 * faceCount + f] = edgeKey(c, a);
  }
  const sorted = Array.from(keys).sort((a, b) => a - b);
  const unique: number[] = [];
  const mapping = new Map<number, number>();
  for (const key of sorted) {
    if (mapping.has(key)) continue;
    mapping.set(key, unique.length);
    unique.push(key);
  }
  const totals = vertexCount + unique.length;
  const outVertices = new Float64Array(totals * 3);
  outVertices.set(vertices);
  for (let i = 0; i < unique.length; i++) {
    const key = unique[i]!;
    const a = Math.floor(key / base);
    const b = key - a * base;
    const at = (vertexCount + i) * 3;
    outVertices[at] = (vertices[a * 3]! + vertices[b * 3]!) / 2;
    outVertices[at + 1] = (vertices[a * 3 + 1]! + vertices[b * 3 + 1]!) / 2;
    outVertices[at + 2] = (vertices[a * 3 + 2]! + vertices[b * 3 + 2]!) / 2;
  }
  const inverse = new Int32Array(edgeCount);
  for (let i = 0; i < edgeCount; i++) inverse[i] = mapping.get(keys[i]!)! + vertexCount;
  const outFaces = new Int32Array(faceCount * 4 * 3);
  let out = 0;
  for (let block = 0; block < 4; block++) {
    for (let f = 0; f < faceCount; f++) {
      const a = faces[f * 3]!;
      const b = faces[f * 3 + 1]!;
      const c = faces[f * 3 + 2]!;
      const ab = inverse[f]!;
      const bc = inverse[faceCount + f]!;
      const ca = inverse[2 * faceCount + f]!;
      if (block === 0) {
        outFaces[out++] = a;
        outFaces[out++] = ab;
        outFaces[out++] = ca;
      } else if (block === 1) {
        outFaces[out++] = ab;
        outFaces[out++] = b;
        outFaces[out++] = bc;
      } else if (block === 2) {
        outFaces[out++] = ca;
        outFaces[out++] = bc;
        outFaces[out++] = c;
      } else {
        outFaces[out++] = ab;
        outFaces[out++] = bc;
        outFaces[out++] = ca;
      }
    }
  }
  return { vertices: outVertices, faces: outFaces };
}

export function buildContext(model: CarModel): LightingContext {
  const normals = outwardNormals(model.vertices, model.faces, NORMAL_SMOOTHING);
  let shell = model.shellVertices;
  let shellFaces = model.shellFaces;
  for (let i = 0; i < SHELL_SPLITS; i++) {
    const next = split(shell, shellFaces);
    shell = next.vertices;
    shellFaces = next.faces;
  }
  const shellNormals = outwardNormals(shell, shellFaces, 0);
  const views = Object.keys(model.info.views);
  const rings = [...new Set(views.map(ringOf))].sort();
  const count = model.shellVertices.length / 3;
  const above = new Uint8Array(count);
  let aboveCount = 0;
  for (let i = 0; i < count; i++) {
    if (model.shellVertices[i * 3 + 2]! > model.info.ground) {
      above[i] = 1;
      aboveCount++;
    }
  }
  const index = new Int32Array(count);
  let running = 0;
  for (let i = 0; i < count; i++) {
    index[i] = running;
    if (above[i]) running++;
  }
  const castPoints = new Float64Array(aboveCount * 3);
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (!above[i]) continue;
    castPoints[p++] = model.shellVertices[i * 3]!;
    castPoints[p++] = model.shellVertices[i * 3 + 1]!;
    castPoints[p++] = model.shellVertices[i * 3 + 2]!;
  }
  const castList: number[] = [];
  for (let f = 0; f < model.shellFaces.length; f += 3) {
    const a = model.shellFaces[f]!;
    const b = model.shellFaces[f + 1]!;
    const c = model.shellFaces[f + 2]!;
    if (above[a] && above[b] && above[c]) castList.push(index[a]!, index[b]!, index[c]!);
  }
  return {
    model,
    normals,
    shell,
    shellFaces,
    shellNormals,
    views,
    rings,
    castPoints,
    castFaces: Int32Array.from(castList),
    adjacency: adjacencyOf(shell.length / 3, shellFaces),
  };
}

/** Rasterize three values per vertex and return them and the covered pixels. */
function drawAttribute(
  camera: Camera,
  vertices: Float64Array,
  faces: Int32Array,
  values: Float64Array | Float32Array,
): { values: Float32Array; covered: Uint8Array } {
  const result = rasterizeValues(camera, vertices, faces, values, 3);
  return { values: result.values, covered: result.covered };
}

/** Where in a light map each pixel's surface lies: sideways and up, as seen by the camera. */
function facingImage(ctx: LightingContext, camera: Camera): Float32Array {
  const { values, covered } = drawAttribute(camera, ctx.model.vertices, ctx.model.faces, ctx.normals);
  const width = camera.width;
  const height = camera.height;
  const weight = new Float32Array(width * height);
  const image = new Float32Array(width * height * 3);
  for (let i = 0; i < weight.length; i++) {
    weight[i] = covered[i] ? 1 : 0;
    image[i * 3] = values[i * 3]! * weight[i]!;
    image[i * 3 + 1] = values[i * 3 + 1]! * weight[i]!;
    image[i * 3 + 2] = values[i * 3 + 2]! * weight[i]!;
  }
  const filled = fillGaps(image, weight, width, height, 3);
  const length = Math.hypot(camera.center[0], camera.center[1]);
  const awayX = -camera.center[0] / length;
  const awayY = -camera.center[1] / length;
  const out = new Float32Array(width * height * 2);
  for (let i = 0; i < weight.length; i++) {
    let nx = filled[i * 3]!;
    let ny = filled[i * 3 + 1]!;
    let nz = filled[i * 3 + 2]!;
    const size = Math.max(Math.hypot(nx, ny, nz), 1e-6);
    nx /= size;
    ny /= size;
    nz /= size;
    out[i * 2] = (nx * awayY - ny * awayX) / 2 + 0.5;
    out[i * 2 + 1] = nz / 2 + 0.5;
  }
  return out;
}

function readTextureFast(texture: Float32Array, size: number, uv: Float32Array): Float32Array {
  const channels = texture.length / (size * size);
  const count = uv.length / 2;
  const xs = new Float32Array(count);
  const ys = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    xs[i] = Math.min(Math.max(uv[i * 2]! * size, 0.5), size - 0.5) - 0.5;
    ys[i] = Math.min(Math.max(uv[i * 2 + 1]! * size, 0.5), size - 0.5) - 0.5;
  }
  return remapBilinear(texture, size, size, channels, xs, ys);
}

/** Add weighted values to the four nearest texels; the last channel sums the weights. */
function splat(
  uv: Float32Array,
  values: Float32Array,
  channels: number,
  weight: Float32Array | null,
  size: number,
): Float32Array {
  const count = uv.length / 2;
  const stride = channels + 1;
  const total = new Float32Array(size * size * stride);
  for (let i = 0; i < count; i++) {
    const positionX = uv[i * 2]! * size - 0.5;
    const positionY = uv[i * 2 + 1]! * size - 0.5;
    const lowX = Math.floor(positionX);
    const lowY = Math.floor(positionY);
    const partX = positionX - lowX;
    const partY = positionY - lowY;
    const w = weight ? weight[i]! : 1;
    for (let dx = 0; dx < 2; dx++) {
      const x = Math.min(Math.max(lowX + dx, 0), size - 1);
      const fx = dx === 0 ? 1 - partX : partX;
      for (let dy = 0; dy < 2; dy++) {
        const y = Math.min(Math.max(lowY + dy, 0), size - 1);
        const fy = dy === 0 ? 1 - partY : partY;
        const share = w * fx * fy;
        const at = (y * size + x) * stride;
        const from = i * channels;
        for (let c = 0; c < channels; c++) total[at + c]! += share * values[from + c]!;
        total[at + channels]! += share;
      }
    }
  }
  return total;
}

/** Normalize a total from splat(), filling unweighted texels from their surroundings. */
function average(total: Float32Array, size: number, channels: number, least = 0): Float32Array {
  const stride = channels + 1;
  const weight = new Float32Array(size * size);
  const image = new Float32Array(size * size * channels);
  for (let i = 0; i < weight.length; i++) {
    const at = i * stride + channels;
    const value = total[at]!;
    const kept = value > least ? value : 0;
    weight[i] = kept;
    if (kept > 0) {
      for (let c = 0; c < channels; c++) image[i * channels + c] = total[i * stride + c]!;
    }
  }
  return fillGaps(image, weight, size, size, channels);
}

function ramp(value: number, limits: [number, number]): number {
  return Math.min(Math.max((value - limits[0]) / (limits[1] - limits[0]), 0), 1);
}

function shellColors(ctx: LightingContext, sums: Float32Array, ground: number): Float32Array {
  const count = ctx.shell.length / 3;
  const known = new Uint8Array(count);
  const both = new Float64Array(count * 4);
  for (let i = 0; i < count; i++) {
    const at = i * 7;
    const sharp = sums[at + 3]!;
    const broad = sums[at + 6]!;
    const sharpDivisor = Math.max(sharp, 1e-12);
    const broadDivisor = Math.max(broad, 1e-12);
    known[i] = sharp > 0 ? 1 : 0;
    both[i * 4] = sums[at]! / sharpDivisor;
    both[i * 4 + 1] = sums[at + 1]! / sharpDivisor;
    both[i * 4 + 2] = sums[at + 2]! / sharpDivisor;
    const mean = sums[at + 4]! / broadDivisor;
    const square = sums[at + 5]! / broadDivisor;
    both[i * 4 + 3] = Math.sqrt(Math.max(square - mean * mean, 0));
  }
  const filled = spread(both, 4, ctx.adjacency, FILL_ROUNDS, known);
  const variationInput = new Float64Array(count);
  for (let i = 0; i < count; i++) variationInput[i] = filled[i * 4 + 3]!;
  const variation = spread(variationInput, 1, ctx.adjacency, GLASS_SMOOTHING);
  let top = -Infinity;
  for (let i = 0; i < count; i++) top = Math.max(top, ctx.shell[i * 3 + 2]!);
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const height = (ctx.shell[i * 3 + 2]! - ground) / (top - ground);
    const glass = ramp(variation[i]!, GLASS_VARIATION) * ramp(height, GLASS_HEIGHT);
    out[i * 3] = filled[i * 4]! * (1 - glass) + GLASS_TINT[0]! * glass;
    out[i * 3 + 1] = filled[i * 4 + 1]! * (1 - glass) + GLASS_TINT[1]! * glass;
    out[i * 3 + 2] = filled[i * 4 + 2]! * (1 - glass) + GLASS_TINT[2]! * glass;
  }
  return out;
}

function shadowSlopes(info: ModelInfo): [number, number][] {
  const light = info.light;
  return [[0, 0], ...SHADOW_SLOPES.map(([sideways, away]): [number, number] => [light[0] + sideways, light[1] + away])];
}

/** Call visit(channel, values) for each blurred floor shadow channel. */
function shadowChannels(
  ctx: LightingContext,
  camera: Camera,
  scale: number,
  visit: (channel: number, values: Float32Array) => void,
): void {
  const ground = ctx.model.info.ground;
  const floor = rays(camera);
  const frame = new Uint8Array(camera.width * camera.height);
  for (let i = 0; i < frame.length; i++) frame[i] = floor[i * 3 + 2]! < 0 ? 1 : 0;
  const slopes = shadowSlopes(ctx.model.info);
  let channel = 0;
  for (const slope of slopes) {
    const dropped = castShadow(ctx.castPoints, ground, slope, camera);
    const mask = new Float32Array(frame.length);
    const depth = rasterize(camera, dropped, ctx.castFaces).depth;
    for (let i = 0; i < frame.length; i++) mask[i] = Number.isFinite(depth[i]!) ? 1 : 0;
    for (const softness of SHADOW_SOFTNESS) {
      const blurred = blurSoft(mask, camera.width, camera.height, softness / scale);
      const values = new Float32Array(frame.length);
      for (let i = 0; i < frame.length; i++) values[i] = blurred[i]! * frame[i]!;
      visit(channel++, values);
    }
  }
}

function shadowSamples(ctx: LightingContext, name: string, captured: Float32Array, valid: Uint8Array): ShadowSample {
  const model = ctx.model;
  const full = cameraFor(model.info, name);
  const camera = cameraFor(model.info, name, SHADOW_SCALE);
  const width = camera.width;
  const height = camera.height;
  const pixelCount = width * height;
  const outline = model.outlines.get(name)!;
  const car = new Uint8Array(full.width * full.height);
  for (let i = 0; i < car.length; i++) car[i] = outline[i]! | valid[i]! ? 1 : 0;
  const grown = dilate(car, full, 5);
  const basis = new Float32Array(pixelCount * 40);
  const maximum = new Float32Array(pixelCount);
  shadowChannels(ctx, camera, SHADOW_SCALE, (channel, values) => {
    for (let i = 0; i < pixelCount; i++) {
      const value = values[i]!;
      basis[channel * pixelCount + i] = value;
      if (value > maximum[i]!) maximum[i] = value;
    }
  });
  const carFloat = Float32Array.from(grown);
  const carSmall = resizeArea(carFloat, full.width, full.height, width, height, 1);
  const floor: number[] = [];
  for (let i = 0; i < pixelCount; i++) if (carSmall[i]! === 0 && maximum[i]! > 0.02) floor.push(i);
  const random = makeRandom(0);
  for (let i = floor.length - 1; i > 0; i--) {
    const j = random.integer(i + 1);
    [floor[i], floor[j]] = [floor[j]!, floor[i]!];
  }
  const rows = Math.min(SHADOW_SAMPLES, floor.length);
  const background = scene(model, full);
  const ratioFull = new Float32Array(captured.length);
  for (let i = 0; i < ratioFull.length; i++) ratioFull[i] = captured[i]! / Math.max(background[i]!, 1e-3);
  const ratioSmall = resizeArea(ratioFull, full.width, full.height, width, height, 3);
  const outBasis = new Float32Array(rows * 40);
  const outRatio = new Float32Array(rows * 3);
  for (let r = 0; r < rows; r++) {
    const pixel = floor[r]!;
    for (let c = 0; c < 40; c++) outBasis[r * 40 + c] = basis[c * pixelCount + pixel];
    outRatio[r * 3] = ratioSmall[pixel * 3]!;
    outRatio[r * 3 + 1] = ratioSmall[pixel * 3 + 1]!;
    outRatio[r * 3 + 2] = ratioSmall[pixel * 3 + 2]!;
  }
  return { basis: outBasis, ratio: outRatio, rows };
}

const sharedBuffers = new Map<string, { white: SharedArrayBuffer; unpainted: SharedArrayBuffer }>();
export function registerTrim(name: string, white: SharedArrayBuffer, unpainted: SharedArrayBuffer): void {
  sharedBuffers.set(name, { white, unpainted });
}

export function clearTrim(): void {
  sharedBuffers.clear();
}

/** Read one view: its painted pixels, weighted color sums for the shell, trim and shadow. */
export async function measureView(ctx: LightingContext, name: string): Promise<MeasuredView> {
  const model = ctx.model;
  await outlineOf(model, name);
  const pictures = await loadPaints(model.captures, name);
  const decoded = decodeUv(pictures);
  const { width, height } = decoded;
  const uv = smoothUv(decoded.uv, decoded.valid, width, height);
  const valid = decoded.valid;
  const white = toLinear(pictures.get("white")!);
  const black = toLinear(pictures.get("black")!);
  const trim = sharedBuffers.get(name);
  if (trim) {
    new Float32Array(trim.white).set(white);
  }
  const camera = cameraFor(model.info, name);
  const across = sobel(uv, width, height, 2, 1, 0, 1 / 8);
  const down = sobel(uv, width, height, 2, 0, 1, 1 / 8);
  const facing = facingImage(ctx, camera);
  let paintedCount = 0;
  for (let i = 0; i < valid.length; i++) if (valid[i]) paintedCount++;
  const painted: PaintedView = {
    ring: ringOf(name),
    uv: new Float32Array(paintedCount * 2),
    facing: new Float32Array(paintedCount * 2),
    weight: new Float32Array(paintedCount),
    light: new Float32Array(paintedCount * CHANNELS),
  };
  let at = 0;
  for (let i = 0; i < valid.length; i++) {
    if (!valid[i]) continue;
    const texels = Math.abs(across[i * 2]! * down[i * 2 + 1]! - across[i * 2 + 1]! * down[i * 2]!) * 2048 ** 2;
    painted.uv[at * 2] = uv[i * 2]!;
    painted.uv[at * 2 + 1] = uv[i * 2 + 1]!;
    painted.facing[at * 2] = facing[i * 2]!;
    painted.facing[at * 2 + 1] = facing[i * 2 + 1]!;
    painted.weight[at] = 1 / (1 + texels) ** 1.5;
    for (let c = 0; c < 3; c++) {
      painted.light[at * CHANNELS + c] = black[i * 3 + c]!;
      painted.light[at * CHANNELS + 3 + c] = Math.max(white[i * 3 + c]! - black[i * 3 + c]!, 0);
    }
    at++;
  }
  const surface = surfaces(model, camera);
  const depth = new Float32Array(surface.depth.length);
  for (let i = 0; i < depth.length; i++) depth[i] = Number.isFinite(surface.depth[i]!) ? surface.depth[i]! : 1e6;
  const projected = project(camera, ctx.shell);
  const shellCount = ctx.shell.length / 3;
  const xs = new Float32Array(shellCount);
  const ys = new Float32Array(shellCount);
  const distances = new Float64Array(shellCount);
  const positions = new Float64Array(shellCount * 2);
  for (let i = 0; i < shellCount; i++) {
    let x = projected[i * 3]!;
    let y = projected[i * 3 + 1]!;
    const distance = projected[i * 3 + 2]!;
    if (Number.isNaN(x)) x = -10;
    if (Number.isNaN(y)) y = -10;
    positions[i * 2] = x;
    positions[i * 2 + 1] = y;
    xs[i] = x - 0.5;
    ys[i] = y - 0.5;
    distances[i] = distance;
  }
  const outline = model.outlines.get(name)!;
  const size: Size = { width, height };
  const eroded = erode(outline, size, 3);
  const grown = dilate(valid, size, 3);
  const unpainted = new Uint8Array(width * height);
  for (let i = 0; i < unpainted.length; i++) unpainted[i] = eroded[i]! && !grown[i]! ? 1 : 0;
  if (trim) new Uint8Array(trim.unpainted).set(unpainted);
  const nearDepth = remapNearest(depth, width, height, 1, xs, ys);
  const nearUnpainted = remapNearest(unpainted, width, height, 1, xs, ys);
  const color = sampleBilinear(white, width, height, 3, positions);
  const indices: number[] = [];
  const rowValues: number[] = [];
  for (let i = 0; i < shellCount; i++) {
    const visible = Math.abs(nearDepth[i]! - distances[i]!) < 0.03 && nearUnpainted[i]! > 0;
    if (!visible) continue;
    const towardX = camera.center[0] - ctx.shell[i * 3]!;
    const towardY = camera.center[1] - ctx.shell[i * 3 + 1]!;
    const towardZ = camera.center[2] - ctx.shell[i * 3 + 2]!;
    const length = Math.hypot(towardX, towardY, towardZ);
    const squarely = Math.min(
      Math.max(
        (ctx.shellNormals[i * 3]! * towardX +
          ctx.shellNormals[i * 3 + 1]! * towardY +
          ctx.shellNormals[i * 3 + 2]! * towardZ) /
          length,
        0,
      ),
      1,
    );
    const sharp = squarely ** 10 + 1e-4;
    const broad = squarely + 1e-4;
    const red = color[i * 3]!;
    const green = color[i * 3 + 1]!;
    const blue = color[i * 3 + 2]!;
    const gray = (red + green + blue) / 3;
    indices.push(i);
    rowValues.push(red * sharp, green * sharp, blue * sharp, sharp, gray * broad, gray * gray * broad, broad);
  }
  const sums: ShellSums = { indices: Int32Array.from(indices), values: Float32Array.from(rowValues) };
  const captured = new Float32Array(white.length);
  for (let i = 0; i < captured.length; i++) captured[i] = (white[i]! + black[i]!) / 2;
  const shadow = shadowSamples(ctx, name, captured, valid);
  return { painted, sums, shadow, width, height };
}

/** Return, per color, how much light each blurred shadow takes, matched in display brightness. */
export function fitShadow(basis: Float32Array, ratio: Float32Array, rows: number): Float32Array {
  const count = 40;
  const weights = new Float32Array(count * 3);
  const b = basis;
  const result = new Float64Array(count);
  const hessian = new Float64Array(count * count);
  const gradient = new Float64Array(count);
  const target = new Float64Array(rows);
  for (let color = 0; color < 3; color++) {
    for (let r = 0; r < rows; r++) {
      const value = Math.min(Math.max(ratio[r * 3 + color]!, 0.01), 1.05);
      target[r] = value ** (1 / GAMMA);
    }
    result.fill(0.02);
    let lambda = 1e-3;
    const cost = (candidate: Float64Array) => {
      let total = 0;
      for (let r = 0; r < rows; r++) {
        let dot = 0;
        const base = r * count;
        for (let j = 0; j < count; j++) dot += b[base + j]! * candidate[j]!;
        const diff = Math.exp(-dot / GAMMA) - target[r]!;
        total += diff * diff;
      }
      return total;
    };
    let current = cost(result);
    for (let iteration = 0; iteration < 60; iteration++) {
      hessian.fill(0);
      gradient.fill(0);
      for (let r = 0; r < rows; r++) {
        const base = r * count;
        let dot = 0;
        for (let j = 0; j < count; j++) dot += b[base + j]! * result[j]!;
        const drawn = Math.exp(-dot / GAMMA);
        const diff = drawn - target[r]!;
        const factor = -drawn / GAMMA;
        for (let j = 0; j < count; j++) {
          const bj = b[base + j]!;
          if (bj === 0) continue;
          const jf = bj * factor;
          gradient[j]! += jf * diff;
          const row = j * count;
          const jr = bj * factor * factor;
          for (let k = j; k < count; k++) hessian[row + k]! += jr * b[base + k]!;
        }
      }
      for (let j = 0; j < count; j++) {
        for (let k = 0; k < j; k++) hessian[j * count + k] = hessian[k * count + j]!;
      }
      // Active set: variables at their lower bound with an uphill gradient stay fixed.
      const fixed = new Uint8Array(count);
      for (let j = 0; j < count; j++) {
        if (result[j]! <= 1e-12 && gradient[j]! > 0) fixed[j] = 1;
      }
      const free: number[] = [];
      for (let j = 0; j < count; j++) if (!fixed[j]) free.push(j);
      const m = free.length;
      let accepted = false;
      for (let attempt = 0; attempt < 12 && !accepted; attempt++) {
        const matrix = new Float64Array(m * m);
        const rhs = new Float64Array(m);
        for (let i = 0; i < m; i++) {
          const j = free[i]!;
          rhs[i] = -gradient[j]!;
          for (let k = 0; k < m; k++) {
            const l = free[k]!;
            matrix[i * m + k] =
              hessian[j * count + l]! + (i === k ? lambda * Math.max(hessian[j * count + j]!, 1e-6) : 0);
          }
        }
        let step: number[];
        try {
          step = solve(Matrix.from1DArray(m, m, Array.from(matrix)), Matrix.columnVector(Array.from(rhs))).to1DArray();
        } catch {
          lambda *= 10;
          continue;
        }
        const candidate = result.slice();
        for (let i = 0; i < m; i++) candidate[free[i]!] = Math.max(candidate[free[i]!]! + step[i]!, 0);
        const next = cost(candidate);
        if (next < current) {
          const improvement = current - next;
          result.set(candidate);
          current = next;
          lambda = Math.max(lambda / 3, 1e-12);
          accepted = true;
          if (improvement < 1e-14 * Math.max(current, 1)) iteration = 60;
        } else {
          lambda *= 5;
        }
      }
      if (!accepted) break;
    }
    for (let j = 0; j < count; j++) weights[j * 3 + color] = result[j]!;
  }
  return weights;
}

export function sumSheetChunk(
  views: PaintedView[],
  lightMaps: Record<string, Float32Array> | null,
  ring: string,
): Float32Array {
  const stride = CHANNELS + 1;
  const total = new Float32Array(SHEET * SHEET * stride);
  for (const view of views) {
    if (view.ring !== ring) continue;
    const count = view.weight.length;
    const light = new Float32Array(count * CHANNELS);
    const lightMap = lightMaps?.[ring];
    if (lightMap) {
      const sampled = readTextureFast(lightMap, FACINGS, view.facing);
      light.set(sampled);
    } else {
      light.fill(1);
    }
    const values = new Float32Array(count * CHANNELS);
    const weight = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      let mean = 0;
      for (let c = 0; c < CHANNELS; c++) {
        const source = view.light[i * CHANNELS + c]!;
        const level = light[i * CHANNELS + c]!;
        values[i * CHANNELS + c] = source / (level + DIM);
        mean += level;
      }
      mean /= CHANNELS;
      weight[i] = view.weight[i]! * Math.min(mean, 1);
    }
    const part = splat(view.uv, values, CHANNELS, weight, SHEET);
    for (let i = 0; i < total.length; i++) total[i]! += part[i]!;
  }
  return total;
}

export function sumLightMapChunk(views: PaintedView[], sheet: Float32Array, ring: string): Float32Array {
  const stride = CHANNELS + 1;
  const total = new Float32Array(FACINGS * FACINGS * stride);
  for (const view of views) {
    if (view.ring !== ring) continue;
    const count = view.weight.length;
    const sampled = readTextureFast(sheet, SHEET, view.uv);
    const values = new Float32Array(count * CHANNELS);
    for (let i = 0; i < count * CHANNELS; i++) values[i] = view.light[i]! / (sampled[i]! + DARK);
    const part = splat(view.facing, values, CHANNELS, null, FACINGS);
    for (let i = 0; i < total.length; i++) total[i]! += part[i]!;
  }
  return total;
}

export function averageTotal(total: Float32Array, size: number, least = 0): Float32Array {
  return average(total, size, CHANNELS, least);
}

export function blurLightMap(total: Float32Array): Float32Array {
  return blur(total, FACINGS, FACINGS, CHANNELS + 1, 0.7);
}

export function buildShellColor(ctx: LightingContext, sums: Float32Array): Float32Array {
  return shellColors(ctx, sums, ctx.model.info.ground);
}

export interface DrawnView {
  white: Uint8Array;
  black: Uint8Array;
}

/** Draw the car in white and in black from the textures. */
export function drawView(
  ctx: LightingContext,
  state: LightingState,
  name: string,
  uv: Float32Array,
  valid: Uint8Array,
): DrawnView {
  const model = ctx.model;
  const camera = cameraFor(model.info, name);
  const width = camera.width;
  const height = camera.height;
  const pixelCount = width * height;
  const size: Size = { width, height };
  const { values, covered } = drawAttribute(camera, ctx.shell, ctx.shellFaces, state.shellColor);
  const weight = new Float32Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    weight[i] = covered[i] ? 1 : 0;
    values[i * 3]! *= weight[i]!;
    values[i * 3 + 1]! *= weight[i]!;
    values[i * 3 + 2]! *= weight[i]!;
  }
  const color = fillGaps(values, weight, width, height, 3);
  const outline = model.outlines.get(name)!;
  const seen = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) seen[i] = outline[i]! | valid[i]! ? 1 : 0;
  const closed = closeEllipse(seen, size, GAP);
  const filled = closeEllipse(seen, size, HOLE);
  const solid = erode(covered, size, 5);
  const car = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const value = (seen[i]! && 1) | (closed[i]! && covered[i]!) | (filled[i]! && solid[i]!);
    car[i] = value ? 1 : 0;
  }
  const coverImage = blur(Float32Array.from(car), width, height, 1, EDGE_BLUR);
  const surface = surfaces(model, camera);
  const depth = new Float32Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) depth[i] = surface.depth[i]!;
  const allowed = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) allowed[i] = car[i]! && !valid[i]! ? 1 : 0;
  for (const wheel of state.wheels) drawWheel(wheel, camera, color, allowed, depth);
  const backdrop = scene(model, camera);
  const shadowAccumulator = new Float64Array(pixelCount * 3);
  shadowChannels(ctx, camera, 1, (channel, shadowMask) => {
    for (let c = 0; c < 3; c++) {
      const shadowWeight = state.shadowWeights[channel * 3 + c]!;
      if (shadowWeight === 0) continue;
      for (let i = 0; i < pixelCount; i++) shadowAccumulator[i * 3 + c]! += shadowMask[i]! * shadowWeight;
    }
  });
  for (let i = 0; i < pixelCount * 3; i++) {
    (backdrop as Float32Array)[i]! *= Math.exp(-shadowAccumulator[i]!);
  }
  const facing = facingImage(ctx, camera);
  const index: number[] = [];
  for (let i = 0; i < pixelCount; i++) if (valid[i]) index.push(i);
  const paintedUv = new Float32Array(index.length * 2);
  const paintedFacing = new Float32Array(index.length * 2);
  for (let i = 0; i < index.length; i++) {
    const pixel = index[i]!;
    paintedUv[i * 2] = uv[pixel * 2]!;
    paintedUv[i * 2 + 1] = uv[pixel * 2 + 1]!;
    paintedFacing[i * 2] = facing[pixel * 2]!;
    paintedFacing[i * 2 + 1] = facing[pixel * 2 + 1]!;
  }
  const base = readTextureFast(state.sheet, SHEET, paintedUv);
  const variation = readTextureFast(state.lightMaps[ringOf(name)]!, FACINGS, paintedFacing);
  const light = new Float32Array(index.length * CHANNELS);
  for (let i = 0; i < index.length * CHANNELS; i++) light[i] = base[i]! * (variation[i]! + DIM);
  const whiteImage = new Float32Array(pixelCount * 3);
  const blackImage = new Float32Array(pixelCount * 3);
  whiteImage.set(color);
  blackImage.set(color);
  for (let i = 0; i < index.length; i++) {
    const pixel = index[i]!;
    for (let c = 0; c < 3; c++) {
      const blackBase = light[i * CHANNELS + c]!;
      blackImage[pixel * 3 + c] = blackBase;
      whiteImage[pixel * 3 + c] = blackBase + light[i * CHANNELS + 3 + c]!;
    }
  }
  const white = new Uint8Array(pixelCount * 3);
  const black = new Uint8Array(pixelCount * 3);
  for (let i = 0; i < pixelCount; i++) {
    const alpha = coverImage[i]!;
    for (let c = 0; c < 3; c++) {
      const whiteValue = whiteImage[i * 3 + c]! * alpha + backdrop[i * 3 + c]! * (1 - alpha);
      const blackValue = blackImage[i * 3 + c]! * alpha + backdrop[i * 3 + c]! * (1 - alpha);
      white[i * 3 + c] = Math.min(Math.max(roundEven(whiteValue ** (1 / GAMMA) * 255), 0), 255);
      black[i * 3 + c] = Math.min(Math.max(roundEven(blackValue ** (1 / GAMMA) * 255), 0), 255);
    }
  }
  return { white, black };
}
