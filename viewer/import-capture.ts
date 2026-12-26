/**
 * Import zips from irpaint-capture.exe. A processed one is added to both data files; a full one is
 * unpacked into captures/ and its mesh built.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { unzipSync } from "fflate";

import carPaths from "../capture_tools/car_paths.json";
import { writePack } from "./src/bake/pack";
import { loadMetadata, planViews, REFERENCE_NAMES, STAMP_NAMES } from "./src/capture/orbits";
import { PAINT_NAMES } from "./src/capture/paints";
import { Pack } from "./src/core/pack";

const USAGE = "usage: bun run import <zip>... [--captures <dir>] [--data <file.irpack>]";

/** Add the car of a processed zip to the data files. */
async function importProcessed(
  files: Record<string, Uint8Array>,
  paintDir: string,
  targets: { data: string; captures: string },
): Promise<void> {
  const outputs = [
    ["car", targets.data],
    ["car-full", join(targets.captures, "cars-full.irpack")],
  ] as const;
  // Writing a data file that is not there would leave it with this car alone.
  const absent = outputs.find(([, output]) => !existsSync(output));
  if (absent) throw new Error(`${absent[1]} does not exist`);
  const work = await mkdtemp(join(tmpdir(), "irpaint-import-"));
  try {
    const packs: [string, string][] = [];
    for (const [name, output] of outputs) {
      const path = join(work, `${name}.irpack`);
      const data = files[`${paintDir}/${name}.irpack`];
      if (!data) throw new Error(`${paintDir}/${name}.irpack is missing`);
      await Bun.write(path, data);
      const pack = Pack.open(path);
      const ids = pack.cars.map((car) => car.info.id);
      pack.close();
      if (ids.length !== 1 || ids[0] !== paintDir) throw new Error(`${name}.irpack holds ${ids.join(", ")}`);
      packs.push([path, output]);
    }
    const stage = join(work, "stage");
    await mkdir(stage);
    for (const [path, output] of packs) await writePack(stage, output, [path]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const report = files[`${paintDir}/report.json`];
  if (report) console.log(`mesh: ${new TextDecoder().decode(report).trim()}`);
}

async function importCapture(zip: string, targets: { data: string; captures: string }): Promise<void> {
  const { captures } = targets;
  const files = unzipSync(await Bun.file(zip).bytes());
  const paintDir = Object.keys(files)[0]?.split("/")[0];
  const car = Object.entries(carPaths.cars).find(([, path]) => path === paintDir);
  if (!paintDir || !car) throw new Error(`no car in car_paths.json has the paint folder "${paintDir}"`);

  if (files[`${paintDir}/car.irpack`]) return importProcessed(files, paintDir, targets);

  // Only the names packageCapture writes, so that no entry can land outside the car's folder.
  const views = planViews().map(({ record }) => record.view);
  const pictures = (names: string[]) => views.flatMap((view) => names.map((name) => `${paintDir}/${view}/${name}.png`));
  // Captures made before stamps have none; newer ones have them in every view.
  const stamped = pictures(STAMP_NAMES).some((name) => files[name]);
  const required = [`${paintDir}/metadata.json`, ...pictures([...PAINT_NAMES, ...(stamped ? STAMP_NAMES : [])])];
  const allowed = new Set([...required, `${paintDir}/contributor.json`, ...pictures(REFERENCE_NAMES)]);
  const unexpected = Object.keys(files).filter((name) => !allowed.has(name));
  if (unexpected.length) throw new Error(`unexpected files: ${unexpected.slice(0, 5).join(", ")}`);
  const missing = required.filter((name) => !files[name]);
  if (missing.length) throw new Error(`${missing.length} files missing, such as ${missing[0]}`);

  const target = join(captures, paintDir);
  if (existsSync(target)) throw new Error(`${target} already exists; remove it to import again`);

  await mkdir(captures, { recursive: true });
  const staging = await mkdtemp(join(captures, ".import-"));
  try {
    for (const [name, data] of Object.entries(files)) await Bun.write(join(staging, name), data);
    // Rejects another car's captures, other capture settings and other orbits.
    const metadata = await loadMetadata(join(staging, paintDir), { name: car[0], paintDir });
    if (metadata.views.length !== views.length) {
      throw new Error(`metadata.json lists ${metadata.views.length} of ${views.length} views`);
    }
    if (!!metadata.stamps !== stamped) throw new Error("metadata.json and the stamp captures disagree");
    await rename(join(staging, paintDir), target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(`imported ${car[0]} into ${target}`);

  const mesh = Bun.spawn([process.execPath, "src/mesh/main.ts", target, "--output", join(target, "mesh")], {
    cwd: import.meta.dir,
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (await mesh.exited) throw new Error(`mesh failed; the capture is in ${target}`);
}

const { values, positionals } = parseArgs({
  options: { captures: { type: "string" }, data: { type: "string" } },
  allowPositionals: true,
});
if (!positionals.length) {
  console.error(USAGE);
  process.exit(1);
}
const captures = resolve(values.captures ?? join(import.meta.dir, "../captures"));
const data = resolve(values.data ?? join(import.meta.dir, "../dist/cars.irpack"));
for (const zip of positionals) {
  try {
    await importCapture(resolve(zip), { data, captures });
  } catch (error) {
    console.error(`${zip}: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
