/** The page served by irpaint --web. */
import { BACKGROUNDS, findBackground } from "../core/background.ts";
import { type CarEntry, type ViewEntry, unfilter } from "../core/format.ts";
import { adjacentView, closestView } from "../core/presets.ts";
import type { Rgb } from "../core/rgb.ts";
import { type Geometry, MAX_ELEVATION, orbitCamera, SOURCES } from "../core/scene.ts";
import type { SpecMap } from "../core/spec.ts";
import { startAi } from "./ai.ts";
import { cameraMap } from "./cameras.ts";
import { Renderer } from "./gl.ts";
import { refreshTp, setTpProviders } from "./tp.ts";

type CarInfo = Omit<CarEntry, "blobs"> & { presets: { name: string; view: string }[] };

interface Entry {
  name: string;
  path: string;
  directory: boolean;
  deletable?: boolean;
}

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const carSelect = element<HTMLSelectElement>("car");
const pathInput = element<HTMLInputElement>("path");
const azimuthInput = element<HTMLInputElement>("azimuth");
const elevationInput = element<HTMLInputElement>("elevation");
const detailedInput = element<HTMLInputElement>("detailed");
const lockInput = element<HTMLInputElement>("lock");
const numbersInput = element<HTMLInputElement>("numbers");
const namesInput = element<HTMLInputElement>("names");
const allFoldersInput = element<HTMLInputElement>("all-folders");
const backgroundSelect = element<HTMLSelectElement>("background");
const canvas = element<HTMLCanvasElement>("view");
const badge = element("badge");
const message = element("message");
const sourceLine = element("source");
const saveButton = element<HTMLButtonElement>("save");
const svg = (id: string) => document.getElementById(id) as Element as SVGSVGElement;
const cameras = cameraMap(svg("heights"), svg("cameras"), element("angle"), showView);

const MAX_WIDTH = 3800;
const MAX_DENSITY = 4; // rendered pixels per CSS pixel, beyond which phones run out of GPU memory
const SETTLE_MS = 180;
const ADDRESS_MS = 300; // Safari throws after 100 address changes in 10 seconds
const RETRIES = 5;
const NEARBY_VIEWS = 10; // kept ready on the GPU around the camera
const PREFETCH_CONNECTIONS = 2; // browsers allow six in total
const DRAG_STEPS = 16; // locked views passed by a drag across the whole picture
const START_VIEW = "front-right"; // a golden angle; the "iracing default" one sits between two of them

const state = {
  car: undefined as CarInfo | undefined,
  golden: undefined as ViewEntry | undefined, // set while showing a captured view
  azimuth: 45,
  elevation: 15,
  zoom: 1,
  moving: false,
};

let cars: CarInfo[] = [];
let detailedCars: CarInfo[] = []; // cars with their captured pictures, where the server has them
let regularIds = new Set<string>(); // the cars that the car data has
let renderer: Renderer;
let geometry: Geometry | undefined;
let settle: ReturnType<typeof setTimeout>;

function report(error: unknown) {
  console.error(error);
  message.textContent = error instanceof Error ? error.message : String(error);
  message.hidden = false;
}

async function request(url: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `${response.status} ${response.statusText}`);
  }
  return response;
}

// Car data

const base = (car: CarInfo) => `/api/${detailedCars.includes(car) ? "detailed" : "car"}/${encodeURIComponent(car.id)}`;

/** The version of a car that the detail switch asks for. */
const version = (id: string) =>
  (detailedInput.checked && detailedCars.find((c) => c.id === id)) || cars.find((c) => c.id === id)!;

/** Compressed layers per car and view, kept so that revisiting a view needs no download. */
const downloads = new Map<string, Promise<{ uv: Blob; delta: number; images: Blob[]; stamps?: Blob }>>();

function download(car: CarInfo, view: ViewEntry) {
  const key = `${base(car)}/view/${view.name}`;
  let found = downloads.get(key);
  if (!found) {
    found = Promise.all([
      request(`${key}/uv`).then(async (r) => ({ uv: await r.blob(), delta: Number(r.headers.get("x-delta")) })),
      Promise.all(["white", "black", "outline"].map((layer) => request(`${key}/${layer}`).then((r) => r.blob()))),
      request(`${key}/stamps`).then((r) => (r.status === 204 ? undefined : r.blob())),
    ]).then(([packed, images, stamps]) => ({ ...packed, images, stamps }));
    found.catch(() => downloads.delete(key));
    downloads.set(key, found);
  }
  return found;
}

