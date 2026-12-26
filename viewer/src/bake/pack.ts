import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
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
} from "../core/format";
import { Pack } from "../core/pack";

const ZSTD_LEVEL = 17;

const degrees = (radians: number) => (radians * 180) / Math.PI;

/**
 * Package the directory written by the bake into one .irpack file. Cars already in that file and
 * not in the directory are carried over. The cars of the files in `add` replace both, and are
 * marked so that captures of them imported later are baked.
 */
export async function writePack(stage: string, output: string, add: string[] = []): Promise<void> {
  const blobs: Uint8Array[] = [];
  let offset = 0;

  async function addBlob(path: string, type: ElementType, deltas: number[] | "stored"): Promise<BlobEntry> {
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

  const index: PackIndex = { cars: [] };
  const added = new Map<string, { pack: Pack; info: CarEntry }>();
  const packs = add.map((path) => Pack.open(path));
  for (const pack of packs) for (const { info } of pack.cars) added.set(info.id, { pack, info });
  const staged = readdirSync(stage, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !added.has(e.name))
    .map((e) => e.name);
  const previous = existsSync(output) ? Pack.open(output) : undefined;
  const carried = new Map<string, { pack: Pack; info: CarEntry }>(
    previous?.cars.map((car) => [car.info.id, { pack: previous, info: car.info }]),
  );
  const sourcesFile = Bun.file(join(stage, "sources.json"));
  const sources: Record<string, string> = (await sourcesFile.exists()) ? await sourcesFile.json() : {};
  for (const [id, entry] of added) carried.set(id, { ...entry, info: { ...entry.info, source: "contributed" } });
  const ids = [...new Set([...staged, ...carried.keys()])].sort();
  for (const id of ids) {
    if (!staged.includes(id)) {
      const { pack, info } = carried.get(id)!;
      const car: CarEntry = { ...info, source: sources[id] ?? info.source, blobs: {} };
      for (const [key, entry] of Object.entries(info.blobs)) {
        car.blobs[key] = { ...entry, offset };
        blobs.push(pack.read(entry.offset, entry.length));
        offset += entry.length;
      }
      index.cars.push(car);
      continue;
    }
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
      numbers: info.numbers,
      names: info.names,
      source: info.source,
      views: [],
      blobs: {},
    };
    for (const [name, view] of Object.entries(
      info.views as Record<string, { rotation: number[][]; center: number[] }>,
    )) {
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
      car.blobs[`golden/${name}/uv`] = await addBlob(`${golden}.uv`, "u16", [2]);
      if (info.numbers || info.names) car.blobs[`golden/${name}/stamps`] = await addBlob(`${golden}.stamps`, "u8", [0]);
      for (const layer of ["white.webp", "black.webp", "outline.png"])
        car.blobs[`golden/${name}/${layer.split(".")[0]}`] = await addBlob(`${golden}.${layer}`, "u8", "stored");
    }
    for (const orbit of new Set(car.views.map((v) => v.name.split("_")[0])))
      car.blobs[`backdrop/${orbit}`] = await addBlob(join(directory, `backdrop_${orbit}.webp`), "u8", "stored");
    for (const part of ["mesh", "shell"]) {
      car.blobs[`${part}/position`] = await addBlob(join(directory, `${part}.position`), "f32", [0]);
      car.blobs[`${part}/index`] = await addBlob(join(directory, `${part}.index`), "u32", [0, 1, 3]);
    }
    car.blobs["mesh/uv"] = await addBlob(join(directory, "mesh.uv"), "u16", [0, 2]);
    index.cars.push(car);
    console.log(`packed ${car.name}`);
  }

  previous?.close();
  for (const pack of packs) pack.close();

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
}
