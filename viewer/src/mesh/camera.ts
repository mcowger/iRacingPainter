// Pinhole cameras in the model's frame: Z up, the orbit pivot at the origin. The same conventions
// as viewer/src/bake/model.ts, which reads what this stage writes.
export type Vec3 = [number, number, number];

export interface Optics {
  width: number;
  height: number;
  focal: number;
  principal: [number, number];
}

export interface Camera extends Optics {
  /** World to camera, row-major. */
  rotation: number[];
  center: Vec3;
}

export interface Raster {
  /** Depth of the nearest surface per pixel, Infinity where there is none. */
  depth: Float64Array;
  /** Per pixel, whether that surface faces the camera. */
  facing: Uint8Array;
}

/** Write each point's image position and depth into out as x, y, depth; x is NaN behind the camera. */
export function project(camera: Camera, points: Float64Array, out = new Float64Array(points.length)): Float64Array {
  const {
    rotation: r,
    center: [cx, cy, cz],
    focal,
    principal: [px, py],
  } = camera;
  for (let i = 0; i < points.length; i += 3) {
    const x = points[i]! - cx;
    const y = points[i + 1]! - cy;
    const z = points[i + 2]! - cz;
    const depth = r[6]! * x + r[7]! * y + r[8]! * z;
    const scale = depth > 1e-6 ? focal / depth : NaN;
    out[i] = (r[0]! * x + r[1]! * y + r[2]! * z) * scale + px;
    out[i + 1] = (r[3]! * x + r[4]! * y + r[5]! * z) * scale + py;
    out[i + 2] = depth;
  }
  return out;
}

/** Z-buffer the triangles; faces index into points (x, y, z per vertex). */
export function rasterize(camera: Camera, points: Float64Array, faces: Int32Array): Raster {
  const { width, height } = camera;
  const screen = project(camera, points);
  const inverse = new Float64Array(width * height);
  const facing = new Uint8Array(width * height);
  for (let f = 0; f < faces.length; f += 3) {
    const a = faces[f]! * 3;
    const b = faces[f + 1]! * 3;
    const c = faces[f + 2]! * 3;
    const ad = screen[a + 2]!;
    const bd = screen[b + 2]!;
    const cd = screen[c + 2]!;
    if (!(ad > 1e-3 && bd > 1e-3 && cd > 1e-3)) continue;
    const ax = screen[a]!;
    const ay = screen[a + 1]!;
    const abx = screen[b]! - ax;
    const aby = screen[b + 1]! - ay;
    const acx = screen[c]! - ax;
    const acy = screen[c + 1]! - ay;
    const area = abx * acy - aby * acx;
    if (!(Math.abs(area) >= 1e-9)) continue;
    const left = Math.max(Math.ceil(ax + Math.min(0, abx, acx) - 0.501), 0);
    const right = Math.min(Math.floor(ax + Math.max(0, abx, acx) - 0.499), width - 1);
    const top = Math.max(Math.ceil(ay + Math.min(0, aby, acy) - 0.501), 0);
    const bottom = Math.min(Math.floor(ay + Math.max(0, aby, acy) - 0.499), height - 1);
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const dx = x + 0.5 - ax;
        const dy = y + 0.5 - ay;
        const second = (dx * acy - dy * acx) / area;
        const third = (abx * dy - aby * dx) / area;
        const first = 1 - second - third;
        if (first < -1e-6 || second < -1e-6 || third < -1e-6) continue;
        const near = first / ad + second / bd + third / cd;
        const at = y * width + x;
        if (near >= inverse[at]!) {
          inverse[at] = near;
          facing[at] = area < 0 ? 1 : 0;
        }
      }
    }
  }
  return { depth: inverse.map((value) => 1 / value), facing };
}

export interface ValueRaster {
  /** Depth of the nearest surface per pixel, Infinity where there is none. */
  depth: Float64Array;
  /** Interpolated values of the nearest surface per pixel, channels per pixel. */
  values: Float32Array;
  /** Per pixel, whether a surface covers it. */
  covered: Uint8Array;
  /** Per pixel, whether the nearest surface faces the camera. */
  facing: Uint8Array;
}

/** Z-buffer the triangles and interpolate `channels` values per vertex onto the nearest surface. */
export function rasterizeValues(
  camera: Camera,
  points: Float64Array,
  faces: Int32Array,
  values: Float64Array | Float32Array,
  channels: number,
): ValueRaster {
  const { width, height } = camera;
  const screen = project(camera, points);
  const inverse = new Float64Array(width * height);
  const facing = new Uint8Array(width * height);
  const out = new Float32Array(width * height * channels);
  for (let f = 0; f < faces.length; f += 3) {
    const a = faces[f]! * 3;
    const b = faces[f + 1]! * 3;
    const c = faces[f + 2]! * 3;
    const ad = screen[a + 2]!;
    const bd = screen[b + 2]!;
    const cd = screen[c + 2]!;
    if (!(ad > 1e-3 && bd > 1e-3 && cd > 1e-3)) continue;
    const ax = screen[a]!;
    const ay = screen[a + 1]!;
    const abx = screen[b]! - ax;
    const aby = screen[b + 1]! - ay;
    const acx = screen[c]! - ax;
    const acy = screen[c + 1]! - ay;
    const area = abx * acy - aby * acx;
    if (!(Math.abs(area) >= 1e-9)) continue;
    const left = Math.max(Math.ceil(ax + Math.min(0, abx, acx) - 0.501), 0);
    const right = Math.min(Math.floor(ax + Math.max(0, abx, acx) - 0.499), width - 1);
    const top = Math.max(Math.ceil(ay + Math.min(0, aby, acy) - 0.501), 0);
    const bottom = Math.min(Math.floor(ay + Math.max(0, aby, acy) - 0.499), height - 1);
    const va = (a / 3) * channels;
    const vb = (b / 3) * channels;
    const vc = (c / 3) * channels;
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const dx = x + 0.5 - ax;
        const dy = y + 0.5 - ay;
        const second = (dx * acy - dy * acx) / area;
        const third = (abx * dy - aby * dx) / area;
        const first = 1 - second - third;
        if (first < -1e-6 || second < -1e-6 || third < -1e-6) continue;
        const wa = first / ad;
        const wb = second / bd;
        const wc = third / cd;
        const near = wa + wb + wc;
        const at = y * width + x;
        if (near >= inverse[at]!) {
          inverse[at] = near;
          facing[at] = area < 0 ? 1 : 0;
          const scale = 1 / near;
          const target = at * channels;
          for (let k = 0; k < channels; k++) {
            out[target + k] = (wa * values[va + k]! + wb * values[vb + k]! + wc * values[vc + k]!) * scale;
          }
        }
      }
    }
  }
  const depth = inverse.map((value) => 1 / value);
  const covered = Uint8Array.from(inverse, (value) => (value > 0 ? 1 : 0));
  return { depth, values: out, covered, facing };
}

/** World-space direction of every pixel (x, y, z each), with unit depth. */
export function rays({ width, height, focal, principal: [px, py], rotation: r }: Camera): Float64Array {
  const out = new Float64Array(width * height * 3);
  for (let row = 0, i = 0; row < height; row++) {
    const y = (row + 0.5 - py) / focal;
    for (let column = 0; column < width; column++, i += 3) {
      const x = (column + 0.5 - px) / focal;
      out[i] = r[0]! * x + r[3]! * y + r[6]!;
      out[i + 1] = r[1]! * x + r[4]! * y + r[7]!;
      out[i + 2] = r[2]! * x + r[5]! * y + r[8]!;
    }
  }
  return out;
}
