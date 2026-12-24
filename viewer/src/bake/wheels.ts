// Rebuild each wheel's outer face as one sharp texture on a turned (lathe-like) surface, so
// lettering and spokes from different views agree.
import { type Camera, project, rays, type Vec3 } from "../mesh/camera";
import { GAMMA, type ModelInfo } from "./model";
import { blur, nelderMead, percentile, remapBilinear } from "./numeric";

export const RADII = Array.from({ length: 18 }, (_, i) => 0.27 + i * 0.005);
export const RINGS = 48;
export const SPOKES = 256;
export const TEXTURE = 320;
export const MIN_FACING = 0.6;
export const DEPTHS = Array.from({ length: 57 }, (_, i) => -0.4 + (i * 0.56) / 56);
export const DEPTH_CHANGE_COST = 0.02;
const EDGE = 0.985;
const MIN_DRAWN_FACING: [number, number] = [0.12, 0.25];

export interface WheelView {
  camera: Camera;
  image: Float32Array; // linear light
  unpainted: Uint8Array; // pixels of the car a paint doesn't cover, 0/1
}

export interface Wheel {
  center: Vec3;
  axle: Vec3; // points away from the car
  radius: number;
  profile: Float64Array; // depth along the axle at RINGS distances from it, in radii
  texture: Float32Array | null;
}

export interface WheelData extends Wheel {
  texture: Float32Array;
}

const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const norm = (a: ArrayLike<number>) => Math.hypot(a[0]!, a[1]!, a[2]!);
const unit = (a: ArrayLike<number>): Vec3 => {
  const length = norm(a);
  return [a[0]! / length, a[1]! / length, a[2]! / length];
};

function axes(wheel: Wheel): [Vec3, Vec3] {
  const across = unit(cross([0, 0, 1], wheel.axle));
  return [across, unit(cross(wheel.axle, across))];
}

function profileAt(profile: Float64Array, distance: number): number {
  const last = RINGS - 1;
  if (distance <= 0.5 / RINGS) return profile[0]!;
  if (distance >= (last + 0.5) / RINGS) return profile[last]!;
  const position = distance * RINGS - 0.5;
  const index = Math.floor(position);
  const fraction = position - index;
  return profile[index]! + (profile[Math.min(index + 1, last)]! - profile[index]!) * fraction;
}

function points(wheel: Wheel, x: ArrayLike<number>, y: ArrayLike<number>, shift = 0): Float64Array {
  const [across, up] = axes(wheel);
  const out = new Float64Array(x.length * 3);
  const [cx, cy, cz] = wheel.center;
  const [ax, ay, az] = wheel.axle;
  for (let i = 0; i < x.length; i++) {
    const px = x[i]!;
    const py = y[i]!;
    const depth = profileAt(wheel.profile, Math.hypot(px, py)) + shift;
    out[i * 3] = cx + wheel.radius * (px * across[0] + py * up[0] + depth * ax);
    out[i * 3 + 1] = cy + wheel.radius * (px * across[1] + py * up[1] + depth * ay);
    out[i * 3 + 2] = cz + wheel.radius * (px * across[2] + py * up[2] + depth * az);
  }
  return out;
}

function facing(wheel: Wheel, camera: Camera): number {
  const toward = [
    camera.center[0] - wheel.center[0],
    camera.center[1] - wheel.center[1],
    camera.center[2] - wheel.center[2],
  ];
  return dot(toward, wheel.axle) / norm(toward);
}

function projectXY(camera: Camera, points: Float64Array): Float64Array {
  const projected = project(camera, points);
  const count = projected.length / 3;
  const out = new Float64Array(count * 2);
  for (let i = 0; i < count; i++) {
    out[i * 2] = projected[i * 3]!;
    out[i * 2 + 1] = projected[i * 3 + 1]!;
  }
  return out;
}

function coordinates(view: WheelView, position: Float64Array): { xs: Float32Array; ys: Float32Array } {
  const count = position.length / 2;
  const xs = new Float32Array(count);
  const ys = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const x = position[i * 2]!;
    const y = position[i * 2 + 1]!;
    xs[i] = (Number.isNaN(x) ? -10 : x) - 0.5;
    ys[i] = (Number.isNaN(y) ? -10 : y) - 0.5;
  }
  return { xs, ys };
}

