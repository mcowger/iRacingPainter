/** A design and a car's template to paint, spec map and checks. */
import { join } from "node:path";
import { encodeImage } from "../core/image.ts";
import { Pack } from "../core/pack.ts";
import type { Rgb } from "../core/rgb.ts";
import { measure } from "./geometry.ts";
import { nearest, weave } from "./lib.ts";
import { type PositionMap, positionMap } from "./posmap.ts";
import { over, type Pixels, Template, templatePsd } from "./template.ts";
import { type Car, type CheckReport, type EngineEnv, SHEET } from "./types.ts";
import type { DesignOutput } from "./worker.ts";

const TEXELS = SHEET * SHEET;

export interface Prepared {
  template: Template;
  psd: string;
  map: PositionMap;
  car: Car;
  paintable: Uint8Array;
}

/** The car's id as the data spells it, and the data file that has its geometry. */
export function findCar(query: string, env: EngineEnv): { id: string; file: string } {
  const pack = Pack.openWith(env.pack, env.detailed);
  try {
    const car = pack.car(query);
    return { id: car.info.id, file: car.pack.path };
  } finally {
    pack.close();
  }
}

export async function prepare(id: string, env: EngineEnv, signal?: AbortSignal): Promise<Prepared> {
  signal?.throwIfAborted();
  const psd = await templatePsd(id, env.cache, fetch, signal);
  signal?.throwIfAborted();
  const template = new Template(await Bun.file(psd).bytes());
  const paintable = template.paintable();
  const { file } = findCar(id, env);
  const map = positionMap(id, file, join(env.cache, "posmap"));
  const car = measure(id, map, paintable, template.numberLayer());
  return { template, psd, map, car, paintable };
}

/** The paint, as RGBA: the design where the car has positions, carbon elsewhere, the trim on top. */
export function paintSheet(car: Pick<Car, "count" | "x" | "y">, design: DesignOutput, trim: Pixels[]): Uint8Array {
  const xs = new Int32Array(TEXELS),
    ys = new Int32Array(TEXELS);
  for (let i = 0; i < TEXELS; i++) {
    xs[i] = i % SHEET;
    ys[i] = (i / SHEET) | 0;
  }
  const carbon = weave(ys, xs, design.carbon);
  const canvas = new Uint8ClampedArray(TEXELS * 4);
  // Truncated, not rounded, as the values were always turned into bytes.
  const put = (texel: number, from: Float32Array, at: number) => {
    for (let c = 0; c < 3; c++) canvas[texel * 4 + c] = Math.trunc(Math.min(255, Math.max(0, from[at + c])));
    canvas[texel * 4 + 3] = 255;
  };
  for (let i = 0; i < TEXELS; i++) put(i, carbon, i * 3);
  for (let m = 0; m < car.count; m++) put(car.y[m] * SHEET + car.x[m], design.colour, m * 3);
  const out = new Uint8Array(canvas.buffer);
  for (const layer of trim) over(out, layer);
  return out;
}

/** A layer as it is, transparent pixels and all, on an empty sheet. */
function place({ left, top, width, height, data }: Pixels): Uint8Array {
  const out = new Uint8Array(TEXELS * 4);
  for (let y = Math.max(0, -top); y < Math.min(height, SHEET - top); y++) {
    const from = Math.max(0, -left),
      to = Math.min(width, SHEET - left);
    if (to > from)
      out.set(data.subarray((y * width + from) * 4, (y * width + to) * 4), ((y + top) * SHEET + left + from) * 4);
  }
  return out;
}

