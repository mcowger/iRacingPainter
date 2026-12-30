// Operating iRacing's Paint Shop by screen position and by reading its text.
import { nameKey, sameCar } from "./cars";
import type { CaptureDiagnostics } from "./diagnostics";
import { changedPixels, difference, encodePng, isBlank, isToggleOn, luminance, type Picture } from "./image";
import { sleep } from "./interrupt";
import { readLine } from "./ocr";
import { type Pc, REFERENCE_WINDOW, type Region } from "./pc";

type Point = readonly [x: number, y: number];

const PAINT_SHOP_CLOSE: Point = [1862, 69];
const PAINT_ICON: Point = [40, 268];
const MODEL_OPTIONS: Region = { x: 1504, y: 349, width: 126, height: 28 };
const BODY_SELECTOR_HEIGHT = 52;
const SWITCH_X = 1828;
const TITLE_REGION: Region = { x: 68, y: 52, width: 100, height: 28 };
export const CAR_VIEW: Region = { x: 42, y: 186, width: 1416, height: 508 };
const SIDE_PANEL_POINTER: Point = [1663, 500];
const CAR_NAME_REGION: Region = { x: 1478, y: 242, width: 370, height: 22 };
const NAME_LINE_HEIGHT = 20;
const SELECT_NEW_CAR: Region = { x: 1590, y: 278, width: 150, height: 23 };
const SEARCH_LABEL: Region = { x: 1478, y: 324, width: 95, height: 28 };
const LIST_REGION: Region = { x: 1610, y: 345, width: 215, height: 215 };
const LIST_POINTER: Point = [1663, 450];
const NO_RESULTS_REGION: Region = { x: 1532, y: 416, width: 140, height: 22 };
const RESULT_X = 1640;
const TEXT_LEVEL = 150;
const MIN_TEXT_HEIGHT = 8;
const LIST_EDGE = 25;
const MODEL_LOAD = 10; // seconds for the 3D view to show a newly selected car
const SEARCH_ATTEMPTS = 20;
export const ZOOM_OUT_TICKS = 3;
const CHANGED = 1.0; // mean RGB levels; captures of an unchanged view differ by about 0.4
// A tiny car can repaint too few pixels to move the mean above CHANGED, so reloads count strongly changed
// pixels. Reflections settling after a drag reach about 1600; the smallest car's repaint is about 3500.
const REPAINT_LEVEL = 48;
const REPAINTED_PIXELS = 2500;
const SWITCHED_PIXELS = 50; // lettering covers far less than a repaint
const SETTLED = 0.8;
const RELOAD_TIMEOUT = 30;
const SWITCH_SETTLE = 4; // seconds to wait for a stamp switch that this view may not show

export interface Switches {
  paint: number;
  decals: number;
  overlays: readonly (readonly [label: string, y: number])[];
}

/** The optional body selector moves the entire Model Options panel down. */
export async function locateSwitches(pc: Pc): Promise<Switches> {
  for (const offset of [0, NAME_LINE_HEIGHT, BODY_SELECTOR_HEIGHT, BODY_SELECTOR_HEIGHT + NAME_LINE_HEIGHT]) {
    const header = pc.capture({ ...MODEL_OPTIONS, y: MODEL_OPTIONS.y + offset });
    if (nameKey(await readLine(header)) === "modeloptions") {
      return {
        paint: 409 + offset,
        decals: 449 + offset,
        overlays: [
          ["Show Stamps", 472 + offset],
          ["Show Name", 494 + offset],
        ],
      };
    }
  }
  throw new Error("could not locate Model Options in Paint Shop");
}

/** Which stamped lettering Paint Shop draws; "name" is the stamps and the driver name. */
export type Overlays = "none" | "stamps" | "name";

/** Paint Shop's search does not list the car. */
export class CarNotFound extends Error {}

async function click(pc: Pc, [x, y]: Point, settle = 0.5): Promise<void> {
  pc.move(x, y);
  await sleep(0.12);
  pc.press();
  try {
    await sleep(0.08);
  } finally {
    pc.release();
  }
  await sleep(settle);
}

async function scroll(pc: Pc, direction: "up" | "down", notches: number): Promise<void> {
  for (let i = 0; i < notches; i++) {
    pc.wheel(direction);
    await sleep(0.05);
  }
}