const bitmap = (blob: Blob) => createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });

const gunzip = (blob: Blob) => new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();

interface CarLoad {
  car: CarInfo;
  nearby: ViewEntry[];
  required: number;
  loading: boolean;
}

let currentLoad: CarLoad;

async function addView(load: CarLoad, view: ViewEntry) {
  const { uv: packed, delta, images, stamps: packedStamps } = await download(load.car, view);
  if (load !== currentLoad) return;
  const [filtered, stamps, white, black, outline] = await Promise.all([
    gunzip(packed),
    packedStamps && gunzip(packedStamps).then((buffer) => new Uint8Array(buffer)),
    ...images.map(bitmap),
  ] as [Promise<ArrayBuffer>, Promise<Uint8Array> | undefined, ...Promise<ImageBitmap>[]]);
  try {
    if (load !== currentLoad) return;
    const uv = unfilter(new Uint8Array(filtered), "u16", delta) as Uint16Array;
    renderer.addView(view, { uv, white, black, outline, stamps });
  } finally {
    for (const image of [white, black, outline]) image.close();
  }
}

/** Recheck the latest camera after each download. Draw before prefetch can evict a required view. */
async function loadNearby(load: CarLoad, nearby: ViewEntry[], required: number) {
  load.nearby = nearby;
  load.required = required;
  if (load.loading) return;
  load.loading = true;
  try {
    while (load === currentLoad) {
      const missing = load.nearby.findIndex((view) => !renderer.has(view));
      if (load.required && (missing < 0 || missing >= load.required)) {
        draw();
        return;
      }
      if (missing < 0) return;
      await addView(load, load.nearby[missing]);
    }
  } catch (error) {
    if (load === currentLoad) report(error);
  } finally {
    load.loading = false;
  }
}

/** Download every view, compressed, so that turning the car never waits for the network. */
async function prefetch(load: CarLoad) {
  const queue = [...load.car.views];
  await Promise.all(
    Array.from({ length: PREFETCH_CONNECTIONS }, async () => {
      for (let view = queue.shift(); view && load === currentLoad; view = queue.shift())
        await download(load.car, view).catch(() => {}); // retried, and reported, when the view is needed
    }),
  );
}

async function loadCar(car: CarInfo) {
  const load: CarLoad = { car, nearby: [], required: 0, loading: false };
  currentLoad = load;
  state.car = car;
  geometry = undefined;
  state.golden = state.golden && (car.views.find((v) => v.name === state.golden!.name) ?? car.views[0]);
  carSelect.value = car.id;
  element("detail").hidden = !regularIds.has(car.id) || !detailedCars.some((c) => c.id === car.id);
  cameras.show(car);
  badge.textContent = `Loading ${car.name}…`;
  const orbits = [...new Set(car.views.map((v) => v.name.split("_")[0]))];
  const plates = new Map<string, ImageBitmap>();
  try {
    const [response] = await Promise.all([
      request(`${base(car)}/geometry`),
      ...orbits.map(async (orbit) => {
        const image = await bitmap(await (await request(`${base(car)}/backdrop/${orbit}`)).blob());
        if (load === currentLoad) plates.set(orbit, image);
        else image.close();
      }),
    ]);
    const lengths = response.headers.get("x-lengths")!.split(",").map(Number);
    const buffer = await response.arrayBuffer();
    if (load !== currentLoad) return;
    let offset = 0;
    const [meshPosition, meshIndex, meshUv, shellPosition, shellIndex] = lengths.map((length) => {
      const part = buffer.slice(offset, offset + length);
      offset += length;
      return part;
    });
    geometry = {
      mesh: {
        position: new Float32Array(meshPosition),
        index: new Uint32Array(meshIndex),
        uv: new Uint16Array(meshUv),
      },
      shell: { position: new Float32Array(shellPosition), index: new Uint32Array(shellIndex) },
    };
    renderer.setCar(car as unknown as CarEntry, geometry, plates);
  } catch (error) {
    if (load !== currentLoad) return;
    throw error;
  } finally {
    for (const image of plates.values()) image.close();
  }
  numbersInput.disabled = !car.numbers;
  namesInput.disabled = !car.names;
  applyStamps();
  changed();
  prefetch(load);
}

