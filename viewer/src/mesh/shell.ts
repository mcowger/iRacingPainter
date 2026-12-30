// Stage 5: a closed shape of the whole car, tires and glass included. Voxels are carved away (one
// unit per view), the floor and light are fitted to the shadows (one unit per guess), and the
// rest is meshed.
import { marchingCubes } from "isosurface";

import type { Picture } from "../capture/image";
import { type Camera, project, rasterize, type Vec3 } from "./camera";
import { dilate, erode } from "./mask";
import { median } from "./outlines";
import type { View } from "./read";

export const VOXEL = 0.015; // model units; the car is about 3.7 long
const MARGIN = 0.12; // voxels reach this far past the painted surface
const OUTLINE_VOTES = 2; // views needed to declare a voxel empty
const DEPTH_VOTES = 2;
const SHADOW_RATIO = 0.85; // brightness relative to the unshadowed floor
const SCALE = 16; // the shadow fit compares pictures shrunk this much
const VOXEL_SAMPLE = 12; // and casts the shadow of every this many voxels

export interface Grid {
  low: Vec3;
  shape: Vec3;
}

/** A value per voxel, the last axis fastest. */
export interface Volume extends Grid {
  data: Uint8Array;
}

export function makeGrid(points: Float64Array, faces: Int32Array): Grid {
  const low: Vec3 = [Infinity, Infinity, Infinity];
  const high: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const cell of faces) {
    for (let axis = 0; axis < 3; axis++) {
      low[axis] = Math.min(low[axis]!, points[cell * 3 + axis]! - MARGIN);
      high[axis] = Math.max(high[axis]!, points[cell * 3 + axis]! + MARGIN);
    }
  }
  return { low, shape: low.map((from, axis) => Math.ceil((high[axis]! - from) / VOXEL)) as Vec3 };
}

/** x, y, z of the middle of the voxels wanted. */
function centers({ low, shape: [nx, ny, nz] }: Grid, wanted: (index: number) => boolean): Float64Array {
  const out: number[] = [];
  let index = 0;
  for (let x = 0; x < nx; x++) {
    for (let y = 0; y < ny; y++) {
      for (let z = 0; z < nz; z++) {
        if (wanted(index++)) {
          out.push(low[0] + (x + 0.5) * VOXEL, low[1] + (y + 0.5) * VOXEL, low[2] + (z + 0.5) * VOXEL);
        }
      }
    }
  }
  return Float64Array.from(out);
}

export interface Vote {
  /** The voxel is outside the car's outline. */
  outside: Uint8Array;
  /** The voxel is in front of a painted surface. */
  inFront: Uint8Array;
}

export function voteView(
  voxels: Float64Array,
  view: View,
  outline: Uint8Array,
  camera: Camera,
  points: Float64Array,
  faces: Int32Array,
): Vote {
  const { width, height } = camera;
  const surface = rasterize(camera, points, faces);
  const nearCar = dilate(outline, view, 3);
  const position = project(camera, voxels);
  const outside = new Uint8Array(voxels.length / 3);
  const inFront = new Uint8Array(voxels.length / 3);
  for (let i = 0; i < outside.length; i++) {
    const x = Math.floor(position[i * 3]!);
    const y = Math.floor(position[i * 3 + 1]!);
    if (!(x >= 0 && x < width && y >= 0 && y < height)) continue;
    const at = y * width + x;
    outside[i] = nearCar[at]! ^ 1;
    if (view.painted[at] && surface.facing[at] && surface.depth[at] !== Infinity) {
      inFront[i] = position[i * 3 + 2]! < surface.depth[at]! - 1.5 * VOXEL ? 1 : 0;
    }
  }
  return { outside, inFront };
}

/** The grid and the centers of all its voxels, for the views to vote on. */
export function carveGrid(points: Float64Array, faces: Int32Array): { grid: Grid; voxels: Float64Array } {
  const grid = makeGrid(points, faces);
  return { grid, voxels: centers(grid, () => true) };
}

/** The voxels that could be car: space outside the outlines, or in front of a painted surface, is
 * empty. Several views must agree, because outlines and mesh depths both contain errors. */
