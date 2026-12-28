/** Image work behind the agent's tools: tracing to vectors, comparing two pictures and laying out a collage. */
import ImageTracer from "imagetracerjs";
import pixelmatch from "pixelmatch";
import { decodeImage, encodeImage } from "../core/image.ts";
import type { Rgb } from "../core/rgb.ts";
import { decodePicture, polygon, sheet } from "../livery/lib.ts";

const TRACE_SIDE = 1024;
const CURVE_STEPS = 8;
const CELL_WIDTH = 800;
const GAP = 16;
const BACKGROUND = [20, 21, 26];
const DIFF_COLOUR: [number, number, number] = [255, 0, 255];

type Point = [number, number];

/** Fractions of the image, from its top left. */
export interface Crop {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Segment {
  type: "L" | "Q";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  x3: number;
  y3: number;
}

interface TracePath {
  segments: Segment[];
  holechildren: number[];
  isholepath: boolean;
}

interface TraceData {
  width: number;
  height: number;
  layers: TracePath[][];
  palette: { r: number; g: number; b: number; a: number }[];
}

/** One filled outline; positions from the image's top left. */
export interface Outline {
  color: string;
  points: Point[];
  holes: Point[][];
}

export interface VectorArtwork {
  svg: string;
  width: number;
  height: number;
  shapes: Outline[];
  preview: Rgb;
}

const tracer = ImageTracer as unknown as {
  imagedataToTracedata(image: object, options: object): TraceData;
  getsvgstring(traced: TraceData, options: object): string;
};

function outline({ segments }: TracePath): Point[] {
  const points: Point[] = [];
  for (const s of segments) {
    points.push([s.x1, s.y1]);
    if (s.type !== "Q") continue;
    for (let i = 1; i < CURVE_STEPS; i++) {
      const t = i / CURVE_STEPS,
        u = 1 - t;
      points.push([u * u * s.x1 + 2 * u * t * s.x2 + t * t * s.x3, u * u * s.y1 + 2 * u * t * s.y2 + t * t * s.y3]);
    }
  }
  return points;
}

const area = (points: Point[]) =>
  Math.abs(
    points.reduce((sum, [x, y], i) => {
      const [nx, ny] = points[(i + 1) % points.length];
      return sum + x * ny - nx * y;
    }, 0),
  ) / 2;

/** Trace a bitmap into an SVG, its outlines as polygons (largest first) and a picture of them. */
export async function trace(bytes: Uint8Array, colors: number): Promise<VectorArtwork> {
  const source = new Bun.Image(bytes as Uint8Array<ArrayBuffer>).resize(TRACE_SIDE, TRACE_SIDE, {
    fit: "inside",
    withoutEnlargement: true,
  });
  const picture = await decodePicture(await source.png().bytes());
  const options = { numberofcolors: colors, colorquantcycles: 3, pathomit: 8 };
  const traced = tracer.imagedataToTracedata(picture, options);
  const { width, height } = traced;

  // Fully transparent colours are background, not shapes.
  traced.layers = traced.layers.map((layer, i) => (traced.palette[i].a < 128 ? [] : layer));
  const found = traced.layers
    .flatMap((layer, i) => {
      const { r, g, b } = traced.palette[i];
      const color = "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");
      return layer
        .filter((path) => !path.isholepath)
        .map((path) => ({
          color,
          points: outline(path),
          holes: path.holechildren.map((h) => outline(layer[h])),
        }));
    })
    .sort((a, b) => area(b.points) - area(a.points));

  return {
    svg: tracer.getsvgstring(traced, { ...options, viewbox: true, strokewidth: 0 }),
    ...outlined(found, width, height),
  };
}

/**
 * Outlines in pixels, in drawing order, as the shapes design.ts reads (fractions of the size) and a picture of them.
 */
export function outlined(found: Outline[], width: number, height: number) {
  // White would be lost on white, so the picture's background is grey under light shapes.
  const light = found.every((s) => parseInt(s.color.slice(1, 3), 16) + parseInt(s.color.slice(3, 5), 16) > 300);
  const data = new Uint8Array(width * height * 3).fill(light ? 80 : 255);
  for (const shape of found) {
    const rgb = [1, 3, 5].map((at) => parseInt(shape.color.slice(at, at + 2), 16));
    const mask = sheet([0, 0], [width, height], 1);
    polygon(mask, shape.points);
    for (const hole of shape.holes) polygon(mask, hole, 0);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const cover = mask.data[y * mask.width + x];
        if (!cover) continue;
        for (let c = 0; c < 3; c++) data[(y * width + x) * 3 + c] += (rgb[c] - data[(y * width + x) * 3 + c]) * cover;
      }
  }
  const fraction = (points: Point[]) =>
    points.map(([x, y]): Point => [Number((x / width).toFixed(4)), Number((y / height).toFixed(4))]);
  const shapes: Outline[] = found.map(({ color, points, holes }) => ({
    color,
    points: fraction(points),
    holes: holes.map(fraction),
  }));
  return { width, height, shapes, preview: { width, height, data } as Rgb };
}

