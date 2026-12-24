// Extract the data needed to render each car, for viewer/pack.ts to package:
//   bun run bake [<staging directory>] [--data <file.irpack>] [--captures <dir>] [--screenshots] [--force]
// Cars the data file already has are left to pack.ts to carry over, unless their model has changed.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { Pack } from "../core/pack";
import { bakeCar, type Car, modelDigest, WORKERS } from "./bake";
import { MODEL } from "./model";
import { WorkerPool } from "./pool";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      captures: { type: "string" },
      data: { type: "string" },
      screenshots: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const [outputArg] = positionals;
  if (!outputArg) {
    console.error(
      "usage: bun run bake <staging directory> [--data <file.irpack>] [--captures <dir>] [--screenshots] [--force]",
    );
    process.exit(2);
  }
  const output = resolve(outputArg);
  const captures = resolve(values.captures ?? resolve(import.meta.dir, "../../../captures"));
  const screenshots = Boolean(values.screenshots);

  const cars: Car[] = [];
  if (!existsSync(captures)) {
    console.error(`no cars with a model in ${captures}; is the captures submodule checked out?`);
    process.exit(2);
  }
  for (const name of readdirSync(captures).sort()) {
    const capturesDirectory = join(captures, name);
    try {
      if (!statSync(capturesDirectory).isDirectory()) continue;
    } catch {
      continue;
    }
    const directory = join(capturesDirectory, MODEL);
    if (!existsSync(join(directory, "cameras.json"))) continue;
    cars.push({ name, captures: capturesDirectory, directory });
  }
  if (!cars.length) {
    console.error(`no cars with a model in ${captures}; is the captures submodule checked out?`);
    process.exit(2);
  }
  // The staging directory holds only what this run bakes.
  mkdirSync(output, { recursive: true });
  for (const name of readdirSync(output)) {
    const directory = join(output, name);
    if (existsSync(join(directory, "car.json")) || existsSync(join(directory, "golden"))) {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  const baked = new Map<string, string | undefined>();
  if (values.data && !values.force && existsSync(values.data)) {
    const pack = Pack.open(values.data);
    for (const { info } of pack.cars) baked.set(info.id, info.source);
    pack.close();
  }
  // Sources of the skipped cars, for pack.ts to record in entries that do not have one yet.
  const sources: Record<string, string> = {};
  const pool = new WorkerPool(WORKERS);
  try {
    for (const car of cars) {
      const { paint_dir: id } = JSON.parse(readFileSync(join(car.captures, "metadata.json"), "utf8")) as {
        paint_dir: string;
      };
      if (baked.has(id)) {
        const source = modelDigest(car.directory);
        if ((baked.get(id) ?? source) === source) {
          console.log(`skipping ${car.name}: already in the data file`);
          sources[id] = source;
          continue;
        }
      }
      console.log(`baking ${car.name}`);
      await bakeCar(pool, car, join(output, car.name), screenshots);
    }
  } finally {
    pool.close();
  }
  await Bun.write(join(output, "sources.json"), JSON.stringify(sources));
}

await main();
process.exit(0);
