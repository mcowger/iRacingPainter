import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Layer, writePsdUint8Array } from "ag-psd";
import { encode } from "fast-png";
import { zipSync } from "fflate";
import { changeLayer, listLayers, previewLayer } from "../src/ai/layers.ts";
import { decodeImage } from "../src/core/image.ts";
import { check, encodeTga, paintSheet, specSheet } from "../src/livery/build.ts";
import * as lib from "../src/livery/lib.ts";
import { alphaPlane, darkParts, over, Template, templatePsd } from "../src/livery/template.ts";
import { SHEET } from "../src/livery/types.ts";
import { runDesign } from "../src/livery/worker.ts";

const folder = mkdtempSync(join(tmpdir(), "irpaint-livery-test-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const fixture = join(folder, "car.ts");
await Bun.write(
  fixture,
  `export const load = () => ({
  car: { count: 2, x: [0, 1], y: [0, 0] },
  layers: { names: ["a"], solid: () => new Uint8Array(4) },
});`,
);

let designs = 0;
async function run(source: string, options: { signal?: AbortSignal; timeout?: number } = {}) {
  const design = join(folder, `design${designs++}.ts`);
  await Bun.write(design, source);
  return runDesign({ design, car: { module: fixture }, ...options });
}

const returning = (paint: string) => run(`export const CARBON = [1, 2, 3];\nexport default () => (${paint});`);

describe("design worker", () => {
  test("returns the arrays, spreads single values and keeps the log", async () => {
    const out = await run(`export const CARBON: [number, number, number] = [1, 2, 3];
export default async function (car: any, lib: any) {
  console.log("hello", lib.layers[0]);
  return { colour: lib.fill(car.count, [9, 8, 7]), metallic: 5, rough: [1, 2] };
}`);
    expect([...out.colour]).toEqual([9, 8, 7, 9, 8, 7]);
    expect([...out.metallic]).toEqual([5, 5]);
    expect([...out.rough]).toEqual([1, 2]);
    expect(out.carbon).toEqual([1, 2, 3]);
    expect(out.log).toContain("hello a");
  });

  test("reports errors with the design's line number", async () => {
    await expect(
      run(`export const CARBON = [0, 0, 0];
export default function () {
  const nothing: any = undefined;
  return nothing.colour;
}`),
    ).rejects.toThrow(/design\d+\.ts:[34]:\d+/);
    await expect(run("export const CARBON = [0, 0, 0];\nexport default (")).rejects.toThrow(/design\d+\.ts:\d+/);
  });

  test("rejects bad arrays", async () => {
    await expect(returning("{ colour: [1, 2, 3], metallic: 0, rough: 0 }")).rejects.toThrow("needs 6");
    await expect(returning("{ colour: [1, 2, 3, 4, 5, NaN], metallic: 0, rough: 0 }")).rejects.toThrow("colour[5]");
    await expect(returning("{ colour: new Float32Array(6), metallic: 0 }")).rejects.toThrow("rough must be");
  });

  // Real timers: what is stopped is another process.
  test("stops a design that does not finish, on timeout and on abort", async () => {
    const forever = "export const CARBON = [0, 0, 0];\nexport default () => { for (;;); };";
    await expect(run(forever, { timeout: 500 })).rejects.toThrow("did not finish");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    await expect(run(forever, { signal: controller.signal })).rejects.toThrow("abort");
  });
});

test("layer edits, hidden previews and order affect only the intended paint", async () => {
  const design = join(folder, "design.ts");
  const build = (path: string) => runDesign({ design: path, car: { module: fixture } });
  const base = { name: "base", source: "return {colour:[20,40,60],rough:20};", locked: true };
  const stripe = { name: "stripe", source: "return {colour:[100,100,100], alpha: new Float32Array([0.5,0])};" };
  await Promise.all([changeLayer(folder, "add", base), changeLayer(folder, "add", { ...stripe, visible: false })]);
  await expect(changeLayer(folder, "add", stripe)).rejects.toThrow("already exists");
  await expect(changeLayer(folder, "set", { name: "base", locked: false, index: 1 })).rejects.toThrow("locked");
  await expect(changeLayer(folder, "set", { name: "stripe", index: 2 })).rejects.toThrow("index");
  await expect(changeLayer(folder, "set", { name: "stripe", opacity: 2 })).rejects.toThrow();
  const solo = await previewLayer(folder, "stripe", build);
  expect([...solo.colour]).toEqual([114, 114, 114, 128, 128, 128]);
  expect([...(await build(design)).colour]).toEqual([20, 40, 60, 20, 40, 60]);
  await changeLayer(folder, "set", { name: "stripe", visible: true, opacity: 0.5 });
  expect([...(await build(design)).colour]).toEqual([40, 55, 70, 20, 40, 60]);
  await changeLayer(folder, "set", { name: "stripe", index: 0 });
  expect([...(await build(design)).colour]).toEqual([20, 40, 60, 20, 40, 60]);
  expect(await listLayers(folder, "base")).toMatchObject({ ...base, index: 1 });
});

describe("lib.compose in a design", () => {
  const design = (layers: string) =>
    run(`export const CARBON = [1, 2, 3];
export default async function (car: any, lib: any) {
  return lib.compose(car, [${layers}]);
}`);
  const layer = (name: string, opacity: number, body: string) =>
    `{ name: "${name}", opacity: ${opacity}, paint: async (car: any, lib: any) => { ${body} } }`;

  test("blends the channels a layer has, bottom to top, at opacity * alpha", async () => {
    const out = await design(
      [
        layer("base", 1, "return { colour: [200, 100, 0], metallic: 100 };"),
        layer(
          "top",
          0.5,
          "return { colour: lib.fill(car.count, [0, 0, 200]), alpha: new Float32Array([1, 0]), rough: 0 };",
        ),
        layer("off", 0, 'throw new Error("not painted");'),
      ].join(","),
    );
    expect([...out.colour]).toEqual([100, 50, 100, 200, 100, 0]);
    expect([...out.metallic]).toEqual([100, 100]);
    expect([...out.rough]).toEqual([64, 128]);
  });

  test("names the layer and the place of a failure", async () => {
    await expect(design(layer("stripe", 1, 'throw new Error("boom");'))).rejects.toThrow(
      /layer "stripe": boom[\s\S]*design\d+\.ts:\d+/,
    );
    await expect(design(layer("stripe", 1, "return { alpha: 2 };"))).rejects.toThrow('layer "stripe": alpha is 2');
    await expect(design(layer("stripe", 1, "return { rough: new Float32Array(3) };"))).rejects.toThrow(
      'layer "stripe": rough has 3 values',
    );
    await expect(design(layer("stripe", 1, "return { colour: [0, NaN, 0] };"))).rejects.toThrow(
      'layer "stripe": colour[1] is not a finite number',
    );
  });
});

describe("lib", () => {
  test("span and lay", () => {
    expect(lib.span(0.5, 0, 1)).toBe(1);
    expect(lib.span(2, 0, 1)).toBe(0);
    const colour = lib.fill(2, [0, 0, 0]);
    lib.lay(colour, [0.5, 0], [200, 100, 50]);
    expect(() => lib.lay(colour, 0.5 as never, [0, 0, 0])).toThrow("whole car");
    expect([...colour]).toEqual([100, 50, 25, 0, 0, 0]);
  });

  test("noise is repeatable, in range and depends on the seed", () => {
    const points = Float32Array.from({ length: 300 }, (_, i) => Math.sin(i) * 2);
    const a = lib.fbm(points, 5, 1);
    expect(lib.fbm(points, 5, 1)).toEqual(a);
    expect(lib.fbm(points, 5, 2)).not.toEqual(a);
    expect(a.every((x) => x >= 0 && x <= 1.05)).toBe(true);
  });

  test("shapes are drawn in car units, sampled and blurred", () => {
    const sheet = lib.sheet([-1, -1], [1, 1], 0.02);
    lib.polygon(sheet, [
      [-0.5, -0.5],
      [0.5, -0.5],
      [0.5, 0.5],
      [-0.5, 0.5],
    ]);
    lib.line(
      sheet,
      [
        [-0.9, 0.8],
        [0, 0.8],
        [0.9, 0.8],
      ],
      0.1,
    );
    lib.disc(sheet, [0.8, -0.8], 0.1);
    const at = (s: lib.Sheet) => [...lib.sample(s, [0, 0.8, 0, 0.8], [0, -0.8, 0.8, 0])];
    expect(at(sheet)).toEqual([1, 1, 1, 0]);
    const soft = lib.blur(sheet, 0.1);
    expect(soft.data.reduce((a, b) => a + b)).toBeCloseTo(
      sheet.data.reduce((a, b) => a + b),
      0,
    );
    expect(lib.sample(soft, [0.55], [0])[0]).toBeGreaterThan(0.1);
  });

  test("nearest agrees with a full search", () => {
    const random = lib.random(3);
    const points = Float32Array.from({ length: 600 }, random.random);
    const queries = Float32Array.from({ length: 60 }, random.random);
    const { distance, index } = lib.nearest(points).query(queries, 3, 0.2);
    for (let q = 0; q < 20; q++) {
      const all = Array.from({ length: 200 }, (_, n) => [
        Math.hypot(...[0, 1, 2].map((c) => points[n * 3 + c] - queries[q * 3 + c])),
        n,
      ])
        .filter(([d]) => d < 0.2)
        .sort((a, b) => a[0] - b[0]);
      for (let k = 0; k < 3; k++) {
        expect(index[q * 3 + k]).toBe(all[k]?.[1] ?? -1);
        if (all[k]) expect(distance[q * 3 + k]).toBeCloseTo(all[k][0], 5);
      }
    }
  });

  test("images keep their alpha", async () => {
    // A red pixel beside a clear one.
    const picture = await lib.decodePicture(
      encode({ width: 2, height: 1, channels: 4, depth: 8, data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 0]) }),
    );
    expect([picture.width, picture.height]).toEqual([2, 1]);
    const out = lib.sampleImage(picture, [0.25, 0.75, 2], [0.5, 0.5, 0.5]);
    expect([...out]).toEqual([255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0]);
  });
});