function sampleUnpainted(view: WheelView, position: Float64Array): Float32Array {
  const { width, height } = view.camera;
  const { xs, ys } = coordinates(view, position);
  return remapBilinear(view.unpainted, width, height, 1, xs, ys);
}

function read(view: WheelView, position: Float64Array): { color: Float32Array; known: Float32Array } {
  const { width, height } = view.camera;
  const { xs, ys } = coordinates(view, position);
  const color = remapBilinear(view.image, width, height, 3, xs, ys);
  const free = remapBilinear(view.unpainted, width, height, 1, xs, ys);
  const known = new Float32Array(free.length);
  for (let i = 0; i < free.length; i++) known[i] = free[i]! > 0.99 ? 1 : 0;
  return { color, known };
}

/** Draw the face over the allowed pixels of a linear image, unless the car is well in front. */
export function drawWheel(
  wheel: Wheel,
  camera: Camera,
  image: Float32Array,
  allowed: Uint8Array,
  depth: Float32Array,
): void {
  const [low, high] = MIN_DRAWN_FACING;
  const strength = Math.min(Math.max((facing(wheel, camera) - low) / (high - low), 0), 1);
  if (strength === 0 || !wheel.texture) return;
  const pixelRays = rays(camera);
  const [across, up] = axes(wheel);
  const [cx, cy, cz] = wheel.center;
  const [ax, ay, az] = wheel.axle;
  const [wcx, wcy, wcz] = camera.center;
  const toCenter = (cx - wcx) * ax + (cy - wcy) * ay + (cz - wcz) * az;
  const texture = wheel.texture;
  for (let i = 0; i < allowed.length; i++) {
    if (!allowed[i]) continue;
    const rx = pixelRays[i * 3]!;
    const ry = pixelRays[i * 3 + 1]!;
    const rz = pixelRays[i * 3 + 2]!;
    let slope = rx * ax + ry * ay + rz * az;
    if (Math.abs(slope) < 1e-6) slope = 1e-6;
    let surface = 0;
    let x = 0;
    let y = 0;
    let distance = 0;
    for (let iteration = 0; iteration < 12; iteration++) {
      distance = (toCenter + surface * wheel.radius) / slope;
      const ox = rx * distance + wcx - cx;
      const oy = ry * distance + wcy - cy;
      const oz = rz * distance + wcz - cz;
      x = (ox * across[0] + oy * across[1] + oz * across[2]) / wheel.radius;
      y = (ox * up[0] + oy * up[1] + oz * up[2]) / wheel.radius;
      surface = (surface + profileAt(wheel.profile, Math.hypot(x, y))) / 2;
    }
    const ring = Math.hypot(x, y);
    const face = toCenter / slope;
    const seen = distance > 0 && ring < 1 && depth[i]! > face - 0.3 * wheel.radius;
    if (!seen) continue;
    const share = strength * Math.min(Math.max((1 - ring) / (1 - EDGE), 0), 1);
    if (share === 0) continue;
    const px = ((x + 1) / 2) * TEXTURE - 0.5;
    const py = ((1 - y) / 2) * TEXTURE - 0.5;
    const x0 = Math.floor(px);
    const y0 = Math.floor(py);
    const at = i * 3;
    const inside = x0 >= 0 && x0 < TEXTURE && y0 >= 0 && y0 < TEXTURE;
    const fx = px - x0;
    const fy = py - y0;
    const x1 = x0 + 1;
    const y1 = y0 + 1;
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      if (inside) {
        const p00 = texture[(y0 * TEXTURE + x0) * 3 + c]!;
        const p10 = x1 < TEXTURE ? texture[(y0 * TEXTURE + x1) * 3 + c]! : 0;
        const p01 = y1 < TEXTURE ? texture[(y1 * TEXTURE + x0) * 3 + c]! : 0;
        const p11 = x1 < TEXTURE && y1 < TEXTURE ? texture[(y1 * TEXTURE + x1) * 3 + c]! : 0;
        sum += (1 - fx) * (1 - fy) * p00;
        sum += fx * (1 - fy) * p10;
        sum += (1 - fx) * fy * p01;
        sum += fx * fy * p11;
      }
      image[at + c]! += share * (sum - image[at + c]!);
    }
  }
}

