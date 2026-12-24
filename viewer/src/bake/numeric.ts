// Numeric kernels for the bake stages: the same filters, sampling, resizing and optimizers
// that the Python bakers took from OpenCV and SciPy.

export interface Size {
  width: number;
  height: number;
}

const reflect = (i: number, n: number) => {
  if (i < 0) return -i;
  if (i >= n) return 2 * n - 2 - i;
  return i;
};

/** OpenCV's default Gaussian kernel: 8*sigma + 1 rounded to an odd length, normalized. */
export function gaussianKernel(sigma: number): Float64Array {
  const n = Math.round(sigma * 8 + 1) | 1;
  const radius = (n - 1) >> 1;
  const kernel = new Float64Array(n);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const value = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = value;
    sum += value;
  }
  for (let i = 0; i < n; i++) kernel[i]! /= sum;
  return kernel;
}

/** Gaussian blur with OpenCV's reflect-101 border, one channel at a time. */
export function blur(data: Float32Array, width: number, height: number, channels: number, sigma: number): Float32Array {
  const kernel = gaussianKernel(sigma);
  const radius = (kernel.length - 1) >> 1;
  const temp = new Float32Array(data.length);
  const out = new Float32Array(data.length);
  const stride = width * channels;
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let d = -radius; d <= radius; d++)
          sum += kernel[d + radius]! * data[row + reflect(x + d, width) * channels + c]!;
        temp[row + x * channels + c] = sum;
      }
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * channels;
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let d = -radius; d <= radius; d++)
          sum += kernel[d + radius]! * temp[reflect(y + d, height) * stride + x * channels + c]!;
        out[at + c] = sum;
      }
    }
  }
  return out;
}

/** Blur a soft floor mask; wide kernels are evaluated at reduced resolution then interpolated. */
export function blurSoft(mask: Float32Array, width: number, height: number, sigma: number): Float32Array {
  const factor = sigma < 5 ? 1 : sigma < 10 ? 2 : sigma < 20 ? 4 : sigma < 40 ? 8 : 16;
  if (factor === 1) return blur(mask, width, height, 1, sigma);
  const sw = Math.floor(width / factor);
  const sh = Math.floor(height / factor);
  const small = resizeArea(mask, width, height, sw, sh, 1);
  const blurred = blur(small, sw, sh, 1, sigma / factor);
  return resizeLinear(blurred, sw, sh, width, height, 1);
}

/** Sobel derivative (dx, dy in {0, 1}) with the 3x3 kernel and scale, reflect-101 border. */
export function sobel(
  data: Float32Array,
  width: number,
  height: number,
  channels: number,
  dx: number,
  dy: number,
  scale: number,
): Float32Array {
  const out = new Float32Array(data.length);
  const horizontal = dx === 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * channels;
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        if (horizontal) {
          for (let j = -1; j <= 1; j++) {
            const yy = reflect(y + j, height);
            const smooth = j === 0 ? 2 : 1;
            const right = reflect(x + 1, width);
            const left = reflect(x - 1, width);
            sum += smooth * (data[(yy * width + right) * channels + c]! - data[(yy * width + left) * channels + c]!);
          }
        } else {
          for (let i = -1; i <= 1; i++) {
            const xx = reflect(x + i, width);
            const smooth = i === 0 ? 2 : 1;
            const down = reflect(y + 1, height);
            const up = reflect(y - 1, height);
            sum += smooth * (data[(down * width + xx) * channels + c]! - data[(up * width + xx) * channels + c]!);
          }
        }
        out[at + c] = sum * scale;
      }
    }
  }
  return out;
}

interface Span {
  start: number;
  weights: Float64Array;
}

function areaSpans(source: number, target: number): Span[] {
  const spans: Span[] = [];
  const ratio = source / target;
  for (let i = 0; i < target; i++) {
    const from = i * ratio;
    const to = (i + 1) * ratio;
    const start = Math.floor(from);
    const end = Math.min(Math.ceil(to), source);
    const weights = new Float64Array(end - start);
    for (let k = start; k < end; k++) {
      weights[k - start] = Math.max(0, Math.min(to, k + 1) - Math.max(from, k)) / (to - from);
    }
    spans.push({ start, weights });
  }
  return spans;
}

