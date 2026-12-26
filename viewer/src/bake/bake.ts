// Extract the data needed to render one car.
// The work is split into stages (read views, lighting fit, wheels, draw views) whose per-view
// and per-ring units run in Bun workers.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";

import { type Camera } from "../mesh/camera";
import { loadObj } from "../mesh/obj";
import { loadRgb, saveWebp, writeTyped } from "./image";
import {
  averageTotal,
  blurLightMap,
  FIT_ROUNDS,
  FACINGS,
  MIN_FACING_WEIGHT,
  type LightingState,
  type MeasuredView,
  type PaintedView,
  ringOf,
  SHEET,
  type ShadowSample,
} from "./lighting";
import { cameraFor, type ModelInfo } from "./model";
import { roundEven } from "./numeric";
import { WorkerPool } from "./pool";
import { bakeStamps } from "./stamps";
import type { WheelData } from "./wheels";

export const WORKERS = Math.min(10, cpus().length || 1);
const CHANNELS = 6;

export interface Car {
  name: string;
  captures: string;
  directory: string;
}

/** Identifies the model a car was baked from, so that a car captured again is baked again. */
export function modelDigest(directory: string): string {
  const digest = createHash("sha256");
  for (const name of ["cameras.json", "mesh.obj"]) digest.update(readFileSync(join(directory, name)));
  return digest.digest("hex");
}

interface CaptureInfo {
  paint_dir: string;
  car: string;
  stamps?: boolean;
}
async function writeGeometry(
  metadata: CaptureInfo,
  directory: string,
  output: string,
  screenshots: boolean,
  overlays?: { numbers: boolean; names: boolean },
): Promise<void> {
  const mesh = await loadObj(join(directory, "mesh.obj"));
  const shell = await loadObj(join(directory, "shell.obj"));
  for (const [part, obj] of [
    ["mesh", mesh],
    ["shell", shell],
  ] as const) {
    await writeTyped(join(output, `${part}.position`), Float32Array.from(obj.points));
    await writeTyped(join(output, `${part}.index`), Uint32Array.from(obj.faces));
    if (obj.uv) {
      const uv = new Uint16Array(obj.uv.length);
      for (let i = 0; i < obj.uv.length; i++) {
        uv[i] = roundEven(Math.min(Math.max(obj.uv[i]!, 0), 1) * 65535);
      }
      await writeTyped(join(output, `${part}.uv`), uv);
    }
  }
  const info = JSON.parse(readFileSync(join(directory, "cameras.json"), "utf8")) as ModelInfo;
  const orbits = [...new Set(Object.keys(info.views).map(ringOf))].sort();
  for (const orbit of orbits) {
    const picture = await loadRgb(join(directory, `backdrop_${orbit}.png`));
    await saveWebp(picture, join(output, `backdrop_${orbit}.webp`));
  }
  await Bun.write(
    join(output, "car.json"),
    JSON.stringify({
      ...info,
      ...overlays,
      id: metadata.paint_dir,
      name: metadata.car,
      screenshots,
      source: modelDigest(directory),
    }),
  );
}

function dressedPixels(painted: PaintedView): Transferable[] {
  return [
    painted.uv.buffer as Transferable,
    painted.facing.buffer as Transferable,
    painted.weight.buffer as Transferable,
    painted.light.buffer as Transferable,
  ];
}