function applyStamps() {
  renderer.setStamps(numbersInput.checked && !numbersInput.disabled, namesInput.checked && !namesInput.disabled);
}

// Background

let backgroundSerial = 0;

async function chooseBackground(id: string) {
  const serial = ++backgroundSerial;
  const background = findBackground(id);
  backgroundSelect.value = background?.id ?? "";
  saveLocation();
  if (!background) renderer.setBackground();
  else {
    const blob = await (await request(`/api/background/${background.id}`)).blob();
    let image = await createImageBitmap(blob, { colorSpaceConversion: "none" });
    const limit = renderer.maxTextureSize;
    if (image.width > limit) {
      image.close();
      image = await createImageBitmap(blob, {
        colorSpaceConversion: "none",
        resizeWidth: limit,
        resizeQuality: "high",
      });
    }
    if (serial === backgroundSerial) renderer.setBackground(background, image);
    image.close();
  }
  draw();
}

/** Save the picture on screen. */
function exportImage() {
  const car = state.car;
  const shown = canvas.dataset.drawn;
  if (!car || !shown) return;
  canvas.toBlob((blob) => {
    if (!blob) return report(new Error("cannot export the picture"));
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = [car.id, backgroundSelect.value, shown.replace("/", "-")].filter(Boolean).join("_") + ".png";
    link.click();
    URL.revokeObjectURL(link.href);
  });
}

// Drawing

let scheduled = false;

function draw() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    const car = state.car;
    if (!car || !geometry) return;
    try {
      const shown = canvas.getBoundingClientRect().width * devicePixelRatio;
      const sharpening = Math.min(2, MAX_DENSITY / devicePixelRatio);
      const width = Math.round(
        Math.min(MAX_WIDTH, Math.max(640, shown * (state.moving && !state.golden ? 1 : sharpening))),
      );
      if (state.golden) {
        const view = state.golden;
        if (!renderer.has(view)) {
          loadNearby(currentLoad, [view], 1);
          return;
        }
        renderer.drawGolden(view, Math.max(car.width, width));
        loadNearby(currentLoad, renderer.nearby(view.center, NEARBY_VIEWS), 0);
      } else {
        const camera = orbitCamera(
          car as unknown as CarEntry,
          state.azimuth,
          state.elevation,
          geometry.shell.position,
          width / car.width,
          state.zoom,
        );
        const drawn = renderer.draw(camera);
        loadNearby(currentLoad, renderer.nearby(camera.center, NEARBY_VIEWS), drawn ? 0 : SOURCES);
        if (!drawn) return;
      }
      canvas.dataset.drawn = state.golden?.name ?? `${Math.round(state.azimuth)}/${Math.round(state.elevation)}`;
    } catch (error) {
      report(error);
    }
  });
}

function changed() {
  const { golden } = state;
  const azimuth = golden ? golden.azimuth : state.azimuth;
  const elevation = golden ? golden.elevation : state.elevation;
  azimuthInput.value = String(Math.round(azimuth) % 360);
  elevationInput.value = String(Math.round(elevation));
  element("azimuth-value").textContent = `${Math.round(azimuth) % 360}°`;
  element("elevation-value").textContent = `${Math.round(elevation)}°`;
  badge.textContent = golden
    ? `${state.car?.screenshots ? "Exact · captured" : "Captured"} view ${golden.name}`
    : "Interpolated · free angle";
  cameras.update(golden, state.azimuth, state.elevation);
  draw();
  saveLocation();
}

/** Leave the captured view, if any, and move the camera. */
function orbit(azimuth: number, elevation: number) {
  state.azimuth = ((azimuth % 360) + 360) % 360;
  state.elevation = Math.max(0, Math.min(MAX_ELEVATION, elevation));
  state.golden = undefined;
  state.moving = true;
  clearTimeout(settle);
  settle = setTimeout(() => {
    state.moving = false;
    draw();
  }, SETTLE_MS);
  changed();
}

const current = () => state.golden ?? { azimuth: state.azimuth, elevation: state.elevation };

function showView(view: ViewEntry) {
  state.golden = view;
  state.azimuth = view.azimuth;
  state.elevation = view.elevation;
  state.zoom = 1;
  changed();
}

