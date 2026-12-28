/** Pictures of a paint: the 3D previews of the viewer, and flat side views with rulers. */
import { mkdirSync } from "node:fs";
import { dirname, extname } from "node:path";
import { bounds, contactSheet } from "../cli/sheet.ts";
import { decodeImage, encodeImage } from "../core/image.ts";
import { decodeSpec } from "../core/mip.ts";
import { Pack } from "../core/pack.ts";
import { findView } from "../core/presets.ts";
import { makeTexture, renderGolden, renderView } from "../core/render.ts";
import type { Rgb } from "../core/rgb.ts";
import type { Focus } from "../core/scene.ts";
import type { PositionMap } from "./posmap.ts";
import { type EngineEnv, SHEET } from "./types.ts";

const SHEET_VIEWS = ["front", "front-right-mid", "right", "rear-right-mid", "rear", "rear-left-mid", "left", "top"];
const SHEET_WIDTH = 1600;

export async function render(input: {
  carId: string;
  paint: string;
  spec?: string;
  out: string;
  env: EngineEnv;
  views?: string[];
  width?: number;
  zoom?: number;
  focus?: Focus;
}): Promise<string[]> {
  const { env, out, views, width, zoom = 1, focus } = input;
  if (zoom !== 1 && !views?.length) throw new Error("zoom needs views: name the ones to magnify");
  if (focus && zoom === 1) throw new Error("x and y need zoom above 1");
  const packs = [Pack.openWith(env.pack, env.detailed)];
  try {
    let car = packs[0].car(input.carId);
    if (env.detailed) {
      const detailed = Pack.open(env.detailed);
      packs.push(detailed);
      car = detailed.cars.find((c) => c.info.id === car.info.id) ?? car;
    }
    const paint = makeTexture(await decodeImage(await Bun.file(input.paint).bytes()));
    const spec = input.spec === undefined ? undefined : await decodeSpec(await Bun.file(input.spec).bytes());
    const shoot = (name: string) => renderGolden(car, findView(car.info, name), paint, undefined, spec);
    const extension = extname(out) || ".png";
    mkdirSync(dirname(out), { recursive: true });

    if (!views?.length) {
      const shots = [];
      for (const name of SHEET_VIEWS)
        shots.push({
          image: await shoot(name),
          crop: bounds((await car.golden(findView(car.info, name).name)).outline),
        });
      const { image } = await contactSheet(shots, width ?? SHEET_WIDTH);
      await Bun.write(out, await encodeImage(image, extension));
      return [out];
    }
    const written: string[] = [];
    for (const name of views) {
      const view = findView(car.info, name); // rejects unknown names before they reach a path
      const image = await renderView(
        car,
        view,
        paint,
        zoom,
        (width ?? car.info.width) / car.info.width,
        undefined,
        spec,
        focus,
      );
      const path = views.length === 1 ? out : `${out.slice(0, out.length - extname(out).length)}-${name}${extension}`;
      await Bun.write(path, await encodeImage(image, extension, width));
      written.push(path);
    }
    return written;
  } finally {
    for (const pack of packs) pack.close();
  }
}

const SCALE = 420; // pixels per car unit
const PAD = 0.07; // car units of margin around the mesh
const BACKGROUND = [200, 205, 212];

/** 3x5 glyphs, rows top to bottom, for the ruler numbers and side names. */
const GLYPHS: Record<string, string> = {
  "0": "111101101101111",
  "1": "010110010010111",
  "2": "111001111100111",
  "3": "111001111001111",
  "4": "101101111001001",
  "5": "111100111001111",
  "6": "111100111101111",
  "7": "111001001001001",
  "8": "111101111101111",
  "9": "111101111001111",
  "-": "000000111000000",
  ".": "000000000000010",
  e: "111100111100111",
  f: "111100110100100",
  g: "111100101101111",
  h: "101101111101101",
  i: "111010010010111",
  l: "100100100100111",
  r: "110101110101101",
  t: "111010010010010",
};

