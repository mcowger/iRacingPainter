/** Image, vector and lettering tools. Files are named by paths relative to the workspace. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { decodeImage, encodeImage, PAINT_EXTENSIONS } from "../../core/image.ts";
import { collage, differences, imageColours, traceFile, type VectorArtwork } from "../artwork.ts";
import { editImage, OPERATIONS, OPERATIONS_HELP } from "../imaging.ts";
import { CATEGORIES, lettering, searchFonts } from "../lettering.ts";
import type { Context } from "./context.ts";
import { result } from "./context.ts";

const MAX_COLLAGE = 12;

const image = z.string().describe(`Image file (${PAINT_EXTENSIONS.join(" ")}), relative to the workspace`);
const pngOutput = z.string().describe("PNG file to write, relative to the workspace; an existing file is replaced");
const svgOutput = z
  .string()
  .describe("SVG file to write, relative to the workspace; polygons go to a .json file of the same name");
const fraction = z.number().min(0).max(1);
const crop = z
  .object({ left: fraction, top: fraction, width: fraction, height: fraction })
  .optional()
  .describe("Part of the image, as fractions of its size from the top left");
const hex = z.string().describe("Such as #ff0000");

export function registerArtwork(server: McpServer, ctx: Context): void {
  const load = async (path: string) => decodeImage(await Bun.file(await ctx.input(path)).bytes());

  const target = (path: string, extension: ".png" | ".svg") => {
    if (extname(path).toLowerCase() !== extension) throw new Error(`output must be a ${extension} file`);
    return ctx.output(path);
  };

  /** Save outlines as an SVG and a JSON of polygons, and show them. */
  const saveOutlines = async (output: string, { svg, width, height, shapes, preview }: VectorArtwork) => {
    const vector = await target(output, ".svg");
    const polygons = await ctx.output(`${output.slice(0, -extname(output).length)}.json`);
    await Bun.write(vector, svg);
    await Bun.write(polygons, JSON.stringify({ width, height, shapes }));
    const folder = await mkdtemp(join(tmpdir(), "irpaint-"));
    try {
      const shot = join(folder, "preview.png");
      await Bun.write(shot, await encodeImage(preview));
      return await result(
        { output: ctx.local(vector), polygons: ctx.local(polygons), shapes: shapes.length, width, height },
        [shot],
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  };

  server.registerTool(
    "image_colors",
    {
      description: "Size and dominant colours of an image (or a part of it), such as concept art.",
      inputSchema: {
        path: image,
        crop,
        count: z.number().int().min(1).max(32).default(8).describe("Colours to report"),
      },
    },
    async ({ path, crop, count }) => result(imageColours(await load(path), count, crop)),
  );

  server.registerTool(
    "diff_images",
    {
      description:
        "Highlight in magenta where two images differ, such as two previews or the concept and a side view. " +
        "The second is stretched to the first's size.",
      inputSchema: {
        first: image,
        second: image,
        output: pngOutput,
        threshold: fraction.default(0.1).describe("How different a pixel must be"),
      },
    },
    async ({ first, second, output, threshold }) => {
      const path = await target(output, ".png");
      const diff = await differences(await load(first), await load(second), threshold);
      await Bun.write(path, await encodeImage(diff.image));
      return result({ output: ctx.local(path), share: diff.share }, [path]);
    },
  );

  server.registerTool(
    "trace_image",
    {
      description:
        "Trace a bitmap, such as a logo, into vector shapes. Writes an SVG and a JSON of polygons " +
        "(fractions of the image from its top left, largest first) for design.ts, and shows the traced result.",
      inputSchema: {
        path: image,
        output: svgOutput,
        crop,
        colors: z.number().int().min(2).max(32).default(8).describe("Colours to separate"),
      },
    },
    async ({ path, output, crop, colors }) =>
      saveOutlines(output, await traceFile(await ctx.input(path), colors, crop)),
  );

  server.registerTool(
    "edit_image",
    {
      description: `ImageMagick-style edits, applied in order to a copy and saved as a PNG. ${OPERATIONS_HELP}`,
      inputSchema: {
        path: image,
        output: pngOutput,
        operations: z
          .array(
            z.object({
              op: z.enum(Object.keys(OPERATIONS) as (keyof typeof OPERATIONS)[]),
              left: z.number().optional(),
              top: z.number().optional(),
              width: z.number().optional(),
              height: z.number().optional(),
              stretch: z.boolean().optional(),
              degrees: z.number().optional(),
              radius: z.number().optional(),
              sigma: z.number().optional(),
              brightness: z.number().optional(),
              contrast: z.number().optional(),
              saturation: z.number().optional(),
              hue: z.number().optional(),
              levels: z.number().int().min(2).optional(),
              color: hex.optional(),
              to: hex.optional(),
              fuzz: z.number().min(0).max(100).optional(),
              opacity: fraction.optional(),
              path: z.string().optional().describe("Overlay image"),
            }),
          )
          .min(1)
          .max(20),
      },
    },
    async ({ path, output, operations }) => {
      const made = await target(output, ".png");
      const resolved = await Promise.all(
        operations.map(async (o) => (o.path === undefined ? o : { ...o, path: await ctx.input(o.path) })),
      );
      const png = await editImage(await ctx.input(path), resolved, (overlay) => overlay);
      await Bun.write(made, png);
      const { width, height } = await new Bun.Image(png as Uint8Array<ArrayBuffer>).metadata();
      return result({ output: ctx.local(made), width, height }, [made]);
    },
  );

  server.registerTool(
    "search_fonts",
    {
      description:
        "Find Google Fonts families for text_to_shapes, the most used first, with their styles (400 is " +
        "regular, 700i bold italic).",
      inputSchema: {
        query: z.string().optional().describe("Part of the family name, such as racing"),
        category: z.enum(CATEGORIES as [string, ...string[]]).optional(),
        weight: z.number().int().min(100).max(900).optional().describe("Only families with this weight"),
        italic: z.boolean().optional().describe("Only families with an italic"),
        limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
      },
    },
    async (query, { signal }) => result(await searchFonts(query, ctx.env().cache, signal)),
  );

  server.registerTool(
    "text_to_shapes",
    {
      description:
        "Set a name, number or sponsor in any Google Font as vector shapes, in the same files as trace_image: " +
        "an SVG and a JSON of polygons for design.ts.",
      inputSchema: {
        text: z.string().min(1).max(100),
        font: z.string().describe("Google Fonts family name, such as Racing Sans One or Montserrat"),
        output: svgOutput,
        weight: z.number().int().min(100).max(900).optional().describe("Default 400; must be one the family has"),
        italic: z.boolean().optional(),
        letterSpacing: z.number().min(-0.2).max(1).optional().describe("Extra space between letters, in em"),
        color: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .default("#000000"),
      },
    },
    async ({ output, color, ...options }, { signal }) =>
      saveOutlines(output, await lettering(options, color, ctx.env().cache, signal)),
  );

  server.registerTool(
    "export_collage",
    {
      description: "Lay images, such as renders of the car and the concept art, out in one picture.",
      inputSchema: {
        paths: z.array(image).min(1).max(MAX_COLLAGE),
        output: pngOutput,
        columns: z.number().int().min(1).max(MAX_COLLAGE).optional(),
      },
    },
    async ({ paths, output, columns }) => {
      const path = await target(output, ".png");
      const made = await collage(await Promise.all(paths.map(load)), columns);
      await Bun.write(path, await encodeImage(made));
      return result({ output: ctx.local(path), width: made.width, height: made.height }, [path]);
    },
  );
}
