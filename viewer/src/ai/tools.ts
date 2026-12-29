/**
 * The agent's own tools. Tools that show pictures are `model-only`, so that the pictures reach the chat and the
 * session; those that only return data can also be called from codemode scripts.
 */
import { constants, existsSync } from "node:fs";
import { access, cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { AssistantImages, ImagesContext, ImagesOptions } from "@earendil-works/pi-ai";
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { decodeImage, encodeImage, PAINT_EXTENSIONS } from "../core/image.ts";
import { CENTRE, MAX_ZOOM } from "../core/scene.ts";
import type { Engine, EngineEnv } from "../livery/types.ts";
import type { ProjectEvent } from "./api.ts";
import { collage, type Crop, differences, imageColours, trace, traceFile, cropped } from "./artwork.ts";
import { forModel, imageContent, imageType, MAX_PIXELS } from "./images.ts";
import { editImage, type Operation, OPERATIONS, OPERATIONS_HELP } from "./imaging.ts";
import { CATEGORIES, type FontQuery, type Lettering, lettering, searchFonts } from "./lettering.ts";
import { changeLayer, type LayerChange, listLayers, previewLayer, protectDesign } from "./layers.ts";
import { type Meta, type Projects, readJson, writeJson } from "./projects.ts";
import { download, pageText, search } from "./web.ts";

export interface ToolDeps {
  meta: Meta;
  projects: Projects;
  engine: Engine;
  env: () => EngineEnv;
  searchKey: () => string | undefined;
  /** Set when the user picked an image model; without it there is no generate_image tool. */
  generateImages?: (context: ImagesContext, options: ImagesOptions) => Promise<AssistantImages>;
  emit: (event: ProjectEvent) => void;
}

const VIEW_WIDTH = 1600;
const VIEW_GAP = 8; // between stacked images
const MAX_VIEWED = 6;
const MAX_COLLAGE = 12;
const NOTES = "notes.json"; // by name
const MAX_NOTES = 50; // every project_info repeats them all
const MAX_NOTE = 1000; // characters
const MAX_PAGE = 20_000; // characters of a fetched page in one result
const MAX_REFERENCE_SIDE = 2048; // of an image sent to the image model
const MAX_REFERENCES = 6;
const ASPECT_RATIOS = ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"];
const SIZES = ["1K", "2K", "4K"];
const NOTE_NAME = {
  type: "string",
  pattern: "^[\\w -]{1,60}$",
  description: "Short topic, such as font or accent colour",
};
/** What the agent's copies and moves never touch: the record of its builds and chat. */
const KEPT = ["versions", "session", "project.json"];

const object = (properties: Record<string, unknown> = {}, required: string[] = []) => ({
  type: "object",
  properties,
  required,
});
const string = (description: string) => ({ type: "string", description });
const EXPORT_NAME = string("File name without extension: letters, digits, - and _");
const fraction = { type: "number", minimum: 0, maximum: 1 };
const CROP = {
  ...object({ left: fraction, top: fraction, width: fraction, height: fraction }, ["left", "top", "width", "height"]),
  description: "Part of each image, as fractions of its size from the top left",
};
// Plain JSON schema, which the SDK takes as it does TypeBox's.
const DATA = { type: "object" };
const LAYER_NAME = string("Layer name, as list_layers gives it");
const LAYER_SOURCE = {
  type: "string",
  minLength: 1,
  description:
    "Async TypeScript function body with car and lib in scope. Return {colour, metallic, rough, alpha}. " +
    "Colour: RGB triple or car.count*3 values. Finish: scalar or car.count values. All 0..255. " +
    "Omit channels to preserve them. Alpha: scalar or car.count mask, 0..1, default 1.",
};

/** A result for tools whose data codemode scripts read as a value. */
const data = (value: object) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  structuredContent: value as never,
  details: { images: [] as string[] },
});

