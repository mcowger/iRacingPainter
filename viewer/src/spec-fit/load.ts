// Stage: read the directory layout of the shots and the capture's mesh.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { loadMesh, type Mesh } from "./geometry.ts";

export interface SpecShot {
  /** File stem before `-white.png`. */
  name: string;
  spec: [number, number, number, number];
}

export interface ViewInput {
  view: string;
  shots: SpecShot[];
  captureWhite: string;
  captureBlack: string;
  reference: string;
}

export interface Dataset {
  shotsDir: string;
  captureDir: string;
  mesh: Mesh;
  views: ViewInput[];
}

export const HELD_VIEW = "orbit0_08";
export const HELD_SPECS = new Set(["0_128_64_255", "128_0_0_255", "255_64_16_255"]);

export async function loadDataset(shotsDir: string, captureDir: string): Promise<Dataset> {
  const folders = readdirSync(shotsDir)
    .filter((name) => name.startsWith("orbit") && statSync(join(shotsDir, name)).isDirectory())
    .sort();
  if (!folders.length) throw new Error(`no orbit* shots in ${shotsDir}`);
  const views: ViewInput[] = [];
  for (const view of folders) {
    const directory = join(shotsDir, view);
    const names = readdirSync(directory)
      .filter((name) => name.endsWith("-white.png"))
      .map((name) => name.slice(0, -"-white.png".length))
      .sort();
    const shots = names.map((name) => {
      const spec = name.split("_").map(Number);
      if (spec.length !== 4 || spec.some((value) => !Number.isInteger(value))) throw new Error(`bad spec name ${name}`);
      return { name, spec: spec as [number, number, number, number] };
    });
    views.push({
      view,
      shots,
      captureWhite: join(captureDir, view, "white.png"),
      captureBlack: join(captureDir, view, "black.png"),
      reference: join(directory, "0_64_16_255-white.png"),
    });
  }
  return { shotsDir, captureDir, mesh: await loadMesh(captureDir), views };
}
