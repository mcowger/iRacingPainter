import { expect, test } from "bun:test";

import { makePaint, PAINT_NAMES } from "../src/capture/paints";
import { type Camera, rasterize } from "../src/mesh/camera";
import { components, dilate, erode } from "../src/mesh/mask";
import { decodeCells, GRID, locateCells } from "../src/mesh/read";
import { carvedVolume } from "../src/mesh/shell";
import { connect, dropFragments, triangulate } from "../src/mesh/surface";

// Seen face on, a paint of two pixels per cell is its own capture.
const SIZE = GRID * 2;
const cellOf = decodeCells(new Map(PAINT_NAMES.map((name) => [name, makePaint(name, SIZE)])));

test("the stripe paints decode to the paint cell under each pixel", () => {
  expect(cellOf[0]).toBe(0);
  expect(cellOf[SIZE * 301 + 90]).toBe(150 * GRID + 45);
  expect(cellOf[cellOf.length - 1]).toBe(GRID * GRID - 1);
});

test("each cell is located at its center", () => {
  const positions = locateCells(cellOf, SIZE);
  const at = (u: number, v: number) => [...positions.subarray((v * GRID + u) * 2, (v * GRID + u) * 2 + 2)];
  expect(at(45, 150)[0]).toBeCloseTo(91, 6);
  expect(at(45, 150)[1]).toBeCloseTo(301, 6);
});

const camera = (center: [number, number, number]): Camera => ({
  width: 100,
  height: 100,
  focal: 100,
  principal: [50, 50],
  rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  center,
});

test("a cell is triangulated from two views, but not from one", () => {
  const cameras = [camera([-1, 0, 0]), camera([1, 0, 0])];
  // The point (0, 0, 4), and in the second cell only one view.
  const cells = [new Float64Array([75, 50, 75, 50]), new Float64Array([25, 50, NaN, NaN])];
  const points = triangulate(cells, cameras, 0, 2);
  expect(points[0]).toBeCloseTo(0, 6);
  expect(points[2]).toBeCloseTo(4, 6);
  expect(points[3]).toBeNaN();
});

test("the nearest triangle wins a pixel", () => {
  const triangle = (z: number) => [-1, -1, z, 1, -1, z, 0, 1, z];
  const { depth } = rasterize(
    camera([0, 0, 0]),
    new Float64Array([...triangle(5), ...triangle(3)]),
    new Int32Array([3, 4, 5, 0, 1, 2]),
  );
  expect(depth[50 * 100 + 50]).toBeCloseTo(3, 6);
  expect(depth[0]).toBe(Infinity);
});

test("depth carving preserves a narrow wing support but clears the gap beside it", () => {
  const outside = new Uint8Array(15 * 15 * 10).fill(5);
  const depth = new Uint8Array(outside.length).fill(5);
  const center = (7 * 15 + 7) * 10;
  for (let i = 0; i < outside.length; i += 10) {
    outside[i] = outside[i + 1] = outside[i + 8] = outside[i + 9] = 0;
    depth[i] = depth[i + 9] = 0;
  }
  outside.fill(0, center, center + 10);
  const { data } = carvedVolume({ low: [0, 0, 0], shape: [15, 15, 10] }, outside, depth);
  expect(data.slice(center, center + 10)).toEqual(new Uint8Array(10).fill(1));
  expect(data[center + 11]).toBe(0);
  expect(data[center + 14]).toBe(0);
});

test("masks grow, shrink and split into connected pieces", () => {
  const size = { width: 5, height: 3 };
  const mask = new Uint8Array([1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1]);
  expect(components(mask, size, 8).areas).toEqual([0, 2, 1]);
  expect(components(mask, size, 4).areas).toEqual([0, 1, 1, 1]);
  const grown = dilate(mask, size, 3);
  expect([...grown]).toEqual([1, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  expect(erode(grown, size, 3)[0]).toBe(1);
});

test("a patch alternating between distant panels cannot stretch triangles across the car", () => {
  const points = new Float64Array(GRID * GRID * 3).fill(NaN);
  for (let y = 0; y < 10; y++) {
    for (let x = 0; x < 20; x++) {
      const z = x < 12 ? 0 : (x + y) % 2;
      points.set([x * 0.01, y * 0.01, z], (y * GRID + x) * 3);
    }
  }
  const faces = connect(points);
  expect(faces).toContain(5 * GRID + 5);
  expect(faces).not.toContain(5 * GRID + 16);
});
test("pieces of a few vertices are dropped from the mesh", () => {
  const strip = Array.from({ length: 20 }, (_, i) => [i, i + 1, i + 2]).flat();
  expect([...dropFragments(Int32Array.from([...strip, 100, 101, 102]))]).toEqual(strip);
});
