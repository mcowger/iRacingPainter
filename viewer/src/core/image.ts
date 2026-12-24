/** Image file decoding and encoding. TGA here; other formats through Bun.Image. */
import { decodeTga } from "@lunapaint/tga-codec";
import { decode, encode } from "fast-png";
import { type Rgb, rgbFromRgba } from "./rgb.ts";

export const PAINT_EXTENSIONS = [".tga", ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif"];
export const OUTPUT_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp"];
const MAX_PIXELS = 8192 * 8192;

/** TGA has no leading magic number, so it is recognized by its header fields. */
function looksLikeTga(bytes: Uint8Array): boolean {
  return bytes.length > 18 && bytes[1] <= 1 && [1, 2, 3, 9, 10, 11].includes(bytes[2]);
}

export async function decodeImage(bytes: Uint8Array): Promise<Rgb> {
  if (looksLikeTga(bytes)) {
    const width = bytes[12] | (bytes[13] << 8);
    const height = bytes[14] | (bytes[15] << 8);
    if (!width || !height || width * height > MAX_PIXELS) throw new Error(`unsupported TGA size ${width}x${height}`);
    const { image } = await decodeTga(bytes);
    return rgbFromRgba(image.width, image.height, image.data);
  }
  const png = decode(await new Bun.Image(bytes, { maxPixels: MAX_PIXELS }).png().bytes());
  const { width, height, channels, depth, palette } = png;
  const data = new Uint8Array(width * height * 3);
  if (palette) {
    if (depth !== 8) throw new Error("unsupported palette image");
    for (let i = 0; i < width * height; i++) data.set(palette[png.data[i]].slice(0, 3), i * 3);
  } else {
    if (depth !== 8 && depth !== 16) throw new Error(`unsupported ${depth}-bit image`);
    const shift = depth === 16 ? 8 : 0;
    for (let i = 0; i < width * height; i++)
      for (let c = 0; c < 3; c++) data[i * 3 + c] = png.data[i * channels + (channels < 3 ? 0 : c)] >> shift;
  }
  return { width, height, data };
}

/** Encode to the format named by `extension`, optionally resized to `width` pixels wide. */
export async function encodeImage(image: Rgb, extension = ".png", width?: number): Promise<Uint8Array> {
  const png = encode({ ...image, channels: 3, depth: 8 });
  const format = extension.toLowerCase();
  if (format === ".png" && (!width || width === image.width)) return png;
  let pipeline = new Bun.Image(png);
  if (width && width !== image.width)
    pipeline = pipeline.resize(width, Math.round((image.height * width) / image.width));
  if (format === ".jpg" || format === ".jpeg") return pipeline.jpeg({ quality: 92 }).bytes();
  if (format === ".webp") return pipeline.webp({ quality: 92 }).bytes();
  return pipeline.png().bytes();
}
