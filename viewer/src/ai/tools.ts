/**
 * The agent's own tools. Tools that show pictures are `model-only`, so that the pictures reach the chat and the
 * session; those that only return data can also be called from codemode scripts.
 */
import { constants, existsSync } from "node:fs";
import { access, mkdir, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { createReadToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { decodeImage, encodeImage, PAINT_EXTENSIONS } from "../core/image.ts";
import type { Rgb } from "../core/rgb.ts";
import type { Engine, EngineEnv } from "../livery/types.ts";
import type { ProjectEvent } from "./api.ts";
import { forModel, imageContent, imageType } from "./images.ts";
import type { Meta, Projects } from "./projects.ts";

export interface ToolDeps {
  meta: Meta;
  projects: Projects;
  engine: Engine;
  env: () => EngineEnv;
  emit: (event: ProjectEvent) => void;
}

/** Fractions of the image, from its top left. */
interface Crop {
  left: number;
  top: number;
  width: number;
  height: number;
}

const VIEW_WIDTH = 1600;
const VIEW_GAP = 8; // between stacked images
const MAX_VIEWED = 6;

const object = (properties: Record<string, unknown> = {}, required: string[] = []) =>
  ({ type: "object", properties, required });
const string = (description: string) => ({ type: "string", description });
const fraction = { type: "number", minimum: 0, maximum: 1 };
const CROP = {
  ...object({ left: fraction, top: fraction, width: fraction, height: fraction }, ["left", "top", "width", "height"]),
  description: "Part of each image, as fractions of its size from the top left",
};
// Plain JSON schema, which the SDK takes as it does TypeBox's.
const DATA = { type: "object" };

/** A result for tools whose data codemode scripts read as a value. */
const data = (value: object) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  structuredContent: value as never,
  details: { images: [] as string[] },
});

function cropped({ width, height, data }: Rgb, crop?: Crop): Rgb {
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
    if (!bin) bins.set(key, bin = [0, 0, 0, 0]);
    bin[0]++;
    bin[1] += data[i];
    bin[2] += data[i + 1];
    bin[3] += data[i + 2];
  }
  return [...bins.values()].sort((a, b) => b[0] - a[0]).slice(0, count).map(([n, ...sum]) => ({
    hex: "#" + sum.map((s) => Math.round(s / n).toString(16).padStart(2, "0")).join(""),
    share: Math.round((n / (width * height)) * 1000) / 1000,
  }));
}