function polar(): { x: Float64Array; y: Float64Array } {
  const count = RINGS * SPOKES;
  const x = new Float64Array(count);
  const y = new Float64Array(count);
  for (let ring = 0; ring < RINGS; ring++) {
    const radius = (ring + 0.5) / RINGS;
    for (let spoke = 0; spoke < SPOKES; spoke++) {
      const angle = (spoke * 2 * Math.PI) / SPOKES;
      const at = ring * SPOKES + spoke;
      x[at] = radius * Math.cos(angle);
      y[at] = radius * Math.sin(angle);
    }
  }
  return { x, y };
}

const POLAR = polar();

function disagreement(wheel: Wheel, views: WheelView[], shift = 0): Float64Array {
  const count = RINGS * SPOKES;
  const points3 = points(wheel, POLAR.x, POLAR.y, shift);
  const details: Float32Array[] = [];
  const weights: Float32Array[] = [];
  for (const view of views) {
    const position = projectXY(view.camera, points3);
    const { color, known } = read(view, position);
    const gray = new Float32Array(count);
    const weight = known;
    for (let i = 0; i < count; i++) {
      gray[i] = ((color[i * 3]! + color[i * 3 + 1]! + color[i * 3 + 2]!) / 3) ** (1 / GAMMA);
    }
    const wrappedGray = new Float32Array(RINGS * (SPOKES + 48));
    const wrappedWeight = new Float32Array(RINGS * (SPOKES + 48));
    const wide = SPOKES + 48;
    for (let ring = 0; ring < RINGS; ring++) {
      for (let spoke = 0; spoke < wide; spoke++) {
        const source = ring * SPOKES + ((((spoke - 24) % SPOKES) + SPOKES) % SPOKES);
        wrappedGray[ring * wide + spoke] = gray[source]! * weight[source]!;
        wrappedWeight[ring * wide + spoke] = weight[source]!;
      }
    }
    const total = blur(wrappedGray, wide, RINGS, 1, 6);
    const countBlur = blur(wrappedWeight, wide, RINGS, 1, 6);
    const detail = new Float32Array(count);
    const mask = new Float32Array(count);
    const square = Math.max(facing(wheel, view.camera), 0) ** 2;
    for (let ring = 0; ring < RINGS; ring++) {
      for (let spoke = 0; spoke < SPOKES; spoke++) {
        const at = ring * SPOKES + spoke;
        const totalAt = total[ring * wide + spoke + 24]!;
        const countAt = Math.max(countBlur[ring * wide + spoke + 24]!, 1e-6);
        detail[at] = weight[at] ? gray[at]! - totalAt / countAt : 0;
        mask[at] = weight[at]! * square;
      }
    }
    details.push(detail);
    weights.push(mask);
  }
  const spread = new Float64Array(RINGS);
  const denominator = new Float64Array(RINGS);
  if (views.length === 0) return spread;
  for (let ring = 0; ring < RINGS; ring++) {
    for (let spoke = 0; spoke < SPOKES; spoke++) {
      const at = ring * SPOKES + spoke;
      let weightSum = 0;
      let detailSum = 0;
      let detailSquare = 0;
      for (let v = 0; v < views.length; v++) {
        const w = weights[v]![at]!;
        const d = details[v]![at]!;
        weightSum += w;
        detailSum += d * w;
        detailSquare += w * d * d;
      }
      const mean = detailSum / Math.max(weightSum, 1e-6);
      let variance = 0;
      for (let v = 0; v < views.length; v++) {
        const w = weights[v]![at]!;
        const d = details[v]![at]!;
        variance += w * (d - mean) ** 2;
      }
      spread[ring]! += variance;
      denominator[ring]! += detailSquare;
    }
  }
  for (let ring = 0; ring < RINGS; ring++) spread[ring] = spread[ring]! / Math.max(denominator[ring]!, 1e-3);
  return spread;
}

function arange(from: number, to: number, step: number): number[] {
  const count = Math.max(0, Math.ceil((to - from) / step));
  return Array.from({ length: count }, (_, i) => from + i * step);
}