export async function drag(pc: Pc, dx: number, dy: number): Promise<void> {
  if (!dx && !dy) return;
  const x = CAR_VIEW.x + Math.floor(CAR_VIEW.width / 2);
  const y = CAR_VIEW.y + Math.floor(CAR_VIEW.height / 2);
  pc.move(x, y);
  await sleep(0.2);
  pc.press();
  try {
    await sleep(0.2);
    for (let step = 1; step <= 10; step++) {
      pc.move(x + Math.floor((dx * step) / 10), y + Math.floor((dy * step) / 10));
      await sleep(0.07);
    }
  } finally {
    pc.release();
  }
  await sleep(1.2);
}

export async function captureView(pc: Pc, debug?: CaptureDiagnostics): Promise<Picture> {
  const start = performance.now();
  let picture = pc.capture(CAR_VIEW);
  if (!isBlank(picture)) return picture;
  debug?.log("blank car view; retrying");
  debug?.image("blank", picture);
  debug?.image("window", pc.capture(REFERENCE_WINDOW));
  for (let retry = 1; retry <= 10; retry++) {
    await sleep(0.5);
    picture = pc.capture(CAR_VIEW);
    if (!isBlank(picture)) {
      debug?.log(`recovered after ${retry} retries in ${Math.round(performance.now() - start)} ms`);
      return picture;
    }
  }
  debug?.image("still-blank", picture);
  throw new Error("the captured car view is blank after 10 retries");
}

/** The view once it differs from previous and has stopped changing. */
export async function captureReloaded(
  pc: Pc,
  previous: Picture,
  name: string,
  debug?: CaptureDiagnostics,
): Promise<Picture> {
  const start = performance.now();
  let last = await captureView(pc, debug);
  while (performance.now() - start < RELOAD_TIMEOUT * 1000) {
    await sleep(0.7);
    const picture = await captureView(pc, debug);
    const changed = changedPixels(picture, previous, REPAINT_LEVEL);
    if (changed >= REPAINTED_PIXELS && difference(picture, last) < SETTLED) {
      debug?.log(`${name}: ${changed} changed pixels in ${Math.round(performance.now() - start)} ms`);
      return picture;
    }
    last = picture;
  }
  debug?.image(`${name}-timeout`, last);
  throw new Error(`Paint Shop did not show the new paint for ${name}`);
}

export function cameraMoved(view: Picture, before: Picture): boolean {
  return difference(view, before) >= CHANGED;
}

/** Keep a picture of the whole window, to show what went wrong or what will be captured. */
export async function saveScreen(pc: Pc, path: string): Promise<void> {
  await Bun.write(path, encodePng(pc.capture(REFERENCE_WINDOW)));
}

/** Return each fully visible name in the open car list with its screen height. */
async function listRows(pc: Pc, offset: number): Promise<[text: string, y: number][]> {
  const picture = pc.capture({ ...LIST_REGION, y: LIST_REGION.y + offset });
  const { width, height } = picture;
  const gray = luminance(picture);
  // The light theme has dark text on white.
  if (gray.toSorted()[gray.length >> 1]! > TEXT_LEVEL) {
    for (let i = 0; i < gray.length; i++) gray[i] = 255 - gray[i]!;
  }
  const lit = Array.from({ length: height }, (_, y) =>
    gray.subarray(y * width, (y + 1) * width).some((level) => level > TEXT_LEVEL),
  );
  const rows: [string, number][] = [];
  let y = 0;
  while (y < height) {
    if (!lit[y]) {
      y++;
      continue;
    }
    const top = y;
    while (y < height && lit[y]) y++;
    // Rows near an edge may be cut off; scrolling brings every row clear of them.
    if (top < LIST_EDGE || y > height - LIST_EDGE || y - top < MIN_TEXT_HEIGHT) continue;
    const first = Math.max(0, top - 5);
    const last = Math.min(height, y + 5);
    const data = new Uint8Array(width * (last - first) * 3);
    for (let i = 0; i < data.length; i += 3) data.fill(255 - gray[first * width + i / 3]!, i, i + 3);
    const text = await readLine({ width, height: last - first, data });
    if (nameKey(text) && !nameKey(text).startsWith("carname")) {
      rows.push([text, LIST_REGION.y + offset + Math.floor((top + y) / 2)]);
    }
  }
  return rows;
}

