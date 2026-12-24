// The car model and capture helpers the lighting and wheel stages share.
import { join } from "node:path";

import { type Camera, type Optics, project, rasterize, rasterizeValues, rays, type Vec3 } from "../mesh/camera";
import { loadObj } from "../mesh/obj";
import { loadOutline, loadRgb } from "./image";
import { remapBilinear, remapNearest, resizeArea, resizeLinear } from "./numeric";

export const GAMMA = 2.4;
export const SURFACE_TOLERANCE = 0.03;
export const SHELL_CLEARANCE = 0.08;
export const NO_PAINT = 65535;
export const UV_STEPS = 4096;
export const MODEL = "mesh";

export interface ViewInfo {
  rotation: number[][];
  center: Vec3;
}

export interface ModelInfo extends Optics {
  front: Vec3;
  ground: number;
  light: [number, number];
  shadow: Vec3;
  views: Record<string, ViewInfo>;
}

export interface CarModel {
  captures: string;
  directory: string;
  info: ModelInfo;
  vertices: Float64Array;
  faces: Int32Array;
  uv: Float64Array | null;
  shellVertices: Float64Array;
  shellFaces: Int32Array;
  backdrops: Map<string, Float32Array>;
  outlines: Map<string, Uint8Array>;
}

const orbitOf = (name: string) => name.split("_")[0]!;

/** Orbits keep the first view in cameras.json, as the Python dict comprehension did. */
function orbitViews(info: ModelInfo): Map<string, ViewInfo> {
  const orbits = new Map<string, ViewInfo>();
  for (const [name, view] of Object.entries(info.views)) {
    const orbit = orbitOf(name);
    if (!orbits.has(orbit)) orbits.set(orbit, view);
  }
  return orbits;
}

export async function loadModel(captures: string, directory: string): Promise<CarModel> {
  const info = (await Bun.file(join(directory, "cameras.json")).json()) as ModelInfo;
  const mesh = await loadObj(join(directory, "mesh.obj"));
  const shell = await loadObj(join(directory, "shell.obj"));
  const model: CarModel = {
    captures,
    directory,
    info,
    vertices: mesh.points,
    faces: mesh.faces,
    uv: mesh.uv,
    shellVertices: shell.points,
    shellFaces: shell.faces,
    backdrops: new Map(),
    outlines: new Map(),
  };
  for (const orbit of orbitViews(info).keys()) {
    model.backdrops.set(orbit, toLinear(await loadRgb(join(directory, `backdrop_${orbit}.png`))));
  }
  return model;
}

export async function outlineOf(model: CarModel, name: string): Promise<Uint8Array> {
  let outline = model.outlines.get(name);
  if (!outline) {
    outline = await loadOutline(join(model.directory, `outline_${name}.png`));
    model.outlines.set(name, outline);
  }
  return outline;
}

export function toLinear(image: { width: number; height: number; data: Uint8Array }): Float32Array {
  const out = new Float32Array(image.data.length);
  for (let i = 0; i < out.length; i++) out[i] = (image.data[i]! / 255) ** GAMMA;
  return out;
}

export function cameraFor(info: ModelInfo, name: string, scale = 1): Camera {
  const view = info.views[name]!;
  const optics: Optics =
    scale === 1
      ? { width: info.width, height: info.height, focal: info.focal, principal: info.principal }
      : {
          width: Math.floor(info.width / scale),
          height: Math.floor(info.height / scale),
          focal: info.focal / scale,
          principal: [info.principal[0] / scale, info.principal[1] / scale],
        };
  return {
    ...optics,
    rotation: view.rotation.flat(),
    center: view.center,
  };
}

/** Project points with optional points at infinity (directions only), as Camera.project does. */
export function projectFlagged(
  camera: Camera,
  points: Float64Array,
  atInfinity: Uint8Array | null,
  out: Float32Array | Float64Array,
): void {
  const {
    rotation: r,
    center: [cx, cy, cz],
    focal,
    principal: [px, py],
  } = camera;
  for (let i = 0, p = 0; i < points.length; i += 3, p += 2) {
    const sky = atInfinity ? atInfinity[i / 3]! : 0;
    const x = points[i]! - (sky ? 0 : cx);
    const y = points[i + 1]! - (sky ? 0 : cy);
    const z = points[i + 2]! - (sky ? 0 : cz);
    const depth = r[6]! * x + r[7]! * y + r[8]! * z;
    const scale = depth > 1e-6 ? focal / depth : NaN;
    out[p] = (r[0]! * x + r[1]! * y + r[2]! * z) * scale + px;
    out[p + 1] = (r[3]! * x + r[4]! * y + r[5]! * z) * scale + py;
  }
}

