// The orbit captures src/mesh reads.
import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { zipSync } from "fflate";

import type { Car } from "./cars";
import type { CaptureDiagnostics } from "./diagnostics";
import { sleep } from "./interrupt";
import { capturePaints } from "./quality";
import { decodePng, encodePng, type Picture } from "./image";
import { encodeTga, makePaint, PAINT_NAMES, PAINT_SIZE, specMip } from "./paints";
import {
  CAR_VIEW,
  cameraMoved,
  captureReloaded,
  captureSwitched,
  captureView,
  closePaintShop,
  drag,
  ensureCustomPaint,
  locateSwitches,
  type Switches,
  type Overlays,
  reopenPaintShop,
  selectCar,
  showOverlays,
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

/** White and black with the stamps, then with the driver name too, captured in every view. */
export const STAMP_NAMES = ["white-stamps", "black-stamps", "white-name", "black-name"];
/** The --reference livery in the same three states, held out of processing to compare with. */
export const REFERENCE_NAMES = ["reference", "reference-stamps", "reference-name"];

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
  /** Each view holds STAMP_NAMES too. */
  stamps?: boolean;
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
    stamps: true,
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
  // Older captures lack these flags; they stay readable, but cannot be extended.
  if (!isDeepStrictEqual({ neutral_spec: true, stamps: true, ...existing, views: [] }, metadata)) {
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
  use: (pc: Pc, switches: Switches) => Promise<void>,
): Promise<void> {
  const pc = await connect();
  let switches: Switches | undefined;
  try {
    await reopenPaintShop(pc);
    await selectCar(pc, car.name);
    const layout = await locateSwitches(pc);
    switches = layout;
    await ensureCustomPaint(pc, layout);
    await withoutOverlays(pc, layout, async () => {
      await zoomOut(pc);
      await use(pc, layout);
    });
  } finally {
    await closePaintShop(pc, switches);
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
  debug: CaptureDiagnostics;
}): Promise<void> {
  const { connect, car, customer, paintRoot, output, reference, debug } = options;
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

  if (!metadata.stamps) {
    throw new Error(`${output} predates stamp captures. Use --output with a new folder to capture all views.`);
  }

  const paints = new Map(PAINT_NAMES.map((name) => [name, join(output, `${name}.tga`)]));
  for (const [name, path] of paints) await Bun.write(path, encodeTga(makePaint(name)));
  if (reference) paints.set("reference", reference);

  // Grouped by switch state, and run backwards in every other view, so that each view starts
  // with what the previous one left showing.
  const shots = (["none", "stamps", "name"] satisfies Overlays[]).flatMap((overlays) =>
    [...(overlays === "none" ? PAINT_NAMES : ["white", "black"]), ...(reference ? ["reference"] : [])].map((paint) => ({
      file: overlays === "none" ? paint : `${paint}-${overlays}`,
      paint,
      overlays,
    })),
  );

  if (!done) await writeMetadata(output, metadata);
  const viewFile = (view: string, paint: string) => join(output, view, `${paint}.png`);
  const save = (view: string, paint: string, picture: Picture) => Bun.write(viewFile(view, paint), encodePng(picture));

  const paintCar = { root: paintRoot, paintDir: car.paintDir, customer };
  const spec = join(output, "neutral.mip");
  await Bun.write(spec, specMip([0, 128, 0, 255]));
  await withCapturePaint(paintCar, paints.get(shots[0]!.paint)!, spec, async (install) => {
    await withPaintShop(connect, car, async (pc, switches) => {
      // The owner's stamps may only just have been switched off.
      await captureSwitched(pc, await captureView(pc, debug), debug);
      let overlays: Overlays = "none";
      for (const [number, { record, dx, dy }] of plan.entries()) {
        const { view } = record;
        debug.context = view;
        await drag(pc, dx, dy);
        if (number < done) continue;
        await mkdir(join(output, view), { recursive: true });
        // The first shot is already showing from the previous view.
        const first = shots[0]!.file;
        let shown = await captureView(pc, debug);
        if (number) {
          const before = viewFile(plan[number - 1]!.record.view, first);
          if (!cameraMoved(shown, decodePng(await Bun.file(before).bytes()))) {
            // Whatever blocked the drag may also cover the previous view, so redo both.
            debug.image("unmoved", shown);
            metadata.views.pop();
            await writeMetadata(output, metadata);
            throw new Error(
              `the camera did not move for ${view}; close any window covering Paint Shop, ` + "then run again",
            );
          }
        }
        const shoot = async (paint: string, file: string, state: Overlays, attempt = 1) => {
          if (file === first && attempt === 1) return shown;
          debug.log(`loading ${file}`);
          if (state !== overlays) {
            overlays = state;
            await showOverlays(pc, switches, overlays);
            shown = await captureSwitched(pc, shown, debug);
          }
          await install(paints.get(paint)!);
          if (attempt > 1) await sleep(attempt - 1);
          shown = await captureReloaded(pc, shown, file, debug);
          return shown;
        };
        // The eight decoder shots are contiguous at either end of the sequence.
        const reverse = first !== "white";
        const base = async () => {
          const selected = await capturePaints(view, reverse, debug, (paint, attempt) =>
            shoot(paint, paint, "none", attempt),
          );
          for (const [name, picture] of selected) await save(view, name, picture);
        };
        if (!reverse) await base();
        debug.context = `${view}/extras`;
        for (const shot of reverse ? shots.slice(0, -PAINT_NAMES.length) : shots.slice(PAINT_NAMES.length)) {
          await save(view, shot.file, await shoot(shot.paint, shot.file, shot.overlays));
        }
        if (reverse) await base();
        shots.reverse();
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
    for (const name of [...PAINT_NAMES, ...(metadata.stamps ? STAMP_NAMES : []), ...REFERENCE_NAMES]) {
      const picture = Bun.file(join(output, view, `${name}.png`));
      if (REFERENCE_NAMES.includes(name) && !(await picture.exists())) continue;
      files[`${paintDir}/${view}/${name}.png`] = await picture.bytes();
    }
  }
  const archive = join(folder, `irpaint-${paintDir}.zip`);
  await Bun.write(archive, zipSync(files, { level: 0 })); // PNGs do not shrink
  return archive;
}