async function openCarList(pc: Pc, offset: number): Promise<void> {
  await click(pc, [1663, SELECT_NEW_CAR.y + 11 + offset]);
  // Scrolling the list also moves its search box. Never type based on arbitrary dropdown text.
  pc.move(...LIST_POINTER);
  await scroll(pc, "up", 80);
  const label = { ...SEARCH_LABEL, y: SEARCH_LABEL.y + offset };
  for (let i = 0; i < SEARCH_ATTEMPTS; i++) {
    await sleep(0.5);
    if (nameKey(await readLine(pc.capture(label))) === "search") {
      await click(pc, [1545, 370 + offset], 0.4);
      return;
    }
  }
  throw new Error("Paint Shop's car search did not open");
}

async function selectedCar(pc: Pc) {
  for (const offset of [0, NAME_LINE_HEIGHT]) {
    const button = pc.capture({ ...SELECT_NEW_CAR, y: SELECT_NEW_CAR.y + offset });
    if (nameKey(await readLine(button)) !== "selectnewcar") continue;
    let name = await readLine(pc.capture(CAR_NAME_REGION));
    if (offset) name += " " + (await readLine(pc.capture({ ...CAR_NAME_REGION, y: CAR_NAME_REGION.y + offset })));
    return { name, offset };
  }
  return undefined;
}

async function assertSelectedCar(pc: Pc, expected: string): Promise<string> {
  let last = "";
  for (let i = 0; i < 5; i++) {
    last = (await selectedCar(pc))?.name ?? "";
    if (sameCar(last, expected)) return last;
    await sleep(0.6);
  }
  throw new Error(`selected car reads "${last}", expected "${expected}"`);
}

export async function selectCar(pc: Pc, name: string): Promise<void> {
  let current = await selectedCar(pc);
  for (let i = 0; i < 12; i++) {
    await sleep(0.5);
    const previous = current;
    current = await selectedCar(pc);
    if (current && nameKey(current.name) && current.name === previous?.name && current.offset === previous.offset)
      break;
  }
  if (!current) throw new Error("could not locate Select New Car in Paint Shop");
  if (sameCar(current.name, name)) {
    console.log(`car already selected: ${current.name}`);
    return;
  }
  const { offset } = current;
  await openCarList(pc, offset);
  for (const character of name.replace(/[. …]+$/, "")) {
    pc.type(character);
    await sleep(0.04);
  }
  let rows: [string, number][] = [];
  let matches: [string, number][] = [];
  for (let i = 0; i < SEARCH_ATTEMPTS && !matches.length; i++) {
    await sleep(0.5);
    rows = await listRows(pc, offset);
    matches = rows.filter(([text]) => sameCar(text, name));
    if (matches.length) break;
    if (
      nameKey(await readLine(pc.capture({ ...NO_RESULTS_REGION, y: NO_RESULTS_REGION.y + offset }))) ===
      "noresultsfound"
    ) {
      throw new CarNotFound(`searching for "${name}" found nothing`);
    }
  }
  if (!matches.length) {
    const found = rows.map(([text]) => `"${text}"`).join(", ") || "nothing";
    const wanted = nameKey(name);
    // Only a list of longer names holding this one shows the search worked without it.
    if (!rows.length || rows.some(([text]) => !nameKey(text).includes(wanted) && !/(\.\.|…)$/.test(text))) {
      throw new Error(`Paint Shop's car search did not work; its list shows ${found}`);
    }
    throw new CarNotFound(`searching for "${name}" found ${found}`);
  }
  const exact = matches.find(([text]) => nameKey(text) === nameKey(name));
  await click(pc, [RESULT_X, (exact ?? matches[0]!)[1]], 1.2);
  const selected = await assertSelectedCar(pc, name);
  await sleep(MODEL_LOAD);
  console.log(`selected car: ${selected}`);
}

function switchOn(pc: Pc, y: number): boolean {
  return isToggleOn(pc.capture({ x: SWITCH_X - 28, y: y - 8, width: 56, height: 16 }));
}