export async function bakeCar(pool: WorkerPool, car: Car, output: string, screenshots: boolean): Promise<void> {
  const golden = join(output, "golden");
  mkdirSync(golden, { recursive: true });
  const info = JSON.parse(readFileSync(join(car.directory, "cameras.json"), "utf8")) as ModelInfo;
  const views = Object.keys(info.views);
  const metadata: CaptureInfo = await Bun.file(join(car.captures, "metadata.json")).json();
  const overlays = metadata.stamps ? await bakeStamps(car.captures, output, info) : undefined;

  if (screenshots) {
    await Promise.all(
      views.map((name, index) =>
        pool.run(index % pool.size, {
          type: "draw",
          stamps: !!overlays,
          name,
          captures: car.captures,
          goldenDir: golden,
          modelDir: car.directory,
          screenshots: true,
        }),
      ),
    );
    await writeGeometry(metadata, car.directory, output, screenshots, overlays);
    return;
  }

  // Stage 1: each worker loads the model and splits the shell for lighting.
  const setups = await Promise.all(
    pool.workers.map((_, worker) =>
      pool.run<{ shellCount: number }>(worker, {
        type: "model",
        captures: car.captures,
        directory: car.directory,
      }),
    ),
  );
  const shellCount = setups[0]!.shellCount;

  const rings = [...new Set(views.map(ringOf))].sort();
  const chunks = rings.map((ring, id) => ({
    id,
    ring,
    worker: id % pool.size,
    viewIndices: views.map((name, index) => (ringOf(name) === ring ? index : -1)).filter((index) => index >= 0),
  }));
  const chunkOf = new Map<string, { chunkId: number; ring: string; worker: number }>();
  for (const chunk of chunks) {
    for (const index of chunk.viewIndices) {
      chunkOf.set(views[index]!, { chunkId: chunk.id, ring: chunk.ring, worker: chunk.worker });
    }
  }

  const width = info.width;
  const height = info.height;
  const trim = views.map((name) => ({
    name,
    camera: cameraFor(info, name) as Camera,
    white: new SharedArrayBuffer(width * height * 3 * 4),
    unpainted: new SharedArrayBuffer(width * height),
  }));
  const trimOf = new Map(trim.map((entry) => [entry.name, entry]));

  // Stage 2: measure each view, routing its painted pixels to its ring's worker.
  const sums = new Float32Array(shellCount * 7);
  const shadows: (ShadowSample | null)[] = new Array(views.length).fill(null);
  const measured = new Map<number, MeasuredView>();
  const acks: Promise<unknown>[] = [];
  let nextSum = 0;
  const applySum = (view: MeasuredView) => {
    for (let k = 0; k < view.sums.indices.length; k++) {
      const index = view.sums.indices[k]! * 7;
      for (let c = 0; c < 7; c++) sums[index + c]! += view.sums.values[k * 7 + c]!;
    }
  };
  const measures = views.map((name, index) => {
    const shared = trimOf.get(name)!;
    return pool
      .run<MeasuredView>(index % pool.size, {
        type: "measure",
        name,
        white: shared.white,
        unpainted: shared.unpainted,
      })
      .then((view) => {
        shadows[index] = view.shadow;
        measured.set(index, view);
        while (measured.has(nextSum)) {
          applySum(measured.get(nextSum)!);
          measured.delete(nextSum);
          nextSum++;
        }
        const chunk = chunkOf.get(name)!;
        acks.push(
          pool.run(
            chunk.worker,
            {
              type: "addPainted",
              chunkId: chunk.chunkId,
              ring: chunk.ring,
              viewIndex: index,
              uv: view.painted.uv,
              facing: view.painted.facing,
              weight: view.painted.weight,
              light: view.painted.light,
            },
            dressedPixels(view.painted),
          ),
        );
      });
  });
  await Promise.all(measures);
  await Promise.all(acks);

  // Stage 3, running together: wheels, shell colors, shadow fit, and the lighting rounds.
  const shell = await loadObj(join(car.directory, "shell.obj"));
  const trimDescriptors = trim.map(({ camera, white, unpainted }) => ({ camera, white, unpainted }));
  const wheelPromises = [0, 1, 2, 3].map((index) =>
    pool.run<WheelData>((rings.length + index) % pool.size, {
      type: "wheel",
      info,
      shellVertices: shell.points,
      trim: trimDescriptors,
      index,
    }),
  );
  const totalRows = shadows.reduce((total, shadow) => total + shadow!.rows, 0);
  const basis = new Float32Array(totalRows * 40);
  const ratio = new Float32Array(totalRows * 3);
  let row = 0;
  for (const shadow of shadows) {
    basis.set(shadow!.basis, row * 40);
    ratio.set(shadow!.ratio, row * 3);
    row += shadow!.rows;
  }
  const shadowPromise = pool.run<Float32Array>(
    (rings.length + 4) % pool.size,
    {
      type: "fitShadow",
      basis,
      ratio,
      rows: totalRows,
    },
    [basis.buffer, ratio.buffer],
  );
  const shellColorPromise = pool.run<Float32Array>(
    chunks[0]!.worker,
    {
      type: "shellColor",
      sums,
    },
    [sums.buffer],
  );

  let sheet: Float32Array | null = null;
  let lightMaps: Record<string, Float32Array> | null = null;
  for (let round = 0; round <= FIT_ROUNDS; round++) {
    const partials = await Promise.all(
      chunks.map((chunk) =>
        pool.run<Float32Array>(chunk.worker, {
          type: "sumSheet",
          chunkId: chunk.id,
          ring: chunk.ring,
          lightMaps,
        }),
      ),
    );
    const sheetTotal = new Float32Array(SHEET * SHEET * (CHANNELS + 1));
    for (const partial of partials) {
      for (let i = 0; i < sheetTotal.length; i++) sheetTotal[i]! += partial[i]!;
    }
    sheet = averageTotal(sheetTotal, SHEET, 0);
    if (round < FIT_ROUNDS) {
      const lightPartials = await Promise.all(
        chunks.map((chunk) =>
          pool.run<Float32Array>(chunk.worker, {
            type: "sumLightMap",
            chunkId: chunk.id,
            ring: chunk.ring,
            sheet,
          }),
        ),
      );
      lightMaps = {};
      for (const [index, chunk] of chunks.entries()) {
        const total = lightPartials[index]!;
        lightMaps[chunk.ring] = averageTotal(blurLightMap(total), FACINGS, MIN_FACING_WEIGHT);
      }
    }
  }
  const [shadowWeights, shellColor, ...wheels] = await Promise.all([
    shadowPromise,
    shellColorPromise,
    ...wheelPromises,
  ]);
  const state: LightingState = {
    sheet: sheet!,
    lightMaps: lightMaps!,
    shellColor,
    shadowWeights,
    wheels,
  };

  await Promise.all(pool.workers.map((_, worker) => pool.run(worker, { type: "clearTrim" })));
  trim.length = 0;

  // Stage 4: draw every view from the fitted textures.
  await Promise.all(pool.workers.map((_, worker) => pool.run(worker, { type: "lighting", state })));
  await Promise.all(
    views.map((name, index) =>
      pool.run(index % pool.size, {
        type: "draw",
        stamps: !!overlays,
        name,
        captures: car.captures,
        goldenDir: golden,
        modelDir: car.directory,
        screenshots: false,
      }),
    ),
  );
  await writeGeometry(metadata, car.directory, output, screenshots, overlays);
}