function text(image: Rgb, x: number, y: number, label: string) {
  for (const char of label) {
    const glyph = GLYPHS[char];
    for (let bit = 0; bit < 15; bit++)
      if (glyph?.[bit] === "1") box(image, x + (bit % 3) * 2, y + Math.floor(bit / 3) * 2, 2, 2);
    x += char === "." ? 6 : 8;
  }
}

/** A black rectangle, clipped to the image. */
function box(image: Rgb, x: number, y: number, width: number, height: number) {
  for (let row = Math.max(0, y); row < Math.min(image.height, y + height); row++)
    for (let column = Math.max(0, x); column < Math.min(image.width, x + width); column++)
      image.data.fill(0, (row * image.width + column) * 3, (row * image.width + column) * 3 + 3);
}

const ticks = (low: number, high: number, step: number) =>
  Array.from(
    { length: Math.floor(high / step) - Math.ceil(low / step) + 1 },
    (_, i) => (Math.ceil(low / step) + i) * step,
  );

/**
 * Side-facing texels of each side in (long, up), outermost on top, as a viewer of that side sees
 * them: right over left, nose right for the right side and left for the left. Unlit, with rulers in
 * car units; grey gaps are surfaces the mesh lacks.
 */
export function orthoImage(map: PositionMap, paint: Rgb): Rgb {
  const { pos, nrm, onMesh } = map;
  const low = [Infinity, Infinity, Infinity],
    high = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < onMesh.length; i++) {
    if (!onMesh[i]) continue;
    for (let c = 0; c < 3; c++) {
      low[c] = Math.min(low[c], pos[i * 3 + c]);
      high[c] = Math.max(high[c], pos[i * 3 + c]);
    }
  }
  const tail = low[0] - PAD,
    nose = high[0] + PAD,
    bottom = low[2] - PAD,
    top = high[2] + PAD;
  const width = Math.floor((nose - tail) * SCALE),
    height = Math.floor((top - bottom) * SCALE);
  const image: Rgb = { width, height: height * 2, data: new Uint8Array(width * height * 2 * 3) };
  for (let i = 0; i < width * height * 2; i++) image.data.set(BACKGROUND, i * 3);

  [1, -1].forEach((sign, row) => {
    const left = Math.min(sign * tail, sign * nose);
    const texels: number[] = [];
    for (let i = 0; i < SHEET * SHEET; i++)
      if (onMesh[i] && pos[i * 3 + 1] * sign > 0 && Math.abs(nrm[i * 3 + 1]) > 0.55) texels.push(i);
    texels.sort((a, b) => Math.abs(pos[a * 3 + 1]) - Math.abs(pos[b * 3 + 1]));
    const offset = row * height;
    for (const t of texels) {
      const u = Math.trunc((sign * pos[t * 3] - left) * SCALE),
        v = Math.trunc((top - pos[t * 3 + 2]) * SCALE);
      // A 2x2 splat.
      for (let k = 0; k < 4; k++) {
        const x = Math.min(width - 1, Math.max(0, u + (k & 1))),
          y = Math.min(height - 1, Math.max(0, v + (k >> 1)));
        image.data.set(paint.data.subarray(t * 3, t * 3 + 3), ((y + offset) * width + x) * 3);
      }
    }
    for (const long of ticks(tail, nose, 0.25)) {
      const x = Math.trunc((sign * long - left) * SCALE);
      box(image, x, offset + height - 12, 1, 12);
      text(image, x + 3, offset + height - 11, `${long}`);
    }
    for (const up of ticks(bottom, top, 0.1)) {
      const y = offset + Math.trunc((top - up) * SCALE);
      box(image, 0, y, 14, 1);
      text(image, 17, y - 5, up.toFixed(1));
    }
    text(image, width >> 1, offset + 3, sign > 0 ? "right" : "left");
  });
  return image;
}