export async function customDecalsOn(pc: Pc): Promise<boolean> {
  return switchOn(pc, (await locateSwitches(pc)).decals);
}

export async function showOverlays(pc: Pc, switches: Switches, overlays: Overlays): Promise<void> {
  const wanted = [overlays !== "none", overlays === "name"];
  for (const [index, [label, y]] of switches.overlays.entries()) {
    if (switchOn(pc, y) === wanted[index]) continue;
    await click(pc, [SWITCH_X, y]);
    if (switchOn(pc, y) !== wanted[index]) {
      throw new Error(`could not ${wanted[index] ? "enable" : "disable"} ${label}`);
    }
  }
}

/**
 * The view once it has stopped changing after the stamp switches. Not every view shows the
 * lettering, so one that stays like previous is accepted after SWITCH_SETTLE.
 */
export async function captureSwitched(pc: Pc, previous: Picture, debug?: CaptureDiagnostics): Promise<Picture> {
  const start = performance.now();
  let last = await captureView(pc, debug);
  while (performance.now() - start < RELOAD_TIMEOUT * 1000) {
    await sleep(0.7);
    const picture = await captureView(pc, debug);
    const elapsed = (performance.now() - start) / 1000;
    if (
      difference(picture, last) < SETTLED &&
      (elapsed >= SWITCH_SETTLE || (elapsed >= 1.4 && changedPixels(picture, previous) >= SWITCHED_PIXELS))
    ) {
      return picture;
    }
    last = picture;
  }
  debug?.image("switch-timeout", last);
  throw new Error("the car view did not settle after switching stamps");
}

/** Run use with stamps and name hidden; it may show them. The owner's switches come back. */
export async function withoutOverlays(pc: Pc, switches: Switches, use: () => Promise<void>): Promise<void> {
  const original = switches.overlays.map(([, y]) => [y, switchOn(pc, y)] as const);
  const changed = () => original.filter(([y, on]) => switchOn(pc, y) !== on);
  try {
    await showOverlays(pc, switches, "none");
    await use();
  } finally {
    if (changed().length && (await paintShopIsOpen(pc))) {
      for (const [y] of changed()) await click(pc, [SWITCH_X, y]);
    }
  }
  if (changed().length) throw new Error("Could not restore Show Stamps and Show Name. Check Paint Shop.");
}

export async function ensureCustomPaint(pc: Pc, switches: Switches): Promise<void> {
  for (let i = 0; i < 10; i++) {
    if (switchOn(pc, switches.paint)) return;
    await sleep(0.5);
  }
  await click(pc, [SWITCH_X, switches.paint], 1.5);
  for (let i = 0; i < 6; i++) {
    if (switchOn(pc, switches.paint)) return;
    await sleep(0.5);
  }
  throw new Error("could not enable Show Custom Paint");
}

export async function zoomOut(pc: Pc): Promise<void> {
  pc.move(CAR_VIEW.x + Math.floor(CAR_VIEW.width / 2), CAR_VIEW.y + Math.floor(CAR_VIEW.height / 2));
  await sleep(0.2);
  for (let i = 0; i < ZOOM_OUT_TICKS; i++) {
    pc.wheel("down");
    await sleep(0.2);
  }
  await sleep(0.8);
}

/** Close and reopen Paint Shop so the camera returns to its default view. */
export async function reopenPaintShop(pc: Pc): Promise<void> {
  await click(pc, PAINT_SHOP_CLOSE, 1.2);
  await click(pc, PAINT_ICON, 2.5);
  // The side panel keeps its scroll position between openings.
  pc.move(...SIDE_PANEL_POINTER);
  await scroll(pc, "up", 30);
  await sleep(1);
}

export async function paintShopIsOpen(pc: Pc): Promise<boolean> {
  return nameKey(await readLine(pc.capture(TITLE_REGION))) === "paintshop";
}

/** Turn custom paint off and leave Paint Shop as it opens, ignoring what can no longer be done. */
export async function closePaintShop(pc: Pc, switches?: Switches): Promise<void> {
  try {
    if (switches && switchOn(pc, switches.paint)) await click(pc, [SWITCH_X, switches.paint], 1);
    await reopenPaintShop(pc);
  } catch {
    // The window may be gone or covered; the paint file is restored either way.
  }
}
