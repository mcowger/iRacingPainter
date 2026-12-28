/** Tools that measure cars, build paints and picture them. */
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_ZOOM } from "../../core/scene.ts";
import { type Context, result } from "./context.ts";

const car = z.string().describe("Car id, as list_cars gives it");
const paint = z.string().describe("Paint image in the workspace");
const png = z
  .string()
  .regex(/\.png$/i)
  .describe("PNG file to write in the workspace");
const fraction = z.number().min(0).max(1);

/**
 * The engine writes into a fresh folder, never into the workspace, where one of its file names could be a link
 * leading outside. `publish` copies each file to a destination that the context has checked.
 */
async function staged<T>(work: (stage: string) => Promise<T>): Promise<T> {
  const stage = await mkdtemp(join(tmpdir(), "irpaint-mcp-"));
  try {
    return await work(stage);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export function registerPaint(server: McpServer, ctx: Context): void {
  const publish = async (file: string, path: string) => {
    const target = await ctx.output(path);
    await copyFile(file, target);
    return target;
  };

  server.registerTool("list_cars", { description: "The cars that can be painted, with their ids." }, async () =>
    result({ cars: ctx.cars() }),
  );

  server.registerTool(
    "describe_car",
    {
      description:
        "Measurements of a car and the layer names of its template. With `layer`, also where the template " +
        "layers matching that pattern sit on the car.",
      inputSchema: {
        car,
        layer: z.string().optional().describe("Case-insensitive regular expression of layer names, such as sponsor"),
      },
    },
    async ({ car, layer }, { signal }) =>
      result((await ctx.engine.describeCar(ctx.car(car), ctx.env(), signal, layer)) as object),
  );

  server.registerTool(
    "build_paint",
    {
      description:
        "Build a design into a paint and check it. Writes car.tga, car_spec.tga, report.json and previews/ into " +
        "the output folder, replacing files of those names. Returns the checks, a contact sheet, the missed " +
        "texels in green and what the design printed.",
      inputSchema: {
        car,
        design: z.string().describe("Design module in the workspace, such as design.ts"),
        output: z.string().describe("Folder in the workspace to write into"),
      },
    },
    async ({ car, design, output }, { signal }) => {
      const carId = ctx.car(car);
      const source = await ctx.input(design);
      return staged(async (stage) => {
        const built = await ctx.engine.buildPaint({ carId, design: source, out: stage, env: ctx.env(), signal });
        const keep = (file: string) => publish(file, join(output, relative(stage, file)));
        const paint = await keep(built.paint);
        const spec = await keep(built.spec);
        const previews: string[] = [];
        for (const file of built.previews) previews.push(await keep(file));
        const missed = await keep(built.missedOverlay);
        const report = await ctx.output(join(output, "report.json"));
        await Bun.write(report, JSON.stringify(built.report));
        return result(
          {
            paint: ctx.local(paint),
            spec: ctx.local(spec),
            previews: previews.map((p) => ctx.local(p)),
            missed: ctx.local(missed),
            reportFile: ctx.local(report),
            report: built.report,
            log: built.log,
          },
          [...previews, missed],
        );
      });
    },
  );

  server.registerTool(
    "render_paint",
    {
      description:
        "Render a paint on the 3D car. Without views, one contact sheet. With several views, each is written " +
        "beside `output` with its name appended. `zoom` magnifies views to check details; zoomed pictures can " +
        "lose thin parts, such as wing supports, so check an unzoomed render before treating one as missing.",
      inputSchema: {
        car,
        paint,
        spec: z.string().optional().describe("Spec map in the workspace"),
        output: png,
        views: z.array(z.string()).optional().describe("View names, such as front, right, top"),
        width: z.number().int().min(64).max(2000).optional(),
        zoom: z.number().min(1).max(MAX_ZOOM).optional().describe("Magnification; needs views"),
        focus: z
          .object({ x: fraction, y: fraction })
          .optional()
          .describe("Where to zoom in, as fractions of the unzoomed view from its top left (default its centre)"),
      },
    },
    async ({ car, paint, spec, output, views, width, zoom, focus }) => {
      const input = {
        carId: ctx.car(car),
        paint: await ctx.input(paint),
        spec: spec === undefined ? undefined : await ctx.input(spec),
      };
      return staged(async (stage) => {
        const written = await ctx.engine.renderPaint({
          ...input,
          out: join(stage, basename(output)),
          env: ctx.env(),
          views,
          width,
          zoom,
          focus,
        });
        const images: string[] = [];
        for (const file of written) images.push(await publish(file, join(dirname(output), basename(file))));
        return result({ images: images.map((p) => ctx.local(p)) }, images);
      });
    },
  );

  server.registerTool(
    "ortho_view",
    {
      description: "Flat unlit side views of a paint with rulers in car units, right over left.",
      inputSchema: { car, paint, output: png },
    },
    async ({ car, paint, output }, { signal }) => {
      const carId = ctx.car(car);
      const source = await ctx.input(paint);
      return staged(async (stage) => {
        const file = await ctx.engine.orthoView({
          carId,
          paint: source,
          out: join(stage, basename(output)),
          env: ctx.env(),
          signal,
        });
        const image = await publish(file, output);
        return result({ image: ctx.local(image) }, [image]);
      });
    },
  );
}
