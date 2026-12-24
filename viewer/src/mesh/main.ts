// Build a car mesh with paint coordinates from irpaint-capture's multi-view captures:
//   bun run mesh <captures> --output <folder> [--workers <count>]
// The work is split into stages that hand plain data to the next. Where a stage repeats one
// function over views, orbits, cells or guesses, those units run in worker threads and share
// their pictures and masks through SharedArrayBuffer.
import { mkdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import type { Vec3 } from "./camera";
import { Pool } from "./pool";
import { solvePoses } from "./poses";
import { CELLS } from "./read";
import { share } from "./share";
import { carveGrid, carvedVolume, fitShadow, type ShadowTarget, shellMesh } from "./shell";
import { connect, dropFragments, orient } from "./surface";
import { writeMesh, writeShell } from "./write";

async function stage<T>(name: string, run: () => T | Promise<T>): Promise<T> {
  const start = performance.now();
  const result = await run();
  console.log(`${name}: ${((performance.now() - start) / 1000).toFixed(1)} s`);
  return result;
}

/** The car's forward direction: the long axis, signed so the default view shows its front. */
function findFront(points: Float64Array, faces: Int32Array, defaultView: Vec3): Vec3 {
  const used = [...new Set(faces)];
  const mean = [0, 1].map((axis) => used.reduce((sum, i) => sum + points[i * 3 + axis]!, 0) / used.length);
  let xx = 0;
  let xy = 0;
  let yy = 0;
  for (const i of used) {
    const x = points[i * 3]! - mean[0]!;
    const y = points[i * 3 + 1]! - mean[1]!;
    xx += x * x;
    xy += x * y;
    yy += y * y;
  }
  const angle = Math.atan2(2 * xy, xx - yy) / 2;
  const [x, y] = [Math.cos(angle), Math.sin(angle)];
  return x * defaultView[0] + y * defaultView[1] > 0 ? [x, y, 0] : [-x, -y, 0];
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { output: { type: "string" }, workers: { type: "string" } },
    allowPositionals: true,
  });
  const [captures] = positionals;
  const { output } = values;
  if (!captures || !output) {
    throw new Error("usage: bun run mesh <captures> --output <folder> [--workers <count>]");
  }
  const workers = values.workers === undefined ? availableParallelism() : Number(values.workers);
  if (!Number.isInteger(workers) || workers < 1) throw new Error("--workers must be a positive integer");

  const pool = new Pool(workers);
  try {
    const views = await stage("read views", async () => {
      const metadata = (await Bun.file(join(captures, "metadata.json")).json()) as { views: { view: string }[] };
      return pool.map(metadata.views.map(({ view }) => ({ kind: "read" as const, captures, name: view })));
    });
    const cells = views.map((view) => view.cells);

    const { optics, cameras, error } = await stage("pose cameras", () => solvePoses(views));
    console.log(`posed ${views.length} views, mean error ${error.toFixed(2)} px`);

    const { points, faces } = await stage("surface", async () => {
      const chunks = Math.max(workers * 4, 16);
      const ranges = Array.from({ length: chunks }, (_, i) => ({
        first: Math.floor((CELLS * i) / chunks),
        end: Math.floor((CELLS * (i + 1)) / chunks),
      }));
      const parts = await pool.map(
        ranges.map(({ first, end }) => ({
          kind: "triangulate" as const,
          cells,
          cameras,
          first,
          end,
        })),
      );
      const points = new Float64Array(CELLS * 3).fill(NaN);
      for (const [i, part] of parts.entries()) points.set(part, ranges[i]!.first * 3);
      return { points, faces: orient(dropFragments(connect(points)), points, cells, cameras) };
    });

    const { backdrops, outlines } = await stage("outlines", async () => {
      const orbits = [...new Set(views.map((view) => view.orbit))];
      const found = await pool.map(
        orbits.map((orbit) => ({
          kind: "backdrop" as const,
          views: views.filter((view) => view.orbit === orbit),
        })),
      );
      const backdrops = new Map(orbits.map((orbit, i) => [orbit, found[i]!] as const));
      const outlines = await pool.map(
        views.map((view) => ({ kind: "outline" as const, view, backdrop: backdrops.get(view.orbit)! })),
      );
      return { backdrops, outlines };
    });

    const volume = await stage("carve shell", async () => {
      const { grid, voxels } = carveGrid(points, faces);
      const sharedVoxels = share(voxels);
      const sharedPoints = share(points);
      const sharedFaces = share(faces);
      const outside = new Uint8Array(sharedVoxels.length / 3);
      const inFront = new Uint8Array(sharedVoxels.length / 3);
      await pool.each(
        views.map((view, v) => ({
          kind: "vote" as const,
          voxels: sharedVoxels,
          view,
          outline: outlines[v]!,
          camera: cameras[v]!,
          points: sharedPoints,
          faces: sharedFaces,
        })),
        (vote) => {
          for (let i = 0; i < outside.length; i++) {
            outside[i]! += vote.outside[i]!;
            inFront[i]! += vote.inFront[i]!;
          }
        },
      );
      return carvedVolume(grid, outside, inFront);
    });

    const shadow = await stage("fit shadow", async () => {
      let lowest = Infinity;
      for (const i of faces) lowest = Math.min(lowest, points[i * 3 + 2]!);
      return fitShadow(volume, views, outlines, backdrops, cameras, lowest, async (voxels, targets, guesses) => {
        const sharedVoxels = share(voxels);
        const sharedTargets: ShadowTarget[] = targets.map((target) => ({
          ...target,
          floor: share(target.floor),
          shadow: share(target.shadow),
        }));
        const size = Math.max(1, Math.ceil(guesses.length / (workers * 2)));
        const jobs = Array.from({ length: Math.ceil(guesses.length / size) }, (_, i) => ({
          kind: "shadow" as const,
          voxels: sharedVoxels,
          targets: sharedTargets,
          guesses: guesses.slice(i * size, (i + 1) * size),
        }));
        return (await pool.map(jobs)).flat();
      });
    });
    console.log(`shadow overlap ${Math.round(shadow.overlap * 100)}%`);

    await stage("write", async () => {
      await mkdir(output, { recursive: true });
      const verticesPromise = writeMesh(join(output, "mesh.obj"), points, faces);
      const masksPromise = pool.each(
        views.map((view, i) => ({
          kind: "writeMask" as const,
          path: join(output, `outline_${view.name}.png`),
          image: outlines[i]!,
          width: view.width,
          height: view.height,
        })),
      );
      const backdropsPromise = pool.each(
        [...backdrops].map(([orbit, picture]) => ({
          kind: "writePicture" as const,
          path: join(output, `backdrop_${orbit}.png`),
          picture,
        })),
      );
      const shell = shellMesh(volume, shadow.ground);
      await writeShell(join(output, "shell.obj"), shell);
      const vertices = await verticesPromise;
      await Promise.all([masksPromise, backdropsPromise]);
      const model = {
        front: findFront(points, faces, cameras[0]!.center),
        ground: shadow.ground,
        light: shadow.light,
        shadow: shadow.color,
        ...optics,
        views: Object.fromEntries(
          cameras.map(({ rotation, center }, i) => [
            views[i]!.name,
            { rotation: [0, 3, 6].map((row) => rotation.slice(row, row + 3)), center },
          ]),
        ),
      };
      await Bun.write(join(output, "cameras.json"), `${JSON.stringify(model, null, 2)}\n`);
      console.log(`wrote mesh.obj: ${vertices} vertices, ${faces.length / 3} triangles`);
      console.log(`wrote shell.obj: ${shell.faces.length} triangles`);
    });
  } finally {
    pool.close();
  }
}

await main();
process.exit(0); // the COLMAP worker would keep the process alive