test("TGA output reads back", async () => {
  const image = { width: 2, height: 2, data: Uint8Array.from({ length: 12 }, (_, i) => i * 20) };
  expect(await decodeImage(encodeTga(image))).toEqual(image);
});

/** A layer of one colour. */
function layer(name: string, [left, top, width, height]: number[], rgba: number[], hidden = false): Layer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = rgba[i % 4];
  return { name, left, top, imageData: { width, height, data }, hidden };
}

function template(): Uint8Array {
  const dot = [0, 0, 1, 1];
  return writePsdUint8Array({
    width: SHEET,
    height: SHEET,
    children: [
      {
        name: "Paintable Area",
        children: [
          layer("Base", dot, [255, 255, 255, 255]),
          layer("Pitbox", [10, 0, 4, 4], [200, 0, 0, 255]),
          layer("Carbon Fiber", [20, 0, 4, 4], [30, 30, 30, 255], true),
          layer("Series Decals", [30, 0, 4, 4], [10, 10, 10, 255]),
          layer("Stickers Decals", [40, 0, 4, 4], [250, 250, 250, 255]),
          layer("Arrow Decals", [50, 0, 4, 4], [0, 0, 0, 255]),
        ],
      },
      {
        name: "Turn Off Before Exporting TGA",
        children: [
          layer("Mask", [0, 0, 8, 2], [0, 0, 0, 255]),
          layer("Wire", dot, [255, 255, 255, 255]),
          layer("Number Blocks", [100, 100, 2, 2], [255, 0, 0, 255]),
        ],
      },
      {
        name: "Custom Spec Map",
        children: [
          {
            name: "Blue Clear Coat",
            children: [
              layer("Base", dot, [0, 0, 80, 255]),
              layer("Parts", dot, [0, 0, 1, 255]),
              layer("Other", dot, [0, 0, 2, 255]),
            ],
          },
        ],
      },
    ],
  });
}

