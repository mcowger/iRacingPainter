/** Projects on disk: <ai dir>/projects/<id>/ with design.ts, uploads/, session/, renders/, exports/ and versions/<n>/. */
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import { zipSync, type Zippable } from "fflate";
import { specToMip } from "../core/mip.ts";
import type { BuildResult } from "../livery/types.ts";
import { HttpError } from "../web/http.ts";
import type { Version } from "./api.ts";
import { imageType, MAX_PIXELS } from "./images.ts";

export const MAX_UPLOAD_IMAGE = 20 * 1024 * 1024;
const SERVED = ["uploads", "versions", "renders", "exports"];
const EXTENSIONS: Record<string, string> = {
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".webp": "webp",
  ".gif": "gif",
};

export interface Meta {
  id: string;
  name: string;
  car: string;
  updated: number;
}

/** Written whole and renamed into place, so that nothing reads half a file. */
export async function writeJson(path: string, value: unknown, mode?: number) {
  const partial = `${path}.${crypto.randomUUID()}.part`;
  await writeFile(partial, JSON.stringify(value, null, 2), { mode });
  await rename(partial, path);
}

export const readJson = async <T>(path: string): Promise<T | undefined> =>
  readFile(path, "utf8").then(
    (text) => JSON.parse(text) as T,
    (error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );

const names = (folder: string) => readdir(folder).catch(() => [] as string[]);
/** The files themselves in a folder, sorted: not folders, and not links, which may lead out of the project. */
const plainFiles = async (folder: string) =>
  (await readdir(folder, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();

export interface ZipOptions {
  customerId: string;
  brief?: string;
  log: boolean;
  /** Takes stored keys out of text that leaves the server. */
  redact(text: string): string;
}

export class Projects {
  constructor(readonly root: string) {}

  dir(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(404, "no such project");
    return join(this.root, id);
  }

  async get(id: string): Promise<Meta> {
    const meta = await readJson<Meta>(join(this.dir(id), "project.json"));
    if (!meta) throw new HttpError(404, "no such project");
    return meta;
  }

  async list(): Promise<Meta[]> {
    const found = await Promise.all((await names(this.root)).map((id) => this.get(id).catch(() => undefined)));
    return found.filter((m) => m !== undefined).sort((a, b) => b.updated - a.updated);
  }

  async create(name: string, car: string): Promise<Meta> {
    const meta = { id: crypto.randomUUID(), name, car, updated: Date.now() };
    const dir = this.dir(meta.id);
    await Promise.all(
      ["uploads", "session", "versions", "renders"].map((f) => mkdir(join(dir, f), { recursive: true })),
    );
    await writeJson(join(dir, "project.json"), meta);
    return meta;
  }

  async touch(id: string) {
    await writeJson(join(this.dir(id), "project.json"), { ...(await this.get(id)), updated: Date.now() });
  }

  remove(id: string) {
    return rm(this.dir(id), { recursive: true, force: true });
  }

  async uploads(id: string): Promise<string[]> {
    return (await names(join(this.dir(id), "uploads"))).filter((n) => !n.startsWith(".")).sort();
  }

  /** Keep concept art, under a new name if the given one is taken. */
  async upload(id: string, requested: string, bytes: Uint8Array): Promise<string> {
    const clean = requested.replace(/[<>:"|?*,[\]\p{Cc}]/gu, "_");
    if (/[\\/]/.test(clean) || clean.startsWith(".") || clean.length > 200) throw new HttpError(400, "not a file name");
    const ext = extname(clean);
    const type = EXTENSIONS[ext.toLowerCase()];
    if (!type) throw new HttpError(415, "only png, jpg, webp and gif images can be uploaded");
    if (bytes.length > MAX_UPLOAD_IMAGE) throw new HttpError(413, "image is too large");
    if (imageType(bytes) !== type) throw new HttpError(422, `not a ${type} image`);
    // Only decoding every pixel shows that the whole file is an image.
    await new Bun.Image(bytes as Uint8Array<ArrayBuffer>, { maxPixels: MAX_PIXELS })
      .resize(16, 16)
      .png()
      .bytes()
      .catch((error) => {
        throw new HttpError(422, `cannot read image: ${error.message}`);
      });
    const folder = join(this.dir(id), "uploads");
    for (let n = 1; ; n++) {
      const name = n === 1 ? clean : `${clean.slice(0, -ext.length)}-${n}${ext}`;
      try {
        await writeFile(join(folder, name), bytes, { flag: "wx" });
        return name;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }

  /** A file under uploads/, versions/ or renders/, following links. */
  async file(id: string, path: string | null): Promise<string> {
    if (!path) throw new HttpError(400, "missing path");
    const dir = this.dir(id);
    const [real, ...kept] = await Promise.all(
      [resolve(dir, path), ...SERVED.map((f) => join(dir, f))].map((p) => realpath(p).catch(() => "")),
    );
    // A folder that was itself replaced by a link does not widen what is served.
    const home = await realpath(dir).catch(() => "");
    if (!real || !home || !kept.some((k) => k && k.startsWith(home + sep) && real.startsWith(k + sep)))
      throw new HttpError(404, "not found");
    return real;
  }

  async versions(id: string): Promise<Version[]> {
    const folder = join(this.dir(id), "versions");
    const found = await Promise.all(
      (await names(folder)).filter((n) => /^\d+$/.test(n)).map((n) => this.version(id, Number(n))),
    );
    return found.sort((a, b) => a.n - b.n);
  }

  async version(id: string, n: number): Promise<Version> {
    const found = await readJson<Version>(join(this.dir(id), "versions", String(n), "version.json"));
    if (!found) throw new HttpError(404, "no such version");
    return found;
  }

  /**
   * Run a build into a temporary folder and, if it succeeds, rename it to the next version with the design
   * as it was when the build started.
   */
  async addVersion(id: string, build: (design: string, out: string) => Promise<BuildResult>) {
    const dir = this.dir(id);
    const design = join(dir, "design.ts");
    if (!existsSync(design)) throw new Error("there is no design.ts in the project folder yet");
    const temp = join(dir, "versions", `.${crypto.randomUUID()}`);
    // Built from a copy, so what is saved is what ran; beside the design, so its relative imports still resolve.
    const snapshot = join(dir, `.design.${crypto.randomUUID()}.ts`);
    try {
      await mkdir(join(temp, "previews"), { recursive: true });
      await copyFile(design, snapshot);
      const result = await build(snapshot, join(temp, "out")).catch((error: Error) => {
        error.message = error.message.replaceAll(basename(snapshot), "design.ts");
        throw error;
      });
      await rename(snapshot, join(temp, "design.ts"));
      const n = 1 + Math.max(0, ...(await names(join(dir, "versions"))).map(Number).filter(Number.isInteger));
      const at = (path: string) => `versions/${n}/${path}`;
      await rename(result.paint, join(temp, "car.tga"));
      await rename(result.spec, join(temp, "car_spec.tga"));
      const previews: string[] = [];
      for (const path of result.previews) {
        const name = `previews/${basename(path)}`;
        await rename(path, join(temp, name));
        previews.push(at(name));
      }
      await rename(result.missedOverlay, join(temp, "missed.png"));
      await rm(join(temp, "out"), { recursive: true, force: true });
      const version: Version = { n, created: Date.now(), report: result.report, previews };
      await writeJson(join(temp, "version.json"), version);
      await rename(temp, join(dir, "versions", String(n)));
      await this.touch(id);
      return { version, missed: at("missed.png"), log: result.log };
    } finally {
      await rm(temp, { recursive: true, force: true });
      await rm(snapshot, { force: true });
    }
  }

  async restore(id: string, n: number) {
    await this.version(id, n);
    const dir = this.dir(id);
    // Renamed over design.ts, so that a link there is replaced, not written through.
    const partial = join(dir, `.design.${crypto.randomUUID()}.part`);
    await copyFile(join(dir, "versions", String(n), "design.ts"), partial);
    await rename(partial, join(dir, "design.ts"));
    await this.touch(id);
  }

  /**
   * A version to download, with what led to it: the user's first request, their images and the agent's notes.
   * With `log`, the whole chat too, as the session files hold it.
   */
  async zip(id: string, n: number, { customerId, brief, log, redact }: ZipOptions): Promise<Uint8Array> {
    const dir = this.dir(id);
    const text = (value: string) => new TextEncoder().encode(redact(value));
    const version = await this.version(id, n);
    const read = async (path: string) => new Uint8Array(await Bun.file(await this.file(id, path)).arrayBuffer());
    const suffix = customerId ? `_${customerId}` : "";
    const paint = `car${suffix}.tga`;
    const spec = `car_spec${suffix}.tga`;
    const mip = `car_spec${suffix}.mip`;
    const specTga = await read(`versions/${n}/car_spec.tga`);
    const files: Zippable = {
      [paint]: await read(`versions/${n}/car.tga`),
      [spec]: specTga,
      [mip]: await specToMip(specTga),
      "design.ts": await read(`versions/${n}/design.ts`),
      "README.txt": text(
        `Copy ${paint} and ${mip} into this car's folder under Documents/iRacing/paint.\n` +
          `iRacing builds its own .mip from a spec .tga beside it and may overwrite ${mip},\n` +
          `so leave ${spec} out unless you want iRacing to do that.\n`,
      ),
    };
    for (const preview of version.previews) files[`previews/${basename(preview)}`] = await read(preview);
    if (brief) files["brief.md"] = text(`${brief}\n`);
    if ((await plainFiles(dir)).includes("notes.json"))
      files["notes.json"] = text(await readFile(join(dir, "notes.json"), "utf8"));
    for (const name of await plainFiles(join(dir, "uploads"))) files[`uploads/${name}`] = await read(`uploads/${name}`);
    if (log) {
      const session = join(dir, "session");
      const parts = (await plainFiles(session)).filter((name) => name.endsWith(".jsonl"));
      const lines = await Promise.all(parts.map((name) => readFile(join(session, name), "utf8")));
      // Compressed already, so stored as it is.
      files["conversation.jsonl.gz"] = [Bun.gzipSync(text(lines.join(""))), { level: 0 }];
    }
    return zipSync(files, { level: 1 });
  }
}
