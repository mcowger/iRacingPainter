// Turn a finished capture into the two data files for its car, so that a contributor can send
// those instead of every picture.
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";

import { bakeCar, WORKERS } from "../bake/bake";
import { MODEL } from "../bake/model";
import { writePack } from "../bake/pack";
import { WorkerPool } from "../bake/pool";
import { buildMesh } from "../mesh/build";

/** Build the car's model and data files and zip them into folder. */
export async function processCapture(
  output: string,
  paintDir: string,
  folder: string,
  version: string,
): Promise<string> {
  const directory = join(output, MODEL);
  const report = await buildMesh(output, directory, availableParallelism());
  const contributor = { version, captured: new Date().toLocaleDateString("sv") };
  const encode = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\n`);
  const files: Record<string, Uint8Array> = {
    [`${paintDir}/contributor.json`]: encode(contributor),
    [`${paintDir}/report.json`]: encode(report),
  };
  const work = await mkdtemp(join(tmpdir(), "irpaint-bake-"));
  const pool = new WorkerPool(WORKERS);
  try {
    for (const [name, screenshots] of [
      ["car", false],
      ["car-full", true],
    ] as const) {
      console.log(`building ${name}.irpack`);
      const stage = join(work, name);
      const car = { name: paintDir, captures: output, directory };
      await bakeCar(pool, car, join(stage, paintDir), screenshots);
      if (!screenshots)
        for (const artifact of ["stamps.json", "stamps.png"]) {
          const file = Bun.file(join(stage, paintDir, artifact));
          if (await file.exists()) files[`${paintDir}/${artifact}`] = await file.bytes();
        }
      const pack = join(work, `${name}.irpack`);
      await writePack(stage, pack);
      files[`${paintDir}/${name}.irpack`] = await Bun.file(pack).bytes();
    }
  } finally {
    pool.close();
    await rm(work, { recursive: true, force: true });
  }
  const archive = join(folder, `irpaint-${paintDir}-processed.zip`);
  await Bun.write(archive, zipSync(files, { level: 0 })); // the data files are already compressed
  return archive;
}
