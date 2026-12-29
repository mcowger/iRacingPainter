/**
 * Helpers handed to designs: colours, soft edges, noise, flat sheets, carbon weave, number plates,
 * nearest points and images. Per-texel arrays are typed arrays in the order of the car's texels;
 * colours hold 3 values per texel.
 */
import { resolve } from "node:path";
import { decode } from "fast-png";
import { type Car, type Paint, SHEET, type Vec3 } from "./types.ts";

export const AA = 0.0025; // about one texel, in car units: half-width of a soft edge

export function rgb(code: string): Vec3 {
  const hex = code.replace(/^#/, "");
  if (!/^[0-9a-f]{6}$/i.test(hex)) throw new Error(`not a colour: ${code}`);
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Vec3;
}

export const clamp = (x: number, low = 0, high = 1) => (x < low ? low : x > high ? high : x);

export function smooth(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** 1 between low and high, with soft edges. */
export const span = (x: number, low: number, high: number, aa = AA) =>
  smooth(low - aa, low + aa, x) * (1 - smooth(high - aa, high + aa, x));

export const mix = (a: Vec3, b: Vec3, t: number): Vec3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** `count` texels of one colour. */
export function fill(count: number, colour: Vec3): Float32Array {
  const out = new Float32Array(count * 3);
  for (let i = 0; i < out.length; i += 3) {
    out[i] = colour[0];
    out[i + 1] = colour[1];
    out[i + 2] = colour[2];
  }
  return out;
}

export type Alpha = ArrayLike<number> | ((texel: number) => number);

/** Lay a tint (one colour, or one per texel) over `colour` in place at a per-texel alpha; returns `colour`. */
export function lay(colour: Float32Array, alpha: Alpha, tint: Vec3 | Float32Array): Float32Array {
  // A single number means a call per texel, which would take hours on a whole car.
  if (typeof alpha === "number")
    throw new Error("lay() works on the whole car at once: pass an array per texel or (i) => alpha, and call it once");
  const flat = tint.length === 3;
  for (let i = 0, j = 0; j < colour.length; i++, j += 3) {
    const a = typeof alpha === "function" ? alpha(i) : alpha[i];
    if (!a) continue;
    const k = flat ? 0 : j;
    for (let c = 0; c < 3; c++) colour[j + c] += (tint[k + c] - colour[j + c]) * a;
  }
  return colour;
}

export interface Random {
  random(): number; // 0..1
  uniform(low: number, high: number): number;
  integer(low: number, high: number): number; // high excluded
  normal(mean?: number, deviation?: number): number;
  choice<T>(items: ArrayLike<T>): T;
}

/** The same numbers for the same seed. */
export function random(seed: number): Random {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const uniform = (low: number, high: number) => low + next() * (high - low);
  const integer = (low: number, high: number) => Math.floor(uniform(low, high));
  return {
    random: next,
    uniform,
    integer,
    normal: (mean = 0, deviation = 1) =>
      mean + deviation * Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next()),
    choice: (items) => items[integer(0, items.length)],
  };
}

/** 3D value noise in 0..1 at the points p (3 per point). */
export function noise(p: Float32Array, scale: number, seed: number): Float32Array {
  const next = random(seed).random;
  const table = Float32Array.from({ length: 4096 }, next);
  const out = new Float32Array(p.length / 3);
  for (let n = 0; n < out.length; n++) {
    const qx = p[n * 3] * scale + 100,
      qy = p[n * 3 + 1] * scale + 100,
      qz = p[n * 3 + 2] * scale + 100;
    const x = Math.floor(qx),
      y = Math.floor(qy),
      z = Math.floor(qz);
    let u = qx - x,
      v = qy - y,
      w = qz - z;
    u = u * u * (3 - 2 * u);
    v = v * v * (3 - 2 * v);
    w = w * w * (3 - 2 * w);
    let sum = 0;
    for (let corner = 0; corner < 8; corner++) {
      const a = corner & 1,
        b = (corner >> 1) & 1,
        c = corner >> 2;
      const hash = (Math.imul(x + a, 73856093) ^ Math.imul(y + b, 19349663) ^ Math.imul(z + c, 83492791)) & 4095;
      sum += table[hash] * (a ? u : 1 - u) * (b ? v : 1 - v) * (c ? w : 1 - w);
    }
    out[n] = sum;
  }
  return out;
}

/** Cloudy noise: four octaves of `noise`. */
export function fbm(p: Float32Array, scale: number, seed: number): Float32Array {
  const out = new Float32Array(p.length / 3);
  [0.5, 0.27, 0.15, 0.08].forEach((weight, k) => {
    const octave = noise(p, scale * 2.1 ** k, seed + k);
    for (let i = 0; i < out.length; i++) out[i] += weight * octave[i];
  });
  return out;
}

/** 2x2 twill carbon of the given colour (one, or one per texel), at sheet texels (y, x). */
export function weave(y: ArrayLike<number>, x: ArrayLike<number>, colour: Vec3 | Float32Array): Float32Array {
  const out = new Float32Array(x.length * 3);
  const flat = colour.length === 3;
  for (let i = 0; i < x.length; i++) {
    const over = (((x[i] >> 2) + (y[i] >> 2)) & 3) < 2;
    const shade = (over ? 1.22 : 0.82) + (((over ? x[i] : y[i]) & 3) - 1.5) * 0.06;
    const k = flat ? 0 : i * 3;
    for (let c = 0; c < 3; c++) out[i * 3 + c] = colour[k + c] * shade;
  }
  return out;
}

/** A flat drawing in car units: `data[row * width + column]`, column along u, row along v. */
export interface Sheet {
  width: number;
  height: number;
  origin: [number, number]; // (u, v) of the corner of the first pixel
  pixel: number; // car units per pixel
  data: Float32Array;
}

export type Point = [number, number];

/** An empty sheet covering low..high in steps of `pixel` car units. */
export function sheet(low: Point, high: Point, pixel: number): Sheet {
  const width = Math.ceil((high[0] - low[0]) / pixel),
    height = Math.ceil((high[1] - low[1]) / pixel);
  if (!(width > 0 && height > 0 && width * height <= 1 << 26)) throw new Error(`bad sheet size ${width}x${height}`);
  return { width, height, origin: [low[0], low[1]], pixel, data: new Float32Array(width * height) };
}

/** A sheet read at (u, v) per texel, bilinearly; edge values carry on outside it. */
export function sample(s: Sheet, u: ArrayLike<number>, v: ArrayLike<number>): Float32Array {
  const out = new Float32Array(u.length);
  const { width, height, data, origin, pixel } = s;
  for (let i = 0; i < out.length; i++) {
    const x = clamp((u[i] - origin[0]) / pixel - 0.5, 0, width - 1);
    const y = clamp((v[i] - origin[1]) / pixel - 0.5, 0, height - 1);
    const x0 = Math.floor(x),
      y0 = Math.floor(y),
      fx = x - x0,
      fy = y - y0;
    const x1 = Math.min(x0 + 1, width - 1),
      y1 = Math.min(y0 + 1, height - 1);
    out[i] =
      (data[y0 * width + x0] * (1 - fx) + data[y0 * width + x1] * fx) * (1 - fy) +
      (data[y1 * width + x0] * (1 - fx) + data[y1 * width + x1] * fx) * fy;
  }
  return out;
}

/** Soft-edged capsule of the given half width from a to b, in pixel coordinates. */
function capsules(s: Sheet, points: Point[], radius: number, value: number) {
  const cover = new Map<number, number>(); // joined segments must not add up at their joints
  const local = points.map(([u, v]) => [(u - s.origin[0]) / s.pixel - 0.5, (v - s.origin[1]) / s.pixel - 0.5]);
  for (let n = 0; n < Math.max(1, local.length - 1); n++) {
    const [ax, ay] = local[n],
      [bx, by] = local[n + 1] ?? local[n];
    const dx = bx - ax,
      dy = by - ay,
      length = dx * dx + dy * dy || 1;
    const reach = radius + 1;
    for (
      let y = Math.max(0, Math.floor(Math.min(ay, by) - reach));
      y <= Math.min(s.height - 1, Math.max(ay, by) + reach);
      y++
    )
      for (
        let x = Math.max(0, Math.floor(Math.min(ax, bx) - reach));
        x <= Math.min(s.width - 1, Math.max(ax, bx) + reach);
        x++
      ) {
        const t = clamp(((x - ax) * dx + (y - ay) * dy) / length);
        const a = clamp(radius + 0.5 - Math.hypot(x - ax - t * dx, y - ay - t * dy));
        const index = y * s.width + x;
        if (a > (cover.get(index) ?? 0)) cover.set(index, a);
      }
  }
  for (const [index, a] of cover) s.data[index] += (value - s.data[index]) * a;
}

/** A polyline through (u, v) points, `width` car units wide, with round caps. */
export function line(s: Sheet, points: Point[], width: number, value = 1) {
  if (points.length) capsules(s, points, width / s.pixel / 2, value);
}

/** A filled disc. */
export function disc(s: Sheet, centre: Point, radius: number, value = 1) {
  capsules(s, [centre], radius / s.pixel, value);
}

const SUBROWS = 4;

/** A filled polygon through (u, v) points (even-odd rule). */
export function polygon(s: Sheet, points: Point[], value = 1) {
  const local = points.map(([u, v]) => [(u - s.origin[0]) / s.pixel, (v - s.origin[1]) / s.pixel]);
  const rows = local.map((p) => p[1]);
  const cover = new Float32Array(s.width);
  for (let y = Math.max(0, Math.floor(Math.min(...rows))); y < Math.min(s.height, Math.ceil(Math.max(...rows))); y++) {
    cover.fill(0);
    for (let sub = 0; sub < SUBROWS; sub++) {
      const at = y + (sub + 0.5) / SUBROWS;
      const cuts: number[] = [];
      for (let n = 0; n < local.length; n++) {
        const [ax, ay] = local[n],
          [bx, by] = local[(n + 1) % local.length];
        if (ay <= at !== by <= at) cuts.push(ax + ((at - ay) / (by - ay)) * (bx - ax));
      }
      cuts.sort((a, b) => a - b);
      for (let n = 0; n + 1 < cuts.length; n += 2) {
        const from = clamp(cuts[n], 0, s.width),
          to = clamp(cuts[n + 1], 0, s.width);
        for (let x = Math.floor(from); x < to; x++) cover[x] += (Math.min(to, x + 1) - Math.max(from, x)) / SUBROWS;
      }
    }
    for (let x = 0, at = y * s.width; x < s.width; x++, at++)
      if (cover[x]) s.data[at] += (value - s.data[at]) * Math.min(1, cover[x]);
  }
}

/** Index reflected into 0..n-1 (d c b a | a b c d | d c b a). */
function reflect(i: number, n: number): number {
  const m = ((i % (2 * n)) + 2 * n) % (2 * n);
  return m < n ? m : 2 * n - 1 - m;
}

/** A Gaussian-blurred copy of a sheet; `sigma` is in car units. */
export function blur(s: Sheet, sigma: number): Sheet {
  const { width, height } = s;
  const deviation = sigma / s.pixel;
  if (!(deviation > 0)) return { ...s, data: s.data.slice() };
  const reach = Math.ceil(4 * deviation);
  const kernel = Float32Array.from({ length: 2 * reach + 1 }, (_, i) =>
    Math.exp(-0.5 * ((i - reach) / deviation) ** 2),
  );
  const total = kernel.reduce((a, b) => a + b);
  for (let i = 0; i < kernel.length; i++) kernel[i] /= total;

  const across = new Float32Array(width * height);
  const columns = Int32Array.from({ length: width + 2 * reach }, (_, i) => reflect(i - reach, width));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = 0; k < kernel.length; k++) sum += s.data[y * width + columns[x + k]] * kernel[k];
      across[y * width + x] = sum;
    }
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++)
    for (let k = 0; k < kernel.length; k++) {
      const from = reflect(y + k - reach, height) * width;
      for (let x = 0; x < width; x++) data[y * width + x] += across[from + x] * kernel[k];
    }
  return { ...s, data };
}

