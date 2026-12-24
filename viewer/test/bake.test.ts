import { expect, test } from "bun:test";

import { makePaint, PAINT_NAMES } from "../src/capture/paints";
import { fitShadow } from "../src/bake/lighting";
import { closeEllipse, dilateEllipseMask, makeRandom, remapBilinear, resizeArea } from "../src/bake/numeric";
import { decodeUv } from "../src/bake/uv";

test("invalid stripe pixels keep their decoded UV for the gradient fit", () => {
  const size = 256;
  const pictures = new Map(PAINT_NAMES.map((name) => [name, makePaint(name, size)]));
  const x = 45;
  const y = 150;
  const at = (y * size + x) * 3;
  pictures.get("white")!.data.fill(0, at, at + 3);
  const { uv, valid } = decodeUv(pictures);
  expect(valid[y * size + x]).toBe(0);
  expect(uv[(y * size + x) * 2]).toBeCloseTo((x + 0.5) / 256, 6);
  expect(uv[(y * size + x) * 2 + 1]).toBeCloseTo((y + 0.5) / 256, 6);
  expect(valid[0]).toBe(1);
  expect(uv[0]).toBeCloseTo(0.5 / 256, 6);
});

test("the shadow fit recovers nonnegative per-color shadow weights", () => {
  const channels = 40;
  const samples = 25;
  const rows = channels * samples;
  const basis = new Float32Array(rows * channels);
  const random = makeRandom(7);
  for (let row = 0; row < rows; row++) {
    basis[row * channels + (row % channels)] = 0.05 + random.float() * 0.1;
  }
  const truth = [0.02, 0, 0.01, 0.03];
  const target = new Float64Array(rows);
  const ratio = new Float32Array(rows * 3);
  for (let row = 0; row < rows; row++) {
    const channel = row % channels;
    const weight = channel < truth.length ? truth[channel]! : 0;
    const drawn = Math.exp((-basis[row * channels + channel]! * weight) / 2.4);
    target[row] = drawn;
    const value = drawn ** 2.4;
    ratio[row * 3] = value;
    ratio[row * 3 + 1] = value;
    ratio[row * 3 + 2] = value;
  }
  void target;
  const weights = fitShadow(basis, ratio, rows);
  for (let channel = 0; channel < channels; channel++) {
    const expected = channel < truth.length ? truth[channel]! : 0;
    expect(weights[channel * 3]).toBeCloseTo(expected, 4);
    expect(weights[channel * 3 + 1]).toBeCloseTo(expected, 4);
  }
});

test("area resizing and bilinear sampling follow OpenCV's conventions", () => {
  const source = Float32Array.from({ length: 15 }, (_, i) => i);
  const resized = resizeArea(source, 5, 3, 1, 2, 1);
  expect(resized[0]).toBeCloseTo(11 / 3, 5);
  expect(resized[1]).toBeCloseTo(31 / 3, 5);

  const image = Float32Array.from({ length: 9 }, (_, i) => i);
  const sampled = remapBilinear(image, 3, 3, 1, [-0.1, 0.4, 2.5, 2.9], [0, 0, 1.5, 1.5]);
  expect(sampled[0]).toBe(0); // outside the left edge
  expect(sampled[1]).toBeCloseTo(0.4, 6);
  expect(sampled[2]).toBeCloseTo(3.25, 6);
  expect(sampled[3]).toBeCloseTo(0.65, 6); // only the rightmost texel lies inside
});

test("closing with an ellipse fills a narrow gap inside the car", () => {
  const width = 21;
  const height = 15;
  const mask = new Uint8Array(width * height);
  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      if (x !== 10 && x !== 11) mask[y * width + x] = 1;
    }
  }
  const closed = closeEllipse(mask, { width, height }, 15);
  expect(closed[7 * width + 10]).toBe(1);
  expect(closed[7 * width + 11]).toBe(1);
  const single = new Uint8Array(width * height);
  single[7 * width + 10] = 1;
  const grown = dilateEllipseMask(single, { width, height }, 15);
  expect(grown[7 * width + 10]).toBe(1);
  expect(grown[7 * width + 10 + 7]).toBe(1);
  expect(grown[7 * width + 10 + 8]).toBe(0);
  expect(grown[10 * width + 10 + 6]).toBe(1);
  expect(grown[10 * width + 10 + 7]).toBe(0);
});