/** OpenCV INTER_AREA for downscaling. */
export function resizeArea(
  src: Float32Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  channels: number,
): Float32Array {
  if (sw === dw && sh === dh) return src.slice();
  const xs = areaSpans(sw, dw);
  const ys = areaSpans(sh, dh);
  const temp = new Float32Array(dw * sh * channels);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < dw; x++) {
      const span = xs[x]!;
      const at = (y * dw + x) * channels;
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let k = 0; k < span.weights.length; k++) {
          sum += span.weights[k]! * src[(y * sw + span.start + k) * channels + c]!;
        }
        temp[at + c] = sum;
      }
    }
  }
  const out = new Float32Array(dw * dh * channels);
  for (let y = 0; y < dh; y++) {
    const span = ys[y]!;
    for (let x = 0; x < dw; x++) {
      const at = (y * dw + x) * channels;
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let k = 0; k < span.weights.length; k++) {
          sum += span.weights[k]! * temp[((span.start + k) * dw + x) * channels + c]!;
        }
        out[at + c] = sum;
      }
    }
  }
  return out;
}

/** OpenCV INTER_LINEAR resizing, clamping at the edges. */
export function resizeLinear(
  src: Float32Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  channels: number,
): Float32Array {
  if (sw === dw && sh === dh) return src.slice();
  const out = new Float32Array(dw * dh * channels);
  const scaleX = sw / dw;
  const scaleY = sh / dh;
  for (let y = 0; y < dh; y++) {
    let sy = (y + 0.5) * scaleY - 0.5;
    sy = Math.min(Math.max(sy, 0), sh - 1);
    const y0 = Math.floor(sy);
    const y1 = Math.min(y0 + 1, sh - 1);
    const fy = sy - y0;
    for (let x = 0; x < dw; x++) {
      let sx = (x + 0.5) * scaleX - 0.5;
      sx = Math.min(Math.max(sx, 0), sw - 1);
      const x0 = Math.floor(sx);
      const x1 = Math.min(x0 + 1, sw - 1);
      const fx = sx - x0;
      const at = (y * dw + x) * channels;
      const a = (y0 * sw + x0) * channels;
      const b = (y0 * sw + x1) * channels;
      const c = (y1 * sw + x0) * channels;
      const d = (y1 * sw + x1) * channels;
      for (let k = 0; k < channels; k++) {
        const top = src[a + k]! * (1 - fx) + src[b + k]! * fx;
        const bottom = src[c + k]! * (1 - fx) + src[d + k]! * fx;
        out[at + k] = top * (1 - fy) + bottom * fy;
      }
    }
  }
  return out;
}

/** cv2.remap INTER_LINEAR with a zero border, for a list of raw source coordinates. */
export function remapBilinear(
  src: ArrayLike<number>,
  sw: number,
  sh: number,
  channels: number,
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  out?: Float32Array,
): Float32Array {
  const count = xs.length;
  const result = out ?? new Float32Array(count * channels);
  for (let i = 0; i < count; i++) {
    const fx = xs[i]!;
    const fy = ys[i]!;
    const target = i * channels;
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) {
      for (let k = 0; k < channels; k++) result[target + k] = 0;
      continue;
    }
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    if (x0 < 0 || x0 >= sw || y0 < 0 || y0 >= sh) {
      for (let k = 0; k < channels; k++) result[target + k] = 0;
      continue;
    }
    const wx = fx - x0;
    const wy = fy - y0;
    const x1 = x0 + 1;
    const y1 = y0 + 1;
    const x1in = x1 < sw;
    const y1in = y1 < sh;
    const x0in = x0 >= 0;
    const y0in = y0 >= 0;
    for (let k = 0; k < channels; k++) {
      let sum = 0;
      if (x0in && y0in) sum += (1 - wx) * (1 - wy) * src[(y0 * sw + x0) * channels + k]!;
      if (x1in && y0in) sum += wx * (1 - wy) * src[(y0 * sw + x1) * channels + k]!;
      if (x0in && y1in) sum += (1 - wx) * wy * src[(y1 * sw + x0) * channels + k]!;
      if (x1in && y1in) sum += wx * wy * src[(y1 * sw + x1) * channels + k]!;
      result[target + k] = sum;
    }
  }
  return result;
}

