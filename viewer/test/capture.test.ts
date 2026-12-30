import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { unzipSync } from "fflate";

import { captureBatch } from "../src/capture/batch";
import { resolveCar, sameCar, searchCars } from "../src/capture/cars";
import { findCustomer } from "../src/capture/customer";
import { changedPixels, decodePng, difference, encodePng } from "../src/capture/image";
import { Interrupted, sleep, watchForStop } from "../src/capture/interrupt";
import { readLine } from "../src/capture/ocr";
import { CaptureDiagnostics } from "../src/capture/diagnostics";
import { capturePaints } from "../src/capture/quality";
import {
  captureReloaded,
  captureView,
  customDecalsOn,
  locateSwitches,
  selectCar,
  showOverlays,
} from "../src/capture/paint-shop";
import type { Pc, Region } from "../src/capture/pc";
import { loadMetadata, packageCapture, planViews, STAMP_NAMES } from "../src/capture/orbits";
import { encodeTga, makePaint, PAINT_NAMES } from "../src/capture/paints";
import { withCapturePaint, withTemporaryPaint } from "../src/capture/temporary-paint";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "irpaint-capture-"));
});
afterEach(async () => {
  watchForStop(() => false);
  await rm(folder, { recursive: true, force: true });
});

test("stripe paints are the ones src/bake/uv.ts decodes", () => {
  // Changing these breaks decoding of the captures made so far.
  const hashes = PAINT_NAMES.map((name) =>
    new Bun.CryptoHasher("sha256").update(makePaint(name, 64).data).digest("hex").slice(0, 16),
  );
  expect(hashes).toEqual(EXPECTED_PAINTS);
});

test("the customer ID comes from Trading Paints, or else from the newest simulator log", async () => {
  const find = () => findCustomer(join(folder, "appdata"), join(folder, "documents"));
  expect(await find()).toBeUndefined();
  const log = (name: string, id: string) =>
    Bun.write(join(folder, "documents", "iRacing", name), `name:'A B' custID:${id} role:driver cIdx:1`);
  await log("iRacingSim64DX11__old.log", "111");
  await utimes(join(folder, "documents", "iRacing", "iRacingSim64DX11__old.log"), 1, 1);
  await log("logs/iRacingSim64DX11__new.log", "222");
  expect(await find()).toBe("222");
  const config = join(folder, "appdata", "TradingPaints Downloader", "config.xml");
  await Bun.write(config, "<configname>User ID</configname>\n    <configvalue></configvalue>");
  expect(await find()).toBe("222");
  await Bun.write(config, "<configname>User ID</configname>\n    <configvalue>333</configvalue>");
  expect(await find()).toBe("333");
});

test("a TGA holds BGR rows from the bottom up", () => {
  const tga = encodeTga({ width: 1, height: 2, data: new Uint8Array([1, 2, 3, 4, 5, 6]) });
  expect([...tga.subarray(12, 17)]).toEqual([1, 0, 2, 0, 24]);
  expect([...tga.subarray(18)]).toEqual([6, 5, 4, 3, 2, 1]);
});

async function panelPc(file: string, top: number) {
  const panel = decodePng(await Bun.file(join(import.meta.dir, file)).bytes());
  const pc = {
    capture({ x, y, width, height }: Region) {
      const data = new Uint8Array(width * height * 3);
      for (let row = 0; row < height; row++) {
        const start = ((y + row - top) * panel.width + x - 1470) * 3;
        if (start >= 0) data.set(panel.data.subarray(start, start + width * 3), row * width * 3);
      }
      return { width, height, data };
    },
  } as unknown as Pc;
  return pc;
}

test("a wrapped Silverado year is part of the selected name and shifts Model Options", async () => {
  const pc = await panelPc("wrapped-car.png", 235);
  await selectCar(pc, resolveCar("trucks silverado").name);
  expect((await locateSwitches(pc)).paint).toBe(429);
});

