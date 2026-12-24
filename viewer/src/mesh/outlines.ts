// Stage 4: each orbit's empty backdrop (one unit per orbit), then each view's car outline (one
// unit per view). A black car is far darker than Paint Shop's backdrop, which does not turn with
// the car.
import type { Picture } from "../capture/image";
import { components, dilate, erode } from "./mask";
import type { View } from "./read";

const DARK = 75; // brightest level of the black-painted car
const MIN_GAP_PIXELS = 150;
const EDGE_COLUMNS = 100; // at each side of the frame, clear of the car and its shadow
const BACKDROP_MATCH = 12; // levels
const FAINT_SHADOW_RATIO = 0.98;
const BACKDROP_PERCENTILE = 80; // high enough to skip shadows

/** Per pixel, whether it is dark enough, or painted, to be car. */
function darkMask({ black, painted }: View): Uint8Array {
  const { data } = black;
  return Uint8Array.from(painted, (paint, i) =>
    paint || Math.max(data[i * 3]!, data[i * 3 + 1]!, data[i * 3 + 2]!) < DARK ? 1 : 0,
  );
}

export function median(values: Float64Array): number {
  values.sort();
  return (values[(values.length - 1) >> 1]! + values[values.length >> 1]!) / 2;
}

/** The scene without the car, from the views of one orbit. */
export function findBackdrop(views: View[]): Picture {
  const { width, height } = views[0]!;
  const nearCar = views.map((view) => dilate(darkMask(view), view, 9));
  const plate = new Float32Array(width * height * 3);
  const known = new Uint8Array(width * height);
  const clear = [0, 1, 2].map(() => new Float64Array(views.length));
  for (let i = 0; i < known.length; i++) {
    let count = 0;
    for (const [v, { black }] of views.entries()) {
      if (nearCar[v]![i]) continue;
      for (let c = 0; c < 3; c++) clear[c]![count] = black.data[i * 3 + c]!;
      count++;
    }
    if (count < views.length / 2) continue;
    known[i] = 1;
    const position = (count - 1) * (BACKDROP_PERCENTILE / 100);
    for (let c = 0; c < 3; c++) {
      const ordered = clear[c]!.subarray(0, count).sort();
      const below = ordered[Math.floor(position)]!;
      plate[i * 3 + c] = below + (ordered[Math.ceil(position)]! - below) * (position % 1);
    }
  }

  // The car always hides the middle, but the backdrop changes little along a row. With few views,
  // some floor is shadowed in most of them; it is darker than both frame edges.
  const brightness = Float64Array.from(known, (_, i) => (plate[i * 3]! + plate[i * 3 + 1]! + plate[i * 3 + 2]!) / 3);
  const shadowed = new Uint8Array(known.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const edge = Math.min(
      median(brightness.slice(row, row + EDGE_COLUMNS)),
      median(brightness.slice(row + width - EDGE_COLUMNS, row + width)),
    );
    for (let x = EDGE_COLUMNS; x < width - EDGE_COLUMNS; x++) {
      if (known[row + x] && brightness[row + x]! < FAINT_SHADOW_RATIO * edge) shadowed[row + x] = 1;
    }
  }
  const spread = dilate(shadowed, { width, height }, 9);
  for (let i = 0; i < known.length; i++) known[i]! &= spread[i]! ^ 1;

  const data = new Uint8Array(plate.length);
  for (let y = 0; y < height; y++) {
    const columns: number[] = [];
    for (let x = 0; x < width; x++) if (known[y * width + x]) columns.push(x);
    if (!columns.length) continue;
    let next = 0;
    for (let x = 0; x < width; x++) {
      while (next < columns.length && columns[next]! < x) next++;
      const right = columns[Math.min(next, columns.length - 1)]!;
      const left = right > x && next ? columns[next - 1]! : right;
      const along = right === left ? 0 : (x - left) / (right - left);
      for (let c = 0; c < 3; c++) {
        const from = plate[(y * width + left) * 3 + c]!;
        data[(y * width + x) * 3 + c] = Math.round(from + (plate[(y * width + right) * 3 + c]! - from) * along);
      }
    }
  }
  return { width, height, data };
}

/** Per pixel, whether the view shows car there. */
export function findOutline(view: View, backdrop: Picture): Uint8Array {
  const { width, height, black } = view;
  const closed = erode(dilate(darkMask(view), view, 5), view, 5);
  const blobs = components(closed, view, 8);
  const largest = blobs.areas.indexOf(Math.max(...blobs.areas));
  const car = Uint8Array.from(blobs.labels, (label) => (label === largest ? 1 : 0));

  // Bright details inside the outline are car; only gaps showing the backdrop are not.
  const gaps = components(
    car.map((set) => set ^ 1),
    view,
    4,
  );
  const outside = new Set<number>();
  for (let x = 0; x < width; x++) outside.add(gaps.labels[x]!).add(gaps.labels[(height - 1) * width + x]!);
  for (let y = 0; y < height; y++) outside.add(gaps.labels[y * width]!).add(gaps.labels[y * width + width - 1]!);
  const differences = gaps.areas.map(() => [] as number[]);
  for (let i = 0; i < car.length; i++) {
    const gap = gaps.labels[i]!;
    if (!gap || outside.has(gap) || gaps.areas[gap]! < MIN_GAP_PIXELS) continue;
    let difference = 0;
    for (let c = 0; c < 3; c++) {
      difference = Math.max(difference, Math.abs(black.data[i * 3 + c]! - backdrop.data[i * 3 + c]!));
    }
    differences[gap]!.push(difference);
  }
  const filled = gaps.areas.map(
    (area, gap) =>
      gap > 0 &&
      !outside.has(gap) &&
      (area < MIN_GAP_PIXELS || median(Float64Array.from(differences[gap]!)) > BACKDROP_MATCH),
  );
  for (let i = 0; i < car.length; i++) if (filled[gaps.labels[i]!]) car[i] = 1;
  return car;
}
