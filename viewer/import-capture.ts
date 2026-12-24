/** Unpack zips from irpaint-capture.exe into captures/ and build their meshes. */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { unzipSync } from "fflate";

import carPaths from "../capture_tools/car_paths.json";
import { loadMetadata, planViews } from "./src/capture/orbits";
import { PAINT_NAMES } from "./src/capture/paints";

const USAGE = "usage: bun run import <zip>... [--captures <dir>]";

async function importCapture(zip: string, captures: string): Promise<void> {
  const files = unzipSync(await Bun.file(zip).bytes());
  const paintDir = Object.keys(files)[0]?.split("/")[0];
  const car = Object.entries(carPaths.cars).find(([, path]) => path === paintDir);
  if (!paintDir || !car) throw new Error(`no car in car_paths.json has the paint folder "${paintDir}"`);

  // Only the names packageCapture writes, so that no entry can land outside the car's folder.
  const views = planViews().map(({ record }) => record.view);
  const required = [
    "metadata.json",
    ...views.flatMap((view) => PAINT_NAMES.map((paint) => `${view}/${paint}.png`)),
  ].map((name) => `${paintDir}/${name}`);
  const allowed = new Set([
    ...required,
    `${paintDir}/contributor.json`,
    ...views.map((view) => `${paintDir}/${view}/reference.png`),
  ]);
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
  options: { captures: { type: "string" } },
  allowPositionals: true,
});
if (!positionals.length) {
  console.error(USAGE);
  process.exit(1);
}
const captures = resolve(values.captures ?? join(import.meta.dir, "../captures"));
for (const zip of positionals) {
  try {
    await importCapture(resolve(zip), captures);
  } catch (error) {
    console.error(`${zip}: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