const WINDOW = 25; // texels the normals are averaged over

/**
 * Masks (end, top) of the texels to draw from the front or back, or from above; the rest are sides.
 * Uses smoothed normals, as single faces would break lines into patches, and slightly favours the
 * top over the side.
 */
export function facingPlanes(car: Pick<Car, "count" | "x" | "y" | "nrm">): { end: Uint8Array; top: Uint8Array } {
  // Only ratios between the three axes matter, so sums serve as means.
  const smoothed: Float32Array[] = [];
  const reach = WINDOW >> 1;
  const plane = new Float32Array(SHEET * SHEET);
  const rows = new Float32Array(SHEET * SHEET);
  const running = new Float64Array(SHEET);
  for (let axis = 0; axis < 3; axis++) {
    plane.fill(0);
    for (let i = 0; i < car.count; i++) plane[car.y[i] * SHEET + car.x[i]] = Math.abs(car.nrm[i * 3 + axis]);
    for (let y = 0; y < SHEET; y++) {
      let sum = 0;
      for (let k = -reach; k <= reach; k++) sum += plane[y * SHEET + reflect(k, SHEET)];
      for (let x = 0; x < SHEET; x++) {
        rows[y * SHEET + x] = sum;
        sum += plane[y * SHEET + reflect(x + reach + 1, SHEET)] - plane[y * SHEET + reflect(x - reach, SHEET)];
      }
    }
    running.fill(0);
    for (let k = -reach; k <= reach; k++)
      for (let x = 0; x < SHEET; x++) running[x] += rows[reflect(k, SHEET) * SHEET + x];
    for (let y = 0; y < SHEET; y++) {
      const add = reflect(y + reach + 1, SHEET) * SHEET,
        drop = reflect(y - reach, SHEET) * SHEET;
      for (let x = 0; x < SHEET; x++) {
        plane[y * SHEET + x] = running[x];
        running[x] += rows[add + x] - rows[drop + x];
      }
    }
    smoothed.push(Float32Array.from({ length: car.count }, (_, i) => plane[car.y[i] * SHEET + car.x[i]]));
  }
  const [long, lat, up] = smoothed;
  const end = new Uint8Array(car.count),
    top = new Uint8Array(car.count);
  for (let i = 0; i < car.count; i++) {
    end[i] = long[i] > Math.max(lat[i], up[i]) ? 1 : 0;
    top[i] = !end[i] && up[i] > 0.95 * lat[i] ? 1 : 0;
  }
  return { end, top };
}