// Paint

const paint = {
  path: undefined as string | undefined,
  label: "",
  events: undefined as EventSource | undefined,
  serial: 0,
};

const fileName = (path: string) => path.split(/[\\/]/).at(-1);

async function readPixels(response: Response): Promise<Rgb> {
  return {
    width: Number(response.headers.get("x-width")),
    height: Number(response.headers.get("x-height")),
    data: new Uint8Array(await response.arrayBuffer()),
  };
}

const BLANK: Rgb = { width: 1, height: 1, data: new Uint8Array([255, 255, 255]) };
// The viewer's own paint and spec map, kept to bring back after AI mode has used the preview.
const own = { paint: BLANK, spec: undefined as SpecMap | undefined, car: "" };
let takenOver = false; // while AI mode has the preview

function apply(image: Rgb) {
  if (!takenOver) {
    renderer.setPaint(image);
    draw();
  }
  own.paint = image;
  message.hidden = true;
  refreshTp();
}

function applySpec(image?: SpecMap) {
  if (!takenOver) {
    renderer.setSpec(image);
    draw();
  }
  own.spec = image;
  refreshTp();
}

/** Show a paint without moving the camera; blank without arguments. */
function showPaint(image = BLANK, specMap?: SpecMap) {
  renderer.setPaint(image);
  renderer.setSpec(specMap);
  message.hidden = true;
  draw();
}

function takeOver(on: boolean) {
  takenOver = on;
  if (on) {
    own.car = state.car!.id;
    showPaint();
    return;
  }
  showPaint(own.paint, own.spec);
  if (state.car?.id !== own.car) loadCar(version(own.car)).catch(report);
  saveLocation();
  refreshTp();
}

async function setCar(id: string) {
  if (state.car?.id !== id && cars.some((c) => c.id === id)) await loadCar(version(id));
}

/** Read the file from the server; a file caught halfway through being saved is retried. */
async function reload(serial: number, path: string, attempt = 0): Promise<void> {
  try {
    const image = await readPixels(await request(`/api/paint?path=${encodeURIComponent(path)}`));
    if (serial !== paint.serial) return;
    apply(image);
    sourceLine.textContent = `${fileName(path)} · ${image.width}×${image.height} · ${new Date().toLocaleTimeString()}`;
  } catch (error) {
    if (serial !== paint.serial) return;
    if (attempt < RETRIES) {
      await new Promise((done) => setTimeout(done, 500));
      return reload(serial, path, attempt + 1);
    }
    report(error);
  }
}

// iRacing names a paint's spec map car_spec_<customer>.tga; liveries not yet numbered use car_spec.tga.
const isSpec = (name: string) => /^car_spec(_.*)?\.tga$/i.test(name);

const unsaved: { paint?: File; spec?: File } = {}; // the uploads being shown, until they are saved

function offerSave(kind: keyof typeof unsaved, file?: File) {
  unsaved[kind] = file;
  saveButton.hidden = !unsaved.paint && !unsaved.spec;
}

/** Keep the uploads on the server, then show them from there, where they are watched. */
async function save() {
  const car = state.car;
  if (!car) return;
  saveButton.disabled = true;
  try {
    for (const kind of ["paint", "spec"] as const) {
      const file = unsaved[kind];
      if (!file) continue;
      const query = new URLSearchParams({ car: car.id, name: file.name });
      const send = () => fetch(`/api/save?${query}`, { method: "POST", headers: { "x-irpaint": "1" }, body: file });
      let response = await send();
      if (response.status === 409) {
        if (!confirm(`${file.name} is already saved for ${car.name}. Replace it?`)) continue;
        query.set("replace", "1");
        response = await send();
      }
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      if (unsaved[kind] !== file) continue; // another file was chosen meanwhile
      openPath(body.path);
      await browse(body.path.replace(/[\\/][^\\/]*$/, ""));
    }
  } catch (error) {
    report(error);
  } finally {
    saveButton.disabled = false;
  }
}

// Spec map

const spec = { path: undefined as string | undefined, events: undefined as EventSource | undefined, serial: 0 };
const specLine = element("spec-source");
const specRow = element("spec-row");

function showSpecLine(text: string) {
  specLine.textContent = text;
  specRow.hidden = !text;
}

