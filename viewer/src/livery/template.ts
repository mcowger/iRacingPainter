/**
 * iRacing paint templates: fetched on first use from the links on Trading Paints, and their pixel
 * layers found by role, because names differ between cars. Templates are iRacing's artwork.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { initializeCanvas, type Layer as PsdLayer, readPsd } from "ag-psd";
import { unzipSync } from "fflate";
import { SHEET } from "./types.ts";

const LISTING = "https://www.tradingpaints.com/cartemplates";

// ag-psd makes pixel buffers through a canvas, which there is none of here; a plain object serves.
initializeCanvas(
  () => {
    throw new Error("no canvas");
  },
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData,
);

type Fetch = (url: string, init?: { signal: AbortSignal }) => Promise<Response>;

const DOWNLOAD_MS = 120_000; // for each request, body included

async function get(url: string, fetcher: Fetch): Promise<Response> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} from ${url}`);
  return response;
}

/** The zip listed for a car on Trading Paints. */
async function templateUrl(car: string, fetcher: Fetch): Promise<string> {
  const found: { id: string; url: string }[] = [];
  const link = 'a[href$=".zip"]';
  await new HTMLRewriter()
    .on(link, {
      element: (a) => {
        found.push({ id: "", url: a.getAttribute("href")! });
      },
    })
    .on(`${link} img[src*="/cars/templates/"]`, {
      element: (img) => {
        found.at(-1)!.id = img.getAttribute("src")!.split("/").at(-2)!;
      },
    })
    .transform(await get(LISTING, fetcher))
    .text();
  if (!found.some((t) => t.id)) throw new Error(`no templates found on ${LISTING}; has the page changed?`);
  const template = found.find((t) => t.id.toLowerCase() === car.toLowerCase());
  if (!template) throw new Error(`Trading Paints lists no template for ${car}`);
  return new URL(template.url, LISTING).href;
}

function cached(folder: string): string | undefined {
  if (!existsSync(folder)) return;
  const name = readdirSync(folder)
    .filter((file) => file.toLowerCase().endsWith(".psd"))
    .sort()[0];
  return name && join(folder, name);
}