/** Round to nearest with ties to even, as OpenCV's cvRound. */
export function roundEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** cv2.remap INTER_NEAREST with a zero border, for raw source coordinates. */
export function remapNearest(
  src: ArrayLike<number>,
  sw: number,
  sh: number,
  channels: number,
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  out?: Float32Array,
): Float32Array {
  const count = xs.length;
  const result = out ?? new Float32Array(count * channels);
  for (let i = 0; i < count; i++) {
    const fx = xs[i]!;
    const fy = ys[i]!;
    const target = i * channels;
    const x = Number.isFinite(fx) ? roundEven(fx) : -1;
    const y = Number.isFinite(fy) ? roundEven(fy) : -1;
    if (x < 0 || x >= sw || y < 0 || y >= sh) {
      for (let k = 0; k < channels; k++) result[target + k] = 0;
      continue;
    }
    const from = (y * sw + x) * channels;
    for (let k = 0; k < channels; k++) result[target + k] = src[from + k]!;
  }
  return result;
}

/** OpenCV morph ellipse kernel half-widths, by row. */
function ellipseRows(side: number): number[] {
  const c = side >> 1;
  const rows: number[] = [];
  for (let dy = -c; dy <= c; dy++) {
    const r = c === 0 ? 0 : Math.round(c * Math.sqrt(Math.max(0, 1 - (dy * dy) / (c * c))));
    rows.push(r);
  }
  return rows;
}

function dilateEllipse(mask: Uint8Array, { width, height }: Size, side: number): Uint8Array {
  const rows = ellipseRows(side);
  const c = side >> 1;
  const out = new Uint8Array(mask.length);
  // Group vertical offsets by horizontal reach so each reach is dilated once.
  const byRadius = new Map<number, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const radius = rows[i]!;
    const list = byRadius.get(radius);
    if (list) list.push(i - c);
    else byRadius.set(radius, [i - c]);
  }
  for (const [radius, offsets] of byRadius) {
    const horizontal = new Uint8Array(mask.length);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      let last = -Infinity;
      for (let x = 0; x < width; x++) {
        if (mask[row + x]) last = x;
        if (x - last <= radius) horizontal[row + x] = 1;
      }
      let next = Infinity;
      for (let x = width - 1; x >= 0; x--) {
        if (mask[row + x]) next = x;
        if (next - x <= radius) horizontal[row + x] = 1;
      }
    }
    for (const dy of offsets) {
      const from = Math.max(0, -dy);
      const to = Math.min(height, height - dy);
      for (let y = from; y < to; y++) {
        const source = (y + dy) * width;
        const target = y * width;
        for (let x = 0; x < width; x++) {
          if (horizontal[source + x]) out[target + x] = 1;
        }
      }
    }
  }
  return out;
}

export function dilateEllipseMask(mask: Uint8Array, size: Size, side: number): Uint8Array {
  return dilateEllipse(mask, size, side);
}

export function erodeEllipseMask(mask: Uint8Array, size: Size, side: number): Uint8Array {
  const complement = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) complement[i] = mask[i] ? 0 : 1;
  const grown = dilateEllipse(complement, size, side);
  for (let i = 0; i < grown.length; i++) grown[i] = grown[i] ? 0 : 1;
  return grown;
}

export function closeEllipse(mask: Uint8Array, size: Size, side: number): Uint8Array {
  return erodeEllipseMask(dilateEllipseMask(mask, size, side), size, side);
}

/** NumPy's linear-interpolation percentile. */
export function percentile(values: ArrayLike<number>, q: number): number {
  const sorted = Float64Array.from(values).sort();
  const position = ((sorted.length - 1) * q) / 100;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
}

export interface NelderMeadOptions {
  initialSimplex?: number[][];
  maxFunctionEvaluations?: number;
  xTolerance?: number;
  fTolerance?: number;
}