test("the body selector shifts paint, decals, stamps and name together", async () => {
  for (const top of [385, 333, 405]) {
    const pc = await panelPc("model-options.png", top);
    const switches = await locateSwitches(pc);
    expect(await customDecalsOn(pc)).toBe(false);
    const centers = [switches.paint, switches.decals, ...switches.overlays.map(([, y]) => y)];
    for (const [i, center] of [76, 116, 139, 161].entries()) {
      expect(Math.abs(centers[i]! - top - center)).toBeLessThan(6);
    }
    await showOverlays(pc, switches, "name");
  }
});

test("pictures survive PNG and differ by their most changed channel", () => {
  const before = { width: 2, height: 1, data: new Uint8Array([0, 0, 0, 0, 0, 0]) };
  const after = { width: 2, height: 1, data: new Uint8Array([0, 10, 0, 0, 0, 2]) };
  expect(difference(decodePng(encodePng(after)), before)).toBe(5);
});

test("a small repainted patch counts as a change even when the whole-view mean is tiny", () => {
  const before = { width: 100, height: 100, data: new Uint8Array(100 * 100 * 3) };
  const after = { width: 100, height: 100, data: before.data.slice() };
  for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) after.data[(y * 100 + x) * 3] = 50;
  expect(difference(after, before)).toBeLessThan(1);
  expect(changedPixels(after, before)).toBe(25);
});

test("waits for the repaint while reflections are still settling", async () => {
  const view = (changed: number, level: number) => {
    const picture = { width: 200, height: 100, data: new Uint8Array(200 * 100 * 3) };
    picture.data.fill(level, 0, changed * 3);
    return picture;
  };
  // As much as a stale Cadillac view changed, then as little as the smallest car repaints.
  const stale = view(1600, 100);
  const repainted = view(3500, 200);
  const frames = [stale, stale, repainted, repainted];
  const pc = { capture: () => frames.shift() ?? repainted } as unknown as Pc;
  expect(await captureReloaded(pc, view(0, 0), "black")).toBe(repainted);
});

async function debugFiles() {
  const zip = (await readdir(folder)).find((name) => name.endsWith(".zip"))!;
  return unzipSync(await Bun.file(join(folder, zip)).bytes());
}

test("a blank frame recovers and preserves the rejected crop and window", async () => {
  const debug = new CaptureDiagnostics(folder, "test", "source");
  const blank = makePaint("white", 64);
  const good = makePaint("code0", 64);
  const frames = [blank, good, good];
  const pc = { capture: () => frames.shift() } as unknown as Pc;
  expect(await captureView(pc, debug)).toBe(good);
  debug.finish();
  const files = await debugFiles();
  expect(decodePng(files["setup/1-blank.png"]!)).toEqual(blank);
  expect(decodePng(files["setup/2-window.png"]!)).toEqual(good);
  expect(new TextDecoder().decode(files["capture.log"])).toContain("recovered after 1 retries");
});

test("a persistent blank aborts with the last rejected frame", async () => {
  const debug = new CaptureDiagnostics(folder, "test", "source");
  const blank = makePaint("black", 64);
  const pc = { capture: () => blank } as unknown as Pc;
  await expect(captureView(pc, debug)).rejects.toThrow("blank after 10 retries");
  debug.finish(true);
  expect(decodePng((await debugFiles())["setup/3-still-blank.png"]!)).toEqual(blank);
}, 8000);

test("a stale black paint triggers a complete retry without mixing attempts", async () => {
  const debug = new CaptureDiagnostics(folder, "test", "source");
  const selected = await capturePaints("orbit0_02", true, debug, async (name, attempt) =>
    makePaint(attempt === 1 && name === "black" ? "white" : name, 512),
  );
  debug.finish();
  expect(selected.get("black")!.data[0]).toBe(0);
  const files = await debugFiles();
  const rejected = Object.keys(files).find((name) => name.endsWith("-black.png"))!;
  expect(decodePng(files[rejected]!).data[0]).toBe(255);
  const log = new TextDecoder().decode(files["capture.log"]);
  expect(log).toContain("orbit0_02/attempt-2");
  expect(log).toContain("accepted");
  expect(log).not.toContain("attempt-3");
});

