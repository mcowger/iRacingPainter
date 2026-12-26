// The orbit captures src/mesh reads.
import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { zipSync } from "fflate";

import type { Car } from "./cars";
import { decodePng, encodePng, type Picture } from "./image";
import { encodeTga, makePaint, PAINT_NAMES, PAINT_SIZE, specMip } from "./paints";
import {
  CAR_VIEW,
  cameraMoved,
  captureReloaded,
  captureView,
  closePaintShop,
  drag,
  ensureCustomPaint,
  reopenPaintShop,
  selectCar,
  withoutOverlays,
  ZOOM_OUT_TICKS,
  zoomOut,
} from "./paint-shop";
import type { Pc } from "./pc";
import { withCapturePaint } from "./temporary-paint";

// (downward drag before the orbit, views, leftward drag between views)
// A full turn is about 861 px and 1 px down is about 0.37 degrees, so these circle the car
// at about 7, 36, 51, 66 and 23 degrees. Paint Shop stops tilting after about 180 px.
// Append new orbits rather than changing these, so existing captures can be extended.
const ORBITS: [down: number, views: number, left: number][] = [
  [0, 16, 56],
  [80, 8, 112],
  [40, 8, 108],
  [50, 6, 144],
  [-130, 12, 72],
];

interface View {
  view: string;
  drag: [number, number];
}

/** Each view's metadata record and the drag that reaches it from the previous view. */
export function planViews(): { record: View; dx: number; dy: number }[] {
  let moved: [number, number] = [0, 0];
  return ORBITS.flatMap(([down, views, left], orbit) =>
    Array.from({ length: views }, (_, index) => {
      const [dx, dy] = index ? [-left, 0] : [0, down];
      moved = [moved[0] + dx, moved[1] + dy];
      const view = `orbit${orbit}_${String(index).padStart(2, "0")}`;
      return { record: { view, drag: moved }, dx, dy };
    }),
  );
}

interface Metadata {
  car: string;
  paint_dir: string;
  region: number[];
  zoom_out: number;
  paint_size: number;
  neutral_spec?: boolean;
  views: View[];
}

/** The metadata of the capture in output, which holds the views it already has. */
export async function loadMetadata(output: string, car: Car): Promise<Metadata> {
  const metadata: Metadata = {
    car: car.name,
    paint_dir: car.paintDir,
    region: [CAR_VIEW.x, CAR_VIEW.y, CAR_VIEW.width, CAR_VIEW.height],
    zoom_out: ZOOM_OUT_TICKS,
    paint_size: PAINT_SIZE,
    neutral_spec: true,
    views: [],
  };
  const file = Bun.file(join(output, "metadata.json"));
  if (!(await file.exists())) {
    if ((await readdir(output, { recursive: true })).some((name) => name.endsWith(".png"))) {
      throw new Error(`${output} contains captures without metadata.json`);
    }
    return metadata;
  }
  const existing = (await file.json()) as Metadata;
  if (!isDeepStrictEqual({ neutral_spec: true, ...existing, views: [] }, metadata)) {
    throw new Error(`${output} holds captures of another car or with other settings`);
  }
  const planned = planViews().map(({ record }) => record);
  if (!isDeepStrictEqual(existing.views, planned.slice(0, existing.views.length))) {
    throw new Error(`${output} holds views from other orbits`);
  }
  return existing;
}