function markFiles() {
  for (const button of element("files").querySelectorAll<HTMLButtonElement>("button[data-path]"))
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.path === paint.path || button.dataset.path === spec.path),
    );
}

/** Forget the current spec map, and return the number of the one that replaces it. */
function newSpec(path?: string) {
  spec.events?.close();
  spec.events = undefined;
  spec.path = path;
  offerSave("spec");
  markFiles();
  saveLocation();
  return ++spec.serial;
}

async function loadSpec(
  serial: number,
  name: string,
  send: () => Promise<Response>,
  upload?: File,
  attempt = 0,
): Promise<void> {
  try {
    const response = await send();
    const image: SpecMap = await readPixels(response);
    if (serial !== spec.serial) return;
    applySpec(image);
    showSpecLine(
      `${name} · ${image.width}×${image.height} · ${upload ? "not saved" : new Date().toLocaleTimeString()}`,
    );
    offerSave("spec", upload);
  } catch (error) {
    if (serial !== spec.serial) return;
    // A file may be caught halfway through being saved.
    if (spec.path && attempt < RETRIES) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 500);
      await promise;
      return loadSpec(serial, name, send, upload, attempt + 1);
    }
    showSpecLine((error as Error).message);
  }
}

function openSpec(path: string) {
  const serial = newSpec(path);
  showSpecLine(`Loading ${fileName(path)}…`);
  const send = () => request(`/api/spec?path=${encodeURIComponent(path)}`);
  const load = () => loadSpec(serial, fileName(path)!, send);
  load();
  spec.events = new EventSource(`/api/watch?path=${encodeURIComponent(path)}`);
  spec.events.addEventListener("change", load);
}

function uploadSpec(file: File) {
  const serial = newSpec();
  showSpecLine(`Loading ${file.name}…`);
  loadSpec(serial, file.name, () => request("/api/spec", { method: "POST", body: file }), file);
}

function clearSpec() {
  newSpec();
  applySpec();
  showSpecLine("");
}

function openPath(path: string) {
  if (isSpec(fileName(path)!)) return openSpec(path);
  offerSave("paint");
  const serial = ++paint.serial;
  paint.events?.close();
  paint.path = path;
  pathInput.value = path;
  sourceLine.textContent = `Loading ${path}…`;
  message.hidden = true;
  reload(serial, path);
  paint.events = new EventSource(`/api/watch?path=${encodeURIComponent(path)}`);
  paint.events.addEventListener("change", () => reload(serial, path));
  markFiles();
  saveLocation();
}

async function upload(file: File) {
  if (isSpec(file.name)) return uploadSpec(file);
  offerSave("paint");
  const serial = ++paint.serial;
  paint.events?.close();
  paint.path = undefined;
  pathInput.value = "";
  sourceLine.textContent = `Loading ${file.name}…`;
  saveLocation();
  try {
    const image = await readPixels(await request("/api/decode", { method: "POST", body: file }));
    if (serial !== paint.serial) return;
    apply(image);
    sourceLine.textContent = `${file.name} · ${image.width}×${image.height} · not saved`;
    offerSave("paint", file);
  } catch (error) {
    if (serial === paint.serial) report(error);
  }
}

/** Turn a spec map TGA into a .mip of the same name, as a download. */
async function convertSpec(file: File) {
  const status = element("spec-status");
  status.textContent = `Converting ${file.name}…`;
  try {
    const mip = await (await request("/api/spec2mip", { method: "POST", body: file })).blob();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(mip);
    link.download = file.name.replace(/\.tga$/i, "") + ".mip";
    link.click();
    URL.revokeObjectURL(link.href);
    status.textContent = `Downloaded ${link.download}.`;
  } catch (error) {
    status.textContent = (error as Error).message;
  }
}

let shownFolder = "";
let browseSerial = 0;

