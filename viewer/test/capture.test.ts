import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCar, sameCar, searchCars } from "../src/capture/cars";
import { decodePng, difference, encodePng } from "../src/capture/image";
import { Interrupted, sleep, watchForStop } from "../src/capture/interrupt";
import { readLine } from "../src/capture/ocr";
import { loadMetadata, planViews } from "../src/capture/orbits";
import { encodeTga, makePaint, PAINT_NAMES } from "../src/capture/paints";
import { withTemporaryPaint } from "../src/capture/temporary-paint";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "irpaint-capture-"));
});
afterEach(async () => {
  watchForStop(() => false);
  await rm(folder, { recursive: true, force: true });
});

test("stripe paints match capture_tools/uv_patterns.py, which decodes them", () => {
  // SHA-256 of make_paint(name, 64) for each name, from the Python module.
  const hashes = PAINT_NAMES.map((name) =>
    new Bun.CryptoHasher("sha256").update(makePaint(name, 64).data).digest("hex").slice(0, 16),
  );
  expect(hashes).toEqual(EXPECTED_PAINTS);
});

test("a TGA holds BGR rows from the bottom up", () => {
  const tga = encodeTga({ width: 1, height: 2, data: new Uint8Array([1, 2, 3, 4, 5, 6]) });
  expect([...tga.subarray(12, 17)]).toEqual([1, 0, 2, 0, 24]);
  expect([...tga.subarray(18)]).toEqual([6, 5, 4, 3, 2, 1]);
});

test("pictures survive PNG and differ by their most changed channel", () => {
  const before = { width: 2, height: 1, data: new Uint8Array([0, 0, 0, 0, 0, 0]) };
  const after = { width: 2, height: 1, data: new Uint8Array([0, 10, 0, 0, 0, 2]) };
  expect(difference(decodePng(encodePng(after)), before)).toBe(5);
});

test("OCR reads the Paint Shop title", async () => {
  const picture = decodePng(await Bun.file(join(import.meta.dir, "../src/capture/self-test.png")).bytes());
  expect(await readLine(picture)).toBe("Paint Shop");
});

test("cars are found by name, folder or part of either", () => {
  expect(resolveCar("porsche 911 gt3 r (992)").paintDir).toBe(resolveCar("porsche992rgt3").paintDir);
  expect(searchCars("mustang gt3").map((car) => car.name)).toContain("Ford Mustang GT3");
  expect(() => resolveCar("gt3")).toThrow("ambiguous");
  expect(sameCar("Ford Mustang G...", "Ford Mustang GT3")).toBe(true);
  expect(sameCar("Ford Mustang", "Ford Mustang GT3")).toBe(false);
});

test("the orbits reach 50 views by the measured drags", () => {
  const plan = planViews();
  expect(plan).toHaveLength(50);
  expect(plan[16]).toEqual({
    record: { view: "orbit1_00", drag: [-840, 80] },
    dx: 0,
    dy: 80,
  });
  expect(plan.at(-1)!.record.drag).toEqual([-3892, 40]);
});

test("a capture is only resumed for the same car", async () => {
  const car = resolveCar("Ford Mustang GT3");
  const metadata = await loadMetadata(folder, car);
  metadata.views.push(planViews()[0]!.record);
  await Bun.write(join(folder, "metadata.json"), JSON.stringify(metadata));
  expect((await loadMetadata(folder, car)).views).toHaveLength(1);
  await expect(loadMetadata(folder, resolveCar("porsche992rgt3"))).rejects.toThrow("another car");
});

test("the owner's paint comes back after the capture fails", async () => {
  const directory = join(folder, "car");
  await mkdir(directory);
  const target = join(directory, "car_7.tga");
  await Bun.write(target, "mine");
  const stripes = join(folder, "stripes.tga");
  await Bun.write(stripes, "stripes");

  const run = withTemporaryPaint({ root: folder, paintDir: "car", customer: "7" }, stripes, async () => {
    expect(await Bun.file(target).text()).toBe("stripes");
    throw new Error("lost the window");
  });

  await expect(run).rejects.toThrow("lost the window");
  expect(await Bun.file(target).text()).toBe("mine");
  expect(await readdir(directory)).toEqual(["car_7.tga"]);
});

test("a paint folder made for the capture is removed", async () => {
  const stripes = join(folder, "stripes.tga");
  await Bun.write(stripes, "stripes");
  await withTemporaryPaint({ root: folder, paintDir: "car", customer: "7" }, stripes, async () => {});
  expect(await readdir(folder)).toEqual(["stripes.tga"]);
});

test("a stop request interrupts one sleep, leaving cleanup able to wait", async () => {
  watchForStop(() => true);
  await expect(sleep(0)).rejects.toThrow(Interrupted);
  await sleep(0);
});

const EXPECTED_PAINTS = [
  "2a32d9a94209e87b",
  "f3cc103136423a57",
  "28ffac2bcaf2ecd5",
  "c642d3a1044f584d",
  "e460fd98bcb9fee1",
  "d372f9f025676d27",
  "eed5dffeaf0486d8",
  "f3cc103136423a57",
];