/** Download into a folder of its own and rename it into place, so the cache is never half written. */
async function download(car: string, root: string, fetcher: Fetch): Promise<string> {
  const url = await templateUrl(car, fetcher);
  const zip = new Uint8Array(await (await get(url, fetcher)).arrayBuffer());
  const files = unzipSync(zip, {
    filter: (file) => file.name.toLowerCase().endsWith(".psd") && !file.name.startsWith("__MACOSX"),
  });
  if (!Object.keys(files).length) throw new Error(`no .psd in ${url}`);
  const folder = join(root, car);
  mkdirSync(root, { recursive: true });
  const temporary = mkdtempSync(join(root, `.${car}-`));
  try {
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(temporary, basename(name)), bytes);
    try {
      renameSync(temporary, folder);
    } catch (error) {
      if (!cached(folder)) throw error; // otherwise another process got there first
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return cached(folder)!;
}

const pending = new Map<string, Promise<string>>();

/** Path of the car's cached PSD, downloading it first if needed. */
export async function templatePsd(
  car: string,
  cache: string,
  fetcher: Fetch = fetch,
  signal?: AbortSignal,
): Promise<string> {
  // Trading Paints writes an underscore where a paint folder has a space.
  const name = car.replaceAll(" ", "_");
  if (!/^[\w-]+$/.test(name)) throw new Error(`bad car id "${car}"`);
  const root = join(cache, "templates");
  const folder = join(root, name);
  const have = cached(folder);
  if (have) return have;
  let job = pending.get(folder);
  if (!job) {
    job = download(name, root, fetcher).finally(() => pending.delete(folder));
    pending.set(folder, job);
  }
  if (!signal) return job;
  // Others may be waiting on the same download, so a caller who gives up leaves it running.
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const give = () => reject(signal.reason);
  signal.addEventListener("abort", give, { once: true });
  return Promise.race([job, promise]).finally(() => signal.removeEventListener("abort", give));
}

/** A layer's pixels, placed on the sheet. */
export interface Pixels {
  left: number;
  top: number;
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray; // RGBA
}

/** Composite a layer over a SHEET x SHEET RGBA canvas. */
export function over(canvas: Uint8Array, { left, top, width, height, data }: Pixels) {
  for (let y = Math.max(0, -top); y < Math.min(height, SHEET - top); y++)
    for (let x = Math.max(0, -left); x < Math.min(width, SHEET - left); x++) {
      const from = (y * width + x) * 4;
      const a = data[from + 3];
      if (!a) continue;
      const to = ((y + top) * SHEET + x + left) * 4;
      const under = (canvas[to + 3] * (255 - a)) / 255;
      const alpha = a + under;
      for (let c = 0; c < 3; c++) canvas[to + c] = Math.round((data[from + c] * a + canvas[to + c] * under) / alpha);
      canvas[to + 3] = Math.round(alpha);
    }
}

/** A layer's alpha on the whole sheet. */
export function alphaPlane({ left, top, width, height, data }: Pixels): Uint8Array {
  const out = new Uint8Array(SHEET * SHEET);
  for (let y = Math.max(0, -top); y < Math.min(height, SHEET - top); y++)
    for (let x = Math.max(0, -left); x < Math.min(width, SHEET - left); x++)
      out[(y + top) * SHEET + x + left] = data[(y * width + x) * 4 + 3];
  return out;
}

const DARK = 90;

/** The pieces (4-connected) of a decal layer that are only dark trim, not number boards or stickers. */
export function darkParts(layer: Pixels): Pixels {
  const { width, height } = layer;
  const data = Uint8Array.from(layer.data);
  const seen = new Uint8Array(width * height);
  const piece = new Int32Array(width * height);
  for (let start = 0; start < width * height; start++) {
    if (seen[start] || !layer.data[start * 4 + 3]) continue;
    let size = 1,
      dark = 0;
    piece[0] = start;
    seen[start] = 1;
    const push = (at: number) => {
      if (seen[at] || !layer.data[at * 4 + 3]) return;
      seen[at] = 1;
      piece[size++] = at;
    };
    for (let next = 0; next < size; next++) {
      const at = piece[next],
        x = at % width;
      if (Math.max(data[at * 4], data[at * 4 + 1], data[at * 4 + 2]) < DARK) dark++;
      if (x > 0) push(at - 1);
      if (x < width - 1) push(at + 1);
      if (at >= width) push(at - width);
      if (at < width * (height - 1)) push(at + width);
    }
    if (dark / size <= 0.97) for (let i = 0; i < size; i++) data[piece[i] * 4 + 3] = 0;
  }
  return { ...layer, data };
}

interface Entry {
  layer: PsdLayer;
  shown: boolean;
}

export class Template {
  private layers = new Map<string, Entry>(); // path -> layer, bottom layer first
  private paintGroup: string;

  constructor(bytes: Uint8Array) {
    const psd = readPsd(bytes, { useImageData: true, skipThumbnail: true, skipCompositeImageData: true });
    if (psd.width !== SHEET || psd.height !== SHEET)
      throw new Error(`the template is ${psd.width}x${psd.height}, not ${SHEET} square`);
    const walk = (layers: PsdLayer[], path: string, visible: boolean) => {
      for (const layer of layers) {
        const name = path + (layer.name ?? ""),
          shown = visible && !layer.hidden;
        if (!layer.children) this.layers.set(name, { layer, shown });
        else if (!/pattern/i.test(layer.name ?? "")) walk(layer.children, `${name}/`, shown);
      }
    };
    walk(psd.children ?? [], "", true);
    const group = psd.children?.find((g) => g.children && !/^(turn off|custom spec)/i.test(g.name ?? ""));
    if (!group) throw new Error("the template has no paint group");
    this.paintGroup = group.name!;
  }

  get names(): string[] {
    return [...this.layers.keys()];
  }

  /** Paths matching the pattern, bottom layer first; `visible` skips hidden layers. */
  find(pattern: RegExp, visible = false): string[] {
    return [...this.layers].filter(([name, e]) => pattern.test(name) && (e.shown || !visible)).map(([name]) => name);
  }

  image(path: string): Pixels {
    const entry = this.layers.get(path);
    if (!entry) throw new Error(`the template has no layer "${path}"`);
    const { left = 0, top = 0, imageData } = entry.layer;
    const { width = 0, height = 0, data = new Uint8Array() } = imageData ?? {};
    return { left, top, width, height, data: data as Uint8Array };
  }

  private first(pattern: RegExp, what: string): string {
    const path = this.find(pattern)[0];
    if (!path) throw new Error(`the template has no ${what} layer`);
    return path;
  }

  /** Alpha of the Mask or Wire guide. */
  guide(name: "mask" | "wire"): Uint8Array {
    return alphaPlane(this.image(this.first(new RegExp(`^turn off.*/${name}$`, "i"), name)));
  }

  /** SHEET * SHEET, 1 where the Mask guide leaves the car paintable. */
  paintable(): Uint8Array {
    return this.guide("mask").map((a) => (a < 128 ? 1 : 0));
  }

  /** SHEET * SHEET, 1 inside the layer. */
  solid(path: string): Uint8Array {
    return alphaPlane(this.image(path)).map((a) => (a >= 128 ? 1 : 0));
  }

  /** The top number-block layer (some cars have one per number layout). */
  numberLayer(): Uint8Array | undefined {
    const path = this.find(/^turn off.*\/[^/]*number/i).at(-1);
    return path === undefined ? undefined : this.solid(path);
  }

  private decals(): Pixels[] {
    const group = RegExp.escape(this.paintGroup);
    return this.find(new RegExp(`^${group}/.*decal`, "i"), true)
      .filter((name) => !/arrow/i.test(name))
      .map((name) => this.image(name));
  }

  /** Parts a paint should keep: pit box colours, carbon and blackout layers, and dark trim of the decals. */
  trim(): Pixels[] {
    const wanted = new RegExp(`^${RegExp.escape(this.paintGroup)}/.*(pitbox|carbon.*fib|carbon no|blackout)`, "i");
    return [...this.find(wanted, true).map((name) => this.image(name)), ...this.decals().map(darkParts)];
  }

  /** Base and parts layers of a spec channel. */
  spec(channel: "red|metal" | "green|rough" | "blue"): { base: Pixels; parts: Pixels[] } {
    const names = this.find(new RegExp(`^custom spec[^/]*/[^/]*(${channel})[^/]*/`, "i"));
    if (!names.length) throw new Error(`the template has no spec map layers for ${channel}`);
    return {
      base: this.image(names[0]),
      parts: names
        .slice(1)
        .filter((n) => /\/(parts|carb)[^/]*$/i.test(n))
        .map((n) => this.image(n)),
    };
  }
}