/** SciPy's Nelder-Mead minimization. */
export function nelderMead(
  f: (x: number[]) => number,
  x0: number[],
  { initialSimplex, maxFunctionEvaluations, xTolerance = 1e-4, fTolerance = 1e-4 }: NelderMeadOptions = {},
): number[] {
  const n = x0.length;
  let evaluations = 0;
  const limit = maxFunctionEvaluations ?? 200 * n;
  const overLimit = { tag: "maxfev" };
  const evaluate = (x: number[]) => {
    if (evaluations >= limit) throw overLimit;
    evaluations++;
    return f(x);
  };
  const vertices: number[][] = initialSimplex
    ? initialSimplex.map((vertex) => vertex.slice())
    : Array.from({ length: n + 1 }, (_, i) => {
        const vertex = x0.slice();
        if (i > 0) vertex[i - 1] = vertex[i - 1] !== 0 ? vertex[i - 1]! * 1.05 : 0.00025;
        return vertex;
      });
  const values = new Array<number>(n + 1).fill(Infinity);
  try {
    for (let i = 0; i <= n; i++) values[i] = evaluate(vertices[i]!);
  } catch (error) {
    if (error !== overLimit) throw error;
  }
  const rho = 1;
  const chi = 2;
  const psi = 0.5;
  const sigma = 0.5;
  const order = Array.from({ length: n + 1 }, (_, i) => i);
  const sortSimplex = () => order.sort((a, b) => values[a]! - values[b]!);
  const centroid = (count: number) => {
    const center = new Array<number>(n).fill(0);
    for (let i = 0; i < count; i++) {
      const vertex = vertices[order[i]!]!;
      for (let j = 0; j < n; j++) center[j]! += vertex[j]!;
    }
    for (let j = 0; j < n; j++) center[j]! /= count;
    return center;
  };
  const replaced = (index: number, vertex: number[], value: number) => {
    vertices[order[index]!] = vertex;
    values[order[index]!] = value;
  };
  while (evaluations < limit) {
    sortSimplex();
    let converged = true;
    const best = vertices[order[0]!]!;
    const bestValue = values[order[0]!]!;
    for (let i = 1; i <= n; i++) {
      const vertex = vertices[order[i]!]!;
      if (Math.abs(values[order[i]!]! - bestValue) > fTolerance) converged = false;
      for (let j = 0; j < n; j++) if (Math.abs(vertex[j]! - best[j]!) > xTolerance) converged = false;
      if (!converged) break;
    }
    if (converged) break;
    try {
      const worst = vertices[order[n]!]!;
      const center = centroid(n);
      const reflect = center.map((value, j) => value + rho * (value - worst[j]!));
      const reflected = evaluate(reflect);
      if (reflected < values[order[0]!]!) {
        const expand = center.map((value, j) => value + chi * (reflect[j]! - value));
        const expanded = evaluate(expand);
        if (expanded < reflected) replaced(n, expand, expanded);
        else replaced(n, reflect, reflected);
      } else if (reflected < values[order[n - 1]!]!) {
        replaced(n, reflect, reflected);
      } else {
        let shrink = false;
        if (reflected < values[order[n]!]!) {
          const contract = center.map((value, j) => value + psi * (reflect[j]! - value));
          const contracted = evaluate(contract);
          if (contracted <= reflected) replaced(n, contract, contracted);
          else shrink = true;
        } else {
          const contract = center.map((value, j) => value + psi * (worst[j]! - value));
          const contracted = evaluate(contract);
          if (contracted < values[order[n]!]!) replaced(n, contract, contracted);
          else shrink = true;
        }
        if (shrink) {
          const bestVertex = vertices[order[0]!]!.slice();
          for (let i = 1; i <= n; i++) {
            const vertex = vertices[order[i]!]!;
            const shrunk = vertex.map((value, j) => bestVertex[j]! + sigma * (value - bestVertex[j]!));
            vertices[order[i]!] = shrunk;
            values[order[i]!] = evaluate(shrunk);
          }
        }
      }
    } catch (error) {
      if (error !== overLimit) throw error;
    }
  }
  sortSimplex();
  return vertices[order[0]!]!.slice();
}

/** A small deterministic generator (xoshiro128**) for shadow samples. */
export function makeRandom(seed: number) {
  const state = [seed >>> 0 || 1, 0x9e3779b9, 0x243f6a88, 0xb7e15162];
  const next = () => {
    const result = Math.imul(((state[0]! + state[3]!) | 0) >>> 0, 0x9e3779b9) >>> 0;
    const t = (state[1]! << 9) >>> 0;
    state[2] ^= state[0]!;
    state[3] ^= state[1]!;
    state[1] ^= state[2]!;
    state[0] ^= state[3]!;
    state[2] ^= t;
    state[3] = ((state[3]! << 11) | (state[3]! >>> 21)) >>> 0;
    return (result ^ (result >>> 16)) >>> 0;
  };
  const float = () => next() / 4294967296;
  const integer = (bound: number) => Math.floor(float() * bound);
  return { next, float, integer };
}