/** Red metallic, green roughness, blue clear coat; the clear coat is the template's own. */
export function specSheet(
  car: Pick<Car, "count" | "x" | "y">,
  design: DesignOutput,
  template: Pick<Template, "spec">,
): Rgb {
  const data = new Uint8Array(TEXELS * 3);
  const channels = [
    ["red|metal", design.metallic, 0],
    ["green|rough", design.rough, 100],
    ["blue", null, 0],
  ] as const;
  channels.forEach(([pattern, finish, elsewhere], channel) => {
    const { base, parts } = template.spec(pattern);
    let plane: Uint8Array;
    if (finish) {
      plane = new Uint8Array(TEXELS * 4).fill(255);
      for (let i = 0; i < TEXELS; i++) plane[i * 4] = elsewhere;
      for (let m = 0; m < car.count; m++)
        plane[(car.y[m] * SHEET + car.x[m]) * 4] = Math.min(255, Math.max(0, finish[m]));
    } else plane = place(base);
    for (const part of parts) over(plane, part);
    for (let i = 0; i < TEXELS; i++) data[i * 3 + channel] = plane[i * 4];
  });
  return { width: SHEET, height: SHEET, data };
}

/** An uncompressed 24-bit TGA, bottom row first. */
export function encodeTga({ width, height, data }: Rgb): Uint8Array {
  const out = new Uint8Array(18 + width * height * 3);
  out[2] = 2; // true colour
  out.set([width & 255, width >> 8, height & 255, height >> 8, 24], 12);
  let at = 18;
  for (let y = height - 1; y >= 0; y--)
    for (let x = 0, from = y * width * 3; x < width; x++, from += 3) {
      out[at++] = data[from + 2];
      out[at++] = data[from + 1];
      out[at++] = data[from];
    }
  return out;
}

/** Linearly interpolated, q in 0..1, of values in ascending order. */
function quantile(sorted: Float32Array, q: number): number {
  const at = (sorted.length - 1) * q,
    low = Math.floor(at);
  return sorted[low] + (sorted[Math.ceil(at)] - sorted[low]) * (at - low);
}

/**
 * Missed texels (paintable, no position) and the colour difference between mirrored ones: each
 * right-side texel on the mesh against the left-side texel nearest its mirror image.
 */
export function check(map: PositionMap, car: Pick<Car, "covered">, paintable: Uint8Array, paint: Rgb): CheckReport {
  let count = 0,
    missed = 0;
  const left: number[] = [],
    right: number[] = [];
  for (let i = 0; i < paintable.length; i++) {
    if (paintable[i]) {
      count++;
      if (!car.covered[i]) missed++;
    }
    if (!map.onMesh[i]) continue;
    const lat = map.pos[i * 3 + 1];
    if (lat > 0.02) right.push(i);
    else if (lat < -0.02) left.push(i);
  }
  const positions = (texels: number[], sign: number) => {
    const out = new Float32Array(texels.length * 3);
    texels.forEach((t, n) => out.set([map.pos[t * 3], map.pos[t * 3 + 1] * sign, map.pos[t * 3 + 2]], n * 3));
    return out;
  };
  const { index } = nearest(positions(left, 1)).query(positions(right, -1), 1, 0.003);
  const diff: number[] = [];
  right.forEach((texel, n) => {
    if (index[n] < 0) return;
    const other = left[index[n]] * 3;
    let sum = 0;
    for (let c = 0; c < 3; c++) sum += Math.abs(paint.data[texel * 3 + c] - paint.data[other + c]);
    diff.push(sum / 3);
  });
  const sorted = Float32Array.from(diff).sort();
  const mirror = diff.length
    ? {
        pairs: diff.length,
        median: quantile(sorted, 0.5),
        mean: diff.reduce((a, b) => a + b) / diff.length,
        p90: quantile(sorted, 0.9),
      }
    : { pairs: 0, median: 0, mean: 0, p90: 0 };
  return { paintable: count, missed, mirror };
}

/** The paint with missed texels green, the unpaintable area dimmed and the wireframe white, as PNG. */
export function missedOverlay(
  car: Pick<Car, "covered">,
  paintable: Uint8Array,
  wire: Uint8Array,
  paint: Rgb,
): Promise<Uint8Array> {
  const data = paint.data.slice();
  for (let i = 0; i < paintable.length; i++) {
    if (wire[i]) data.fill(255, i * 3, i * 3 + 3);
    else if (!paintable[i]) for (let c = 0; c < 3; c++) data[i * 3 + c] *= 0.3;
    else if (!car.covered[i]) data.set([0, 255, 0], i * 3);
  }
  return encodeImage({ ...paint, data });
}
