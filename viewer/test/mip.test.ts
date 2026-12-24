import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { specToMip } from "../src/core/mip.ts";

const cli = join(import.meta.dir, "../src/cli/main.ts");
const scratch = mkdtempSync(join(tmpdir(), "irpaint-mip-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** An uncompressed 32-bit TGA, stored top row first. */
function tga(size: number, pixel: (x: number, y: number) => number[]): Uint8Array {
  const bytes = new Uint8Array(18 + size * size * 4);
  bytes[2] = 2;
  new DataView(bytes.buffer).setUint16(12, size, true);
  new DataView(bytes.buffer).setUint16(14, size, true);
  bytes[16] = 32;
  bytes[17] = 0x28;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y);
      bytes.set([b, g, r, a], 18 + (y * size + x) * 4);
    }
  return bytes;
}

function levels(mip: Uint8Array) {
  const buffer = Buffer.from(mip);
  const found: { size: number; blocks: Buffer }[] = [];
  for (let at = 64; at < buffer.length; at += 12 + buffer.readUInt32LE(at + 8)) {
    expect(buffer.toString("latin1", at, at + 4)).toBe("PAMB");
    const data = buffer.subarray(at + 52, at + 52 + buffer.readUInt32LE(at + 48));
    found.push({ size: buffer.readUInt32LE(at + 25), blocks: inflateRawSync(data) });
  }
  return found;
}

/** Decode one pixel of a BC2 level. */
function sample({ size, blocks }: { size: number; blocks: Buffer }, x: number, y: number): number[] {
  const at = (Math.floor(y / 4) * Math.ceil(size / 4) + Math.floor(x / 4)) * 16;
  const i = (y % 4) * 4 + (x % 4);
  const alpha = Number((blocks.readBigUInt64LE(at) >> BigInt(i * 4)) & 15n) * 17;
  const [first, second] = [blocks.readUInt16LE(at + 8), blocks.readUInt16LE(at + 10)].map((c) => [
    ((c >> 11) * 255) / 31,
    (((c >> 5) & 63) * 255) / 63,
    ((c & 31) * 255) / 31,
  ]);
  const weight = [1, 0, 2 / 3, 1 / 3][(blocks.readUInt32LE(at + 12) >>> (i * 2)) & 3];
  return [...first.map((v, c) => v * weight + second[c] * (1 - weight)), alpha].map(Math.round);
}

/** Chrome left of the middle, matte right of it, with the mask ramping down the picture. */
const spec = (x: number, y: number) => [x < 512 ? 255 : 0, x < 512 ? 0 : 255, 0, y < 512 ? 255 : (y - 512) >> 1];

test("writes every level down to 1x1, keeping channels, mask and orientation", async () => {
  const mip = await specToMip(tga(1024, spec));
  const found = levels(mip);
  // The sim reads a 1024 file wrongly without its size in the header.
  expect([8, 12, 24].map((at) => Buffer.from(mip).readUInt32LE(at))).toEqual([1024, 1024, 11]);
  expect(found.map((l) => l.size)).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024]);
  for (const level of found) expect(level.blocks.length).toBe(Math.ceil(level.size / 4) ** 2 * 16);

  const full = found.at(-1)!;
  expect(sample(full, 10, 10)).toEqual([255, 0, 0, 255]);
  expect(sample(full, 1000, 10)).toEqual([0, 255, 0, 255]);
  // Four bits of mask, taking the top ones as the sim does.
  for (const y of [600, 800, 1023])
    for (const x of [8, 9, 10, 11]) expect(sample(full, x, y)[3]).toBe((spec(x, y)[3] >> 4) * 17);
  // Half chrome and half matte average out in the smallest level.
  const [r, g] = sample(found[0], 0, 0);
  expect(Math.abs(r - 128)).toBeLessThan(8);
  expect(Math.abs(g - 128)).toBeLessThan(8);
}, 30_000);

test("keeps a smooth gradient close", async () => {
  const gradient = (x: number, y: number) => [x >> 2, y >> 2, 128, (x % 16) * 16];
  const full = levels(await specToMip(tga(1024, gradient))).at(-1)!;
  let worst = 0;
  for (let y = 0; y < 1024; y += 7)
    for (let x = 0; x < 1024; x += 7) {
      sample(full, x, y).forEach((v, c) => (worst = Math.max(worst, c < 3 ? Math.abs(v - gradient(x, y)[c]) : 0)));
      expect(sample(full, x, y)[3]).toBe((gradient(x, y)[3] >> 4) * 17);
    }
  expect(worst).toBeLessThanOrEqual(8);
}, 30_000);

test("spec2mip writes beside the TGA, and refuses other sizes", async () => {
  const run = async (...args: string[]) => {
    const child = Bun.spawn(["bun", cli, "spec2mip", ...args], { stdout: "pipe", stderr: "pipe" });
    return child.exited;
  };
  const good = join(scratch, "car_spec_1.tga");
  writeFileSync(good, tga(1024, spec));
  expect(await run(good)).toBe(0);
  expect(levels(await Bun.file(join(scratch, "car_spec_1.mip")).bytes())).toHaveLength(11);
  const small = join(scratch, "small.tga");
  writeFileSync(small, tga(64, spec));
  expect(await run(small)).toBe(1);
  expect(await Bun.file(join(scratch, "small.mip")).exists()).toBe(false);
  expect(await run(good, "-o", join(scratch, "out.tga"))).toBe(2);
}, 30_000);