async function browse(folder?: string) {
  const serial = ++browseSerial;
  const query = new URLSearchParams();
  if (folder) query.set("dir", folder);
  if (!allFoldersInput.checked) query.set("car", carSelect.value);
  const { dir, parent, entries } = await (await request(`/api/browse?${query}`)).json();
  if (serial !== browseSerial) return;
  shownFolder = dir;
  element("folder").textContent = dir.split(/[\\/]/).slice(-2).join("/") || "Folders";
  element("folder").title = dir;
  const item = (label: string, path: string, directory: boolean) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = directory ? `📁 ${label}` : label;
    button.dataset.path = path;
    button.setAttribute("aria-pressed", String(path === paint.path || path === spec.path));
    button.onclick = () => (directory ? browse(path).catch(report) : openPath(path));
    const row = document.createElement("li");
    row.append(button);
    return row;
  };
  const listed = (e: Entry) => {
    const row = item(e.name, e.path, e.directory);
    if (!e.deletable) return row;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "delete";
    button.textContent = "✕";
    button.title = `Delete ${e.name}`;
    button.setAttribute("aria-label", button.title);
    button.onclick = () => remove(e, dir).catch(report);
    row.append(button);
    return row;
  };
  element("files").replaceChildren(
    ...(parent === null ? [] : [item("..", parent, true)]),
    ...(entries as Entry[]).map(listed),
  );
}

async function remove({ name, path }: Entry, folder: string) {
  if (!confirm(`Delete ${name} from the server? This cannot be undone.`)) return;
  await request(`/api/paint?path=${encodeURIComponent(path)}`, { method: "DELETE", headers: { "x-irpaint": "1" } });
  if (spec.path === path) clearSpec();
  if (paint.path === path) {
    paint.serial++;
    paint.events?.close();
    paint.path = undefined;
    pathInput.value = "";
    sourceLine.textContent = `${name} deleted`;
    saveLocation();
  }
  await browse(folder);
}

// Address bar

let addressTimer: ReturnType<typeof setTimeout>;

function saveLocation() {
  clearTimeout(addressTimer);
  addressTimer = setTimeout(writeLocation, ADDRESS_MS);
}

function writeLocation() {
  if (!state.car || takenOver) return; // the address stays the viewer's
  const query = new URLSearchParams({ car: state.car.id });
  if (!detailedInput.checked) query.set("detailed", "0");
  if (paint.path) query.set("paint", paint.path);
  if (spec.path) query.set("spec", spec.path);
  if (backgroundSelect.value) query.set("background", backgroundSelect.value);
  if (!lockInput.checked) query.set("lock", "0");
  if (numbersInput.checked) query.set("numbers", "1");
  if (namesInput.checked) query.set("names", "1");
  if (state.golden) query.set("view", state.golden.name);
  else {
    query.set("azimuth", String(Math.round(state.azimuth)));
    query.set("elevation", String(Math.round(state.elevation)));
  }
  history.replaceState(null, "", `?${query}`);
}

// Input

let dragging: { x: number; y: number; azimuth: number; elevation: number } | undefined;

const pointers = new Map<number, PointerEvent>();
let pinchDistance = 0;
function startGesture() {
  const [first, second] = pointers.values();
  dragging = first
    ? { x: first.clientX, y: first.clientY, azimuth: current().azimuth, elevation: current().elevation }
    : undefined;
  pinchDistance = second ? Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY) : 0;
}
canvas.addEventListener("pointerdown", (event) => {
  canvas.setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, event);
  startGesture();
});
/** Move to the neighbouring captured view. */
function step(turn: number, climb: number) {
  if (!state.car || !state.golden) return;
  const next = adjacentView(state.car.views, state.golden, turn, climb);
  if (next !== state.golden) showView(next);
}

/** While locked, only captured views can be shown, so start from the one closest to the camera. */
function lock() {
  canvas.style.scale = "";
  azimuthInput.disabled = elevationInput.disabled = lockInput.checked;
  if (lockInput.checked && !state.golden && state.car)
    showView(closestView(state.car as unknown as CarEntry, state.azimuth, state.elevation));
  else saveLocation();
}

