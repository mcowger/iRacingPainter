/** Tests that need dist/cars.irpack are skipped without it. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encode } from "fast-png";
import { filter, HEADER_BYTES, type PackIndex, unfilter } from "../src/core/format.ts";
import { decodeImage } from "../src/core/image.ts";
import { Pack } from "../src/core/pack.ts";
import type { CarEntry, ViewEntry } from "../src/core/format.ts";
import { nearestViews } from "../src/core/scene.ts";
import { adjacentView } from "../src/core/presets.ts";

const data = join(import.meta.dir, "../../dist/cars.irpack");
const cli = join(import.meta.dir, "../src/cli/main.ts");
const scratch = mkdtempSync(join(tmpdir(), "irpaint-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** An uncompressed 24-bit TGA of one color, stored bottom row first. */
function tga(size: number, [r, g, b]: number[]): Uint8Array {
  const bytes = new Uint8Array(18 + size * size * 3);
  bytes[2] = 2;
  new DataView(bytes.buffer).setUint16(12, size, true);
  new DataView(bytes.buffer).setUint16(14, size, true);
  bytes[16] = 24;
  for (let i = 0; i < size * size; i++) bytes.set([b, g, r], 18 + i * 3);
  return bytes;
}

test("interpolation waits for the nearest captures and weights them independently of the cache", () => {
  const car = { views: [0, 0.2, 0.4, 0.6, 0.8, 3].map((a) => ({ center: [Math.cos(a), Math.sin(a), 0] })) } as CarEntry;
  const center = [1, 0, 0];
  const cached = new Set(car.views.slice(1));
  expect(nearestViews(car, center, (view) => cached.has(view))).toEqual([]);
  cached.add(car.views[0]);
  cached.delete(car.views[4]);
  const weights = nearestViews(car, center, (view) => cached.has(view));
  expect(weights.map(({ view }) => view)).toEqual([0, 1, 2, 3]);
  expect(weights).toEqual(nearestViews(car, center));
});

test("filtering round-trips", () => {
  const values = new Uint16Array([1, 65535, 3, 2, 500, 40000, 0, 9]);
  for (const delta of [0, 1, 2]) {
    const stored = filter(new Uint8Array(values.buffer), "u16", delta);
    expect(unfilter(stored, "u16", delta)).toEqual(values);
  }
});

test("TGA and PNG decode to the same RGB, dropping alpha", async () => {
  const png = encode({
    width: 4,
    height: 4,
    channels: 4,
    depth: 8,
    data: new Uint8Array(64).map((_, i) => [200, 100, 50, 0][i % 4]),
  });
  const fromTga = await decodeImage(tga(4, [200, 100, 50]));
  expect(fromTga).toEqual(await decodeImage(png));
  expect([...fromTga.data.slice(0, 3)]).toEqual([200, 100, 50]);
});