/** Sample an image at pixel positions (as cv2.remap with LINEAR) and a zero border. */
export function sampleBilinear(
  image: Float32Array,
  width: number,
  height: number,
  channels: number,
  position: Float64Array | Float32Array,
): Float32Array {
  const count = position.length / 2;
  const xs = new Float32Array(count);
  const ys = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const x = position[i * 2]!;
    const y = position[i * 2 + 1]!;
    xs[i] = (Number.isNaN(x) ? -10 : x) - 0.5;
    ys[i] = (Number.isNaN(y) ? -10 : y) - 0.5;
  }
  return remapBilinear(image, width, height, channels, xs, ys);
}

export function sampleNearest(
  image: Float32Array,
  width: number,
  height: number,
  channels: number,
  xs: Float32Array,
  ys: Float32Array,
): Float32Array {
  return remapNearest(image, width, height, channels, xs, ys);
}

/** Normalize a weighted sum, filling unweighted pixels from their surroundings. */
export function fillGaps(
  image: Float32Array,
  weight: Float32Array,
  width: number,
  height: number,
  channels: number,
): Float32Array {
  if (width > 1 && height > 1) {
    const known = new Float32Array(width * height);
    const total = new Float32Array(image.length);
    for (let i = 0; i < known.length; i++) {
      const positive = weight[i]! > 0;
      known[i] = positive ? 1 : 0;
      const divisor = positive ? weight[i]! : 1;
      for (let c = 0; c < channels; c++) total[i * channels + c] = image[i * channels + c]! / divisor;
    }
    const dw = Math.max(1, Math.floor(width / 2));
    const dh = Math.max(1, Math.floor(height / 2));
    const coarse = fillGaps(
      resizeArea(total, width, height, dw, dh, channels),
      resizeArea(known, width, height, dw, dh, 1),
      dw,
      dh,
      channels,
    );
    const upscaled = resizeLinear(coarse, dw, dh, width, height, channels);
    for (let i = 0; i < known.length; i++) {
      if (known[i]! > 0) {
        for (let c = 0; c < channels; c++) upscaled[i * channels + c] = total[i * channels + c]!;
      }
    }
    return upscaled;
  }
  const total = new Float32Array(image.length);
  for (let i = 0; i < weight.length; i++) {
    const divisor = weight[i]! > 0 ? weight[i]! : 1;
    for (let c = 0; c < channels; c++) total[i * channels + c] = image[i * channels + c]! / divisor;
  }
  return total;
}

export interface Surfaces {
  depth: Float32Array;
  onMesh: Uint8Array;
  uv: Float32Array | null;
}

/** Car depth, whether each pixel shows the painted mesh rather than the shell, and mesh UVs. */
export function surfaces(model: CarModel, camera: Camera): Surfaces {
  const mesh = rasterizeValuesFor(model, camera);
  const shell = rasterize(camera, model.shellVertices, model.shellFaces);
  const depth = new Float32Array(camera.width * camera.height);
  const onMesh = new Uint8Array(depth.length);
  for (let i = 0; i < depth.length; i++) {
    const meshDepth = mesh.depth[i]!;
    const shellDepth = shell.depth[i]!;
    const on =
      Number.isFinite(meshDepth) &&
      ((mesh.facing[i] === 1 && meshDepth < shellDepth + SHELL_CLEARANCE) || !Number.isFinite(shellDepth));
    onMesh[i] = on ? 1 : 0;
    depth[i] = on ? meshDepth : shellDepth;
  }
  return { depth, onMesh, uv: mesh.uv };
}

function rasterizeValuesFor(model: CarModel, camera: Camera) {
  const result = rasterizeValues(
    camera,
    model.vertices,
    model.faces,
    model.uv ?? new Float64Array((model.vertices.length / 3) * 2),
    2,
  );
  return {
    depth: result.depth,
    facing: result.facing,
    uv: model.uv ? result.values : null,
  };
}

/** Drop points onto the floor along the light, dropping straight down for a zero slope. */
export function castShadow(
  points: Float64Array,
  ground: number,
  slope: [number, number],
  camera: Camera,
): Float64Array {
  const length = Math.hypot(camera.center[0], camera.center[1]);
  const away: [number, number] = [-camera.center[0] / length, -camera.center[1] / length];
  const sideways: [number, number] = [away[1], -away[0]];
  const step: [number, number] = [
    slope[0] * sideways[0] + slope[1] * away[0],
    slope[0] * sideways[1] + slope[1] * away[1],
  ];
  const out = new Float64Array(points.length);
  for (let i = 0; i < points.length; i += 3) {
    const height = points[i + 2]! - ground;
    out[i] = points[i]! + height * step[0];
    out[i + 1] = points[i + 1]! + height * step[1];
    out[i + 2] = ground;
  }
  return out;
}