canvas.addEventListener("pointermove", (event) => {
  if (!dragging || !pointers.has(event.pointerId)) return;
  pointers.set(event.pointerId, event);
  if (pointers.size > 1) {
    const previous = pinchDistance;
    startGesture();
    if (!previous || !pinchDistance) return;
    const factor = pinchDistance / previous;
    if (lockInput.checked) {
      // Captured angles are fixed images. Magnify the canvas without leaving the capture.
      canvas.style.scale = String(Math.max(1, Math.min(4, Number(canvas.style.scale || 1) * factor)));
    } else {
      state.zoom = Math.max(0.5, Math.min(4, state.zoom * factor));
      const { azimuth, elevation } = current();
      orbit(azimuth, elevation);
    }
    return;
  }
  if (lockInput.checked) {
    const size = canvas.getBoundingClientRect().width / DRAG_STEPS;
    const turn = Math.trunc((event.clientX - dragging.x) / size);
    const climb = Math.trunc((event.clientY - dragging.y) / size);
    dragging.x += turn * size;
    dragging.y += climb * size;
    for (let i = 0; i < Math.abs(turn); i++) step(Math.sign(turn), 0);
    for (let i = 0; i < Math.abs(climb); i++) step(0, Math.sign(climb));
    return;
  }
  const degrees = 360 / canvas.getBoundingClientRect().width;
  const [dx, dy] = [event.clientX - dragging.x, event.clientY - dragging.y];
  if (state.golden && Math.hypot(dx, dy) < 3) return;
  orbit(dragging.azimuth + dx * degrees, dragging.elevation + dy * degrees);
});
canvas.addEventListener("lostpointercapture", (event) => {
  pointers.delete(event.pointerId);
  startGesture();
});
canvas.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    if (lockInput.checked) return; // captured views cannot be zoomed
    const { azimuth, elevation } = current();
    state.zoom = Math.max(0.5, Math.min(4, state.zoom * Math.exp(-event.deltaY * 0.0012)));
    orbit(azimuth, elevation);
  },
  { passive: false },
);
canvas.addEventListener("keydown", (event) => {
  const move = { ArrowLeft: [5, 0], ArrowRight: [-5, 0], ArrowUp: [0, 3], ArrowDown: [0, -3] }[event.key];
  if (!move) return;
  event.preventDefault();
  if (lockInput.checked) return step(Math.sign(move[0]), Math.sign(move[1]));
  const { azimuth, elevation } = current();
  orbit(azimuth + move[0], elevation + move[1]);
});
lockInput.addEventListener("change", lock);
backgroundSelect.addEventListener("change", () => chooseBackground(backgroundSelect.value).catch(report));
element("export").addEventListener("click", exportImage);
azimuthInput.addEventListener("input", () => orbit(Number(azimuthInput.value), current().elevation));
elevationInput.addEventListener("input", () => orbit(current().azimuth, Number(elevationInput.value)));
new ResizeObserver(() => draw()).observe(canvas);

carSelect.addEventListener("change", () => {
  loadCar(version(carSelect.value)).catch(report);
  browse(shownFolder).catch(report);
});
allFoldersInput.addEventListener("change", () => browse(shownFolder).catch(report));
detailedInput.addEventListener("change", () => loadCar(version(carSelect.value)).catch(report));
for (const input of [numbersInput, namesInput])
  input.addEventListener("change", () => {
    applyStamps();
    saveLocation();
    draw();
  });
element<HTMLFormElement>("open").addEventListener("submit", (event) => {
  event.preventDefault();
  if (pathInput.value.trim()) openPath(pathInput.value.trim());
});
saveButton.addEventListener("click", save);
element<HTMLInputElement>("upload").addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  if (input.files?.[0]) upload(input.files[0]);
  input.value = "";
});
element("clear-spec").addEventListener("click", clearSpec);
element<HTMLInputElement>("spec-mip").addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  if (input.files?.[0]) convertSpec(input.files[0]);
  input.value = "";
});
document.addEventListener("dragover", (event) => event.preventDefault());
document.addEventListener("drop", (event) => {
  event.preventDefault();
  const file = event.dataTransfer?.files[0];
  if (file && !takenOver) upload(file); // AI mode takes drops as attachments
});

/** A button that has the server download a data file, then shows what arrived. */
function offerFetch(button: HTMLButtonElement, which: "data" | "detailed", question?: string) {
  const label = button.textContent;
  button.hidden = false;
  button.onclick = async () => {
    if (question && !confirm(question)) return;
    button.disabled = true;
    button.textContent = "Downloading…";
    message.hidden = true;
    const poll = setInterval(async () => {
      const { received, total } = await (await request(`/api/progress?which=${which}`)).json();
      if (!button.disabled || !received) return;
      const percent = total ? Math.min(100, Math.floor((100 * received) / total)) : 0;
      const megabytes = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;
      button.textContent = total
        ? `Downloading… ${percent}% of ${megabytes(total)}`
        : `Downloading… ${megabytes(received)}`;
      button.style.setProperty("--progress", `${percent}%`);
    }, 500);
    try {
      await request(`/api/download?which=${which}`, { method: "POST", headers: { "x-irpaint": "1" } });
      location.reload();
    } catch (error) {
      report(error);
      button.disabled = false;
      button.textContent = label;
      button.style.removeProperty("--progress");
    } finally {
      clearInterval(poll);
    }
  };
}