describe.skipIf(!existsSync(data))("with the data file", () => {
  const paint = join(scratch, "porsche963gtp", "car_1.tga");
  beforeAll(() => {
    mkdirSync(join(scratch, "porsche963gtp"));
    writeFileSync(paint, tga(64, [220, 30, 30]));
  });

  const spawn = async (args: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn(["bun", cli, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };
  const run = (...args: string[]) => spawn([...args, "--data", data]);

  test("--detailed reads the detailed data file, and fails without it", async () => {
    // Any data file will do: this checks which one is opened.
    const found = await spawn(["views", "-c", "963", "--detailed", "--json"], {
      IRPAINT_DATA: "/missing",
      IRPAINT_DETAILED_DATA: data,
    });
    expect(found.code).toBe(0);
    const missing = await spawn(["views", "-c", "963", "--detailed", "--json"], {
      IRPAINT_DATA: data,
      IRPAINT_DETAILED_DATA: "/missing",
    });
    expect(missing.code).toBe(1);
    expect((await run("cars", "--detailed")).code).toBe(2);
  }, 30_000);

  test("detailed captures are used by default for the cars they have", async () => {
    // An index without blobs is enough to list views. One view fewer shows which file was read.
    const source = Buffer.from(await Bun.file(data).bytes());
    const index = JSON.parse(
      Bun.zstdDecompressSync(source.subarray(HEADER_BYTES, HEADER_BYTES + source.readUInt32LE(8))).toString(),
    ) as PackIndex;
    const [car, absent] = index.cars;
    const regular = car.views.length;
    const encoded = Bun.zstdCompressSync(
      JSON.stringify({ ...index, cars: [{ ...car, views: car.views.slice(0, -1) }] }),
    );
    const header = Buffer.from(source.subarray(0, HEADER_BYTES));
    header.writeUInt32LE(encoded.length, 8);
    const partial = join(scratch, "partial.irpack");
    writeFileSync(partial, Buffer.concat([header, encoded]));
    const broken = join(scratch, "broken.irpack");
    writeFileSync(broken, "not a data file");

    const views = async (id: string, detailed: string, ...args: string[]) => {
      const { stdout, code } = await spawn(["views", "-c", id, "--json", ...args], {
        IRPAINT_DATA: data,
        IRPAINT_DETAILED_DATA: detailed,
      });
      expect(code).toBe(0);
      const result = JSON.parse(stdout);
      return { count: result.views.length, warnings: result.warnings.length };
    };
    expect(await views(car.id, partial)).toEqual({ count: regular - 1, warnings: 0 });
    expect(await views(car.id, partial, "--no-detailed")).toEqual({ count: regular, warnings: 0 });
    expect(await views(car.id, partial, "--data", data)).toEqual({ count: regular, warnings: 0 });
    expect(await views(absent.id, partial)).toEqual({ count: absent.views.length, warnings: 0 });
    expect(await views(car.id, broken)).toEqual({ count: regular, warnings: 1 });
    // A car newer than the car data is there once the detailed captures have it.
    const newer = await spawn(["views", "-c", absent.id, "--json"], {
      IRPAINT_DATA: partial,
      IRPAINT_DETAILED_DATA: data,
    });
    expect(newer.code).toBe(0);
    expect(JSON.parse(newer.stdout).views.length).toBe(absent.views.length);
    expect((await spawn(["cars", "--detailed", "--no-detailed"])).code).toBe(2);
  }, 30_000);

  test("renders several golden views, inferring the car from the folder", async () => {
    const out = join(scratch, "shot.jpg");
    const { stdout, code } = await run("render", paint, "-v", "front", "-v", "rear", "-o", out, "-w", "380", "--json");
    expect(code).toBe(0);
    const result = JSON.parse(stdout);
    expect(result.car).toBe("porsche963gtp");
    expect(result.images.map((i: { output: string }) => i.output)).toEqual([
      join(scratch, "shot-front.jpg"),
      join(scratch, "shot-rear.jpg"),
    ]);
    const image = await decodeImage(await Bun.file(result.images[0].output).bytes());
    expect([image.width, image.height]).toEqual([380, 147]);
    let red = 0;
    for (let i = 0; i < image.data.length; i += 3) if (image.data[i] > 100 && image.data[i + 1] < 60) red++;
    expect(red).toBeGreaterThan(1000);
  }, 30_000);

  test("zooms into a golden view and a free angle", async () => {
    const reds = async (...args: string[]) => {
      const out = join(scratch, "zoom.png");
      expect((await run("render", paint, ...args, "-w", "380", "-o", out)).code).toBe(0);
      const image = await decodeImage(await Bun.file(out).bytes());
      expect(image.width).toBe(380);
      let red = 0;
      for (let i = 0; i < image.data.length; i += 3) if (image.data[i] > 100 && image.data[i + 1] < 60) red++;
      return red;
    };
    for (const angle of [
      ["-v", "right"],
      ["-a", "90"],
    ])
      expect(await reds(...angle, "-z", "2")).toBeGreaterThan(2 * (await reds(...angle)));
    // The top left corner of the frame is empty backdrop, so there is no paint to see there.
    expect(await reds("-v", "right", "-z", "4", "-f", "0,0")).toBe(0);
    expect((await run("render", paint, "-f", "0.2,0.2")).code).toBe(2);
    expect((await run("render", paint, "-z", "2", "-f", "0.2")).code).toBe(2);
    expect((await run("render", paint, "--sheet", "-z", "2")).code).toBe(2);
    expect((await run("render", paint, "-z", "9")).code).toBe(2);
  }, 60_000);

  test("renders a contact sheet", async () => {
    const out = join(scratch, "sheet.png");
    const { stdout, code } = await run("render", paint, "--sheet", "-w", "600", "-o", out, "--json");
    expect(code).toBe(0);
    expect(JSON.parse(stdout).tiles).toHaveLength(8);
    const image = await decodeImage(await Bun.file(out).bytes());
    expect([image.width, image.height]).toEqual([600, 606]);
  }, 60_000);

  test("puts the car in a background, and rejects unknown ones", async () => {
    const out = join(scratch, "placed.png");
    for (const angle of [
      ["-v", "front"],
      ["-a", "30"],
    ]) {
      const render = async (extra: string[]) => {
        expect((await run("render", paint, ...angle, ...extra, "-w", "380", "-o", out)).code).toBe(0);
        return (await decodeImage(await Bun.file(out).bytes())).data.slice(0, 380 * 3);
      };
      const plain = await render([]);
      expect(await render(["-b", "hangar"])).not.toEqual(plain);
    }
    const unknown = await run("render", paint, "-b", "moon");
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("garage, hangar, warehouse");
  }, 60_000);

  test("renders a free angle", async () => {
    const out = join(scratch, "free.png");
    const { code } = await run("render", paint, "-a", "30", "-e", "20", "-w", "475", "-o", out);
    expect(code).toBe(0);
    expect((await decodeImage(await Bun.file(out).bytes())).width).toBe(475);
  }, 60_000);

  test("reports usage errors with exit code 2 and others with 1", async () => {
    expect((await run("render", paint, "-a", "10", "-v", "front")).code).toBe(2);
    expect((await run("render", paint, "-e", "95")).code).toBe(2);
    const unknown = await run("render", paint, "-c", "porsche", "--json");
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.stderr).error).toContain("ambiguous car");
  }, 30_000);

  const served = () =>
    Bun.serve({
      port: 0,
      fetch: (request) => new Response(request.url.endsWith("/cars.irpack") ? Bun.file(data) : "not a data file"),
    });

  const full = join(import.meta.dir, "../../captures/cars-full.irpack");
  test.skipIf(!existsSync(full) || !existsSync(data))(
    "the detailed captures hold the same cars as the data file",
    () => {
      const ids = (path: string) => {
        const pack = Pack.open(path);
        const found = pack.cars.map((car) => car.info.id);
        pack.close();
        return found;
      };
      expect(ids(full)).toEqual(ids(data));
    },
  );

  test("download writes the data file, and keeps nothing else", async () => {
    using host = served();
    const good = join(scratch, "downloaded", "cars.irpack");
    const env = { IRPAINT_DATA_URL: `${host.url}cars.irpack` };
    expect((await spawn(["download", "--data", good], env)).code).toBe(0);
    expect(Bun.file(good).size).toBe(Bun.file(data).size);
    const bad = join(scratch, "bad", "cars.irpack");
    const failed = await spawn(["download", "--data", bad], { IRPAINT_DATA_URL: `${host.url}other` });
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("not an .irpack file");
    expect(readdirSync(join(scratch, "bad"))).toEqual([]);
  }, 30_000);

  test("download puts the data in the user's data folder, where it is then found", async () => {
    using host = served();
    const home = join(scratch, "profile");
    const env = {
      IRPAINT_DATA_URL: `${host.url}cars.irpack`,
      IRPAINT_DATA: "",
      XDG_DATA_HOME: home,
      LOCALAPPDATA: home,
    };
    expect((await spawn(["download"], env)).code).toBe(0);
    expect(Bun.file(join(home, "irpaint", "cars.irpack")).size).toBe(Bun.file(data).size);
    // A damaged file there must be the one that gets read, ahead of dist/.
    writeFileSync(join(home, "irpaint", "cars.irpack"), "damaged");
    expect((await spawn(["cars"], env)).stderr).toContain("not an .irpack file");
  }, 30_000);

  test("a server without data offers to download it", async () => {
    using host = served();
    const child = Bun.spawn(["bun", cli, "--web", "--data", join(scratch, "later", "cars.irpack"), "--port", "0"], {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, IRPAINT_DATA_URL: `${host.url}cars.irpack` },
    });
    try {
      const { value } = await child.stdout.getReader().read();
      const origin = new TextDecoder().decode(value).match(/http:\/\/[\d.]+:\d+/)![0];
      expect((await fetch(`${origin}/api/ai/mcp`, { method: "POST" })).status).toBe(404);
      const listing = async () => (await fetch(`${origin}/api/cars`)).json();
      expect((await listing()).missing.url).toBe(`${host.url}cars.irpack`);
      expect((await fetch(`${origin}/api/download`, { method: "POST" })).status).toBe(403);
      const done = await fetch(`${origin}/api/download`, { method: "POST", headers: { "x-irpaint": "1" } });
      expect(done.status).toBe(200);
      const after = await listing();
      expect(after.missing).toBeUndefined();
      expect(after.cars.length).toBeGreaterThan(0);
    } finally {
      child.kill();
    }
  }, 30_000);

  test("offers an update when the published data differs, and installs it", async () => {
    const published = await Bun.file(data).bytes();
    const sum = new Bun.CryptoHasher("sha256").update(published).digest("hex");
    const release = Bun.serve({
      port: 0,
      fetch: (request) => new Response(request.url.endsWith("/SHA256SUMS") ? `${sum}  cars.irpack\n` : published),
    });
    const local = join(scratch, "old", "cars.irpack");
    mkdirSync(dirname(local));
    // Trailing bytes leave the file readable but different from the published one.
    writeFileSync(local, Buffer.concat([published, Buffer.from("old")]));
    const child = Bun.spawn(["bun", cli, "--web", "--root", scratch, "--data", local, "--port", "0"], {
      stdout: "pipe",
      stderr: "inherit",
      env: {
        ...process.env,
        IRPAINT_DATA_URL: `${release.url}cars.irpack`,
        GH_TOKEN: "",
        GITHUB_TOKEN: "",
        GH_CONFIG_DIR: scratch,
      },
    });
    try {
      const { value } = await child.stdout.getReader().read();
      const origin = new TextDecoder().decode(value).match(/http:\/\/[\d.]+:\d+/)![0];
      const updates = async () => (await fetch(`${origin}/api/updates`)).json();
      expect(await updates()).toEqual({ data: true, detailed: null });
      // The file alone being writable is not enough: a download is renamed into its folder.
      chmodSync(dirname(local), 0o555);
      expect((await updates()).data).toBe(false);
      chmodSync(dirname(local), 0o755);
      chmodSync(local, 0o444);
      expect((await updates()).data).toBe(false);
      chmodSync(local, 0o644);
      const done = await fetch(`${origin}/api/download?which=data`, { method: "POST", headers: { "x-irpaint": "1" } });
      expect(done.status).toBe(200);
      expect(await Bun.file(local).bytes()).toEqual(published);
      expect((await updates()).data).toBe(false);
      const { cars } = await (await fetch(`${origin}/api/cars`)).json();
      expect((await fetch(`${origin}/api/car/${cars[0].id}/geometry`)).status).toBe(200);
    } finally {
      child.kill();
      release.stop(true);
    }
  }, 60_000);

  test("a separate uploads folder can be browsed and opened", async () => {
    const [root, kept] = [join(scratch, "read"), join(scratch, "kept")];
    mkdirSync(root);
    const child = Bun.spawn(["bun", cli, "--web", "--root", root, "--uploads", kept, "--data", data, "--port", "0"], {
      stdout: "pipe",
      stderr: "inherit",
    });
    try {
      const { value } = await child.stdout.getReader().read();
      const origin = new TextDecoder().decode(value).match(/http:\/\/[\d.]+:\d+/)![0];
      const saved = await fetch(`${origin}/api/save?car=porsche963gtp&name=mine.tga`, {
        method: "POST",
        headers: { "x-irpaint": "1" },
        body: tga(8, [1, 2, 3]) as Uint8Array<ArrayBuffer>,
      });
      const { path } = await saved.json();
      expect(path).toBe(join(realpathSync(kept), "porsche963gtp", "mine.tga"));
      expect((await fetch(`${origin}/api/paint?path=${encodeURIComponent(path)}`)).status).toBe(200);
      const { entries } = await (await fetch(`${origin}/api/browse`)).json();
      expect(entries.map((e: { path: string }) => e.path)).toEqual([realpathSync(root), realpathSync(kept)]);
    } finally {
      child.kill();
    }
  }, 30_000);

  describe("server", () => {
    let child: Bun.Subprocess<"ignore", "pipe", "inherit">;
    let origin: string;
    const root = join(scratch, "root");

    beforeAll(async () => {
      mkdirSync(root);
      writeFileSync(join(root, "ok.tga"), tga(8, [1, 2, 3]));
      writeFileSync(join(root, "notes.txt"), "private");
      writeFileSync(join(scratch, "outside.tga"), tga(8, [1, 2, 3]));
      symlinkSync(join(scratch, "outside.tga"), join(root, "link.tga"));
      child = Bun.spawn(["bun", cli, "--web", "--root", root, "--data", data, "--detailed-data", data, "--port", "0"], {
        stdout: "pipe",
        stderr: "inherit",
      });
      const { value } = await child.stdout.getReader().read();
      origin = new TextDecoder().decode(value).match(/http:\/\/[\d.]+:\d+/)![0];
    });
    afterAll(() => child.kill());

    const paintStatus = async (path: string) =>
      (await fetch(`${origin}/api/paint?path=${encodeURIComponent(path)}`)).status;

    test("serves paints inside the root only", async () => {
      expect(await paintStatus(join(root, "ok.tga"))).toBe(200);
      expect(await paintStatus("ok.tga")).toBe(200);
      expect(await paintStatus("../outside.tga")).toBe(404);
      expect(await paintStatus(join(scratch, "outside.tga"))).toBe(404);
      expect(await paintStatus(join(root, "link.tga"))).toBe(404);
      expect(await paintStatus(join(root, "notes.txt"))).toBe(400);
      expect((await fetch(`${origin}/api/browse?dir=${encodeURIComponent(scratch)}`)).status).toBe(404);
    });

    test("narrows car folders to the selected car", async () => {
      const paints = join(root, "paints");
      for (const name of ["audir18", "porsche963gtp", "custom"]) mkdirSync(join(paints, name), { recursive: true });
      const names = async (query: Record<string, string>) =>
        (await (await fetch(`${origin}/api/browse?${new URLSearchParams(query)}`)).json()).entries.map(
          (e: { name: string }) => e.name,
        );
      expect(await names({ dir: paints, car: "porsche963gtp" })).toEqual(["porsche963gtp"]);
      expect(await names({ dir: paints })).toEqual(["audir18", "custom", "porsche963gtp"]);
      // A folder with no car folders in it is never narrowed.
      mkdirSync(join(paints, "custom", "drafts"));
      expect(await names({ dir: join(paints, "custom"), car: "porsche963gtp" })).toEqual(["drafts"]);
      rmSync(paints, { recursive: true });
    });

    test("serves background panoramas", async () => {
      const found = await fetch(`${origin}/api/background/garage`);
      expect(found.headers.get("content-type")).toBe("image/jpeg");
      expect((await fetch(`${origin}/api/background/constructor`)).status).toBe(404);
    });

    test("serves the detailed cars separately", async () => {
      const { cars, detailed } = await (await fetch(`${origin}/api/cars`)).json();
      expect(detailed).toEqual(cars);
      expect((await fetch(`${origin}/api/detailed/${cars[0].id}/geometry`)).status).toBe(200);
      expect((await fetch(`${origin}/api/detailed/nothing/geometry`)).status).toBe(404);
    });

    test("rejects other Host names while bound to loopback", async () => {
      const response = await fetch(`${origin}/api/cars`, { headers: { host: "attacker.example" } });
      expect(response.status).toBe(403);
      expect((await fetch(`${origin}/api/cars`, { headers: { host: "web--main--app.localhost" } })).status).toBe(200);
    });

    test("decodes uploads and refuses bad ones", async () => {
      const good = await fetch(`${origin}/api/decode`, {
        method: "POST",
        body: tga(8, [9, 8, 7]) as Uint8Array<ArrayBuffer>,
      });
      expect(good.headers.get("x-width")).toBe("8");
      expect([...new Uint8Array(await good.arrayBuffer()).slice(0, 3)]).toEqual([9, 8, 7]);
      expect((await fetch(`${origin}/api/decode`, { method: "POST", body: "not an image" })).status).toBe(422);
    });

    const post = (
      query: Record<string, string>,
      body: Uint8Array | string,
      headers: Record<string, string> = { "x-irpaint": "1" },
    ) =>
      fetch(`${origin}/api/save?${new URLSearchParams(query)}`, {
        method: "POST",
        headers,
        body: body as Uint8Array<ArrayBuffer>,
      });
    const saving = { car: "porsche963gtp", name: "mine.tga" };

    test("saves an upload, and replaces it only when asked", async () => {
      const first = tga(8, [10, 20, 30]);
      expect((await post(saving, first, {})).status).toBe(403);
      const saved = await post(saving, first);
      expect(saved.status).toBe(200);
      const { path } = await saved.json();
      expect(path).toBe(join(realpathSync(root), "uploads", "porsche963gtp", "mine.tga"));
      expect(await paintStatus(path)).toBe(200);
      const second = tga(8, [40, 50, 60]);
      expect((await post(saving, second)).status).toBe(409);
      expect(await Bun.file(path).bytes()).toEqual(first as Uint8Array<ArrayBuffer>);
      expect((await post({ ...saving, replace: "1" }, second)).status).toBe(200);
      expect(await Bun.file(path).bytes()).toEqual(second as Uint8Array<ArrayBuffer>);
      expect(readdirSync(dirname(path))).toEqual(["mine.tga"]);
    });

    test("refuses to save outside the uploads folder, or what is not a paint", async () => {
      const paint = tga(8, [1, 1, 1]);
      for (const name of ["../escape.tga", "a/b.tga", ".hidden.tga", "notes.txt", ""])
        expect((await post({ ...saving, name }, paint)).status).toBe(400);
      expect((await post({ ...saving, car: ".." }, paint)).status).toBe(404);
      expect((await post(saving, "not an image")).status).toBe(422);
      mkdirSync(join(scratch, "elsewhere"));
      mkdirSync(join(root, "uploads"), { recursive: true });
      symlinkSync(join(scratch, "elsewhere"), join(root, "uploads", "dallarap217"));
      expect((await post({ ...saving, car: "dallarap217" }, paint)).status).toBe(403);
      expect(readdirSync(join(scratch, "elsewhere"))).toEqual([]);
    });

    test("deletes saved uploads only", async () => {
      const remove = async (path: string, headers: Record<string, string> = { "x-irpaint": "1" }) =>
        (await fetch(`${origin}/api/paint?path=${encodeURIComponent(path)}`, { method: "DELETE", headers })).status;
      const { path } = await (await post({ ...saving, name: "gone.tga" }, tga(8, [1, 1, 1]))).json();
      const listed = async (dir: string) =>
        (await (await fetch(`${origin}/api/browse?dir=${encodeURIComponent(dir)}`)).json()).entries;
      expect((await listed(dirname(path))).every((e: { deletable: boolean }) => e.deletable)).toBe(true);
      expect((await listed(root)).some((e: { deletable: boolean }) => e.deletable)).toBe(false);

      expect(await remove(path, {})).toBe(403);
      expect(await remove(join(root, "ok.tga"))).toBe(403);
      expect(await remove(join(root, "uploads", "..", "ok.tga"))).toBe(403);
      expect(await remove(join(scratch, "outside.tga"))).toBe(403);
      const link = join(dirname(path), "link.tga");
      symlinkSync(join(root, "ok.tga"), link);
      expect(await remove(link)).toBe(200);
      expect(await remove(path)).toBe(200);
      expect(await remove(path)).toBe(404);
      expect([path, link].map((p) => existsSync(p))).toEqual([false, false]);
      expect(existsSync(join(root, "ok.tga"))).toBe(true);
    });

    test("announces that a watched file changed", async () => {
      const path = join(root, "ok.tga");
      const abort = new AbortController();
      const response = await fetch(`${origin}/api/watch?path=${encodeURIComponent(path)}`, { signal: abort.signal });
      const reader = response.body!.getReader();
      await reader.read();
      writeFileSync(path, tga(16, [4, 5, 6]));
      let received = "";
      while (!received.includes("event: change")) received += new TextDecoder().decode((await reader.read()).value);
      abort.abort();
    }, 15_000);
  });
});

test("steps to neighbouring captured views, around a ring and between heights", () => {
  const view = (name: string, azimuth: number, elevation: number) => ({ name, azimuth, elevation }) as ViewEntry;
  const views = [
    view("orbit0_00", 0, 7),
    view("orbit0_01", 240, 7),
    view("orbit0_02", 120, 7),
    view("orbit1_00", 10, 50),
    view("orbit1_01", 190, 50),
  ];
  const next = (from: number, turn: number, climb: number) => adjacentView(views, views[from], turn, climb).name;
  expect([next(0, 1, 0), next(0, -1, 0), next(1, 1, 0)]).toEqual(["orbit0_02", "orbit0_01", "orbit0_00"]);
  expect([next(1, 0, 1), next(3, 0, -1)]).toEqual(["orbit1_01", "orbit0_00"]);
  expect([next(0, 0, -1), next(3, 0, 1)]).toEqual(["orbit0_00", "orbit1_00"]);
});
