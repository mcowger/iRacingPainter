/** Loader for .irpack files. Blobs are read from disk only when asked for. */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import {
  type BlobEntry,
  type CarEntry,
  type PackIndex,
  type TypedArray,
  type ViewEntry,
  HEADER_BYTES,
  MAGIC,
  VERSION,
  unfilter,
} from "./format.ts";
import { decodeImage } from "./image.ts";
import type { Rgb } from "./rgb.ts";
import type { Geometry } from "./scene.ts";

export interface GoldenLayers {
  uv: Uint16Array; // cropped, two per pixel
  white: Rgb; // full frame
  black: Rgb; // cropped
  outline: Rgb; // full frame; non-zero inside the car
  stamps?: Uint8Array; // full frame, seven per pixel: kind, black RGB, white RGB
}

export class Car {
  private cache = new Map<string, Promise<unknown>>();

  constructor(
    readonly pack: Pack,
    readonly info: CarEntry,
  ) {}

  private once<T>(key: string, load: () => Promise<T>): Promise<T> {
    let value = this.cache.get(key) as Promise<T> | undefined;
    if (!value) this.cache.set(key, (value = load()));
    return value;
  }

  view(name: string): ViewEntry {
    const view = this.info.views.find((v) => v.name === name);
    if (!view) throw new Error(`${this.info.id} has no view ${name}`);
    return view;
  }

  /** A blob before unfilter(), the form that compresses well. */
  filtered(key: string): { bytes: Uint8Array; entry: BlobEntry } {
    const entry = this.info.blobs[key];
    if (!entry) throw new Error(`pack is missing ${this.info.id}/${key}`);
    const stored = this.pack.read(entry.offset, entry.length);
    return { bytes: entry.codec === "none" ? stored : Bun.zstdDecompressSync(stored), entry };
  }

  array(key: string): TypedArray {
    const { bytes, entry } = this.filtered(key);
    return entry.codec === "none" ? bytes : unfilter(bytes, entry.type, entry.delta);
  }

  geometry(): Promise<Geometry> {
    return this.once("geometry", async () => ({
      mesh: {
        position: this.array("mesh/position") as Float32Array,
        index: this.array("mesh/index") as Uint32Array,
        uv: this.array("mesh/uv") as Uint16Array,
      },
      shell: {
        position: this.array("shell/position") as Float32Array,
        index: this.array("shell/index") as Uint32Array,
      },
    }));
  }

  backdrop(orbit: string): Promise<Rgb> {
    return this.once(`backdrop/${orbit}`, () => decodeImage(this.array(`backdrop/${orbit}`) as Uint8Array));
  }

  golden(view: string): Promise<GoldenLayers> {
    this.view(view);
    return this.once(`golden/${view}`, async () => ({
      uv: this.array(`golden/${view}/uv`) as Uint16Array,
      white: await decodeImage(this.array(`golden/${view}/white`) as Uint8Array),
      black: await decodeImage(this.array(`golden/${view}/black`) as Uint8Array),
      outline: await decodeImage(this.array(`golden/${view}/outline`) as Uint8Array),
      stamps: this.info.blobs[`golden/${view}/stamps`] && (this.array(`golden/${view}/stamps`) as Uint8Array),
    }));
  }
}

export class Pack {
  readonly cars: Car[];
  private extra?: Pack; // holds the cars that this file lacks

  private constructor(
    readonly path: string,
    private fd: number,
    private start: number,
    private size: number,
    index: PackIndex,
  ) {
    this.cars = index.cars.map((info) => new Car(this, info));
  }

  /**
   * The cars of the file at path, and those that only the detailed file has, so that a car is there
   * as soon as either file has it.
   */
  static openWith(path: string, detailed?: string): Pack {
    const pack = Pack.open(path);
    if (!detailed) return pack;
    try {
      pack.extra = Pack.open(detailed);
    } catch (error) {
      pack.close();
      throw error;
    }
    const known = new Set(pack.cars.map((c) => c.info.id));
    pack.cars.push(...pack.extra.cars.filter((c) => !known.has(c.info.id)));
    pack.cars.sort((a, b) => (a.info.id < b.info.id ? -1 : 1));
    return pack;
  }

  static open(path: string): Pack {
    const size = statSync(path).size;
    const fd = openSync(path, "r");
    const fail = (message: string) => {
      closeSync(fd);
      return new Error(message);
    };
    const header = Buffer.alloc(HEADER_BYTES);
    readSync(fd, header, 0, HEADER_BYTES, 0);
    if (header.toString("latin1", 0, 4) !== MAGIC) throw fail(`${path} is not an .irpack file`);
    const version = header.readUInt32LE(4);
    if (version !== VERSION) throw fail(`${path} has format version ${version}; this build reads version ${VERSION}`);
    const length = header.readUInt32LE(8);
    if (HEADER_BYTES + length > size) throw fail(`${path} is truncated`);
    const encoded = Buffer.alloc(length);
    readSync(fd, encoded, 0, length, HEADER_BYTES);
    const index = JSON.parse(Bun.zstdDecompressSync(encoded).toString()) as PackIndex;
    return new Pack(path, fd, HEADER_BYTES + length, size, index);
  }

  close() {
    closeSync(this.fd);
    this.extra?.close();
  }

  read(offset: number, length: number): Uint8Array<ArrayBuffer> {
    if (this.start + offset + length > this.size) throw new Error("the pack file is truncated");
    const bytes = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const got = readSync(this.fd, bytes, done, length - done, this.start + offset + done);
      if (!got) throw new Error("the pack file is truncated");
      done += got;
    }
    return bytes;
  }

  /** Find a car by id or name, ignoring case; a unique substring is enough. */
  car(query: string): Car {
    const wanted = query.toLowerCase();
    const exact = this.cars.find((c) => c.info.id.toLowerCase() === wanted || c.info.name.toLowerCase() === wanted);
    if (exact) return exact;
    const partial = this.cars.filter(
      (c) => c.info.id.toLowerCase().includes(wanted) || c.info.name.toLowerCase().includes(wanted),
    );
    if (partial.length === 1) return partial[0];
    const known = (partial.length ? partial : this.cars).map((c) => c.info.id).join(", ");
    throw new Error(`${partial.length ? "ambiguous" : "unknown"} car "${query}"; choose from: ${known}`);
  }
}
