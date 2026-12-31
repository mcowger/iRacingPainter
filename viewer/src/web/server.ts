#!/usr/bin/env bun
/** HTTP server for the web viewer and MCP. */
import { accessSync, constants, type Dirent, existsSync, type Stats, unwatchFile, watchFile } from "node:fs";
import { mkdir, readdir, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import carPaths from "../../../capture_tools/car_paths.json";
import { BACKGROUND_FILES } from "../core/background-files.ts";
import {
  dataOutdated,
  dataUrl,
  detailedOffer,
  detailedTarget,
  downloadData,
  downloadDetailed,
  downloadTarget,
  findDetailedPack,
  findPack,
  latestDataUrl,
  MissingDataError,
  type Progress,
} from "../core/data.ts";
import { decodeImage, PAINT_EXTENSIONS } from "../core/image.ts";
import { specToMip } from "../core/mip.ts";
import { type Car, Pack } from "../core/pack.ts";
import { presets } from "../core/presets.ts";
import { builtAt } from "./built.ts" with { type: "macro" };
import type { Ai } from "../ai/routes.ts";
import { compressed, guard, HttpError, pixels, specPixels } from "./http.ts";
import { clearTpCookie, DEFAULT_TP_URL, readTpStatus, saveTpCookie, uploadToMyPaints } from "./trading-paints.ts";
import index from "./index.html";

const HELP = `irpaint HTTP server

Usage: irpaint --web [--mcp] [options]
       irpaint --mcp [options]

      --web           live 3D previews in the browser
      --mcp           Streamable HTTP at /api/ai/mcp (workspace: IRPAINT_MCP_ROOT or current folder)
                      Only allow trusted clients. Designs run with your permissions.

  -r, --root <dir>    folder whose paint files may be opened; repeat for several (default: .)
      --data <file>   data file (default: IRPAINT_DATA, or cars.irpack in your data folder);
                      if it is not there, the page offers to download it
      --detailed-data <file>
                      optional data file with the captured pictures, which the page uses by default
                      (default: cars-full.irpack beside the data file or in captures/, or IRPAINT_DETAILED_DATA);
                      with GitHub access to the captures, the page offers to download it
      --uploads <dir> where uploaded paints are saved on request
                      (default: uploads/ in the first root, or IRPAINT_UPLOADS)
      --ai-dir <dir>  where AI projects, logins and skills are kept
                      (default: IRPAINT_AI_DIR, or the folder of the data file)
  -p, --port <port>   default: 3000
      --host <addr>   default: 127.0.0.1; use 0.0.0.0 to reach it from other machines
  -h, --help

Link straight to a paint: /?car=<car id>&paint=<file path>`;

const MAX_UPLOAD = 100 * 1024 * 1024;
const MAX_PAINT_FILE = MAX_UPLOAD;
const POLL_MS = 100; // polling also notices changes on network shares
const HEARTBEAT_MS = 5000;
const LOOPBACK = ["127.0.0.1", "localhost", "::1"];
const WEB_LAYERS: Record<string, string> = { white: "image/webp", black: "image/webp", outline: "image/png" };
const CAR_FOLDERS = new Set(Object.values(carPaths.cars));

const { values } = parseArgs({
  options: {
    web: { type: "boolean" },
    mcp: { type: "boolean" },
    root: { type: "string", short: "r", multiple: true },
    data: { type: "string" },
    "detailed-data": { type: "string" },
    uploads: { type: "string" },
    "ai-dir": { type: "string" },
    port: { type: "string", short: "p", default: "3000" },
    host: { type: "string", default: "127.0.0.1" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const fail = (message: string): never => {
  console.error(`irpaint: ${message}`);
  process.exit(1);
};
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) fail("--port must be a number from 0 to 65535");
const host = values.host!;
const roots = await Promise.all(
  ((values.web && values.root) || ["."]).map((r) => realpath(r).catch(() => fail(`no such folder: ${r}`))),
);
/** A data file that the page may download or replace while the server runs. */
interface Slot {
  path: string;
  pack?: Pack; // absent until downloaded
  busy?: Promise<void>;
  progress?: { received: number; total: number }; // of the download under way
}

const data: Slot = { path: downloadTarget(values.data) };
try {
  const path = findPack(values.data);
  data.pack = Pack.open(path);
  data.path = path;
} catch (error) {
  if (!(error instanceof MissingDataError)) fail((error as Error).message);
}
const detailed: Slot = { path: detailedTarget(values["detailed-data"], values.data) };
try {
  const path = findDetailedPack(values["detailed-data"], values.data);
  detailed.pack = path ? Pack.open(path) : undefined;
} catch (error) {
  if (!(error instanceof MissingDataError)) {
    if (values["detailed-data"]) fail((error as Error).message);
    console.error(`irpaint: detailed captures are unavailable: ${(error as Error).message}`);
  }
}

/** Download into a slot and reopen it; requests made meanwhile share the one download. */
function fill(slot: Slot, download: (release: () => void, progress: Progress) => Promise<void>): Promise<void> {
  let released = false;
  const release = () => {
    slot.pack?.close();
    slot.pack = undefined;
    released = true;
  };
  const progress: Progress = (received, total) => (slot.progress = { received, total });
  slot.busy ??= download(release, progress).finally(() => {
    slot.progress = undefined;
    // Also after a failed replacement, which leaves the old file.
    if (released && existsSync(slot.path)) slot.pack = Pack.open(slot.path);
    slot.busy = undefined;
  });
  return slot.busy;
}

const reportedUnwritable = new Set<string>();

/**
 * Whether a download can replace a slot's file. It is written beside the file and renamed over it, so the folder
 * must be writable; a file that is not writable itself is left alone, as a read-only mount of just the file is.
 */
function writable(path: string): boolean {
  try {
    let folder = dirname(path);
    while (!existsSync(folder) && folder !== dirname(folder)) folder = dirname(folder); // the download creates the rest
    accessSync(folder, constants.W_OK);
    if (existsSync(path)) accessSync(path, constants.W_OK);
    return true;
  } catch (error) {
    if (!reportedUnwritable.has(path)) {
      reportedUnwritable.add(path);
      console.error(`irpaint: no downloads are offered for ${path}: ${(error as Error).message}`);
    }
    return false;
  }
}

/** What the page can offer to download. Being offline must not get in the way of previews. */
async function updates() {
  const quietly = <T>(check: Promise<T>, otherwise: T) =>
    check.catch((error) => {
      console.error(`irpaint: cannot check for updates: ${error.message}`);
      return otherwise;
    });
  const [newData, newDetailed] = await Promise.all([
    data.pack && writable(data.path) ? quietly(dataOutdated(data.path), false) : false,
    writable(detailed.path) ? quietly(detailedOffer(detailed.path), null) : null,
  ]);
  return { data: newData, detailed: newDetailed };
}

const within = (path: string, folder: string) =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
const inside = (path: string) => roots.some((root) => within(path, root));

const chosenUploads = values.uploads || process.env.IRPAINT_UPLOADS;
const uploads = resolve(chosenUploads || join(roots[0], "uploads"));
if (chosenUploads) {
  // Saved paints have to be openable, so a folder of their own counts as a root.
  const real = await mkdir(uploads, { recursive: true })
    .then(() => realpath(uploads))
    .catch((error) => fail(`cannot use ${uploads} for uploads: ${error.message}`));
  if (!inside(real)) roots.push(real);
}

/** Resolve a client-supplied path, following links, and keep it inside the roots. */
async function allowed(path: string | null): Promise<{ path: string; info: Stats }> {
  if (!path) throw new HttpError(400, "missing path");
  const real = await realpath(resolve(roots[0], path)).catch(() => undefined);
  // Outside the roots, do not reveal whether something exists.
  if (!real || !inside(real)) throw new HttpError(404, "not found, or outside the folders given with --root");
  return { path: real, info: await stat(real) };
}

const isPaint = (name: string) => PAINT_EXTENSIONS.includes(extname(name).toLowerCase());

async function paintFile(path: string | null) {
  const found = await allowed(path);
  if (!found.info.isFile() || !isPaint(found.path)) throw new HttpError(400, "not a paint image");
  if (found.info.size > MAX_PAINT_FILE) throw new HttpError(413, "file is too large");
  return found;
}

/** The data file that has a car: the regular one, or the detailed one for a car only that has. */
const holding = (id: string) => (data.pack?.cars.some((c) => c.info.id === id) ? data.pack : detailed.pack);

function car(id: string, from: Pack | undefined): Car {
  const found = from?.cars.find((c) => c.info.id === id);
  if (!found) throw new HttpError(404, `unknown car ${id}`);
  return found;
}

/** Keep an uploaded paint, in a folder per car as iRacing lays out its own. */
async function save(request: Request, url: URL): Promise<Response> {
  const query = url.searchParams.get("car") ?? "";
  const { id } = car(query, holding(query)).info;
  const name = (url.searchParams.get("name") ?? "").replace(/[<>:"|?*\p{Cc}]/gu, "_");
  if (/[\\/]/.test(name) || name.startsWith(".") || !isPaint(name)) throw new HttpError(400, "not a paint file name");
  const bytes = await request.bytes();
  await decodeImage(bytes).catch((error) => {
    throw new HttpError(422, `cannot read image: ${error.message}`);
  });

  const cannot = (error: Error): never => {
    throw new HttpError(500, `cannot save in ${uploads}: ${error.message}`);
  };
  const folder = await mkdir(join(uploads, id), { recursive: true })
    .then(() => realpath(join(uploads, id)))
    .catch(cannot);
  if (!inside(folder)) throw new HttpError(403, "the uploads folder leads outside the folders given with --root");
  const path = join(folder, name);
  if (url.searchParams.has("replace")) {
    // Renamed into place, so that nothing sees half a file and a link is not written through.
    const partial = join(folder, `.${crypto.randomUUID()}.part`);
    try {
      await writeFile(partial, bytes);
      await rename(partial, path);
    } catch (error) {
      cannot(error as Error);
    } finally {
      await rm(partial, { force: true });
    }
  } else
    await writeFile(path, bytes, { flag: "wx" }).catch((error) => {
      if (error.code === "EEXIST") throw new HttpError(409, `${name} is already saved for this car`);
      cannot(error);
    });
  return Response.json({ path });
}

/** Delete a saved upload. Paints elsewhere, such as iRacing's own, are never deleted. */
async function remove(url: URL): Promise<Response> {
  const requested = url.searchParams.get("path");
  if (!requested) throw new HttpError(400, "missing path");
  const named = resolve(roots[0], requested);
  // The folder's links are followed but not the file's, so that deleting a link leaves what it points to.
  const folder = await realpath(dirname(named)).catch(() => undefined);
  const kept = await realpath(uploads).catch(() => undefined);
  if (!folder || !kept || !within(folder, kept) || !inside(folder))
    throw new HttpError(403, "only saved uploads can be deleted");
  const path = join(folder, basename(named));
  if (!isPaint(path)) throw new HttpError(400, "not a paint image");
  await unlink(path).catch((error) => {
    if (error.code === "ENOENT") throw new HttpError(404, "already gone");
    throw new HttpError(500, `cannot delete ${path}: ${error.message}`);
  });
  return Response.json({});
}

async function browse(url: URL): Promise<Response> {
  const requested = url.searchParams.get("dir");
  if (!requested && roots.length > 1)
    return Response.json({ dir: "", parent: null, entries: roots.map((r) => ({ name: r, path: r, directory: true })) });
  const { path, info } = await allowed(requested ?? roots[0]);
  if (!info.isDirectory()) throw new HttpError(400, "not a folder");
  const found: Dirent[] = await readdir(path, { withFileTypes: true }).catch(() => {
    throw new HttpError(403, "cannot read this folder");
  });
  const kept = await realpath(uploads).catch(() => undefined);
  const deletable = kept !== undefined && within(path, kept);
  // A folder holding car folders, such as iRacing's paint folder, can be narrowed to the car's own (and uploads).
  const car = url.searchParams.get("car")?.toLowerCase();
  const narrowed = car && found.some((e) => e.isDirectory() && CAR_FOLDERS.has(e.name.toLowerCase()));
  const entries = found
    .filter(
      (e) =>
        !e.name.startsWith(".") &&
        (e.isDirectory()
          ? !narrowed || e.name.toLowerCase() === car || join(path, e.name) === kept
          : e.isFile() && isPaint(e.name)),
    )
    .map((e) => ({
      name: e.name,
      path: join(path, e.name),
      directory: e.isDirectory(),
      deletable: deletable && e.isFile(),
    }))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
  const up = dirname(path);
  const parent = up !== path && inside(up) ? up : roots.length > 1 ? "" : null;
  return Response.json({ dir: path, parent, entries });
}

/** Server-sent events: one "change" each time the file has been rewritten and has settled. */
async function watch(request: Request, url: URL): Promise<Response> {
  const { path, info } = await paintFile(url.searchParams.get("path"));
  let stop = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const send = (text: string) => controller.enqueue(text);
      const version = (s: Stats) => `${s.mtimeMs}:${s.size}`;
      let reported = version(info);
      let settling: Timer | undefined;
      const changed = (now: Stats) => {
        clearTimeout(settling);
        if (!now.size || version(now) === reported) return; // missing while being replaced, or unchanged
        settling = setTimeout(async () => {
          const later = await stat(path).catch(() => undefined);
          if (!later) return;
          if (version(later) !== version(now)) return changed(later);
          reported = version(later);
          send(`event: change\ndata: ${reported}\n\n`);
        }, POLL_MS);
      };
      watchFile(path, { interval: POLL_MS }, changed);
      const heartbeat = setInterval(() => send(": keep-alive\n\n"), HEARTBEAT_MS);
      send("retry: 1000\n\n");
      stop = () => {
        unwatchFile(path, changed);
        clearInterval(heartbeat);
        clearTimeout(settling);
      };
      request.signal.addEventListener("abort", stop);
    },
    cancel: () => stop(),
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

function carList(from: Pack | undefined) {
  return (from?.cars ?? []).map((c) => {
    const { blobs: _, ...info } = c.info;
    return { ...info, presets: presets(c.info).map((p) => ({ name: p.name, view: p.view.name })) };
  });
}

// Tells which program is answering: a rebuild changes `built`, a restart `pid` and `started`.
const HEALTH = { built: builtAt(), started: new Date().toISOString(), pid: process.pid };
const WATCHING = process.execArgv.includes("--watch");

/** When the newest source file changed: under --watch a page edit is served without the server reloading. */
async function sourceChanged() {
  const root = join(import.meta.dir, "..");
  const names = await readdir(root, { recursive: true });
  const times = await Promise.all(names.map(async (name) => (await stat(join(root, name))).mtimeMs));
  return new Date(Math.max(...times)).toISOString();
}

async function api(request: Request, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").slice(2).map(decodeURIComponent);
  if (request.method === "GET" && parts[0] === "health")
    return Response.json(WATCHING ? { ...HEALTH, built: await sourceChanged() } : HEALTH, {
      headers: { "cache-control": "no-store" },
    });
  if (request.method === "POST" && parts[0] === "decode") return pixels(await request.bytes());
  if (request.method === "POST" && parts[0] === "spec") return specPixels(await request.bytes());
  if (request.method === "POST" && parts[0] === "spec2mip") {
    const mip = await specToMip(await request.bytes()).catch((error) => {
      throw new HttpError(422, `cannot convert spec map: ${error.message}`);
    });
    return new Response(mip as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/octet-stream" } });
  }
  // What changes files on the server needs a header that other sites cannot send without permission, never given.
  const writes = () => {
    if (!request.headers.has("x-irpaint")) throw new HttpError(403, "missing x-irpaint header");
  };
  if (request.method === "POST" && parts[0] === "save") {
    writes();
    return save(request, url);
  }
  if (request.method === "POST" && parts[0] === "download") {
    writes();
    server.timeout(request, 0);
    const which = url.searchParams.get("which");
    const filled =
      which === "detailed"
        ? fill(detailed, (release, progress) => downloadDetailed(detailed.path, release, progress))
        : fill(data, (release, progress) =>
            downloadData(data.path, { url: data.pack ? latestDataUrl() : dataUrl(), release, progress }),
          );
    await filled.catch((error) => {
      throw new HttpError(502, error.message);
    });
    return Response.json({});
  }
  if (request.method === "DELETE" && parts[0] === "paint") {
    writes();
    return remove(url);
  }
  if (parts[0] === "tp") {
    guard(request, url);
    if (request.method === "GET" && !parts[1]) return Response.json(await readTpStatus(tpCookieFile()));
    writes();
    const options = { baseUrl: process.env.IRPAINT_TP_BASE_URL || DEFAULT_TP_URL };
    if (request.method === "PUT" && !parts[1]) {
      const body = (await request.json().catch(() => null)) as { cookie?: unknown } | null;
      if (!body || typeof body.cookie !== "string") throw new HttpError(400, "expected { cookie }");
      return Response.json(await saveTpCookie(tpCookieFile(), body.cookie, options));
    }
    if (request.method === "DELETE" && !parts[1]) {
      await clearTpCookie(tpCookieFile());
      return Response.json({});
    }
    if (request.method === "POST" && parts[1] === "upload") {
      if (!(await readTpStatus(tpCookieFile())).configured)
        throw new HttpError(400, "save your Trading Paints cookie first");
      const form = await request.formData();
      const paintBytes = await formBytes(form.get("paint"), form.get("paintPath"), true);
      if (!paintBytes) throw new HttpError(400, "missing paint file or paintPath");
      const specBytes = await formBytes(form.get("spec"), form.get("specPath"), false);
      const query = String(form.get("car") ?? "");
      const { name } = car(query, holding(query)).info;
      // Newline-delimited JSON: one {type:"progress"} line per stage, then {type:"done"} or {type:"error"}.
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const encoder = new TextEncoder();
          const send = (value: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
          try {
            const result = await uploadToMyPaints(
              tpCookieFile(),
              { carName: name, paintBytes, specBytes },
              { ...options, onProgress: (p) => send({ type: "progress", ...p }) },
            );
            send({ type: "done", result });
          } catch (error) {
            const status = error instanceof HttpError ? error.status : 500;
            if (status === 500) console.error(error);
            send({ type: "error", error: (error as Error).message, status });
          } finally {
            controller.close();
          }
        },
      });
      return new Response(stream, {
        headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-cache" },
      });
    }
    throw new HttpError(404, "not found");
  }
  if (request.method !== "GET") throw new HttpError(405, "method not allowed");
  if (parts[0] === "cars") {
    const missing = data.pack ? undefined : { url: dataUrl(), target: data.path };
    return Response.json({ cars: carList(data.pack), detailed: carList(detailed.pack), roots, missing });
  }
  if (parts[0] === "updates") return Response.json(await updates());
  if (parts[0] === "progress") {
    const slot = url.searchParams.get("which") === "detailed" ? detailed : data;
    return Response.json(slot.progress ?? { received: 0, total: 0 });
  }
  if (parts[0] === "background" && Object.hasOwn(BACKGROUND_FILES, parts[1]))
    return new Response(Bun.file(BACKGROUND_FILES[parts[1]]), {
      headers: { "content-type": "image/jpeg", "cache-control": "no-cache" },
    });
  if (parts[0] === "browse") return browse(url);
  if (parts[0] === "watch") return watch(request, url);
  if (parts[0] === "paint") return pixels(await Bun.file((await paintFile(url.searchParams.get("path"))).path).bytes());
  if (parts[0] === "spec")
    return specPixels(await Bun.file((await paintFile(url.searchParams.get("path"))).path).bytes());
  if (parts[0] === "car" || parts[0] === "detailed") {
    const [, id, kind, name, layer] = parts;
    const found = car(id, parts[0] === "car" ? data.pack : detailed.pack);
    const cache = { "cache-control": "no-cache" };
    if (kind === "geometry") {
      const keys = ["mesh/position", "mesh/index", "mesh/uv", "shell/position", "shell/index"];
      const arrays = keys.map((key) => found.array(key));
      const bytes = arrays.map((a) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
      return compressed(Buffer.concat(bytes), { "x-lengths": bytes.map((b) => b.length).join(","), ...cache });
    }
    if (kind === "backdrop" && found.info.blobs[`backdrop/${name}`])
      return new Response(found.array(`backdrop/${name}`) as Uint8Array<ArrayBuffer>, {
        headers: { "content-type": "image/webp" },
      });
    if (kind === "view" && found.info.views.some((v) => v.name === name)) {
      if (layer === "uv") {
        // Left gzipped for the page to unpack when it needs the view, so that it can hold every view.
        const { bytes, entry } = found.filtered(`golden/${name}/uv`);
        return new Response(Bun.gzipSync(bytes as Uint8Array<ArrayBuffer>, { level: 1 }), {
          headers: { "content-type": "application/gzip", "x-delta": String(entry.delta), ...cache },
        });
      }
      if (layer === "stamps") {
        const key = `golden/${name}/stamps`;
        if (!found.info.blobs[key]) return new Response(null, { status: 204, headers: cache });
        // Gzipped for the page to keep, like the coordinates.
        const stamps = found.array(key) as Uint8Array<ArrayBuffer>;
        return new Response(Bun.gzipSync(stamps, { level: 1 }), {
          headers: { "content-type": "application/gzip", ...cache },
        });
      }
      if (Object.hasOwn(WEB_LAYERS, layer))
        return new Response(found.array(`golden/${name}/${layer}`) as Uint8Array<ArrayBuffer>, {
          headers: { "content-type": WEB_LAYERS[layer], ...cache },
        });
    }
  }
  throw new HttpError(404, "not found");
}

const aiDir = resolve(values["ai-dir"] || process.env.IRPAINT_AI_DIR || dirname(downloadTarget(values.data)));
const tpCookieFile = () => join(aiDir, "tradingpaints.json");
let ai: Promise<Ai> | undefined;

/** Bytes from a multipart file field or a paint path inside the allowed roots. */
async function formBytes(file: FormDataEntryValue | null, path: FormDataEntryValue | null, required: boolean) {
  if (file instanceof File) return new Uint8Array(await file.arrayBuffer());
  if (typeof path === "string" && path) return new Uint8Array(await Bun.file((await paintFile(path)).path).bytes());
  if (required) throw new HttpError(400, "missing paint file or paintPath");
  return undefined;
}

function engineEnv(cache: string) {
  if (!data.pack) throw new HttpError(503, "the car data has not been downloaded yet");
  return { pack: data.path, detailed: detailed.pack && detailed.path, cache };
}

async function mcp(request: Request, url: URL) {
  guard(request, url);
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const [{ handleMcp }, engine] = await Promise.all([import("../ai/mcp/server.ts"), import("../livery/index.ts")]);
  return handleMcp(request, {
    engine,
    env: () => engineEnv(join(aiDir, "cache")),
    cars() {
      const cars = new Map<string, string>();
      for (const { pack } of [data, detailed]) for (const { info } of pack?.cars ?? []) cars.set(info.id, info.name);
      return Array.from(cars, ([id, name]) => ({ id, name }));
    },
  });
}

/** AI mode, loaded and its folders made when the page first asks for it. */
function aiRoutes() {
  return (ai ??= (async () => {
    const [{ createAi }, engine] = await Promise.all([import("../ai/routes.ts"), import("../livery/index.ts")]);
    const created = await createAi({
      dir: aiDir,
      engine,
      env: engineEnv,
      hasCar: (id) => !!holding(id)?.cars.some((c) => c.info.id === id),
    });
    // Commands the agent started run in their own process groups, so they have to be stopped by hand.
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.once(signal, () => {
        void Promise.race([created.close(), Bun.sleep(3000)]).finally(() => process.exit(0));
      });
    return created;
  })().catch((error) => {
    ai = undefined;
    throw error;
  }));
}

const MCP_PATH = "/api/ai/mcp";
const notFound = () => new Response("not found", { status: 404 });

const server = Bun.serve({
  hostname: host,
  port,
  idleTimeout: 60,
  maxRequestBodySize: MAX_UPLOAD,
  // Under --watch, also rebuild and reload the page when its files change. Host names are limited as for the API below.
  development: !!values.web && WATCHING && { console: true, allowedHosts: LOOPBACK.includes(host) ? [] : true },
  routes: {
    "/": values.web ? index : notFound,
    "/api/*": async (request, server) => {
      const url = new URL(request.url);
      try {
        // A web page elsewhere must not reach a local server through a DNS name it controls.
        // Names under .localhost, as reverse proxies use, can only mean this machine.
        const name = url.hostname.replace(/^\[|\]$/g, "");
        if (LOOPBACK.includes(host) && !LOOPBACK.includes(name) && !name.endsWith(".localhost"))
          throw new HttpError(403, "unexpected Host header");
        if (url.pathname === MCP_PATH) {
          if (!values.mcp) return notFound();
          server.timeout(request, 0);
          return await mcp(request, url);
        }
        if (!values.web && url.pathname !== "/api/health") return notFound();
        if (url.pathname.startsWith("/api/ai/")) return await (await aiRoutes()).handle(request, url);
        return await api(request, url);
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 500;
        if (status === 500) console.error(error);
        return Response.json({ error: (error as Error).message }, { status });
      }
    },
  },
  fetch: notFound,
});

const origin = `http://${host.includes(":") ? `[${host}]` : host}:${server.port}`;
if (values.web) {
  console.log(`irpaint web on ${origin}/`);
  console.log(`paint files are read from: ${roots.join(", ")}`);
  console.log(`uploaded paints can be saved to: ${uploads}`);
}
if (values.mcp) console.log(`irpaint MCP on ${origin}${MCP_PATH}`);
if (!data.pack)
  console.log(
    values.web
      ? 'no car data yet: open the page to download it, or run "irpaint download"'
      : 'no car data yet: run "irpaint download" and restart the server',
  );
if (!LOOPBACK.includes(host)) {
  if (values.web)
    console.log(
      "warning: anyone who can reach this port can view the images under those folders, save and delete uploads and spend your model credit (AI mode)",
    );
  console.log("warning: anyone who can reach this port can run designs with your permissions");
}
