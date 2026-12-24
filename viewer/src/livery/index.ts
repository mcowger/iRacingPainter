/** The paint engine: see Engine in types.ts. */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { decodeImage, encodeImage } from "../core/image.ts";
import { rgbFromRgba } from "../core/rgb.ts";
import { check, encodeTga, findCar, missedOverlay, paintSheet, prepare, specSheet } from "./build.ts";
import { positionMap } from "./posmap.ts";
import { orthoImage, render } from "./preview.ts";
import { type BuildResult, type Engine, SHEET } from "./types.ts";
import { runDesign } from "./worker.ts";

const STATIONS = 9; // places along the car where the body's width is reported
const MAX_LAYERS = 8; // each takes a hole fill over the sheet

/** Numbers to three decimals, all the way down. */
const rounded = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v)));

export const describeCar: Engine["describeCar"] = async (query, env, signal, layer) => {
  const { id } = findCar(query, env);
  const { car, template, paintable } = await prepare(id, env, signal);
  let count = 0,
    missed = 0;
  for (let i = 0; i < paintable.length; i++) {
    if (!paintable[i]) continue;
    count++;
    if (!car.covered[i]) missed++;
  }
  const { tail, nose, half, floor, roof, arches, wing, frontWing, numbers } = car;
  return rounded({
    id,
    units: "car units: long + towards the nose, lat + to the right, up",
    extents: { tail, nose, half, floor, roof },
    bodyHalf: Array.from({ length: STATIONS }, (_, i) => {
      const long = tail + ((nose - tail) * (i + 0.5)) / STATIONS;
      return { long, half: car.bodyHalf(long) };
    }),
    arches,
    wing,
    frontWing,
    numbers,
    texels: { painted: car.count, paintable: count, missed },
    layers: template.names,
    matched: layer
      ? Object.fromEntries(
          template
            .find(new RegExp(layer, "i"))
            .slice(0, MAX_LAYERS)
            .map((name) => [name, car.regions(template.solid(name))]),
        )
      : undefined,
  });
};

export const buildPaint: Engine["buildPaint"] = async ({ carId: query, design, out, env, signal }) => {
  const { id, file } = findCar(query, env);
  const { car, template, psd, map, paintable } = await prepare(id, env, signal);
  const output = await runDesign({
    design,
    car: { id, pack: file, psd, cache: join(env.cache, "posmap") },
    signal,
  });
  if (output.count !== car.count) throw new Error("the car changed while its design ran; build again");

  const sheet = rgbFromRgba(SHEET, SHEET, paintSheet(car, output, template.trim()));
  const result: BuildResult = {
    paint: join(out, "car.tga"),
    spec: join(out, "car_spec.tga"),
    previews: [],
    missedOverlay: join(out, "previews/missed.png"),
    report: check(map, car, paintable, sheet),
    log: output.log,
  };
  mkdirSync(dirname(result.missedOverlay), { recursive: true });
  await Bun.write(result.paint, encodeTga(sheet));
  await Bun.write(result.spec, encodeTga(specSheet(car, output, template)));
  await Bun.write(result.missedOverlay, await missedOverlay(car, paintable, template.guide("wire"), sheet));
  signal?.throwIfAborted();
  result.previews = await render({
    carId: id,
    paint: result.paint,
    spec: result.spec,
    out: join(out, "previews/sheet.png"),
    env,
    width: 1900,
  });
  return result;
};

export const renderPaint: Engine["renderPaint"] = render;

export const orthoView: Engine["orthoView"] = async ({ carId: query, paint, out, env, signal }) => {
  signal?.throwIfAborted();
  const { id, file } = findCar(query, env);
  const map = positionMap(id, file, join(env.cache, "posmap"));
  const image = await decodeImage(await Bun.file(paint).bytes());
  if (image.width !== SHEET || image.height !== SHEET)
    throw new Error(`paint is ${image.width}x${image.height}; the car's sheet is ${SHEET} square`);
  mkdirSync(dirname(out), { recursive: true });
  await Bun.write(out, await encodeImage(orthoImage(map, image)));
  return out;
};