export function liveryTools(deps: ToolDeps): ToolDefinition[] {
  const { meta, projects, engine, env, searchKey, generateImages, emit } = deps;
  const dir = projects.dir(meta.id);
  const local = (path: string) => relative(dir, path).split(sep).join("/");
  const load = async (path: string) => decodeImage(await Bun.file(resolve(dir, path)).bytes());
  const scratch = async () => {
    await mkdir(join(dir, "renders"), { recursive: true });
    return join(dir, "renders", `${crypto.randomUUID()}.png`);
  };

  /** A text result followed by images, which the chat shows too, with links to save the files in `save`. */
  const shown = async (text: string, images: string[], save?: string[]) => ({
    content: [{ type: "text" as const, text }, ...(await Promise.all(images.map((p) => imageContent(join(dir, p)))))],
    details: { images, save },
  });

  /** A path in the project folder; `change` also refuses the parts that are kept. */
  const inProject = (path: string, change: boolean) => {
    const full = resolve(dir, path);
    const [top] = local(full).split("/");
    if (!top || top === "..") throw new Error(`${path} is not inside the project folder`);
    if (change && KEPT.includes(top.toLowerCase())) throw new Error(`${top} must not be changed`);
    return full;
  };

  const isDesign = (path: string) => local(path).toLowerCase() === "design.ts";
  const write = async (path: string, content: string) => {
    if (isDesign(inProject(path, true))) await protectDesign(dir);
    await writeFile(path, content);
  };
  const mutate = <T>(paths: string[], operation: () => Promise<T>) =>
    paths.some(isDesign)
      ? withFileMutationQueue(join(dir, "design.ts"), async () => {
          await protectDesign(dir);
          return operation();
        })
      : operation();

  /** A new path under exports/, so that files offered earlier in the chat stay as they were. */
  const exportPath = async (name: string, extensions: string[], folder = "exports") => {
    if (!/^[\w-]{1,80}$/.test(name)) throw new Error("name may hold only letters, digits, - and _");
    await mkdir(join(dir, folder), { recursive: true });
    for (let n = 1; ; n++) {
      const stem = `${folder}/${n === 1 ? name : `${name}-${n}`}`;
      if (!extensions.some((e) => existsSync(join(dir, stem + e)))) return stem;
    }
  };

  /** Save outlines as an SVG for the user and polygons for design.ts, and show them. */
  const saveOutlines = async (
    name: string,
    { svg, width, height, shapes, preview }: Awaited<ReturnType<typeof trace>>,
  ) => {
    const stem = await exportPath(name, [".svg", ".json"]);
    await Bun.write(join(dir, `${stem}.svg`), svg);
    await Bun.write(join(dir, `${stem}.json`), JSON.stringify({ width, height, shapes }));
    const shot = await scratch();
    await Bun.write(shot, await encodeImage(preview));
    return shown(
      `${stem}.svg and ${stem}.json: ${shapes.length} shapes, ${width}x${height}`,
      [local(shot)],
      [`${stem}.svg`],
    );
  };

  const reference = async (path: string) => {
    let source = await Bun.file(inProject(path, false)).bytes();
    // Bun.Image reads no TGA, and few image models do.
    if (!imageType(source)) source = new Uint8Array(await encodeImage(await decodeImage(source)));
    const bytes = await new Bun.Image(source, { maxPixels: MAX_PIXELS })
      .resize(MAX_REFERENCE_SIDE, MAX_REFERENCE_SIDE, { fit: "inside", withoutEnlargement: true })
      .png()
      .bytes();
    return { type: "image" as const, data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" };
  };

  const imageTool = (generate: NonNullable<ToolDeps["generateImages"]>): ToolDefinition => ({
    name: "generate_image",
    label: "Generate image",
    exposure: "model-only",
    description:
      "Make artwork with an image model from a text prompt, saved as exports/<name>.png, which design.ts can load. " +
      "With references (images in the project) it edits them or follows their style. Each call costs the user money.",
    parameters: object(
      {
        name: string("File name without extension"),
        prompt: string("What to draw, or how to change the references"),
        references: { type: "array", items: { type: "string" }, maxItems: MAX_REFERENCES },
        aspect_ratio: { type: "string", enum: ASPECT_RATIOS },
        size: { type: "string", enum: SIZES, description: "Resolution; not every model offers it" },
      },
      ["name", "prompt"],
    ),
    executionMode: "sequential",
    execute: async (_id, params, signal) => {
      const { name, prompt, references, aspect_ratio, size } = params as {
        name: string;
        prompt: string;
        references?: string[];
        aspect_ratio?: string;
        size?: string;
      };
      await exportPath(name, [".png"]); // a bad name fails before anything is paid for
      const input = [
        { type: "text" as const, text: prompt },
        ...(await Promise.all((references ?? []).map(reference))),
      ];
      const result = await generate({ input }, { aspectRatio: aspect_ratio, size, signal });
      if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? "the image model failed");
      const made: string[] = [];
      const sizes: string[] = [];
      for (const part of result.output) {
        if (part.type !== "image") continue;
        const stem = await exportPath(name, [".png"]);
        const png = await new Bun.Image(Buffer.from(part.data, "base64"), { maxPixels: MAX_PIXELS }).png().bytes();
        await Bun.write(join(dir, `${stem}.png`), png);
        const { width, height } = await new Bun.Image(png).metadata();
        made.push(`${stem}.png`);
        sizes.push(`${stem}.png: ${width}x${height}`);
      }
      if (!made.length) throw new Error("the image model returned no image");
      return { ...(await shown(`Saved ${sizes.join(", ")}`, made, made)), usage: result.usage };
    },
  });

  const transfer = (name: "copy_file" | "move_file", label: string, description: string): ToolDefinition => ({
    name,
    label,
    description,
    parameters: object(
      {
        from: string("Path in the project folder"),
        to: string("New path in the project folder"),
        overwrite: { type: "boolean", description: "Replace the destination if it exists" },
      },
      ["from", "to"],
    ),
    outputSchema: DATA,
    executionMode: "sequential",
    execute: async (_id, params) => {
      const { from, to, overwrite } = params as { from: string; to: string; overwrite?: boolean };
      const source = inProject(from, name === "move_file");
      const target = inProject(to, true);
      return mutate(name === "move_file" ? [source, target] : [target], async () => {
        if (!overwrite && existsSync(target)) throw new Error(`${to} exists: set overwrite to replace it`);
        await mkdir(dirname(target), { recursive: true });
        if (name === "move_file") await rename(source, target);
        else await cp(source, target, { recursive: true });
        return data({ from: local(source), to: local(target) });
      });
    },
  });

  const lastBuild = async () => {
    const last = (await projects.versions(meta.id)).at(-1);
    if (!last) throw new Error("nothing is built yet: call build_paint first");
    return join(dir, "versions", String(last.n));
  };

  const readNotes = async () => (await readJson<Record<string, string>>(join(dir, NOTES))) ?? {};
  /** One change at a time, as a script may save several notes at once. */
  const changeNotes = (change: (notes: Record<string, string>) => void) =>
    withFileMutationQueue(join(dir, NOTES), async () => {
      const notes = await readNotes();
      change(notes);
      await writeJson(join(dir, NOTES), notes);
      return data(notes);
    });

  const projectInfo = async () => {
    const uploads = await Promise.all(
      (await projects.uploads(meta.id)).map(async (name) => {
        const path = `uploads/${name}`;
        const { width, height } = await load(path);
        return { path, width, height, bytes: (await stat(join(dir, path))).size };
      }),
    );
    const versions = (await projects.versions(meta.id)).map((v) => ({
      n: v.n,
      design: `versions/${v.n}/design.ts`,
      missed: v.report.missed,
      mirrorMean: v.report.mirror.mean,
      sheet: v.previews[0],
    }));
    const notes = await readNotes();
    return { name: meta.name, car: meta.car, hasDesign: existsSync(join(dir, "design.ts")), notes, uploads, versions };
  };

  return [
    createWriteToolDefinition(dir, {
      operations: {
        writeFile: write,
        mkdir: async (path) => {
          if (local(path)) inProject(path, true);
          await mkdir(path, { recursive: true });
        },
      },
    }) as unknown as ToolDefinition,
    createEditToolDefinition(dir, {
      operations: {
        writeFile: write,
        readFile: (path) => readFile(path),
        access: (path) => access(path, constants.R_OK | constants.W_OK),
      },
    }) as unknown as ToolDefinition,
    {
      name: "project_info",
      label: "Project",
      description:
        "The project's car, your saved notes, concept art with sizes, and versions with their check results, as JSON.",
      parameters: object(),
      outputSchema: DATA,
      execute: async () => data(await projectInfo()),
    },
    {
      name: "save_note",
      label: "Save note",
      description:
        "Remember one thing about this design, such as a colour the user likes, a font used or a decision. " +
        "A note with the same name is replaced.",
      parameters: object({ name: NOTE_NAME, note: { type: "string", minLength: 1, maxLength: MAX_NOTE } }, [
        "name",
        "note",
      ]),
      outputSchema: DATA,
      executionMode: "sequential",
      execute: async (_id, params) => {
        const { name, note } = params as { name: string; note: string };
        return changeNotes((notes) => {
          if (!Object.hasOwn(notes, name) && Object.keys(notes).length >= MAX_NOTES)
            throw new Error(`there are already ${MAX_NOTES} notes: delete or merge some`);
          notes[name] = note;
        });
      },
    },
    {
      name: "delete_note",
      label: "Delete note",
      description: "Forget a note that no longer holds.",
      parameters: object({ name: NOTE_NAME }, ["name"]),
      outputSchema: DATA,
      executionMode: "sequential",
      execute: async (_id, params) => {
        const { name } = params as { name: string };
        return changeNotes((notes) => {
          if (!Object.hasOwn(notes, name)) throw new Error(`there is no note named ${name}`);
          delete notes[name];
        });
      },
    },
    {
      name: "read_all_notes",
      label: "Read notes",
      description: "All the notes on this design, by name, as JSON.",
      parameters: object(),
      outputSchema: DATA,
      execute: async () => data(await readNotes()),
    },
    {
      name: "describe_car",
      label: "Describe car",
      description:
        "Measurements of the project's car and the layer names of its template, as JSON. " +
        "With `layer`, also where the template layers matching that pattern sit on the car.",
      parameters: object({ layer: string("Case-insensitive regular expression of layer names, such as sponsor") }),
      outputSchema: DATA,
      execute: async (_id, params, signal) => {
        const { layer } = params as { layer?: string };
        return data((await engine.describeCar(meta.car, env(), signal, layer)) as object);
      },
    },
    {
      name: "image_colors",
      label: "Image colours",
      description: "Size and dominant colours of an image (or a part of it), such as concept art, as JSON.",
      parameters: object(
        {
          path: string(`Image file (${PAINT_EXTENSIONS.join(" ")})`),
          crop: CROP,
          count: { type: "integer", minimum: 1, maximum: 32, description: "Colours to report (default 8)" },
        },
        ["path"],
      ),
      outputSchema: DATA,
      execute: async (_id, params) => {
        const { path, crop, count = 8 } = params as { path: string; crop?: Crop; count?: number };
        const image = await load(path);
        return data(imageColours(image, count, crop));
      },
    },
    {
      name: "view_image",
      label: "View images",
      exposure: "model-only",
      description:
        "Look at one or more images, stacked top to bottom at the same width, optionally cropped to the same " +
        "part. Use it to compare concept art with a render or side view, or to zoom into a detail.",
      parameters: object(
        {
          paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_VIEWED },
          crop: CROP,
        },
        ["paths"],
      ),
      execute: async (_id, params) => {
        const { paths, crop } = params as { paths: string[]; crop?: Crop };
        const images = await Promise.all(paths.map(async (p) => cropped(await load(p), crop)));
        const width = Math.min(VIEW_WIDTH, Math.max(...images.map((i) => i.width)));
        const scaled = await Promise.all(
          images.map(async (image) =>
            image.width === width ? image : decodeImage(await encodeImage(image, ".png", width)),
          ),
        );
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
      name: "web_search",
      label: "Search the web",
      description:
        "Search the web, such as for liveries to take inspiration from. Returns pages with a summary of each, " +
        "and the URLs of pictures, as JSON. Look at what it finds with fetch_url.",
      parameters: object(
        {
          query: { type: "string", minLength: 1, maxLength: 400 },
          limit: { type: "integer", minimum: 1, maximum: 20, description: "Pages to return (default 5)" },
        },
        ["query"],
      ),
      outputSchema: DATA,
      execute: async (_id, params, signal) => {
        const { query, limit = 5 } = params as { query: string; limit?: number };
        return data(await search(query, limit, searchKey(), signal));
      },
    },
    {
      name: "fetch_url",
      label: "Fetch URL",
      exposure: "model-only",
      description:
        "Fetch an http or https URL, such as inspiration the user links to. A png, jpeg, webp or gif is saved " +
        "under downloads/ and shown. A web page is returned as Markdown with the URLs of its links and pictures, " +
        "and other text as it is; `offset` continues a long one.",
      parameters: object(
        {
          url: string("Address to fetch"),
          offset: { type: "integer", minimum: 0, description: "Characters of a page's text to skip" },
        },
        ["url"],
      ),
      executionMode: "sequential",
      execute: async (_id, params, signal) => {
        const { url, offset = 0 } = params as { url: string; offset?: number };
        const fetched = await download(url, signal);
        const kind = imageType(fetched.bytes);
        if (kind) {
          const file = new URL(fetched.url).pathname.split("/").at(-1)!;
          const name = file.replace(/\.\w+$/, "").replace(/[^\w-]+/g, "-") || "download";
          const extension = `.${kind}`;
          const path = `${await exportPath(name.slice(0, 80), [extension], "downloads")}${extension}`;
          const small = await forModel(fetched.bytes);
          await Bun.write(join(dir, path), fetched.bytes);
          // The page shows pictures from renders/, not downloads/.
          const shot = await scratch();
          await Bun.write(shot, small.bytes);
          const { width, height } = await new Bun.Image(fetched.bytes).metadata();
          return shown(`Saved ${path}: ${width}x${height}`, [local(shot)]);
        }
        if (!/^text\/|json|xml/i.test(fetched.type)) throw new Error(`cannot read ${fetched.type || "this file"}`);
        const body = fetched.bytes.toString();
        const text = /html/i.test(fetched.type) ? await pageText(body, fetched.url) : body;
        const end = offset + MAX_PAGE;
        const more = end < text.length ? `\n\n[${text.length - end} more characters: offset ${end}]` : "";
        return shown(`${fetched.url}\n\n${text.slice(offset, end)}${more}`, []);
      },
    },
    {
      name: "list_layers",
      label: "List layers",
      description:
        "The design's paint layers from bottom to top, with each layer's name, visibility, lock, opacity and " +
        "index, as JSON. With `name`, only that layer, including its source code.",
      parameters: object({ name: LAYER_NAME }),
      outputSchema: DATA,
      execute: async (_id, params) => {
        const { name } = params as { name?: string };
        return data(await listLayers(dir, name));
      },
    },
    {
      name: "add_layer",
      label: "Add layer",
      description:
        "Add a paint layer at the top of the design (or at `index`, counted from the bottom, zero based) and " +
        "save it. Layers are composed bottom to top into the paint.",
      parameters: object(
        {
          name: LAYER_NAME,
          source: LAYER_SOURCE,
          visible: { type: "boolean", description: "Default true" },
          locked: { type: "boolean", description: "Default false" },
          opacity: { ...fraction, description: "Default 1" },
          index: { type: "integer", minimum: 0, description: "Position from the bottom, zero based; default top" },
        },
        ["name", "source"],
      ),
      outputSchema: DATA,
      executionMode: "sequential",
      execute: async (_id, params) => {
        return data(await changeLayer(dir, "add", params as LayerChange));
      },
    },
    {
      name: "edit_layer",
      label: "Edit layer",
      description: "Replace the source code of an existing paint layer, keeping its properties and position.",
      parameters: object({ name: LAYER_NAME, source: LAYER_SOURCE }, ["name", "source"]),
      outputSchema: DATA,
      executionMode: "sequential",
      execute: async (_id, params) => {
        const { name, source } = params as { name: string; source: string };
        return data(await changeLayer(dir, "edit", { name, source }));
      },
    },
    {
      name: "remove_layer",
      label: "Remove layer",
      description: "Delete a paint layer from the design.",
      parameters: object({ name: LAYER_NAME }, ["name"]),
      outputSchema: DATA,
      executionMode: "sequential",
      execute: async (_id, params) => data(await changeLayer(dir, "remove", params as LayerChange)),
    },
    {
      name: "set_layer_properties",
      label: "Layer properties",
      description:
        "Change a paint layer's visibility, lock, opacity (0 to 1) or position from the bottom (zero based), " +
        "without touching its source. A locked layer may only be unlocked here.",
      parameters: object(
        {
          name: LAYER_NAME,
          visible: { type: "boolean" },
          locked: { type: "boolean" },
          opacity: fraction,
          index: { type: "integer", minimum: 0, description: "Position from the bottom, zero based" },
        },
        ["name"],
      ),
      outputSchema: DATA,
      executionMode: "sequential",
      execute: async (_id, params) => {
        const { name, visible, locked, opacity, index } = params as LayerChange;
        if ([visible, locked, opacity, index].every((v) => v === undefined))
          throw new Error("give at least one of visible, locked, opacity or index");
        return data(await changeLayer(dir, "set", { name, visible, locked, opacity, index }));
      },
    },
    {
      name: "preview_layer",
      label: "Preview layer",
      exposure: "model-only",
      description:
        "Build a temporary paint with only one layer, even a hidden one, and show its contact sheet without " +
        "saving a version or changing the design.",
      parameters: object({ name: LAYER_NAME }, ["name"]),
      executionMode: "sequential",
      execute: async (_id, params, signal) => {
        const { name } = params as { name: string };
        const preview = await previewLayer(dir, name, async (design, out) => {
          const { previews, report, log } = await engine.buildPaint({
            carId: meta.car,
            design,
            out,
            env: env(),
            signal,
          });
          const path = await scratch();
          await cp(previews[0], path);
          return { preview: local(path), report, log };
        });
        return shown(
          `Preview of layer ${name} alone.\n${JSON.stringify(preview.report)}${preview.log ? `\nDesign output:\n${preview.log}` : ""}`,
          [preview.preview],
        );
      },
    },
    {
      name: "build_paint",
      label: "Build paint",
      exposure: "model-only",
      description:
        "Build ./design.ts into a paint, check it and save it as a new version, which the user sees on the car. " +
        "Returns the checks, a contact sheet, the missed texels in green and what the design printed.",
      parameters: object(),
      executionMode: "sequential",
      execute: async (_id, _params, signal) => {
        const { version, missed, log } = await projects.addVersion(meta.id, (design, out) =>
          engine.buildPaint({ carId: meta.car, design, out, env: env(), signal }),
        );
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
      description:
        "Render the last build on the 3D car. Without views, one contact sheet. " +
        "With views, `zoom` magnifies each to check details, around the point `x`, `y` of the unzoomed view. " +
        "Zoomed pictures can lose thin parts, such as wing supports: use them to judge the paint, not the car's " +
        "shape, and check an unzoomed render before treating something as missing.",
      parameters: object({
        views: { type: "array", items: { type: "string" }, description: "View names, such as front, right, top" },
        width: { type: "integer", minimum: 64, maximum: 2000 },
        zoom: { type: "number", minimum: 1, maximum: MAX_ZOOM, description: "Magnification; needs views" },
        x: { ...fraction, description: "Zoom target across the unzoomed view, from its left (default 0.5)" },
        y: { ...fraction, description: "Zoom target down the unzoomed view, from its top (default 0.5)" },
      }),
      execute: async (_id, params) => {
        // The SDK has checked them against the parameters.
        const { views, width, zoom, x, y } = params as {
          views?: string[];
          width?: number;
          zoom?: number;
          x?: number;
          y?: number;
        };
        const build = await lastBuild();
        const written = await engine.renderPaint({
          carId: meta.car,
          paint: join(build, "car.tga"),
          spec: join(build, "car_spec.tga"),
          out: await scratch(),
          env: env(),
          views,
          width,
          zoom,
          focus: x === undefined && y === undefined ? undefined : { x: x ?? CENTRE.x, y: y ?? CENTRE.y },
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
        const path = local(
          await engine.orthoView({
            carId: meta.car,
            paint: join(build, "car.tga"),
            out: await scratch(),
            env: env(),
            signal,
          }),
        );
        return shown(path, [path]);
      },
    },
    transfer(
      "copy_file",
      "Copy file",
      "Copy a file or folder within the project, such as an old version's design.ts back.",
    ),
    transfer("move_file", "Move file", "Move or rename a file or folder within the project."),
    {
      name: "delete_file",
      label: "Delete file",
      description: "Delete a file or folder within the project.",
      parameters: object({ path: string("Path in the project folder") }, ["path"]),
      outputSchema: DATA,
      executionMode: "sequential",
      execute: async (_id, params) => {
        const full = inProject((params as { path: string }).path, true);
        await mutate([full], () => rm(full, { recursive: true }));
        return data({ deleted: local(full) });
      },
    },
    {
      name: "trace_image",
      label: "Trace image",
      exposure: "model-only",
      description:
        "Trace a bitmap, such as a logo, into vector shapes. Writes an SVG for the user and a JSON of polygons " +
        "(fractions of the image from its top left, largest first) for design.ts, and shows the traced result.",
      parameters: object(
        {
          path: string("Image file"),
          name: EXPORT_NAME,
          crop: CROP,
          colors: { type: "integer", minimum: 2, maximum: 32, description: "Colours to separate (default 8)" },
        },
        ["path", "name"],
      ),
      execute: async (_id, params) => {
        const { path, name, crop, colors = 8 } = params as { path: string; name: string; crop?: Crop; colors?: number };
        return saveOutlines(name, await traceFile(resolve(dir, path), colors, crop));
      },
    },
    {
      name: "search_fonts",
      label: "Search fonts",
      description:
        "Find Google Fonts families for text_to_shapes, the most used first, with their styles (400 is " +
        "regular, 700i bold italic), as JSON.",
      parameters: object({
        query: string("Part of the family name, such as racing"),
        category: { type: "string", enum: CATEGORIES },
        weight: { type: "integer", minimum: 100, maximum: 900, description: "Only families with this weight" },
        italic: { type: "boolean", description: "Only families with an italic" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 20" },
      }),
      outputSchema: DATA,
      execute: async (_id, params, signal) => data(await searchFonts(params as FontQuery, env().cache, signal)),
    },
    {
      name: "text_to_shapes",
      label: "Lettering",
      exposure: "model-only",
      description:
        "Set a name, number or sponsor in any Google Font as vector shapes, in the same files as trace_image: " +
        "an SVG for the user and a JSON of polygons for design.ts.",
      parameters: object(
        {
          text: { type: "string", minLength: 1, maxLength: 100 },
          font: string("Google Fonts family name, such as Racing Sans One or Montserrat"),
          name: EXPORT_NAME,
          weight: {
            type: "integer",
            minimum: 100,
            maximum: 900,
            description: "Default 400; must be one the family has",
          },
          italic: { type: "boolean" },
          letterSpacing: {
            type: "number",
            minimum: -0.2,
            maximum: 1,
            description: "Extra space between letters, in em",
          },
          color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: "Default #000000" },
        },
        ["text", "font", "name"],
      ),
      execute: async (_id, params, signal) => {
        const {
          name,
          color = "#000000",
          ...options
        } = params as unknown as Lettering & { name: string; color?: string };
        return saveOutlines(name, await lettering(options, color, env().cache, signal));
      },
    },
    {
      name: "edit_image",
      label: "Edit image",
      exposure: "model-only",
      description:
        "ImageMagick-style edits, applied in order to a copy and saved as exports/<name>.png, which design.ts " +
        `can load and the user can save. ${OPERATIONS_HELP}`,
      parameters: object(
        {
          path: string(`Image file (${PAINT_EXTENSIONS.join(" ")})`),
          name: EXPORT_NAME,
          operations: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: object(
              {
                op: { type: "string", enum: Object.keys(OPERATIONS) },
                left: { type: "number" },
                top: { type: "number" },
                width: { type: "number" },
                height: { type: "number" },
                stretch: { type: "boolean" },
                degrees: { type: "number" },
                radius: { type: "number" },
                sigma: { type: "number" },
                brightness: { type: "number" },
                contrast: { type: "number" },
                saturation: { type: "number" },
                hue: { type: "number" },
                levels: { type: "integer", minimum: 2 },
                color: string("Such as #ff0000"),
                to: string("Such as #ff0000"),
                fuzz: { type: "number", minimum: 0, maximum: 100 },
                opacity: fraction,
                path: string("Overlay image"),
              },
              ["op"],
            ),
          },
        },
        ["path", "name", "operations"],
      ),
      executionMode: "sequential",
      execute: async (_id, params) => {
        const { path, name, operations } = params as { path: string; name: string; operations: Operation[] };
        const png = await editImage(resolve(dir, path), operations, (p) => resolve(dir, p));
        const made = `${await exportPath(name, [".png"])}.png`;
        await Bun.write(join(dir, made), png);
        const { width, height } = await load(made);
        return shown(`Saved ${made}: ${width}x${height}`, [made], [made]);
      },
    },
    ...(generateImages ? [imageTool(generateImages)] : []),
    {
      name: "diff_images",
      label: "Compare images",
      exposure: "model-only",
      description:
        "Highlight in magenta where two images differ, such as two versions' previews or the concept and a " +
        "side view. The second is stretched to the first's size.",
      parameters: object(
        {
          first: string("Image file"),
          second: string("Image file"),
          threshold: { ...fraction, description: "How different a pixel must be (default 0.1)" },
        },
        ["first", "second"],
      ),
      execute: async (_id, params) => {
        const { first, second, threshold = 0.1 } = params as { first: string; second: string; threshold?: number };
        const { share, image } = await differences(await load(first), await load(second), threshold);
        const path = await scratch();
        await Bun.write(path, await encodeImage(image));
        return shown(`${(share * 100).toFixed(1)}% of pixels differ`, [local(path)]);
      },
    },
    {
      name: "export_collage",
      label: "Design collage",
      exposure: "model-only",
      description:
        "Lay images, such as renders of the car and the concept art, out in one picture that the user can save.",
      parameters: object(
        {
          paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_COLLAGE },
          name: EXPORT_NAME,
          columns: { type: "integer", minimum: 1, maximum: MAX_COLLAGE },
        },
        ["paths", "name"],
      ),
      execute: async (_id, params) => {
        const { paths, name, columns } = params as { paths: string[]; name: string; columns?: number };
        const image = await collage(await Promise.all(paths.map(load)), columns);
        const path = `${await exportPath(name, [".png"])}.png`;
        await Bun.write(join(dir, path), await encodeImage(image));
        return shown(`Saved ${path}`, [path], [path]);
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
        return Buffer.from(image ?? (await Bun.file(path).bytes()));
      },
    },
  }) as unknown as ToolDefinition;
}
