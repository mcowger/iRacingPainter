// Gray-code stripe paints, decoded by the bake stages in viewer/src/bake/uv.ts; change them together.
// Each paint carries three stripe patterns, one per color channel. All-white and all-black paints
// give the per-pixel reference levels used to read the stripes.
import { encodeMip } from "../core/mip";
import type { Picture } from "./image";

export type Spec = [metallic: number, roughness: number, clearcoat: number, mask: number];

export function specMip(spec: Spec): Uint8Array {
  const size = 1024;
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i += 4) data.set(spec, i);
  return encodeMip({ width: size, height: size, data });
}

export const PAINT_SIZE = 2048;
const BITS = 8;

/** (axis, bit) of every stripe pattern, coarsest first. */
const BIT_PLANES = Array.from({ length: BITS }, (_, index) => BITS - 1 - index).flatMap((bit) => [
  { axis: "u", bit },
  { axis: "v", bit },
]);

export const PAINT_NAMES = [
  "white",
  "black",
  ...Array.from({ length: Math.ceil(BIT_PLANES.length / 3) }, (_, index) => `code${index}`),
];

export function makePaint(name: string, size = PAINT_SIZE): Picture {
  const data = new Uint8Array(size * size * 3);
  const picture = { width: size, height: size, data };
  if (name === "white") data.fill(255);
  if (!name.startsWith("code")) return picture;
  const first = Number(name.slice("code".length)) * 3;
  for (const [channel, { axis, bit }] of BIT_PLANES.slice(first, first + 3).entries()) {
    const stripes = Uint8Array.from({ length: size }, (_, i) => {
      const code = Math.floor((i * 2 ** BITS) / size);
      return ((code ^ (code >> 1)) >> bit) & 1 ? 255 : 0;
    });
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        data[(y * size + x) * 3 + channel] = stripes[axis === "u" ? x : y]!;
      }
    }
  }
  return picture;
}

export function solidPaint(color: readonly [number, number, number], size = PAINT_SIZE): Picture {
  const data = new Uint8Array(size * size * 3);
  for (let i = 0; i < data.length; i += 3) data.set(color, i);
  return { width: size, height: size, data };
}

/** An uncompressed 24-bit TGA. */
export function encodeTga({ width, height, data }: Picture): Uint8Array {
  const tga = new Uint8Array(18 + width * height * 3);
  const header = new DataView(tga.buffer);
  header.setUint8(2, 2); // uncompressed true color
  header.setUint16(12, width, true);
  header.setUint16(14, height, true);
  header.setUint8(16, 24);
  let out = 18;
  for (let y = height - 1; y >= 0; y--) {
    for (let i = y * width * 3; i < (y + 1) * width * 3; i += 3) {
      tga[out++] = data[i + 2]!;
      tga[out++] = data[i + 1]!;
      tga[out++] = data[i]!;
    }
  }
  return tga;
}