export interface Plates {
  plate: Vec3;
  border: Vec3;
  width: number; // of the border
  margin: [number, number]; // added to the number's half size: along the car, across it
  lean?: number; // slants the side plates with height
  taper?: number; // sweeps the ends of the top ones back from their middle
}

/** Lay a bordered plate, in place, behind every car number on a side or top surface. */
export function numberPlates(colour: Float32Array, car: Car, options: Plates): Float32Array {
  const { plate, border, width, margin, lean = 0, taper = 0 } = options;
  const { p, nrm, lat } = car;
  for (const panel of car.numbers) {
    if (panel.facing === "rear") continue;
    const side = panel.facing === "side";
    const [long0, lat0, up0] = [0, 1, 2].map((c) => (panel.low[c] + panel.high[c]) / 2);
    const half = [0, 1, 2].map((c) => (panel.high[c] - panel.low[c]) / 2);
    for (const [grow, tint] of [
      [width, border],
      [0, plate],
    ] as const) {
      const a = half[0] + margin[0] + grow,
        b = half[side ? 2 : 1] + margin[1] + grow;
      lay(
        colour,
        (i) => {
          const long = p[i * 3],
            up = p[i * 3 + 2];
          if (side) {
            if (!(lat[i] * Math.sign(lat0) > Math.abs(lat0) - 0.1 && Math.abs(nrm[i * 3 + 1]) > 0.3)) return 0;
            return span(long - long0 - lean * (up - up0), -a, a) * span(up - up0, -b, b);
          }
          if (!(Math.abs(up - up0) < half[2] + 0.08 && Math.abs(nrm[i * 3 + 2]) > 0.3)) return 0;
          return span(long - long0 + taper * Math.abs(lat[i] - lat0), -a, a) * span(lat[i] - lat0, -b, b);
        },
        tint,
      );
    }
  }
  return colour;
}