export function liveryTools({ meta, projects, engine, env, emit }: ToolDeps): ToolDefinition[] {
  const dir = projects.dir(meta.id);
  const local = (path: string) => relative(dir, path).split(sep).join("/");
  const load = async (path: string) => decodeImage(await Bun.file(resolve(dir, path)).bytes());
  const scratch = async () => {
    await mkdir(join(dir, "renders"), { recursive: true });
    return join(dir, "renders", `${crypto.randomUUID()}.png`);
  };

  /** A text result followed by images, which the chat shows too. */
  const shown = async (text: string, images: string[]) => ({
    content: [{ type: "text" as const, text }, ...await Promise.all(images.map((p) => imageContent(join(dir, p))))],
    details: { images },
  });

  const lastBuild = async () => {
    const last = (await projects.versions(meta.id)).at(-1);
    if (!last) throw new Error("nothing is built yet: call build_paint first");
    return join(dir, "versions", String(last.n));
  };

  const projectInfo = async () => {
    const uploads = await Promise.all((await projects.uploads(meta.id)).map(async (name) => {
      const path = `uploads/${name}`;
      const { width, height } = await load(path);
      return { path, width, height, bytes: (await stat(join(dir, path))).size };
    }));
    const versions = (await projects.versions(meta.id)).map((v) => ({
      n: v.n, design: `versions/${v.n}/design.ts`, missed: v.report.missed, mirrorMean: v.report.mirror.mean,
      sheet: v.previews[0],
    }));
    return { name: meta.name, car: meta.car, hasDesign: existsSync(join(dir, "design.ts")), uploads, versions };
  };

  return [
    {
      name: "project_info",
      label: "Project",
      description: "The project's car, concept art with sizes, and versions with their check results, as JSON.",
      parameters: object(),
      outputSchema: DATA,
      execute: async () => data(await projectInfo()),
    },
    {
      name: "describe_car",
      label: "Describe car",
      description: "Measurements of the project's car and the layer names of its template, as JSON. " +
        "With `layer`, also where the template layers matching that pattern sit on the car.",
      parameters: object({ layer: string("Case-insensitive regular expression of layer names, such as sponsor") }),
      outputSchema: DATA,
      execute: async (_id, params, signal) => {
        const { layer } = params as { layer?: string };
        return data(await engine.describeCar(meta.car, env(), signal, layer) as object);
      },
    },
    {
      name: "image_colors",
      label: "Image colours",
      description: "Size and dominant colours of an image (or a part of it), such as concept art, as JSON.",
      parameters: object({
        path: string(`Image file (${PAINT_EXTENSIONS.join(" ")})`), crop: CROP,
        count: { type: "integer", minimum: 1, maximum: 32, description: "Colours to report (default 8)" },
      }, ["path"]),
      outputSchema: DATA,
      execute: async (_id, params) => {
        const { path, crop, count = 8 } = params as { path: string; crop?: Crop; count?: number };
        const image = await load(path);
        return data({ width: image.width, height: image.height, colours: dominantColours(cropped(image, crop), count) });
      },
    },
    {
      name: "view_image",
      label: "View images",
      exposure: "model-only",
      description: "Look at one or more images, stacked top to bottom at the same width, optionally cropped to the same " +
        "part. Use it to compare concept art with a render or side view, or to zoom into a detail.",
      parameters: object({
        paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_VIEWED },
        crop: CROP,
      }, ["paths"]),
      execute: async (_id, params) => {
        const { paths, crop } = params as { paths: string[]; crop?: Crop };
        const images = await Promise.all(paths.map(async (p) => cropped(await load(p), crop)));
        const width = Math.min(VIEW_WIDTH, Math.max(...images.map((i) => i.width)));
        const scaled = await Promise.all(images.map(async (image) =>
          image.width === width ? image : decodeImage(await encodeImage(image, ".png", width))));
        const height = scaled.reduce((sum, i) => sum + i.height, VIEW_GAP * (scaled.length - 1));
        const stacked = new Uint8Array(width * height * 3).fill(255);
        let at = 0;
        for (const image of scaled) {
          stacked.set(image.data, at);
          at += (image.height + VIEW_GAP) * width * 3;
        }
        const path = await scratch();
        await Bun.write(path, await encodeImage({ width, height, data: stacked }));
        return shown(paths.map((p, i) => `${p}: ${images[i].width}x${images[i].height}`).join("\n"), [local(path)]);
      },
    },
    {
      name: "build_paint",
      label: "Build paint",
      exposure: "model-only",
      description: "Build ./design.ts into a paint, check it and save it as a new version, which the user sees on the car. " +
        "Returns the checks, a contact sheet, the missed texels in green and what the design printed.",
      parameters: object(),
      executionMode: "sequential",
      execute: async (_id, _params, signal) => {
        const { version, missed, log } = await projects.addVersion(meta.id, (design, out) =>
          engine.buildPaint({ carId: meta.car, design, out, env: env(), signal }));
        emit({ type: "version", version });
        return shown(
          `Saved version ${version.n}.\n${JSON.stringify(version.report)}${log ? `\nDesign output:\n${log}` : ""}`,
          [...version.previews, missed],
        );
      },
    },
    {
      name: "render_paint",
      label: "Render paint",
      exposure: "model-only",
      description: "Render the last build on the 3D car. Without views, one contact sheet.",
      parameters: object({
        views: { type: "array", items: { type: "string" }, description: "View names, such as front, right, top" },
        width: { type: "integer", minimum: 64, maximum: 2000 },
      }),
      execute: async (_id, params) => {
        // The SDK has checked them against the parameters.
        const { views, width } = params as { views?: string[]; width?: number };
        const build = await lastBuild();
        const written = await engine.renderPaint({
          carId: meta.car, paint: join(build, "car.tga"), spec: join(build, "car_spec.tga"),
          out: await scratch(), env: env(), views, width,
        });
        return shown(written.map(local).join("\n"), written.map(local));
      },
    },
    {
      name: "ortho_view",
      label: "Side views",
      exposure: "model-only",
      description: "Flat unlit side views of the last build with rulers in car units, right over left.",
      parameters: object(),
      execute: async (_id, _params, signal) => {
        const build = await lastBuild();
        const path = local(await engine.orthoView({
          carId: meta.car, paint: join(build, "car.tga"), out: await scratch(), env: env(), signal,
        }));
        return shown(path, [path]);
      },
    },
  ];
}

/** pi's read tool, scaling large images itself. */
export function readTool(cwd: string): ToolDefinition {
  const shrunk = new Map<string, Uint8Array>();
  return createReadToolDefinition(cwd, {
    autoResizeImages: false,
    operations: {
      access: (path) => access(path, constants.R_OK),
      detectImageMimeType: async (path) => {
        if (!existsSync(path)) return;
        const head = await Bun.file(path).slice(0, 12).bytes();
        if (!imageType(head)) return;
        const image = await forModel(await Bun.file(path).bytes());
        shrunk.set(path, image.bytes);
        return image.mimeType;
      },
      readFile: async (path) => {
        const image = shrunk.get(path);
        shrunk.delete(path);
        return Buffer.from(image ?? await Bun.file(path).bytes());
      },
    },
  }) as unknown as ToolDefinition;
}