function locate(
  views: WheelView[],
  front: Vec3,
  side: Vec3,
  ground: number,
  height: number,
  offset: number,
  span: [number, number],
): Wheel {
  let view = views[0]!;
  let bestFacing = -Infinity;
  for (const candidate of views) {
    const value = dot(candidate.camera.center, side) / norm(candidate.camera.center);
    if (value > bestFacing) {
      bestFacing = value;
      view = candidate;
    }
  }
  const angle = Array.from({ length: 96 }, (_, i) => (i * 2 * Math.PI) / 96);
  const arch = angle.map((a) => Math.sin(a) > 0.2);
  const rings = [0.3, 0.5, 0.7, 0.8, 0.9, 0.96, 1.12, 1.18];
  const xs = new Float64Array(rings.length * angle.length);
  const ys = new Float64Array(rings.length * angle.length);
  for (let r = 0; r < rings.length; r++) {
    for (let k = 0; k < angle.length; k++) {
      const at = r * angle.length + k;
      xs[at] = rings[r]! * Math.cos(angle[k]!);
      ys[at] = rings[r]! * Math.sin(angle[k]!);
    }
  }
  let best = -Infinity;
  let found: Wheel | null = null;
  for (const radius of RADII) {
    const heightRadius = radius * height;
    for (const along of arange(span[0], span[1], 0.008)) {
      const center: Vec3 = [
        front[0] * along + side[0] * offset,
        front[1] * along + side[1] * offset,
        ground + heightRadius,
      ];
      const wheel: Wheel = {
        center,
        axle: side,
        radius: heightRadius,
        profile: new Float64Array(RINGS),
        texture: null,
      };
      const position = projectXY(view.camera, points(wheel, xs, ys));
      const free = sampleUnpainted(view, position);
      let nearSum = 0;
      for (let i = 0; i < 6 * angle.length; i++) nearSum += free[i]!;
      let archSum = 0;
      let archCount = 0;
      for (let r = 6; r < rings.length; r++) {
        for (let k = 0; k < angle.length; k++) {
          if (!arch[k]) continue;
          archSum += free[r * angle.length + k]!;
          archCount++;
        }
      }
      const score = nearSum / (6 * angle.length) - archSum / archCount + (0.3 * heightRadius) / height;
      if (score > best) {
        best = score;
        found = wheel;
      }
    }
  }
  return found!;
}

function moved(change: ArrayLike<number>, base: Wheel): Wheel {
  const [across, up] = axes(base);
  const axle: Vec3 = [
    base.axle[0] + (change[1]! / 10) * across[0] + (change[2]! / 10) * up[0],
    base.axle[1] + (change[1]! / 10) * across[1] + (change[2]! / 10) * up[1],
    base.axle[2] + (change[1]! / 10) * across[2] + (change[2]! / 10) * up[2],
  ];
  const normalized = unit(axle);
  return {
    center: [
      base.center[0] + (change[0]! / 10) * base.radius * base.axle[0],
      base.center[1] + (change[0]! / 10) * base.radius * base.axle[1],
      base.center[2] + (change[0]! / 10) * base.radius * base.axle[2],
    ],
    axle: normalized,
    radius: base.radius,
    profile: base.profile,
    texture: null,
  };
}

