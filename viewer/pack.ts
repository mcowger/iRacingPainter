/** Package the directory written by `bun run bake` into one .irpack file. */
import { mkdirSync, readdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type BlobEntry,
  type CarEntry,
  type ElementType,
  type PackIndex,
  type ViewEntry,
  HEADER_BYTES,
  MAGIC,
  VERSION,
  filter,
} from "./src/core/format.ts";

const [stage, output] = process.argv.slice(2);
if (!stage || !output) {
  console.error("usage: bun pack.ts <staging directory> <output.irpack>");
  process.exit(2);
}
const ZSTD_LEVEL = 17;

const blobs: Uint8Array[] = [];
let offset = 0;

async function add(path: string, type: ElementType, deltas: number[] | "stored"): Promise<BlobEntry> {
  const raw = new Uint8Array(await Bun.file(path).arrayBuffer());
  let data: Uint8Array = raw;
  let delta = 0;
  if (deltas !== "stored") {
    let best: Uint8Array | undefined;
    for (const candidate of deltas) {
      const filtered = filter(raw, type, candidate) as Uint8Array<ArrayBuffer>;
      const packed = Bun.zstdCompressSync(filtered, { level: ZSTD_LEVEL });
      if (!best || packed.length < best.length) [best, delta] = [packed, candidate];
    }
    data = best!;
  }
  const entry: BlobEntry = { offset, length: data.length, codec: deltas === "stored" ? "none" : "zstd", type, delta };
  blobs.push(data);
  offset += data.length;
  return entry;
}

const degrees = (radians: number) => (radians * 180) / Math.PI;

const index: PackIndex = { cars: [] };
const ids = readdirSync(stage, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();
for (const id of ids) {
  const directory = join(stage, id);
  const info = await Bun.file(join(directory, "car.json")).json();
  const [fx, fy] = info.front;
  const car: CarEntry = {
    id: info.id,
    name: info.name,
    width: info.width,
    height: info.height,
    focal: info.focal,
    principal: info.principal,
    front: info.front,
    ground: info.ground,
    light: info.light,
    shadow: info.shadow,
    screenshots: info.screenshots,
    views: [],
    blobs: {},
  };
  for (const [name, view] of Object.entries(info.views as Record<string, { rotation: number[][]; center: number[] }>)) {
    const [x, y, z] = view.center;
    // right = front × up
    const azimuth = (degrees(Math.atan2(x * fy - y * fx, x * fx + y * fy)) + 360) % 360;
    const elevation = degrees(Math.asin(z / Math.hypot(x, y, z)));
    const golden = join(directory, "golden", name);
    const crop = await Bun.file(`${golden}.json`).json();
    car.views.push({
      name,
      azimuth,
      elevation,
      rotation: view.rotation,
      center: view.center,
      crop,
    } satisfies ViewEntry);
    car.blobs[`golden/${name}/uv`] = await add(`${golden}.uv`, "u16", [2]);
    for (const layer of ["white.webp", "black.webp", "outline.png"])
      car.blobs[`golden/${name}/${layer.split(".")[0]}`] = await add(`${golden}.${layer}`, "u8", "stored");
  }
  for (const orbit of new Set(car.views.map((v) => v.name.split("_")[0])))
    car.blobs[`backdrop/${orbit}`] = await add(join(directory, `backdrop_${orbit}.webp`), "u8", "stored");
  for (const part of ["mesh", "shell"]) {
    car.blobs[`${part}/position`] = await add(join(directory, `${part}.position`), "f32", [0]);
    car.blobs[`${part}/index`] = await add(join(directory, `${part}.index`), "u32", [0, 1, 3]);
  }
  car.blobs["mesh/uv"] = await add(join(directory, "mesh.uv"), "u16", [0, 2]);
  index.cars.push(car);
  console.log(`packed ${car.name}`);
}

const encodedIndex = Bun.zstdCompressSync(JSON.stringify(index), { level: ZSTD_LEVEL });
const header = new Uint8Array(HEADER_BYTES);
header.set(new TextEncoder().encode(MAGIC));
new DataView(header.buffer).setUint32(4, VERSION, true);
new DataView(header.buffer).setUint32(8, encodedIndex.length, true);

mkdirSync(dirname(output), { recursive: true });
const partial = `${output}.partial`;
const writer = Bun.file(partial).writer();
for (const part of [header, encodedIndex, ...blobs]) writer.write(part);
await writer.end();
renameSync(partial, output);
console.log(`wrote ${output}: ${((HEADER_BYTES + encodedIndex.length + offset) / 1e6).toFixed(1)} MB`);