describe("template", () => {
  const psd = new Template(template());
  const painted = () => {
    const canvas = new Uint8Array(SHEET * SHEET * 4);
    for (const part of psd.trim()) over(canvas, part);
    return (x: number) => canvas[x * 4 + 3];
  };

  test("trim keeps visible pit box and dark decal parts only", () => {
    const alpha = painted();
    expect([10, 30].map(alpha)).toEqual([255, 255]);
    expect([0, 20, 40, 50].map(alpha)).toEqual([0, 0, 0, 0]);
  });

  test("finds guides, number layer and spec parts by role", () => {
    expect(psd.paintable()[0]).toBe(0);
    expect(psd.paintable()[9]).toBe(1);
    expect(psd.numberLayer()![100 * SHEET + 101]).toBe(1);
    const { base, parts } = psd.spec("blue");
    expect(base.data[2]).toBe(80);
    expect(parts.map((p) => p.data[2])).toEqual([1]);
    expect(alphaPlane(psd.image("Paintable Area/Pitbox"))[13]).toBe(255);
  });

  test("dark parts are judged piece by piece", () => {
    const data = new Uint8Array([0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
    const out = darkParts({ left: 0, top: 0, width: 3, height: 1, data });
    expect([out.data[3], out.data[11]]).toEqual([255, 0]);
  });

  test("downloads once for concurrent builds", async () => {
    const zip = zipSync({ "Car/car.psd": new Uint8Array([1, 2, 3]), "__MACOSX/car.psd": new Uint8Array([4]) });
    const asked: string[] = [];
    const fetcher = async (url: string) => {
      asked.push(url);
      if (url.endsWith(".zip")) return new Response(zip);
      return new Response(`<a href="https://cdn.test/t.zip"><img src="/assets/cars/templates/mycar/x.png"></a>`);
    };
    const [a, b] = await Promise.all([1, 2].map(() => templatePsd("mycar", folder, fetcher)));
    expect(a).toBe(b);
    expect([...(await Bun.file(a).bytes())]).toEqual([1, 2, 3]);
    expect(await templatePsd("mycar", folder, fetcher)).toBe(a);
    expect(asked.length).toBe(2);
    await expect(templatePsd("other", folder, fetcher)).rejects.toThrow("no template for other");
  });
});

describe("composition", () => {
  const car = { count: 2, x: new Int32Array([0, 1]), y: new Int32Array([0, 0]) };
  const design = {
    count: 2,
    colour: new Float32Array([300, -5, 10.9, 1, 2, 3]),
    metallic: new Float32Array([200, 201]),
    rough: new Float32Array([40, 41]),
    carbon: {},
    log: "",
  };
  const dot = (left: number, rgba: number[]) => ({ left, top: 0, width: 1, height: 1, data: new Uint8Array(rgba) });

  test("the paint is the design on the car, clamped, with the trim over it", () => {
    const paint = paintSheet(car, design as Parameters<typeof paintSheet>[1], [dot(1, [9, 8, 7, 255])]);
    expect([...paint.subarray(0, 8)]).toEqual([255, 0, 10, 255, 9, 8, 7, 255]);
  });

  test("the spec map has metallic, roughness and the template's clear coat in that order", () => {
    const spec = specSheet(car, design as Parameters<typeof paintSheet>[1], {
      spec: (channel) => ({
        base: dot(0, [80, 80, 80, 255]),
        parts: channel === "green|rough" ? [dot(1, [7, 7, 7, 255])] : [],
      }),
    });
    expect([...spec.data.subarray(0, 9)]).toEqual([200, 40, 80, 201, 7, 0, 0, 100, 0]);
  });

  test("counts paintable texels without a position and compares mirrored ones", () => {
    const texels = SHEET * SHEET;
    const onMesh = new Uint8Array(texels),
      paintable = new Uint8Array(texels),
      covered = new Uint8Array(texels);
    const pos = new Float32Array(texels * 3),
      data = new Uint8Array(texels * 3);
    onMesh.set([1, 1]);
    pos.set([0, 0.5, 0, 0, -0.5, 0]);
    paintable.set([1, 1, 1]);
    covered.set([1, 1]);
    data.set([30, 30, 30, 0, 0, 0]);
    const report = check({ onMesh, pos } as Parameters<typeof check>[0], { covered }, paintable, {
      width: SHEET,
      height: SHEET,
      data,
    });
    expect(report).toEqual({ paintable: 3, missed: 1, mirror: { pairs: 1, median: 30, mean: 30, p90: 30 } });
  });
});