function align(wheel: Wheel, views: WheelView[]): Wheel {
  const weights = Float64Array.from({ length: RINGS }, (_, i) => i + 0.5);
  const weightSum = weights.reduce((sum, value) => sum + value, 0);
  const cost = (change: number[], base: Wheel) => {
    const values = disagreement(moved(change, base), views);
    let weighted = 0;
    for (let i = 0; i < RINGS; i++) weighted += values[i]! * weights[i]!;
    return weighted / weightSum + 0.002 * (change[1]! ** 2 + change[2]! ** 2);
  };
  for (let iteration = 0; iteration < 2; iteration++) {
    let start = [0, 0, 0];
    let startCost = Infinity;
    for (let i = 0; i < 25; i++) {
      const offset = -3 + (i * 6) / 24;
      const candidate = [offset, 0, 0];
      const value = cost(candidate, wheel);
      if (value < startCost) {
        startCost = value;
        start = candidate;
      }
    }
    const simplex = [
      start.slice(),
      [start[0]! + 0.3, start[1]!, start[2]!],
      [start[0]!, start[1]! + 0.3, start[2]!],
      [start[0]!, start[1]!, start[2]! + 0.3],
    ];
    const result = nelderMead((change) => cost(change, wheel), start, {
      initialSimplex: simplex,
      maxFunctionEvaluations: 70,
      xTolerance: 0.01,
      fTolerance: 1e-4,
    });
    wheel = moved(result, wheel);
    const flat: Wheel = {
      center: wheel.center,
      axle: wheel.axle,
      radius: wheel.radius,
      profile: new Float64Array(RINGS),
      texture: null,
    };
    const count = DEPTHS.length;
    const costs = new Float32Array(count * RINGS);
    for (let d = 0; d < count; d++) {
      const values = disagreement(flat, views, DEPTHS[d]);
      for (let ring = 0; ring < RINGS; ring++) costs[d * RINGS + ring] = values[ring]!;
    }
    const blurred = blur(costs, RINGS, count, 1, 1);
    const jump = new Float32Array(count * count);
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < count; j++) jump[i * count + j] = DEPTH_CHANGE_COST * Math.abs(i - j);
    }
    let total = new Float64Array(count);
    for (let d = 0; d < count; d++) total[d] = blurred[d * RINGS]!;
    const previous: Int32Array[] = [];
    for (let ring = 1; ring < RINGS; ring++) {
      const choice = new Int32Array(count);
      const next = new Float64Array(count);
      for (let i = 0; i < count; i++) {
        let best = Infinity;
        let bestJ = 0;
        for (let j = 0; j < count; j++) {
          const value = total[j]! + jump[i * count + j]!;
          if (value < best) {
            best = value;
            bestJ = j;
          }
        }
        choice[i] = bestJ;
        next[i] = best + blurred[i * RINGS + ring]!;
      }
      previous.push(choice);
      total = next;
    }
    let bestIndex = 0;
    for (let i = 1; i < count; i++) if (total[i]! < total[bestIndex]!) bestIndex = i;
    const path = [bestIndex];
    for (let back = previous.length - 1; back >= 0; back--) path.push(previous[back]![path[path.length - 1]!]!);
    const profile = new Float64Array(RINGS);
    const padded = new Float64Array(RINGS + 4);
    for (let i = 0; i < RINGS + 4; i++) {
      const index = Math.min(Math.max(i - 2, 0), RINGS - 1);
      padded[i] = DEPTHS[path[RINGS - 1 - index]!]!;
    }
    for (let i = 0; i < RINGS; i++) {
      let sum = 0;
      for (let k = 0; k < 5; k++) sum += padded[i + k]!;
      profile[i] = sum / 5;
    }
    wheel = { center: wheel.center, axle: wheel.axle, radius: wheel.radius, profile, texture: null };
  }
  return wheel;
}

function paintFace(wheel: Wheel, views: WheelView[]): void {
  const grid = Float64Array.from({ length: TEXTURE }, (_, i) => ((i + 0.5) / TEXTURE) * 2 - 1);
  const count = TEXTURE * TEXTURE;
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  for (let row = 0; row < TEXTURE; row++) {
    const y = -grid[row]!;
    for (let column = 0; column < TEXTURE; column++) {
      xs[row * TEXTURE + column] = grid[column]!;
      ys[row * TEXTURE + column] = y;
    }
  }
  const points3 = points(wheel, xs, ys);
  const colors: Float32Array[] = [];
  const weights: Float32Array[] = [];
  for (const view of views) {
    const { color, known } = read(view, projectXY(view.camera, points3));
    const weight = new Float32Array(count);
    const facingWeight = facing(wheel, view.camera) ** 8;
    for (let i = 0; i < count; i++) weight[i] = (known[i]! + 1e-6) * facingWeight;
    colors.push(color);
    weights.push(weight);
  }
  const texture = new Float32Array(count * 3);
  const viewCount = views.length;
  if (viewCount === 0) {
    wheel.texture = texture;
    return;
  }
  const sorted = new Int32Array(viewCount);
  const means = new Float64Array(viewCount);
  const ranked = new Float64Array(viewCount);
  for (let pixel = 0; pixel < count; pixel++) {
    for (let v = 0; v < viewCount; v++) {
      const at = pixel * 3;
      const color = colors[v]!;
      means[v] = (color[at]! + color[at + 1]! + color[at + 2]!) / 3;
      sorted[v] = v;
    }
    for (let i = 1; i < viewCount; i++) {
      const value = sorted[i]!;
      const mean = means[value]!;
      let j = i - 1;
      while (j >= 0 && means[sorted[j]!]! > mean) {
        sorted[j + 1] = sorted[j]!;
        j--;
      }
      sorted[j + 1] = value;
    }
    let total = 0;
    for (let v = 0; v < viewCount; v++) total += weights[v]![pixel]!;
    let cumulative = 0;
    let below = 0;
    for (let v = 0; v < viewCount; v++) {
      cumulative += weights[sorted[v]!]![pixel]!;
      ranked[v] = cumulative;
    }
    for (let v = 0; v < viewCount; v++) if (ranked[v]! < total / 2) below++;
    const chosen = sorted[below]!;
    const at = pixel * 3;
    const color = colors[chosen]!;
    texture[at] = color[at]!;
    texture[at + 1] = color[at + 1]!;
    texture[at + 2] = color[at + 2]!;
  }
  wheel.texture = texture;
}

