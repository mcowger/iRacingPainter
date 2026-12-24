import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measure, measureCar } from "../src/livery/geometry.ts";
import { fill } from "../src/livery/holes.ts";
import { fitSymmetry, rasterize } from "../src/livery/posmap.ts";
import { SHEET } from "../src/livery/types.ts";

const scratch = mkdtempSync(join(tmpdir(), "irpaint-geometry-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("a hole in a UV island continues the surrounding mapping; an island off the mesh stays empty", () => {
  const size = 200;
  const pos = new Float32Array(size * size * 3);
  const known = new Uint8Array(size * size);
  const solid = new Uint8Array(size * size);
  const truth = (x: number, y: number) => [0.002 * x, -0.001 * y, 0.001 * (x + y)];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const at = y * size + x;
      const island = x >= 10 && x < 140 && y >= 10 && y < 140;
      const bare = x >= 160 && x < 190 && y >= 160 && y < 190;
      solid[at] = island || bare ? 1 : 0;
      if (island && !(x >= 60 && x < 90 && y >= 50 && y < 100)) {
        known[at] = 1;
        pos.set(truth(x, y), at * 3);
      }
    }
  const filled = fill(pos, known, solid, size, size);
  const at = 75 * size + 70;
  expect(filled.covered[at]).toBe(1);
  truth(70, 75).forEach((value, k) => expect(filled.pos[at * 3 + k]).toBeCloseTo(value, 4));
  expect(filled.covered[175 * size + 175]).toBe(0);
});

test("the mirror plane of a rotated, shifted mesh is found", () => {
  const heading = 0.7;
  const offset = 0.05;
  const points: number[] = [];
  // an asymmetric outline along the car, mirrored about its own centre line
  for (let i = 0; i < 80; i++)
    for (let j = 1; j <= 25; j++) {
      const long = i / 40 - 1;
      const half = (j / 25) * (0.4 + 0.2 * Math.sin(3 * long));
      for (const lat of [-half, half]) {
        const right = lat + offset;
        points.push(
          long * Math.cos(heading) + right * Math.sin(heading),
          long * Math.sin(heading) - right * Math.cos(heading),
          0.2 * half * half + 0.05 * long,
        );
      }
    }
  const [angle, shift] = fitSymmetry(new Float32Array(points), [Math.cos(heading + 0.02), Math.sin(heading + 0.02)]);
  expect(angle).toBeCloseTo(heading, 3);
  expect(shift).toBeCloseTo(offset, 3);
});

test("texels get positions from their triangle and are folded onto the right side", () => {
  // one quad facing up: u runs from tail to nose, v from left to right
  const corner = (u: number, v: number) => [Math.round(u * 65535), Math.round(v * 65535)];
  const map = rasterize(
    {
      position: new Float32Array([-1, 0.5, 0.2, 1, 0.5, 0.2, 1, -0.5, 0.2, -1, -0.5, 0.2]),
      index: new Uint32Array([0, 1, 2, 0, 2, 3]),
      uv: new Uint16Array([...corner(0.25, 0.25), ...corner(0.75, 0.25), ...corner(0.75, 0.75), ...corner(0.25, 0.75)]),
    },
    0,
    0,
  );
  const car = measure("quad", map, new Uint8Array(SHEET * SHEET));
  expect(car.count / (SHEET / 2) ** 2).toBeCloseTo(1, 1);
  const at = (x: number, y: number) => {
    const m = car.x.findIndex((value, i) => value === x && car.y[i] === y);
    return { long: car.p[m * 3], side: car.p[m * 3 + 1], lat: car.lat[m], up: car.nrm[m * 3 + 2], sharp: car.sharp[m] };
  };
  const top = at(SHEET / 2, Math.round(SHEET * 0.3));
  const bottom = at(SHEET / 2, Math.round(SHEET * 0.7));
  expect(top.long).toBeCloseTo(0, 2);
  expect(top.lat).toBeCloseTo(-0.4, 2);
  expect(top.side).toBeCloseTo(0.4, 2);
  expect(bottom.lat).toBeCloseTo(0.4, 2);
  expect(top.up).toBeCloseTo(1, 5);
  expect(top.sharp).toBe(1);
  expect(car.arches).toEqual([]);
  expect(car.wing).toBeNull();
});

