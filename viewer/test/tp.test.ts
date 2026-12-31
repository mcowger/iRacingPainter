import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeImage, encodeImage } from "../src/core/image.ts";
import { HttpError } from "../src/web/http.ts";
import { extractSiteLogin, matchMake, saveTpCookie, uploadToMyPaints } from "../src/web/trading-paints.ts";

const data = join(import.meta.dir, "../../dist/cars.irpack");
const cli = join(import.meta.dir, "../src/cli/main.ts");
const scratch = mkdtempSync(join(tmpdir(), "irpaint-tp-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** An uncompressed 24-bit TGA of one color. */
function tga(size: number, [r, g, b]: number[]): Uint8Array {
  const bytes = new Uint8Array(18 + size * size * 3);
  bytes[2] = 2;
  new DataView(bytes.buffer).setUint16(12, size, true);
  new DataView(bytes.buffer).setUint16(14, size, true);
  bytes[16] = 24;
  for (let i = 0; i < size * size; i++) bytes.set([b, g, r], 18 + i * 3);
  return bytes;
}

const COOKIE_VALUE = "usr%3D820462%26hash%3D%242y%2414%24fakehash";

test("extractSiteLogin reads bare values, cookie pairs and Cookie headers", () => {
  expect(extractSiteLogin(COOKIE_VALUE)).toEqual({ value: COOKIE_VALUE, memberId: 820462 });
  expect(extractSiteLogin(`PHPSESSID=abc; site_login_v2=${COOKIE_VALUE}; other=1`)).toEqual({
    value: COOKIE_VALUE,
    memberId: 820462,
  });
  expect(extractSiteLogin(`Cookie: PHPSESSID=abc; site_login_v2=${COOKIE_VALUE}`).value).toBe(COOKIE_VALUE);
  const decoded = "usr=820462&hash=$2y$14$abcdefghijk";
  const encoded = extractSiteLogin(decoded);
  expect(encoded.memberId).toBe(820462);
  expect(encoded.value).toContain("usr%3D820462%26hash%3D");
  expect(() => extractSiteLogin("not a cookie at all")).toThrow(HttpError);
  expect(() => extractSiteLogin("")).toThrow(HttpError);
});

test("matchMake matches normalized names and rejects unknown cars", () => {
  const makes = [{ id: 224, name: "BMW M4 GT3 EVO" }];
  expect(matchMake("BMW M4 GT3 EVO", makes)).toBe(224);
  expect(matchMake("bmw m4 gt3 evo", makes)).toBe(224);
  expect(() => matchMake("Imaginary Kart 99", makes)).toThrow(/no vehicle matching/);
});

describe.skipIf(!existsSync(data))("Trading Paints upload against a fake server", () => {
  const goodCookie = `site_login_v2=${COOKIE_VALUE}`;
  let fileCounter = 0;
  const calls: { uploadFile: number; uploadSpec: number; schemes: Record<string, string>[]; names: string[] } = {
    uploadFile: 0,
    uploadSpec: 0,
    schemes: [],
    names: [],
  };
  let lastFileId = "";
  let rejectPaint = false;
  let holdScheme = false;
  const schemeGate = Promise.withResolvers<void>();

  const fake = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const authed = request.headers.get("cookie") === goodCookie;
      if (url.pathname === "/upload/dashboard") {
        if (!authed) return new Response('<html><form id="login">Sign in</form></html>');
        lastFileId = `fid${++fileCounter}`;
        return new Response(`<html><script>var file_id = "${lastFileId}";</script>
          <select name="uploadScheme_make" id="uploadScheme_make">
            <option value="0">Select Vehicle</option>
            <option value="999" class="show_upload_is_parent">BMW M4 GT3</option>
            <option value="224" data-subtext="M4GT3">BMW M4 GT3 EVO</option>
          </select></html>`);
      }
      if (!authed) return Response.json({ status: 0, output: "not signed in" });
      if (url.pathname === "/js/showroomUpload.php" && url.searchParams.get("cmd") === "uploadFile") {
        calls.uploadFile++;
        const form = await request.formData();
        if (form.get("showroomAddModal2_id") !== lastFileId)
          return Response.json({ status: 0, output: "wrong upload id" });
        const file = form.get("showroomAddModal2_tga") as File;
        const decoded = await decodeImage(new Uint8Array(await file.arrayBuffer()));
        if (decoded.width !== 1024) return Response.json({ status: 0, output: "bad dimensions" });
        calls.names.push(file.name);
        if (rejectPaint) return Response.json({ status: 0, output: "Invalid File: paint rejected" });
        return Response.json({ status: "1", output: { id: lastFileId, name: file.name } });
      }
      if (url.pathname === "/js/showroomUpload.php" && url.searchParams.get("cmd") === "uploadSpec") {
        calls.uploadSpec++;
        if (url.searchParams.get("id") !== lastFileId) return Response.json({ status: 0, output: "wrong upload id" });
        const file = (await request.formData()).get("showroomAddModal2_spec") as File;
        const mip = new Uint8Array(await file.arrayBuffer());
        if (file.name !== "car_spec.mip" || mip[0] !== 13 || mip[2] !== 11)
          return Response.json({ status: 0, output: "not a mip" });
        return Response.json({ status: 1, output: `${lastFileId}_spec.mip` });
      }
      if (url.pathname === "/js/dashboard.php" && url.searchParams.get("cmd") === "uploadscheme") {
        const params = Object.fromEntries(new URLSearchParams(await request.text()));
        if (holdScheme) {
          holdScheme = false;
          await schemeGate.promise;
        }
        if (params.uploadScheme_id !== lastFileId || params.uploadScheme_make !== "224")
          return Response.json({ status: "0", output: "bad scheme fields" });
        calls.schemes.push(params);
        return Response.json({
          status: "1",
          output: {
            id: 555000 + calls.schemes.length,
            make_id: 224,
            make_name: "BMW M4 GT3 EVO",
            make_name2: "BMW-M4-GT3-EVO",
            pic: "https://example.invalid/pic.jpg",
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  afterAll(() => fake.stop(true));

  const root = join(scratch, "root");
  const aiDir = join(scratch, "ai");
  const outside = join(scratch, "outside.tga");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "car.tga"), tga(1024, [200, 40, 30]));
  writeFileSync(join(root, "car_spec.tga"), tga(1024, [120, 90, 200]));
  writeFileSync(join(root, "small.tga"), tga(64, [1, 2, 3]));
  writeFileSync(outside, tga(1024, [1, 2, 3]));

  const child = Bun.spawn(
    ["bun", cli, "--web", "--root", root, "--data", data, "--detailed-data", data, "--ai-dir", aiDir, "--port", "0"],
    {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, IRPAINT_TP_BASE_URL: fake.url.origin },
    },
  );
  let origin = "";

  beforeAll(async () => {
    const { value } = await child.stdout.getReader().read();
    origin = new TextDecoder().decode(value).match(/http:\/\/[\d.]+:\d+/)![0];
  });
  afterAll(() => child.kill());

  const jsonCall = (path: string, method = "GET", body?: unknown) =>
    fetch(`${origin}${path}`, {
      method,
      headers: method === "GET" ? undefined : { "x-irpaint": "1", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const readUpload = async (response: Response) => {
    if (!response.headers.get("content-type")?.includes("application/x-ndjson"))
      return {
        status: response.status,
        body: await response.json(),
        events: [] as { type: string; percent?: number }[],
      };
    const events = (await response.text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const last = events.at(-1);
    if (last?.type === "done") return { status: 200, body: last.result, events };
    return { status: last?.status ?? 500, body: { error: last?.error ?? "upload failed" }, events };
  };

  const upload = async (fields: Record<string, string>) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return readUpload(
      await fetch(`${origin}/api/tp/upload`, {
        method: "POST",
        headers: { "x-irpaint": "1" },
        body: form,
      }),
    );
  };

  test("cookie lifecycle, security checks and My Paints upload", async () => {
    expect(await (await jsonCall("/api/tp")).json()).toEqual({ configured: false });
    const noHeader = await fetch(`${origin}/api/tp`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cookie: goodCookie }),
    });
    expect(noHeader.status).toBe(403);
    const crossOrigin = await fetch(`${origin}/api/tp`, {
      method: "PUT",
      headers: { "x-irpaint": "1", "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ cookie: goodCookie }),
    });
    expect(crossOrigin.status).toBe(403);

    // A bad cookie is refused and not saved.
    const bad = await jsonCall("/api/tp", "PUT", { cookie: "site_login_v2=usr%3D1%26hash%3Dbad" });
    expect(bad.status).toBe(401);
    expect(await (await jsonCall("/api/tp")).json()).toEqual({ configured: false });

    // Uploading before a cookie is saved explains that.
    const beforeSave = await upload({ car: "bmwm4gt3", paintPath: "car.tga" });
    expect(beforeSave.status).toBe(400);
    expect(beforeSave.body.error).toContain("cookie");

    const saved = await jsonCall("/api/tp", "PUT", { cookie: `Cookie: PHPSESSID=x; ${goodCookie}` });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ configured: true, memberId: 820462 });
    const cookieFile = join(aiDir, "tradingpaints.json");
    expect(statSync(cookieFile).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(await (await jsonCall("/api/tp")).json())).not.toContain(COOKIE_VALUE);

    // Progress lines stream to the reader while the final step is still pending.
    const liveForm = new FormData();
    liveForm.set("car", "bmwm4gt3");
    liveForm.set("paintPath", "car.tga");
    holdScheme = true;
    const live = await fetch(`${origin}/api/tp/upload`, {
      method: "POST",
      headers: { "x-irpaint": "1" },
      body: liveForm,
    });
    expect(live.headers.get("content-type")).toContain("application/x-ndjson");
    if (!live.body) throw new Error("expected a response stream");
    const reader = live.body.getReader();
    const decoder = new TextDecoder();
    let partial = "";
    while (!partial.includes('"percent":85')) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      partial += decoder.decode(chunk.value, { stream: true });
    }
    expect(partial).not.toContain('"type":"done"');
    schemeGate.resolve();
    while (!(await reader.read()).done) {
      // Drain until the server finishes the held step and closes the stream.
    }

    const filesBefore = calls.uploadFile;
    const ok = await upload({ car: "bmwm4gt3", paintPath: "car.tga", specPath: "car_spec.tga" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      id: expect.any(Number),
      makeId: 224,
      url: `${fake.url.origin}/dashboard/224/BMW-M4-GT3-EVO`,
    });
    expect(
      ok.events.filter((e: { type: string }) => e.type === "progress").map((e: { percent: number }) => e.percent),
    ).toEqual([5, 20, 65, 85]);
    expect(calls.uploadFile).toBe(filesBefore + 1);
    expect(calls.schemes.at(-1)).toMatchObject({
      uploadScheme_make: "224",
      showroomAddModal2_specuploaded: "1",
      showroomAddModal2_decaluploaded: "0",
    });

    // Without a spec map, specuploaded is 0 and no spec is uploaded.
    const specsBefore = calls.uploadSpec;
    const noSpec = await upload({ car: "bmwm4gt3", paintPath: "car.tga" });
    expect(noSpec.status).toBe(200);
    expect(calls.uploadSpec).toBe(specsBefore);
    expect(calls.schemes.at(-1)?.showroomAddModal2_specuploaded).toBe("0");
    expect(
      noSpec.events.filter((e: { type: string }) => e.type === "progress").map((e: { percent: number }) => e.percent),
    ).toEqual([5, 20, 85]);

    // Non-TGA paint bytes (PNG) are converted and named car.png for Trading Paints.
    const pngName = "shot.png";
    writeFileSync(join(root, pngName), await encodeImage(await decodeImage(tga(1024, [5, 6, 7])), ".png"));
    const form = new FormData();
    form.set("car", "bmwm4gt3");
    form.set("paint", new Blob([await Bun.file(join(root, pngName)).arrayBuffer()]), pngName);
    const pngUpload = await readUpload(
      await fetch(`${origin}/api/tp/upload`, {
        method: "POST",
        headers: { "x-irpaint": "1" },
        body: form,
      }),
    );
    expect(pngUpload.status).toBe(200);
    expect(calls.names.at(-1)).toBe("car.png");

    // Paths outside --root and non-1024/2048 paints are refused before TP sees them.
    expect((await upload({ car: "bmwm4gt3", paintPath: outside })).status).toBe(404);
    expect((await upload({ car: "bmwm4gt3", paintPath: "small.tga" })).status).toBe(422);
    expect((await upload({ car: "unknown-car", paintPath: "car.tga" })).status).toBe(404);

    // A Trading Paints rejection is surfaced to the page.
    rejectPaint = true;
    const refused = await upload({ car: "bmwm4gt3", paintPath: "car.tga" });
    rejectPaint = false;
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain("paint rejected");

    expect((await jsonCall("/api/tp", "DELETE")).status).toBe(200);
    expect(existsSync(cookieFile)).toBe(false);
    expect((await upload({ car: "bmwm4gt3", paintPath: "car.tga" })).status).toBe(400);
  }, 30_000);

  test("uploadToMyPaints rejects a car Trading Paints cannot match", async () => {
    const cookieFile = join(aiDir, "module-cookie.json");
    await saveTpCookie(cookieFile, COOKIE_VALUE, { baseUrl: fake.url.origin });
    const error = await uploadToMyPaints(
      cookieFile,
      { carName: "No Such Car", paintBytes: tga(1024, [1, 2, 3]) },
      { baseUrl: fake.url.origin },
    ).catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(400);
  });
});
