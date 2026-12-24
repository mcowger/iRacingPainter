// Pictures read and written by the bake stages.
import { decode, encode } from "fast-png";

import type { Picture } from "../capture/image";

export interface RgbPicture {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Decode an 8-bit RGB (or grayscale/RGBA) PNG into packed RGB. */
export async function loadRgb(path: string): Promise<RgbPicture> {
  const png = decode(await Bun.file(path).bytes());
  const { width, height, channels, depth, palette } = png;
  const data = new Uint8Array(width * height * 3);
  if (palette) {
    for (let i = 0; i < width * height; i++) data.set(palette[png.data[i]!]!.slice(0, 3), i * 3);
    return { width, height, data };
  }
  if (depth !== 8) throw new Error(`${path}: unsupported ${depth}-bit PNG`);
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < 3; c++) data[i * 3 + c] = png.data[i * channels + (channels < 3 ? 0 : c)]!;
  }
  return { width, height, data };
}

/** Decode the 1-bit outline masks written by `bun run mesh`; 1 inside the car. */
export async function loadOutline(path: string): Promise<Uint8Array> {
  const png = decode(await Bun.file(path).bytes());
  const { width, height, channels, depth, data } = png;
  const mask = new Uint8Array(width * height);
  if (channels === 1 && depth === 1) {
    const stride = Math.ceil(width / 8);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if ((data[y * stride + (x >> 3)]! >> (7 - (x & 7))) & 1) mask[y * width + x] = 1;
      }
    }
    return mask;
  }
  if (channels === 1 && depth === 8) {
    for (let i = 0; i < mask.length; i++) mask[i] = data[i]! ? 1 : 0;
    return mask;
  }
  throw new Error(`${path}: unsupported outline PNG (${channels} channels, ${depth} bits)`);
}

const WEBP = { quality: 92, method: 6 };

/** Save packed RGB as a lossy WebP, as Pillow does. */
export async function saveWebp(picture: Picture, path: string): Promise<void> {
  const png = encode({ width: picture.width, height: picture.height, data: picture.data, depth: 8, channels: 3 });
  const bytes = await new Bun.Image(png).webp(WEBP).bytes();
  await Bun.write(path, bytes);
}

/** Save a mask scaled to 0/255 as an 8-bit grayscale PNG. */
export async function saveMaskPng(mask: Uint8Array, width: number, height: number, path: string): Promise<void> {
  const data = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) data[i] = mask[i] ? 255 : 0;
  await Bun.write(path, encode({ width, height, data, depth: 8, channels: 1 }));
}

export async function writeTyped(path: string, array: ArrayBufferView): Promise<void> {
  await Bun.write(path, new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
}
