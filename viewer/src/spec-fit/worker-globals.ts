// Browser globals that colmap-wasm's feature worker uses, implemented on raw pixels.
interface Pixels {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

class Bitmap {
  constructor(
    readonly source: Pixels,
    readonly width: number,
    readonly height: number,
  ) {}
  close() {}
}

(globalThis as Record<string, unknown>).createImageBitmap = async (source: Pixels) => {
  if (!source || typeof source.width !== "number" || typeof source.height !== "number")
    throw new Error("createImageBitmap: expected raw pixels");
  return new Bitmap(source, source.width, source.height);
};

class Context {
  imageSmoothingQuality = "high";
  private rgba = new Uint8ClampedArray(0);
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  drawImage(bitmap: Bitmap, _dx: number, _dy: number, width = bitmap.width, height = bitmap.height) {
    this.rgba = new Uint8ClampedArray(this.width * this.height * 4);
    const { source } = bitmap;
    const channels = source.data.length / (source.width * source.height);
    const sx = source.width / width,
      sy = source.height / height;
    const scale = sx !== 1 || sy !== 1;
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const out = (y * this.width + x) * 4;
        if (!scale) {
          const at = (y * source.width + x) * channels;
          this.rgba[out] = source.data[at];
          this.rgba[out + 1] = source.data[at + 1];
          this.rgba[out + 2] = source.data[at + 2];
          this.rgba[out + 3] = channels > 3 ? source.data[at + 3] : 255;
          continue;
        }
        // Bilinear resample, matching the high-quality smoothing the worker asks for.
        const fx = Math.max(0, Math.min(source.width - 1, (x + 0.5) * sx - 0.5));
        const fy = Math.max(0, Math.min(source.height - 1, (y + 0.5) * sy - 0.5));
        const x0 = Math.floor(fx),
          y0 = Math.floor(fy);
        const x1 = Math.min(source.width - 1, x0 + 1),
          y1 = Math.min(source.height - 1, y0 + 1);
        const ax = fx - x0,
          ay = fy - y0;
        for (let c = 0; c < 3; c++) {
          const sample = (px: number, py: number) => source.data[(py * source.width + px) * channels + c] ?? 255;
          const top = sample(x0, y0) * (1 - ax) + sample(x1, y0) * ax;
          const bottom = sample(x0, y1) * (1 - ax) + sample(x1, y1) * ax;
          this.rgba[out + c] = top * (1 - ay) + bottom * ay;
        }
        this.rgba[out + 3] = 255;
      }
    }
  }
  getImageData() {
    return { data: this.rgba, width: this.width, height: this.height };
  }
}

(globalThis as Record<string, unknown>).OffscreenCanvas = class {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getContext() {
    return new Context(this.width, this.height);
  }
};
