/** Package the directory written by `bun run bake` into one .irpack file: see src/bake/pack.ts. */
import { writePack } from "./src/bake/pack";

const [stage, output] = process.argv.slice(2);
if (!stage || !output) {
  console.error("usage: bun pack.ts <staging directory> <output.irpack>");
  process.exit(2);
}
await writePack(stage, output);