export function carvedVolume(grid: Grid, outside: Uint8Array, inFront: Uint8Array): Volume {
  const data = outside.map((count, i) => (count < OUTLINE_VOTES && inFront[i]! < DEPTH_VOTES ? 1 : 0));
  // A narrow upright can project onto the paint behind it. Trust the silhouettes
  // where they bound it on all four sides, including the joints at either end.
  const [nx, ny, nz] = grid.shape;
  const reach = 4;
  const dx = reach * ny * nz;
  const dy = reach * nz;
  for (let x = reach; x < nx - reach; x++) {
    for (let y = reach; y < ny - reach; y++) {
      const start = (x * ny + y) * nz;
      let run = 0;
      for (let z = 0; z < nz; z++) {
        const i = start + z;
        if (
          outside[i]! < OUTLINE_VOTES &&
          outside[i - dx]! >= OUTLINE_VOTES &&
          outside[i + dx]! >= OUTLINE_VOTES &&
          outside[i - dy]! >= OUTLINE_VOTES &&
          outside[i + dy]! >= OUTLINE_VOTES
        ) {
          run++;
          if (run >= 2) {
            data[i - 1] = data[i] = 1;
            if (z >= 2 && outside[i - 2]! < OUTLINE_VOTES) data[i - 2] = 1;
            if (z + 1 < nz && outside[i + 1]! < OUTLINE_VOTES) data[i + 1] = 1;
          }
        } else run = 0;
      }
    }
  }
  return { ...grid, data };
}

export type Guess = [ground: number, sideways: number, away: number];

export interface ShadowTarget {
  camera: Camera;
  width: number;
  height: number;
  /** Shrunk masks of the floor in view, and of its shadowed part. */
  floor: Uint8Array;
  shadow: Uint8Array;
}

/** Drop points onto the floor along the light, whose slope is relative to the camera. */
export function castShadow(points: Float64Array, [ground, sideways, away]: Guess, camera: Camera): Float64Array {
  const [x, y] = camera.center;
  const length = Math.hypot(x, y);
  const [ax, ay] = [-x / length, -y / length];
  const slopeX = sideways * ay + away * ax;
  const slopeY = sideways * -ax + away * ay;
  const cast = new Float64Array(points.length);
  let out = 0;
  for (let i = 0; i < points.length; i += 3) {
    const height = points[i + 2]! - ground;
    if (!(height > 0)) continue;
    cast[out++] = points[i]! + height * slopeX;
    cast[out++] = points[i + 1]! + height * slopeY;
    cast[out++] = ground;
  }
  return cast.subarray(0, out);
}

/** How well the guess's shadows cover the captured ones, from 0 to 1. */
export function scoreShadow(voxels: Float64Array, targets: ShadowTarget[], guess: Guess): number {
  let overlap = 0;
  let total = 0;
  for (const { camera, width, height, floor, shadow } of targets) {
    const position = project(camera, castShadow(voxels, guess, camera));
    const cast = new Uint8Array(floor.length);
    for (let i = 0; i < position.length; i += 3) {
      const x = Math.floor(position[i]! / SCALE);
      const y = Math.floor(position[i + 1]! / SCALE);
      if (x >= 0 && x < width && y >= 0 && y < height) cast[y * width + x] = 1;
    }
    for (let i = 0; i < cast.length; i++) {
      const guessed = cast[i]! & floor[i]!;
      overlap += guessed & shadow[i]!;
      total += guessed | shadow[i]!;
    }
  }
  return overlap / Math.max(total, 1);
}

export interface Shadow {
  ground: number;
  /** Slope of the light, sideways and away from the camera. */
  light: [number, number];
  /** Brightness of shadowed floor per channel, relative to lit floor. */
  color: Vec3;
  /** The fit's score, from 0 to 1. */
  overlap: number;
}

const steps = (from: number, step: number, count: number) => Array.from({ length: count }, (_, i) => from + i * step);
const combine = (grounds: number[], sideways: number[], aways: number[]): Guess[] =>
  grounds.flatMap((g) => sideways.flatMap((s) => aways.map((a): Guess => [g, s, a])));

/** Scores each guess's shadows against the captured ones, in order. */
export type ShadowScorer = (voxels: Float64Array, targets: ShadowTarget[], guesses: Guess[]) => Promise<number[]>;