async function resized(image: Rgb, width: number, height: number): Promise<Rgb> {
  if (image.width === width && image.height === height) return image;
  const png = await encodeImage(image, ".png");
  const scaled = new Bun.Image(png as Uint8Array<ArrayBuffer>).resize(width, height, { fit: "fill" });
  return decodeImage(await scaled.png().bytes());
}

function rgba({ width, height, data }: Rgb) {
  const out = new Uint8Array(width * height * 4).fill(255);
  for (let i = 0; i < width * height; i++) out.set(data.subarray(i * 3, i * 3 + 3), i * 4);
  return out;
}

/** The first image faded, with where the second differs from it marked. The second is stretched to the first's size. */
export async function differences(first: Rgb, second: Rgb, threshold: number) {
  const { width, height } = first;
  const out = new Uint8Array(width * height * 4);
  const count = pixelmatch(rgba(first), rgba(await resized(second, width, height)), out, width, height, {
    threshold,
    alpha: 0.4,
    diffColor: DIFF_COLOUR,
    aaColor: DIFF_COLOUR,
    includeAA: true,
  });
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) data.set(out.subarray(i * 4, i * 4 + 3), i * 3);
  return { share: count / (width * height), image: { width, height, data } as Rgb };
}

/** Images in a grid of equal cells, each fitted whole; cells take the shape of the first image. */
export async function collage(images: Rgb[], columns = Math.ceil(Math.sqrt(images.length))): Promise<Rgb> {
  columns = Math.min(columns, images.length);
  const cellHeight = Math.round((CELL_WIDTH * images[0].height) / images[0].width);
  const rows = Math.ceil(images.length / columns);
  const width = columns * (CELL_WIDTH + GAP) + GAP;
  const height = rows * (cellHeight + GAP) + GAP;
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < data.length; i += 3) data.set(BACKGROUND, i);
  for (const [i, image] of images.entries()) {
    const scale = Math.min(CELL_WIDTH / image.width, cellHeight / image.height);
    const fitted = await resized(
      image,
      Math.max(1, Math.round(image.width * scale)),
      Math.max(1, Math.round(image.height * scale)),
    );
    const left = GAP + (i % columns) * (CELL_WIDTH + GAP) + Math.floor((CELL_WIDTH - fitted.width) / 2);
    const top = GAP + Math.floor(i / columns) * (cellHeight + GAP) + Math.floor((cellHeight - fitted.height) / 2);
    for (let y = 0; y < fitted.height; y++)
      data.set(fitted.data.subarray(y * fitted.width * 3, (y + 1) * fitted.width * 3), ((top + y) * width + left) * 3);
  }
  return { width, height, data };
}

export function cropped({ width, height, data }: Rgb, crop?: Crop): Rgb {
  if (!crop) return { width, height, data };
  const x = Math.min(width - 1, Math.floor(crop.left * width));
  const y = Math.min(height - 1, Math.floor(crop.top * height));
  const w = Math.max(1, Math.min(width - x, Math.round(crop.width * width)));
  const h = Math.max(1, Math.min(height - y, Math.round(crop.height * height)));
  const out = new Uint8Array(w * h * 3);
  for (let row = 0; row < h; row++) {
    const at = ((y + row) * width + x) * 3;
    out.set(data.subarray(at, at + w * 3), row * w * 3);
  }
  return { width: w, height: h, data: out };
}

/** The most common colours, counted in coarse bins and reported as each bin's mean. */
function dominantColours({ width, height, data }: Rgb, count: number) {
  const bins = new Map<number, [number, number, number, number]>(); // texels, r, g, b
  for (let i = 0; i < width * height * 3; i += 3) {
    const key = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
    let bin = bins.get(key);
    if (!bin) bins.set(key, (bin = [0, 0, 0, 0]));
    bin[0]++;
    bin[1] += data[i];
    bin[2] += data[i + 1];
    bin[3] += data[i + 2];
  }
  return [...bins.values()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, count)
    .map(([n, ...sum]) => ({
      hex:
        "#" +
        sum
          .map((s) =>
            Math.round(s / n)
              .toString(16)
              .padStart(2, "0"),
          )
          .join(""),
      share: Math.round((n / (width * height)) * 1000) / 1000,
    }));
}

/** An image's size, with the dominant colours of it or of a part of it. */
export function imageColours(image: Rgb, count: number, crop?: Crop) {
  return { width: image.width, height: image.height, colours: dominantColours(cropped(image, crop), count) };
}

/** Trace an image file, or a part of it. */
export async function traceFile(path: string, colors: number, crop?: Crop) {
  const bytes = await Bun.file(path).bytes();
  // Cropping and TGA decoding drop transparency, so a whole image of another kind is traced as it is.
  const whole = !crop && !/\.tga$/i.test(path);
  return trace(whole ? bytes : await encodeImage(cropped(await decodeImage(bytes), crop), ".png"), colors);
}