async function writeMetadata(output: string, metadata: Metadata): Promise<void> {
  const path = join(output, "metadata.json");
  await Bun.write(`${path}.tmp`, `${JSON.stringify(metadata, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

/** Run use on the car's default view, zoomed out, with its custom paint shown. */
export async function withPaintShop(
  connect: () => Promise<Pc>,
  car: Car,
  use: (pc: Pc) => Promise<void>,
): Promise<void> {
  const pc = await connect();
  try {
    await reopenPaintShop(pc);
    await selectCar(pc, car.name);
    await ensureCustomPaint(pc);
    await withoutOverlays(pc, async () => {
      await zoomOut(pc);
      await use(pc);
    });
  } finally {
    await closePaintShop(pc, true);
  }
}

/** Capture the views output does not have yet. */
export async function captureOrbits(options: {
  connect: () => Promise<Pc>;
  car: Car;
  customer: string;
  paintRoot: string;
  output: string;
  /** A livery TGA to capture as well, to compare previews with. */
  reference?: string;
}): Promise<void> {
  const { connect, car, customer, paintRoot, output, reference } = options;
  await mkdir(output, { recursive: true });
  const metadata = await loadMetadata(output, car);
  const plan = planViews();
  const done = metadata.views.length;
  if (done === plan.length) {
    console.log(`all ${done} views are already captured`);
    return;
  }

  if (!metadata.neutral_spec) {
    throw new Error(`${output} predates neutral spec maps. Use --output with a new folder to capture all views.`);
  }

  const names = [...PAINT_NAMES];
  const paints = new Map(names.map((name) => [name, join(output, `${name}.tga`)]));
  for (const [name, path] of paints) await Bun.write(path, encodeTga(makePaint(name)));
  if (reference) {
    names.push("reference");
    paints.set("reference", reference);
  }

  const viewFile = (view: string, paint: string) => join(output, view, `${paint}.png`);
  const save = (view: string, paint: string, picture: Picture) => Bun.write(viewFile(view, paint), encodePng(picture));

  const paintCar = { root: paintRoot, paintDir: car.paintDir, customer };
  const spec = join(output, "neutral.mip");
  await Bun.write(spec, specMip([0, 128, 0, 255]));
  await withCapturePaint(paintCar, paints.get(names[0]!)!, spec, async (install) => {
    await withPaintShop(connect, car, async (pc) => {
      for (const [number, { record, dx, dy }] of plan.entries()) {
        await drag(pc, dx, dy);
        if (number < done) continue;
        const { view } = record;
        await mkdir(join(output, view), { recursive: true });
        // The first paint is already showing from the previous view.
        let shown = captureView(pc);
        await save(view, names[0]!, shown);
        if (number) {
          const before = viewFile(plan[number - 1]!.record.view, names[0]!);
          if (!cameraMoved(shown, decodePng(await Bun.file(before).bytes()))) {
            // Whatever blocked the drag may also cover the previous view, so redo both.
            metadata.views.pop();
            await writeMetadata(output, metadata);
            throw new Error(
              `the camera did not move for ${view}; close any window covering Paint Shop, ` + "then run again",
            );
          }
        }
        for (const name of names.slice(1)) {
          await install(paints.get(name)!);
          shown = await captureReloaded(pc, shown, name);
          await save(view, name, shown);
        }
        names.reverse();
        metadata.views.push(record);
        await writeMetadata(output, metadata);
        console.log(`captured ${view} (${number + 1} of ${plan.length})`);
      }
    });
  });
}

/** Zip the capture in output, as it is sent to the project. */
export async function packageCapture(
  output: string,
  paintDir: string,
  folder: string,
  version: string,
): Promise<string> {
  const metadata = (await Bun.file(join(output, "metadata.json")).json()) as Metadata;
  const contributor = { version, captured: new Date().toLocaleDateString("sv") };
  const files: Record<string, Uint8Array> = {
    [`${paintDir}/contributor.json`]: new TextEncoder().encode(`${JSON.stringify(contributor)}\n`),
    [`${paintDir}/metadata.json`]: await Bun.file(join(output, "metadata.json")).bytes(),
  };
  for (const { view } of metadata.views) {
    for (const name of [...PAINT_NAMES, "reference"]) {
      const picture = Bun.file(join(output, view, `${name}.png`));
      if (name === "reference" && !(await picture.exists())) continue;
      files[`${paintDir}/${view}/${name}.png`] = await picture.bytes();
    }
  }
  const archive = join(folder, `irpaint-${paintDir}.zip`);
  await Bun.write(archive, zipSync(files, { level: 0 })); // PNGs do not shrink
  return archive;
}