const elevation = (center: ArrayLike<number>) =>
  (Math.asin(center[2]! / Math.hypot(center[0]!, center[1]!, center[2]!)) * 180) / Math.PI;

function rotate3(matrix: number[][], spin: number[][]): number[][] {
  // matrix @ spin.T
  return matrix.map((row) =>
    [0, 1, 2].map((column) => row[0]! * spin[column]![0]! + row[1]! * spin[column]![1]! + row[2]! * spin[column]![2]!),
  );
}

/** The scene without the car or its shadow, in linear light. */
export function scene(model: CarModel, camera: Camera): Float32Array {
  const info = model.info;
  const orbits = orbitViews(info);
  const heights = new Map<string, number>();
  for (const [orbit, view] of orbits) heights.set(orbit, elevation(view.center));
  const target = elevation(camera.center);
  let below: string | null = null;
  let above: string | null = null;
  for (const [orbit, height] of heights) {
    if (height <= target && (below === null || height > heights.get(below)!)) below = orbit;
    if (height > target && (above === null || height < heights.get(above)!)) above = orbit;
  }
  const shares = new Map<string, number>();
  if (below === null || above === null) {
    shares.set((below ?? above)!, 1);
  } else {
    const share = (target - heights.get(below)!) / (heights.get(above)! - heights.get(below)!);
    shares.set(below, 1 - share);
    shares.set(above, share);
  }
  const width = camera.width;
  const height = camera.height;
  const pixelRays = rays(camera);
  const points = new Float64Array(pixelRays.length);
  const sky = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < pixelRays.length; i += 3, p++) {
    const rayZ = pixelRays[i + 2]!;
    const distance = (info.ground - camera.center[2]) / rayZ;
    const isSky = distance <= 0 || distance > 1e4;
    sky[p] = isSky && !Number.isNaN(distance) ? 1 : 0;
    const scale = isSky ? 0 : distance;
    points[i] = isSky ? pixelRays[i]! : pixelRays[i]! * scale + camera.center[0];
    points[i + 1] = isSky ? pixelRays[i + 1]! : pixelRays[i + 1]! * scale + camera.center[1];
    points[i + 2] = isSky ? pixelRays[i + 2]! : pixelRays[i + 2]! * scale + camera.center[2];
  }
  const total = new Float32Array(width * height * 3);
  const weight = new Float32Array(width * height);
  const flat = new Float32Array(width * height * 2);
  for (const [orbit, share] of shares) {
    const view = orbits.get(orbit)!;
    const center = view.center;
    const turn = Math.atan2(camera.center[1], camera.center[0]) - Math.atan2(center[1], center[0]);
    const spin = [
      [Math.cos(turn), -Math.sin(turn), 0],
      [Math.sin(turn), Math.cos(turn), 0],
      [0, 0, 1],
    ];
    const rotation = rotate3(view.rotation, spin);
    const spun: Vec3 = [
      spin[0]![0]! * center[0] + spin[0]![1]! * center[1] + spin[0]![2]! * center[2],
      spin[1]![0]! * center[0] + spin[1]![1]! * center[1] + spin[1]![2]! * center[2],
      spin[2]![0]! * center[0] + spin[2]![1]! * center[1] + spin[2]![2]! * center[2],
    ];
    const source: Camera = {
      width: info.width,
      height: info.height,
      focal: info.focal,
      principal: info.principal,
      rotation: rotation.flat(),
      center: spun,
    };
    projectFlagged(source, points, sky, flat);
    const plate = model.backdrops.get(orbit)!;
    const xs = new Float32Array(width * height);
    const ys = new Float32Array(width * height);
    const maxX = info.width - 0.5;
    const maxY = info.height - 0.5;
    for (let i = 0; i < xs.length; i++) {
      let x = flat[i * 2]!;
      let y = flat[i * 2 + 1]!;
      if (Number.isNaN(x)) x = 0;
      if (Number.isNaN(y)) y = 0;
      x = Math.min(Math.max(x, 0.5), maxX) - 0.5;
      y = Math.min(Math.max(y, 0.5), maxY) - 0.5;
      xs[i] = x;
      ys[i] = y;
    }
    const sampled = remapBilinear(plate, info.width, info.height, 3, xs, ys);
    for (let i = 0; i < width * height; i++) {
      total[i * 3]! += sampled[i * 3]! * share;
      total[i * 3 + 1]! += sampled[i * 3 + 1]! * share;
      total[i * 3 + 2]! += sampled[i * 3 + 2]! * share;
      weight[i]! += share;
    }
  }
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < 3; c++) total[i * 3 + c]! /= weight[i]!;
  }
  return total;
}

export { orbitOf, project };