export interface Neighbours {
  distance: Float32Array; // queries * k, nearest first; Infinity where there is none
  index: Int32Array; // queries * k; -1 where there is none
}

const LEAF = 12;

/** A k-d tree over points (3 per point). */
export function nearest(points: Float32Array) {
  const order = Int32Array.from({ length: points.length / 3 }, (_, i) => i);
  // Order the indices so that each range's middle splits it on the axis of its depth.
  const build = (low: number, high: number, axis: number) => {
    if (high - low <= LEAF) return;
    const middle = (low + high) >> 1;
    let left = low,
      right = high - 1;
    while (left < right) {
      const pivot = points[order[(left + right) >> 1] * 3 + axis];
      let i = left,
        j = right;
      while (i <= j) {
        while (points[order[i] * 3 + axis] < pivot) i++;
        while (points[order[j] * 3 + axis] > pivot) j--;
        if (i <= j) {
          const swap = order[i];
          order[i++] = order[j];
          order[j--] = swap;
        }
      }
      if (middle <= j) right = j;
      else if (middle >= i) left = i;
      else break;
    }
    build(low, middle, (axis + 1) % 3);
    build(middle + 1, high, (axis + 1) % 3);
  };
  build(0, order.length, 0);

  return {
    /** The k nearest points to each query, closer than `maxDistance`. */
    query(queries: Float32Array, k = 1, maxDistance = Infinity): Neighbours {
      const count = queries.length / 3;
      const distance = new Float32Array(count * k).fill(Infinity);
      const index = new Int32Array(count * k).fill(-1);
      const best = new Float64Array(k); // squared, ascending
      const found = new Int32Array(k);
      let qx = 0,
        qy = 0,
        qz = 0;
      const consider = (n: number) => {
        const d = (points[n * 3] - qx) ** 2 + (points[n * 3 + 1] - qy) ** 2 + (points[n * 3 + 2] - qz) ** 2;
        if (!(d < best[k - 1])) return;
        let slot = k - 1;
        for (; slot > 0 && best[slot - 1] > d; slot--) {
          best[slot] = best[slot - 1];
          found[slot] = found[slot - 1];
        }
        best[slot] = d;
        found[slot] = n;
      };
      const visit = (low: number, high: number, axis: number) => {
        if (high - low <= LEAF) {
          for (let i = low; i < high; i++) consider(order[i]);
          return;
        }
        const middle = (low + high) >> 1;
        const n = order[middle];
        consider(n);
        const off = (axis === 0 ? qx : axis === 1 ? qy : qz) - points[n * 3 + axis];
        const next = (axis + 1) % 3;
        if (off < 0) visit(low, middle, next);
        else visit(middle + 1, high, next);
        if (off * off < best[k - 1]) {
          if (off < 0) visit(middle + 1, high, next);
          else visit(low, middle, next);
        }
      };
      for (let q = 0; q < count; q++) {
        qx = queries[q * 3];
        qy = queries[q * 3 + 1];
        qz = queries[q * 3 + 2];
        best.fill(maxDistance * maxDistance);
        found.fill(-1);
        visit(0, order.length, 0);
        for (let i = 0; i < k; i++) {
          if (found[i] < 0) continue;
          distance[q * k + i] = Math.sqrt(best[i]);
          index[q * k + i] = found[i];
        }
      }
      return { distance, index };
    },
  };
}