function medianRow(values: Float64Array, offset: number, length: number): number {
  const row = values.slice(offset, offset + length).sort();
  return (row[(length - 1) >> 1]! + row[length >> 1]!) / 2;
}

function recenter(wheel: Wheel, views: WheelView[]): Wheel {
  paintFace(wheel, views);
  const texture = wheel.texture!;
  const gray = new Float32Array(TEXTURE * TEXTURE);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = ((texture[i * 3]! + texture[i * 3 + 1]! + texture[i * 3 + 2]!) / 3) ** (1 / GAMMA);
  }
  const face = blur(gray, TEXTURE, TEXTURE, 1, 1.5);
  const sampleAt = (right: number, up: number): Float64Array => {
    const rows = RINGS - RINGS / 6;
    const xs = new Float32Array(rows * SPOKES);
    const ys = new Float32Array(rows * SPOKES);
    for (let ring = 0; ring < rows; ring++) {
      const sourceRing = ring + RINGS / 6;
      for (let spoke = 0; spoke < SPOKES; spoke++) {
        const at = sourceRing * SPOKES + spoke;
        const x = POLAR.x[at]!;
        const y = POLAR.y[at]!;
        const index = ring * SPOKES + spoke;
        xs[index] = ((x * 0.85 + right + 1) / 2) * TEXTURE - 0.5;
        ys[index] = ((1 - y * 0.85 - up) / 2) * TEXTURE - 0.5;
      }
    }
    const sampled = remapBilinear(face, TEXTURE, TEXTURE, 1, xs, ys);
    return Float64Array.from(sampled);
  };
  const lopsided = (shift: number[]): number => {
    const values = sampleAt(shift[0]! / 10, shift[1]! / 10);
    const rows = RINGS - RINGS / 6;
    let total = 0;
    for (let ring = 0; ring < rows; ring++) {
      const middle = medianRow(values, ring * SPOKES, SPOKES);
      for (let spoke = 0; spoke < SPOKES; spoke++) {
        total += Math.min(Math.abs(values[ring * SPOKES + spoke]! - middle), 0.1);
      }
    }
    return total / values.length;
  };
  let start = [0, 0];
  let best = Infinity;
  for (let i = 0; i < 13; i++) {
    const right = -1.5 + (i * 3) / 12;
    for (let j = 0; j < 13; j++) {
      const up = -1.5 + (j * 3) / 12;
      const value = lopsided([right, up]);
      if (value < best) {
        best = value;
        start = [right, up];
      }
    }
  }
  const fitted = nelderMead(lopsided, start);
  const right = fitted[0]! / 10;
  const up = fitted[1]! / 10;
  const [across, upward] = axes(wheel);
  const center: Vec3 = [
    wheel.center[0] + wheel.radius * (right * across[0] + up * upward[0]),
    wheel.center[1] + wheel.radius * (right * across[1] + up * upward[1]),
    wheel.center[2] + wheel.radius * (right * across[2] + up * upward[2]),
  ];
  const angles = Array.from({ length: 23 }, (_, i) => ((215 + i * 5) * Math.PI) / 180);
  const reaches = Array.from({ length: 61 }, (_, i) => 0.8 + (i * 0.3) / 60);
  const tail = wheel.profile.slice(RINGS - RINGS / 4).reduce((sum, value) => sum + value, 0) / (RINGS / 4);
  const disc: Wheel = {
    center,
    axle: wheel.axle,
    radius: wheel.radius,
    profile: new Float64Array(RINGS).fill(tail),
    texture: null,
  };
  const xs = new Float64Array(reaches.length * angles.length);
  const ys = new Float64Array(reaches.length * angles.length);
  for (let r = 0; r < reaches.length; r++) {
    for (let a = 0; a < angles.length; a++) {
      const at = r * angles.length + a;
      xs[at] = reaches[r]! * Math.cos(angles[a]!);
      ys[at] = reaches[r]! * Math.sin(angles[a]!);
    }
  }
  const discPoints = points(disc, xs, ys);
  const onCar = new Float32Array(reaches.length * angles.length);
  for (const view of views) {
    const known = read(view, projectXY(view.camera, discPoints)).known;
    for (let i = 0; i < onCar.length; i++) onCar[i]! += known[i]!;
  }
  const counts = new Int32Array(angles.length);
  for (let a = 0; a < angles.length; a++) {
    let count = 0;
    for (let r = 0; r < reaches.length; r++) {
      const at = r * angles.length + a;
      if (onCar[at]! / views.length > 0.5) count++;
    }
    counts[a] = count;
  }
  const values = Array.from(counts, (count) => reaches[Math.max(count - 1, 0)]!).sort((a, b) => a - b);
  const radius = wheel.radius * values[(values.length - 1) >> 1]!;
  return { center, axle: wheel.axle, radius, profile: new Float64Array(RINGS), texture: null };
}

