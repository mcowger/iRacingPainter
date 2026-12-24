// The files the bakers in src/bake read.
import { encode } from "fast-png";

import type { Size } from "./mask";
import { GRID } from "./read";
import type { Mesh } from "./shell";

/** The painted mesh, with a paint coordinate per vertex. Returns the number of vertices. */
export async function writeMesh(path: string, points: Float64Array, faces: Int32Array): Promise<number> {
  const used = [...new Set(faces)].sort((a, b) => a - b);
  const numbers = new Map(used.map((cell, i) => [cell, i + 1]));
  const lines = used.map((cell) => `v ${[0, 1, 2].map((i) => points[cell * 3 + i]!.toFixed(6)).join(" ")}`);
  for (const cell of used) {
    // OBJ puts V=0 at the bottom of the image.
    const u = ((cell % GRID) + 0.5) / GRID;
    const v = 1 - (Math.floor(cell / GRID) + 0.5) / GRID;
    lines.push(`vt ${u.toFixed(6)} ${v.toFixed(6)}`);
  }
  for (let f = 0; f < faces.length; f += 3) {
    const corners = [0, 1, 2].map((i) => numbers.get(faces[f + i]!)!);
    lines.push(`f ${corners.map((n) => `${n}/${n}`).join(" ")}`);
  }
  await Bun.write(path, `${lines.join("\n")}\n`);
  return used.length;
}

export async function writeShell(path: string, { vertices, faces }: Mesh): Promise<void> {
  const lines = vertices.map((vertex) => `v ${vertex.map((value) => value.toFixed(4)).join(" ")}`);
  for (const face of faces) lines.push(`f ${face.map((i) => i + 1).join(" ")}`);
  await Bun.write(path, `${lines.join("\n")}\n`);
}

/** A mask as a 1-bit PNG. */
export async function writeMask(path: string, image: Uint8Array, { width, height }: Size): Promise<void> {
  const stride = Math.ceil(width / 8);
  const data = new Uint8Array(stride * height);
  for (let i = 0; i < image.length; i++) {
    const x = i % width;
    if (image[i]) data[((i - x) / width) * stride + (x >> 3)]! |= 0x80 >> (x & 7);
  }
  await Bun.write(path, encode({ width, height, data, depth: 1, channels: 1 }));
}