export interface Picture {
  width: number;
  height: number;
  data: Uint8Array; // RGBA
}

/** Decode an image file (png, jpg, webp, ...) with its alpha. */
export async function decodePicture(bytes: Uint8Array): Promise<Picture> {
  const png = decode(await new Bun.Image(bytes).png().bytes());
  const { width, height, channels, depth, palette } = png;
  const data = new Uint8Array(width * height * 4).fill(255);
  const shift = depth === 16 ? 8 : 0;
  for (let i = 0; i < width * height; i++) {
    if (palette) data.set(palette[png.data[i]], i * 4);
    else
      for (let c = 0; c < 4; c++) {
        const from = channels >= 3 ? (c < channels ? c : -1) : c < 3 ? 0 : channels === 2 ? 1 : -1;
        if (from >= 0) data[i * 4 + c] = png.data[i * channels + from] >> shift;
      }
  }
  return { width, height, data };
}

/** An image read at (s, t) per texel, fractions from its left and top; transparent outside. RGBA, 4 per texel. */
export function sampleImage(image: Picture, s: ArrayLike<number>, t: ArrayLike<number>): Float32Array {
  const { width, height, data } = image;
  const out = new Float32Array(s.length * 4);
  for (let i = 0; i < s.length; i++) {
    if (!(s[i] >= 0 && s[i] <= 1 && t[i] >= 0 && t[i] <= 1)) continue;
    const x = clamp(s[i] * width - 0.5, 0, width - 1),
      y = clamp(t[i] * height - 0.5, 0, height - 1);
    const x0 = Math.floor(x),
      y0 = Math.floor(y),
      fx = x - x0,
      fy = y - y0;
    let alpha = 0;
    // Colour is weighted by alpha, so that clear pixels do not tint the edges.
    for (let corner = 0; corner < 4; corner++) {
      const at = (Math.min(y0 + (corner >> 1), height - 1) * width + Math.min(x0 + (corner & 1), width - 1)) * 4;
      const weight = (corner & 1 ? fx : 1 - fx) * (corner >> 1 ? fy : 1 - fy) * data[at + 3];
      alpha += weight;
      for (let c = 0; c < 3; c++) out[i * 4 + c] += data[at + c] * weight;
    }
    if (alpha) for (let c = 0; c < 3; c++) out[i * 4 + c] /= alpha;
    out[i * 4 + 3] = alpha;
  }
  return out;
}