/** Without a data file there is nothing to show but a way to get it. */
function offerDownload({ url, target }: { url: string; target: string }) {
  element("setup-detail").textContent = `From ${url} to ${target} on the server.`;
  element("setup").hidden = false;
  offerFetch(element("download"), "data");
}

/** Offer newer car data, and the detailed captures to those who can have them. */
async function offerUpdates() {
  const { data, detailed } = await (await request("/api/updates")).json();
  if (data) offerFetch(element("update"), "data", "Replace the car data on the server with the latest release?");
  if (!detailed) return;
  const button = element<HTMLButtonElement>("get-detailed");
  const update = detailed === "update";
  button.textContent = update ? "Update detailed captures" : "Get detailed captures";
  offerFetch(
    button,
    "detailed",
    update ? "Replace the detailed captures on the server with the latest ones?" : undefined,
  );
}

async function start() {
  renderer = new Renderer(canvas);
  renderer.setPaint(BLANK);
  const listing = await (await request("/api/cars")).json();
  if (listing.missing) return offerDownload(listing.missing);
  offerUpdates().catch(report);
  detailedCars = listing.detailed;
  regularIds = new Set(listing.cars.map((car: CarInfo) => car.id));
  // A car that only the detailed captures have, such as one newer than the car data, is listed too.
  cars = [...listing.cars, ...detailedCars.filter((car) => !regularIds.has(car.id))];
  cars.sort((a, b) => a.name.localeCompare(b.name));
  carSelect.replaceChildren(...cars.map((car) => new Option(car.name, car.id)));
  const query = new URLSearchParams(location.search);
  const wanted = query.get("paint");
  const folder = wanted?.split(/[\\/]/).at(-2);
  const listed = cars.find((c) => c.id === query.get("car")) ?? cars.find((c) => c.id === folder) ?? cars[0];
  if (!listed) throw new Error("the data file has no cars");
  detailedInput.checked = query.get("detailed") !== "0";
  numbersInput.checked = query.get("numbers") === "1";
  namesInput.checked = query.get("names") === "1";
  const car = version(listed.id);
  const free = query.has("azimuth") || query.has("elevation");
  if (free) {
    state.azimuth = Number(query.get("azimuth")) || 0;
    state.elevation = Math.max(0, Math.min(MAX_ELEVATION, Number(query.get("elevation")) || 0));
  } else {
    const wantedView = query.get("view") ?? START_VIEW;
    const named = car.presets.find((p) => p.name === wantedView)?.view ?? wantedView;
    state.golden = car.views.find((v) => v.name === named) ?? car.views[0];
  }
  // Locked unless the address says otherwise, or asks for a free angle.
  lockInput.checked = query.has("lock") ? query.get("lock") === "1" : !free;
  carSelect.value = car.id;
  browse().catch(report);
  backgroundSelect.append(...BACKGROUNDS.map((b) => new Option(b.name, b.id)));
  chooseBackground(query.get("background") ?? "").catch(report);
  const wantedSpec = query.get("spec"); // read before opening anything rewrites the address
  if (wanted) openPath(wanted);
  if (wantedSpec) openSpec(wantedSpec);
  await loadCar(car);
  lock();
  await startAi({ cars, takeOver, setCar, show: showPaint, readPixels });
}

// On a phone, only the car and paint controls start open.
if (matchMedia("(max-width: 800px)").matches)
  for (const section of document.querySelectorAll("details")) section.open = false;

setTpProviders({
  viewer: () => {
    if (takenOver || !state.car || (!paint.path && !unsaved.paint)) return undefined;
    return {
      kind: "viewer",
      carId: state.car.id,
      paintPath: paint.path,
      specPath: spec.path,
      paintFile: unsaved.paint,
      specFile: unsaved.spec,
    };
  },
});

start().catch(report);