const pack = join(import.meta.dir, "../../dist/cars.irpack");

describe.skipIf(!existsSync(pack))("cars from the pack", () => {
  const paintable = new Uint8Array(SHEET * SHEET);

  test("a GT car has two wheel arches, a rear wing and a mirrored body", async () => {
    const car = await measureCar({ id: "porsche963gtp", pack, paintable });
    expect(car.nose - car.tail).toBeCloseTo(3.33, 1);
    expect(car.half).toBeCloseTo(0.66, 1);
    const [rear, front] = car.arches;
    expect(rear.long).toBeCloseTo(-1.04, 1);
    expect(front.long).toBeCloseTo(1.01, 1);
    for (const arch of car.arches) expect(arch.radius).toBeCloseTo(0.26, 1);
    expect(car.wing!.front).toBeCloseTo(-1.37, 1);
    expect(car.wing!.low).toBeCloseTo(0.44, 1);
    expect(car.wing!.plate!.upHigh).toBeGreaterThan(car.wing!.low);
    expect(car.frontWing).toBeNull();
    expect(car.bodyHalf(0)).toBeGreaterThan(0.45);
    expect(car.bodyHalf(0)).toBeLessThanOrEqual(car.half);
    expect(car.wingPlane.reduce((a, b) => a + b)).toBeGreaterThan(1000);
    expect(car.endplate.reduce((a, b) => a + b)).toBeGreaterThan(1000);

    // a patch of the number layer on the right flank is reported where those texels are
    const seed = car.lat.findIndex((lat, m) => lat > 0.55 && Math.abs(car.nrm[m * 3 + 1]) > 0.95 && car.sharp[m] === 1);
    expect(seed).toBeGreaterThanOrEqual(0);
    const layer = new Uint8Array(SHEET * SHEET);
    for (let y = -15; y <= 15; y++)
      for (let x = -15; x <= 15; x++) layer[(car.y[seed] + y) * SHEET + car.x[seed] + x] = 1;
    const [region] = car.regions(layer);
    expect(region.share).toBeGreaterThan(0.9);
    for (let k = 0; k < 3; k++) {
      const value = k === 1 ? car.lat[seed] : car.p[seed * 3 + k];
      expect(region.low[k]).toBeLessThanOrEqual(value);
      expect(region.high[k]).toBeGreaterThanOrEqual(value);
    }
  });

  test("an open-wheel car has a front wing and no arches", async () => {
    const car = await measureCar({ id: "dallaraf3", pack, paintable });
    expect(car.arches).toEqual([]);
    expect(car.frontWing!.back).toBeCloseTo(1.17, 1);
    expect(car.frontWing!.front).toBeCloseTo(car.nose - 0.135, 1);
    expect(car.frontWing!.span).toBeCloseTo(car.half, 2);
  });

  test("the position map is cached until the pack changes", async () => {
    const copy = join(scratch, "cars.irpack");
    copyFileSync(pack, copy);
    const input = { id: "dallaraf3", pack: copy, paintable, cache: scratch };
    const written = () => statSync(join(scratch, "dallaraf3.posmap")).mtimeMs;
    const first = await measureCar(input);
    const made = written();
    const second = await measureCar(input);
    expect(written()).toBe(made);
    expect(second.p).toEqual(first.p);
    expect(second.nrm).toEqual(first.nrm);
    utimesSync(copy, new Date(), new Date(Date.now() + 5000));
    await measureCar(input);
    expect(written()).toBeGreaterThan(made);
  });
});
