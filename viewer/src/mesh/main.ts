// Build a car mesh with paint coordinates from irpaint-capture's multi-view captures:
//   bun run mesh <captures> --output <folder> [--workers <count>]
import { availableParallelism } from "node:os";
import { parseArgs } from "node:util";

import { buildMesh } from "./build";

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

  await buildMesh(captures, output, workers);
}

await main();
process.exit(0); // the COLMAP worker would keep the process alive