test("three poor decodes keep the complete set with the most fitted cells", async () => {
  const debug = new CaptureDiagnostics(folder, "test", "source");
  const selected = await capturePaints("orbit0_03", false, debug, async (name, attempt) => {
    const picture = makePaint(name, 512);
    if (name === "black") picture.data.fill(255, attempt === 2 ? 512 * 12 * 3 : 0);
    return picture;
  });
  debug.finish();
  expect(selected.get("black")!.data[0]).toBe(0);
  const log = new TextDecoder().decode((await debugFiles())["capture.log"]);
  expect(log).toContain("keeping attempt 2");
  expect(log).toContain("orbit0_03/attempt-3");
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

test("a capture is zipped with its stamp pictures, and one made before them still is", async () => {
  const metadata = await loadMetadata(folder, resolveCar("Ford Mustang GT3"));
  const { record } = planViews()[0]!;
  metadata.views.push(record);
  for (const name of PAINT_NAMES) await Bun.write(join(folder, record.view, `${name}.png`), name);
  const save = (stamps?: boolean) => Bun.write(join(folder, "metadata.json"), JSON.stringify({ ...metadata, stamps }));
  const zipped = async () =>
    Object.keys(unzipSync(await Bun.file(await packageCapture(folder, "car", folder, "1")).bytes()));

  await save(true);
  await expect(zipped()).rejects.toThrow("white-stamps.png");
  for (const name of STAMP_NAMES) await Bun.write(join(folder, record.view, `${name}.png`), name);
  expect(await zipped()).toContain(`car/${record.view}/black-name.png`);

  await rm(join(folder, record.view, "white-stamps.png"));
  await save(undefined);
  expect((await loadMetadata(folder, resolveCar("Ford Mustang GT3"))).stamps).toBeUndefined();
  expect(await zipped()).not.toContain(`car/${record.view}/black-name.png`);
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

test("a failed capture restores both spec files without letting iRacing regenerate the temporary MIP", async () => {
  const directory = join(folder, "car");
  await mkdir(directory);
  const tga = Bun.file(join(directory, "car_spec_7.tga"));
  const mip = Bun.file(join(directory, "car_spec_7.mip"));
  await Bun.write(tga, "source");
  await Bun.write(mip, "finish");
  const paint = join(folder, "white.tga");
  const spec = join(folder, "neutral.mip");
  await Bun.write(paint, "white");
  await Bun.write(spec, "neutral");
  const run = withCapturePaint({ root: folder, paintDir: "car", customer: "7" }, paint, spec, async () => {
    expect(await tga.exists()).toBe(false);
    expect(await mip.text()).toBe("neutral");
    throw new Error("lost the window");
  });
  await expect(run).rejects.toThrow("lost the window");
  expect(await tga.text()).toBe("source");
  expect(await mip.text()).toBe("finish");
  expect((await readdir(directory)).sort()).toEqual(["car_spec_7.mip", "car_spec_7.tga"]);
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

test("a queue goes on after a failed car", async () => {
  watchForStop(() => false);
  const cars = ["Ford Mustang GT3", "porsche992rgt3"].map(resolveCar);
  const { done, failed } = await captureBatch(cars, async (car) => {
    if (car === cars[0]) throw new Error("covered");
    return car.paintDir;
  });
  expect(done).toEqual([[cars[1]!, "porsche992rgt3"]]);
  expect(failed.map(([car, error]) => [car, error.message])).toEqual([[cars[0]!, "covered"]]);
});

test("stopping ends a queue, even when the stop was swallowed in cleanup", async () => {
  const cars = ["Ford Mustang GT3", "porsche992rgt3"].map(resolveCar);
  for (const swallow of [false, true]) {
    watchForStop(() => true);
    let started = 0;
    const run = captureBatch(cars, async () => {
      started++;
      await sleep(0).catch((error) => {
        if (!swallow) throw error;
      });
    });
    await expect(run).rejects.toThrow(Interrupted);
    expect(started).toBe(1);
  }
  watchForStop(() => false);
});