export interface Layers {
  names: string[]; // template layer paths, bottom first
  solid(path: string): Uint8Array; // SHEET * SHEET, 1 inside the layer
}

const helpers = {
  AA,
  SHEET,
  rgb,
  clamp,
  smooth,
  span,
  mix,
  fill,
  lay,
  random,
  noise,
  fbm,
  weave,
  sheet,
  sample,
  line,
  disc,
  polygon,
  blur,
  facingPlanes,
  numberPlates,
  nearest,
  sampleImage,
};

/** What one paint layer returns. A channel left out leaves what is below it as it is. */
export interface LayerPaint {
  colour?: Vec3 | Float32Array; // one colour, or M * 3, 0..255
  alpha?: number | Float32Array; // one value or M, 0..1; 1 when left out
  metallic?: number | Float32Array; // one value or M, 0..255
  rough?: number | Float32Array;
}

export interface PaintLayer {
  name: string;
  opacity: number; // 0..1
  paint(car: Car, lib: Lib): LayerPaint | Promise<LayerPaint>;
}

/** Throws unless `value` is `count` finite numbers or, where `single` allows, one. */
function checkChannel(value: unknown, name: string, count: number, single: boolean, max = Infinity): void {
  const one = single && typeof value === "number";
  if (!one && !Array.isArray(value) && !(ArrayBuffer.isView(value) && "length" in value))
    throw new Error(`${name} must be ${single ? "a number or " : ""}an array of ${count} numbers, not ${typeof value}`);
  const array = (one ? [value] : value) as ArrayLike<number>;
  if (!one && array.length !== count) throw new Error(`${name} has ${array.length} values; it needs ${count}`);
  const min = max === Infinity ? -Infinity : 0;
  for (let i = 0; i < array.length; i++) {
    const x = array[i];
    if (Number.isFinite(x) && x >= min && x <= max) continue;
    const at = one ? name : `${name}[${i}]`;
    if (!Number.isFinite(x)) throw new Error(`${at} is not a finite number`);
    if (x < min || x > max) throw new Error(`${at} is ${x}; it must be from ${min} to ${max}`);
  }
}

