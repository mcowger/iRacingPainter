// Paint Shop under uniform spec maps, to calibrate the viewer's spec map shading with
// capture_tools/spec_fit.py. Each shot is <view>/<metallic>_<roughness>_<clearcoat>_<mask>-<paint>.png.
// The views are orbit views, so a normal capture of the car gives the same pixels without a spec
// map of yours.
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";

import { encodeMip } from "../core/mip";
import type { Car } from "./cars";
import { encodePng, type Picture } from "./image";
import { sleep } from "./interrupt";
import { planViews, withPaintShop } from "./orbits";
import { encodeTga, PAINT_SIZE, solidPaint } from "./paints";
import { captureReloaded, captureView, drag } from "./paint-shop";
import type { Pc } from "./pc";
import { withTemporaryPaint } from "./temporary-paint";

const PAINTS = {
  white: [255, 255, 255],
  black: [0, 0, 0],
  red: [200, 30, 30],
} as const;
const VIEWS = ["orbit0_00", "orbit0_04", "orbit0_08", "orbit1_02"];
const SPEC_SIZE = 1024;
const SPEC_RELOAD = 5; // seconds for Paint Shop to show a new spec map

type Spec = [metallic: number, roughness: number, clearcoat: number, mask: number];

// (255, 64, 16, 0) is left out: metal without a specular mask is black under every paint,
// so Paint Shop shows no change to wait for.
export const SPECS: Spec[] = [
  ...[0, 255].flatMap((metallic) =>
    [0, 64, 128, 255].flatMap((roughness) =>
      [0, 16, 255].map((clearcoat): Spec => [metallic, roughness, clearcoat, 255]),
    ),
  ),
  [128, 0, 0, 255],
  [128, 128, 0, 255],
  [0, 128, 64, 255],
  [0, 128, 128, 255],
  [0, 64, 16, 0],
  [0, 64, 16, 128],
  [255, 64, 16, 128],
];

function specMip(spec: Spec): Uint8Array {
  const data = new Uint8Array(SPEC_SIZE * SPEC_SIZE * 4);
  for (let i = 0; i < data.length; i += 4) data.set(spec, i);
  return encodeMip({ width: SPEC_SIZE, height: SPEC_SIZE, data });
}

/** Capture the shots output does not have yet. */
export async function captureSpecs(options: {
  connect: () => Promise<Pc>;
  car: Car;
  customer: string;
  paintRoot: string;
  output: string;
}): Promise<void> {
  const { connect, car, customer, paintRoot, output } = options;
  await mkdir(output, { recursive: true });

  const paints = new Map<string, string>();
  for (const [name, color] of Object.entries(PAINTS)) {
    const path = join(output, `${name}.tga`);
    await Bun.write(path, encodeTga(solidPaint(color, PAINT_SIZE)));
    paints.set(name, path);
  }
  const specs = new Map<string, string>();
  for (const spec of SPECS) {
    const name = spec.join("_");
    const path = join(output, `${name}.mip`);
    await Bun.write(path, specMip(spec));
    specs.set(name, path);
  }
  const save = async (path: string, picture: Picture) => {
    await Bun.write(`${path}.partial`, encodePng(picture));
    await rename(`${path}.partial`, path);
  };

  const target = { root: paintRoot, paintDir: car.paintDir, customer };
  await withTemporaryPaint(target, paints.get("red")!, async (installPaint) => {
    const specTarget = { ...target, file: `car_spec_${customer}.mip` };
    await withTemporaryPaint(specTarget, specs.values().next().value!, async (installSpec) => {
      await withPaintShop(connect, car, async (pc) => {
        for (const { record, dx, dy } of planViews()) {
          await drag(pc, dx, dy);
          if (!VIEWS.includes(record.view)) continue;
          const view = join(output, record.view);
          await mkdir(view, { recursive: true });
          for (const [spec, mip] of specs) {
            const shots = [...paints].map(([paint, path]) => ({
              path,
              shot: join(view, `${spec}-${paint}.png`),
              paint,
            }));
            const taken = await Promise.all(shots.map(({ shot }) => Bun.file(shot).exists()));
            if (taken.every(Boolean)) continue;
            await installSpec(mip);
            await sleep(SPEC_RELOAD);
            let shown = captureView(pc);
            // Red is on screen after the previous spec map, so white comes first.
            for (const { path, shot, paint } of shots) {
              await installPaint(path);
              shown = await captureReloaded(pc, shown, paint);
              await save(shot, shown);
            }
            console.log(`captured ${record.view} ${spec}`);
          }
          if (record.view === VIEWS.at(-1)) break;
        }
      });
    });
  });
}