export async function fitShadow(
  volume: Volume,
  views: View[],
  outlines: Uint8Array[],
  backdrops: Map<string, Picture>,
  cameras: Camera[],
  lowest: number,
  score: ShadowScorer,
): Promise<Shadow> {
  let solid = 0;
  const voxels = centers(volume, (i) => volume.data[i] === 1 && solid++ % VOXEL_SAMPLE === 0);
  const ratios: number[][] = [[], [], []];
  const targets: ShadowTarget[] = [];
  for (let v = 0; v < views.length; v += 3) {
    const view = views[v]!;
    const { width, height, black, orbit } = view;
    const backdrop = backdrops.get(orbit)!;
    const floor = erode(
      outlines[v]!.map((set) => set ^ 1),
      view,
      9,
    );
    const target: ShadowTarget = {
      camera: cameras[v]!,
      width: Math.ceil(width / SCALE),
      height: Math.ceil(height / SCALE),
      floor: new Uint8Array(Math.ceil(width / SCALE) * Math.ceil(height / SCALE)),
      shadow: new Uint8Array(Math.ceil(width / SCALE) * Math.ceil(height / SCALE)),
    };
    for (let i = 0; i < floor.length; i++) {
      const ratio = [0, 1, 2].map((c) => black.data[i * 3 + c]! / Math.max(backdrop.data[i * 3 + c]!, 1));
      const shadowed = floor[i] === 1 && (ratio[0]! + ratio[1]! + ratio[2]!) / 3 < SHADOW_RATIO;
      if (shadowed) for (let c = 0; c < 3; c++) ratios[c]!.push(ratio[c]!);
      const x = i % width;
      const y = (i - x) / width;
      if (x % SCALE || y % SCALE) continue;
      const at = (y / SCALE) * target.width + x / SCALE;
      target.floor[at] = floor[i]!;
      target.shadow[at] = shadowed ? 1 : 0;
    }
    targets.push(target);
  }

  const bestOf = async (guesses: Guess[]) => {
    const scores = await score(voxels, targets, guesses);
    const overlap = Math.max(...scores);
    return { guess: guesses[scores.indexOf(overlap)]!, overlap };
  };
  let best = await bestOf(combine(steps(lowest - MARGIN, 0.02, 7), steps(-1.5, 0.25, 13), steps(-1.5, 0.25, 13)));
  for (const step of [0.5, 0.25]) {
    const [g, s, a] = best.guess;
    const near = (middle: number, size: number) => steps(middle - size * step, size * step, 3);
    best = await bestOf(combine(near(g, 0.02), near(s, 0.25), near(a, 0.25)));
  }
  const [ground, sideways, away] = best.guess;
  return {
    ground,
    light: [sideways, away],
    color: ratios.map((values) => median(Float64Array.from(values))) as Vec3,
    overlap: best.overlap,
  };
}

/** Smooth with a Gaussian along each axis, mirroring at the faces. */
function blur(data: Float32Array, shape: Vec3, sigma: number): Float32Array {
  const radius = Math.floor(4 * sigma + 0.5);
  const kernel = steps(-radius, 1, 2 * radius + 1).map((x) => Math.exp(-(x * x) / (2 * sigma * sigma)));
  const sum = kernel.reduce((a, b) => a + b);
  const strides = [shape[1] * shape[2], shape[2], 1];
  let source = data;
  for (const [axis, length] of shape.entries()) {
    const stride = strides[axis]!;
    const out = new Float32Array(source.length);
    for (let i = 0; i < source.length; i++) {
      const at = Math.floor(i / stride) % length;
      let value = 0;
      for (let k = -radius; k <= radius; k++) {
        let to = at + k;
        to = to < 0 ? -to - 1 : to >= length ? 2 * length - to - 1 : to;
        value += kernel[k + radius]! * source[i + (to - at) * stride]!;
      }
      out[i] = value / sum;
    }
    source = out;
  }
  return source;
}

export interface Mesh {
  vertices: number[][];
  faces: number[][];
}

/** The surface of the voxels above the floor. */
export function shellMesh({ data, low, shape }: Volume, ground: number): Mesh {
  const padded = shape.map((n) => n + 2) as Vec3;
  const [, ny, nz] = padded;
  const floor = Math.max(0, Math.trunc((ground - low[2]) / VOXEL));
  const solid = new Float32Array(padded[0] * ny * nz);
  let index = 0;
  for (let x = 0; x < shape[0]; x++) {
    for (let y = 0; y < shape[1]; y++) {
      for (let z = 0; z < shape[2]; z++, index++) {
        if (z >= floor) solid[((x + 1) * ny + y + 1) * nz + z + 1] = data[index]!;
      }
    }
  }
  const smooth = blur(solid, padded, 0.8);
  const surface = marchingCubes(padded, (x: number, y: number, z: number) => smooth[(x * ny + y) * nz + z]! - 0.5);

  // The library repeats a vertex in every cube that shares it.
  const vertices: number[][] = [];
  const numbers = new Map<string, number>();
  const welded = surface.positions.map((position: number[]) => {
    const key = position.map((value) => value.toFixed(5)).join();
    let number = numbers.get(key);
    if (number === undefined) {
      numbers.set(key, (number = vertices.length));
      vertices.push(position.map((value, axis) => low[axis]! + (value - 0.5) * VOXEL));
    }
    return number;
  });
  return { vertices, faces: surface.cells.map((face: number[]) => face.map((i) => welded[i]!)) };
}