export interface WheelUnit {
  side: Vec3;
  offset: number;
  span: [number, number];
}

export function wheelUnits(info: ModelInfo, shellVertices: Float64Array): WheelUnit[] {
  const front = info.front;
  const ground = info.ground;
  let height = -Infinity;
  for (let i = 2; i < shellVertices.length; i += 3) height = Math.max(height, shellVertices[i]! - ground);
  let alongMin = Infinity;
  let alongMax = -Infinity;
  for (let i = 0; i < shellVertices.length; i += 3) {
    const along = shellVertices[i]! * front[0] + shellVertices[i + 1]! * front[1] + shellVertices[i + 2]! * front[2];
    alongMin = Math.min(alongMin, along);
    alongMax = Math.max(alongMax, along);
  }
  const middle = (alongMin + alongMax) / 2;
  const side = cross(front, [0, 0, 1]);
  const units: WheelUnit[] = [];
  for (const sign of [1, -1]) {
    const direction: Vec3 = [side[0] * sign, side[1] * sign, side[2] * sign];
    const candidates: number[] = [];
    for (let i = 0; i < shellVertices.length; i += 3) {
      if (shellVertices[i + 2]! >= ground + height / 4) continue;
      candidates.push(
        shellVertices[i]! * direction[0] + shellVertices[i + 1]! * direction[1] + shellVertices[i + 2]! * direction[2],
      );
    }
    const offset = percentile(candidates, 99);
    units.push({ side: direction, offset, span: [alongMin + 0.25, middle - 0.35] });
    units.push({ side: direction, offset, span: [middle + 0.35, alongMax - 0.25] });
  }
  return units;
}

export function findWheel(views: WheelView[], info: ModelInfo, shellVertices: Float64Array, index: number): WheelData {
  const unit = wheelUnits(info, shellVertices)[index]!;
  let height = -Infinity;
  for (let i = 2; i < shellVertices.length; i += 3) height = Math.max(height, shellVertices[i]! - info.ground);
  let wheel = locate(views, info.front, unit.side, info.ground, height, unit.offset, unit.span);
  const facingViews = views.filter((view) => facing(wheel, view.camera) > MIN_FACING);
  wheel = align(recenter(align(wheel, facingViews), facingViews), facingViews);
  paintFace(wheel, facingViews);
  return wheel as WheelData;
}