/** Blend one channel of a layer into `out` (`size` values per texel) at opacity * alpha. */
function blend(
  out: Float32Array,
  size: number,
  value: number | ArrayLike<number>,
  alpha: number | Float32Array,
  opacity: number,
): void {
  const flat = typeof value === "number" || value.length === size;
  for (let i = 0, j = 0; j < out.length; i++, j += size) {
    const a = opacity * (typeof alpha === "number" ? alpha : alpha[i]);
    if (!a) continue;
    for (let c = 0; c < size; c++) {
      const v = typeof value === "number" ? value : value[(flat ? 0 : j) + c];
      out[j + c] += (v - out[j + c]) * a;
    }
  }
}

/** Paint the layers bottom to top over a neutral grey, matt base. */
async function compose(car: Car, layers: PaintLayer[], lib: Lib): Promise<Paint> {
  const { count } = car;
  const colour = new Float32Array(count * 3).fill(128);
  const metallic = new Float32Array(count);
  const rough = new Float32Array(count).fill(128);
  for (const layer of layers) {
    try {
      const { opacity } = layer;
      checkChannel(opacity, "opacity", 1, true, 1);
      if (!opacity) continue;
      const paint = await layer.paint(car, lib);
      if (
        paint?.colour === undefined &&
        paint?.metallic === undefined &&
        paint?.rough === undefined &&
        paint?.alpha === undefined
      )
        throw new Error("return a colour, metallic or rough channel");
      const alpha = paint.alpha ?? 1;
      checkChannel(alpha, "alpha", count, true, 1);
      if (paint.colour !== undefined) {
        const one = (paint.colour as ArrayLike<number>)?.length === 3;
        checkChannel(paint.colour, "colour", one ? 3 : count * 3, false);
      }
      if (paint.metallic !== undefined) checkChannel(paint.metallic, "metallic", count, true);
      if (paint.rough !== undefined) checkChannel(paint.rough, "rough", count, true);
      if (alpha === 0) continue;
      if (paint.colour !== undefined) blend(colour, 3, paint.colour, alpha, opacity);
      if (paint.metallic !== undefined) blend(metallic, 1, paint.metallic, alpha, opacity);
      if (paint.rough !== undefined) blend(rough, 1, paint.rough, alpha, opacity);
    } catch (cause) {
      const { name, message, stack } = cause instanceof Error ? cause : new Error(String(cause));
      // The original stack keeps the places in the design that led here.
      const error = new Error(`layer "${layer.name}": ${message}`, { cause });
      throw Object.assign(error, { name, stack });
    }
  }
  return { colour, metallic, rough };
}

/** The `lib` a design receives. */
export type Lib = typeof helpers & {
  layers: string[];
  layer: Layers["solid"];
  loadImage(path: string): Promise<Picture>; // an image in the project folder, e.g. "uploads/logo.png"
  compose(car: Car, layers: PaintLayer[]): Promise<Paint>;
};

export function createLib(folder: string, layers: Layers): Lib {
  const lib: Lib = {
    ...helpers,
    layers: layers.names,
    layer: layers.solid,
    loadImage: async (path) => decodePicture(await Bun.file(resolve(folder, path)).bytes()),
    compose: (car, stack) => compose(car, stack, lib),
  };
  return lib;
}
