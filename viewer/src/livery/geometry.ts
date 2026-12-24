/** Measure a car from its position map: extents, wheel arches, wings, number panels. */
import { Distance, fill, label } from "./holes.ts";
import { type PositionMap, positionMap } from "./posmap.ts";
import {
  type Arch,
  type Canvas,
  type Car,
  type FrontWing,
  type MeasureInput,
  type Panel,
  type Region,
  type Vec3,
  type Wing,
  SHEET,
} from "./types.ts";

const MIN_REGION = 500; // texels; smaller guide-layer regions are ignored

export async function measureCar(input: MeasureInput): Promise<Car> {
  return measure(input.id, positionMap(input.id, input.pack, input.cache), input.paintable, input.numberLayer);
}

/** The measurements of a car whose position map is already made. */
export function measure(id: string, map: PositionMap, paintable: Uint8Array, numberLayer?: Uint8Array): Car {
  const { pos: meshPos, nrm: meshNrm, onMesh } = map;
  const { pos, covered } = fill(meshPos, onMesh, paintable, SHEET, SHEET);

  let count = 0;
  for (let at = 0; at < covered.length; at++) count += covered[at];
  const y = new Int32Array(count);
  const x = new Int32Array(count);
  const p = new Float32Array(count * 3);
  const nrm = new Float32Array(count * 3);
  const lat = new Float32Array(count);
  const sharp = new Uint8Array(count);
  const nearest = new Distance();
  nearest.run(onMesh, SHEET, SHEET);
  // a position that repeats the next texel's was clamped to the nearest known one
  const repeats = (at: number, next: number) =>
    covered[next] &&
    (pos[next * 3] - pos[at * 3]) ** 2 +
      (pos[next * 3 + 1] - pos[at * 3 + 1]) ** 2 +
      (pos[next * 3 + 2] - pos[at * 3 + 2]) ** 2 <
      1e-10;
  for (let at = 0, m = 0; at < covered.length; at++) {
    if (!covered[at]) continue;
    x[m] = at % SHEET;
    y[m] = (at - x[m]) / SHEET;
    lat[m] = pos[at * 3 + 1];
    const from = nearest.nearest[at] * 3;
    p[m * 3] = pos[at * 3];
    p[m * 3 + 1] = Math.abs(lat[m]);
    p[m * 3 + 2] = pos[at * 3 + 2];
    nrm[m * 3] = meshNrm[from];
    nrm[m * 3 + 1] = lat[m] < 0 ? -meshNrm[from + 1] : meshNrm[from + 1];
    nrm[m * 3 + 2] = meshNrm[from + 2];
    sharp[m] = (x[m] < SHEET - 1 && repeats(at, at + 1)) || (y[m] < SHEET - 1 && repeats(at, at + SHEET)) ? 0 : 1;
    m++;
  }

  // mesh texels, folded onto the right side
  let meshCount = 0;
  for (let at = 0; at < onMesh.length; at++) meshCount += onMesh[at];
  const long = new Float32Array(meshCount);
  const side = new Float32Array(meshCount); // |lat|
  const up = new Float32Array(meshCount);
  const facing = new Float32Array(meshCount * 3); // |normal|
  let tail = Infinity;
  let nose = -Infinity;
  let half = 0;
  let floor = Infinity;
  for (let at = 0, m = 0; at < onMesh.length; at++) {
    if (!onMesh[at]) continue;
    long[m] = meshPos[at * 3];
    side[m] = Math.abs(meshPos[at * 3 + 1]);
    up[m] = meshPos[at * 3 + 2];
    for (let k = 0; k < 3; k++) facing[m * 3 + k] = Math.abs(meshNrm[at * 3 + k]);
    tail = Math.min(tail, long[m]);
    nose = Math.max(nose, long[m]);
    half = Math.max(half, side[m]);
    floor = Math.min(floor, up[m]);
    m++;
  }
  let roof = -Infinity;
  for (let m = 0; m < meshCount; m++) if (long[m] > tail + 0.5) roof = Math.max(roof, up[m]); // not the rear wing

  const points: Points = { count: meshCount, long, side, up, facing, tail, nose, half };
  const arches = findArches(points);
  const wing = findWing(points);
  const frontWing = arches.length ? null : findFrontWing(points);
  const wingPlane = new Uint8Array(count);
  const endplate = new Uint8Array(count);
  if (wing) {
    const plate = wing.plate;
    for (let m = 0; m < count; m++) {
      const l = p[m * 3];
      const a = p[m * 3 + 1];
      const u = p[m * 3 + 2];
      const fin = a < 0.04 && Math.abs(nrm[m * 3 + 1]) > 0.7;
      wingPlane[m] = l < wing.front && u > wing.low - 0.02 && a <= wing.span - 0.04 && !fin ? 1 : 0;
      endplate[m] =
        plate && l < plate.longHigh + 0.01 && u >= plate.upLow - 0.005 && a > wing.span - 0.04 && a < wing.span + 0.05
          ? 1
          : 0;
    }
  }

  const regions = (solid: Uint8Array) => findRegions(map, solid);
  return {
    id,
    count,
    covered,
    y,
    x,
    p,
    nrm,
    lat,
    sharp,
    tail,
    nose,
    half,
    floor,
    roof,
    canvas(canvas: Canvas) {
      const source = [
        [tail, nose],
        [0, half],
        [floor, roof],
      ];
      const target = [canvas.long, [0, canvas.half], canvas.up];
      const scale = source.map(([a, b], k) => Math.abs(target[k][1] - target[k][0]) / Math.abs(b - a));
      return (at: Float32Array) => {
        const out = new Float32Array(at.length);
        for (let i = 0; i < at.length; i++) {
          const k = i % 3;
          out[i] = (at[i] - source[k][0]) * scale[k] + target[k][0];
        }
        return out;
      };
    },
    arches,
    wing,
    frontWing,
    wingPlane,
    endplate,
    bodyHalf: bodyHalf(points, wing, frontWing),
    numbers: numberLayer ? findNumbers(regions(numberLayer)) : [],
    regions,
  };
}

/** The mesh texels of a car, folded onto the right side. */
interface Points {
  count: number;
  long: Float32Array;
  side: Float32Array;
  up: Float32Array;
  facing: Float32Array;
  tail: number;
  nose: number;
  half: number;
}

/** (low, high) of the runs of values separated by more than `gap`; stray texels are dropped. */
function groups(values: Float32Array, length: number, gap: number): [number, number][] {
  const sorted = values.subarray(0, length).sort();
  const found: [number, number][] = [];
  for (let i = 1, start = 0; i <= length; i++) {
    if (i < length && sorted[i] - sorted[i - 1] <= gap) continue;
    if (i - start > 60) found.push([sorted[start], sorted[i - 1]]);
    start = i;
  }
  return found;
}

const ARCH_NEAR = 0.12; // radii
const ARCH_FAR = 0.42;
const ARCH_FROM = 20; // upper arc searched, degrees
const ARCH_TO = 164;
const ARCH_STEP = 4;
const ARCH_BINS = (ARCH_TO - ARCH_FROM) / ARCH_STEP;

/** The nearest point from a centre in each angular step: the rim of the hole around it. */
class Rim {
  private squared = new Float64Array(ARCH_BINS);
  private point = new Int32Array(ARCH_BINS);
  long = new Float64Array(ARCH_BINS);
  up = new Float64Array(ARCH_BINS);
  radius = new Float64Array(ARCH_BINS);
  count = 0;

  find(long: Float32Array, up: Float32Array, length: number, x: number, y: number): void {
    const { squared, point } = this;
    squared.fill(ARCH_FAR * ARCH_FAR);
    point.fill(-1);
    for (let i = 0; i < length; i++) {
      const dy = up[i] - y;
      if (dy <= 0) continue; // below the arc
      const dx = long[i] - x;
      const r = dx * dx + dy * dy;
      if (r >= ARCH_FAR * ARCH_FAR) continue;
      const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
      if (angle < ARCH_FROM || angle >= ARCH_TO) continue;
      const bin = Math.floor((angle - ARCH_FROM) / ARCH_STEP);
      if (r < squared[bin]) {
        squared[bin] = r;
        point[bin] = i;
      }
    }
    this.count = 0;
    for (let bin = 0; bin < ARCH_BINS; bin++) {
      if (point[bin] < 0) continue;
      this.long[this.count] = long[point[bin]];
      this.up[this.count] = up[point[bin]];
      this.radius[this.count++] = Math.sqrt(squared[bin]);
    }
  }
}

/** Least-squares circle through the rim with a soft-L1 loss, from a nearby start. */
function fitCircle(rim: Rim, start: number[]): number[] {
  const F = 0.01; // residuals beyond this count linearly
  const cost = ([x, y, r]: number[]) => {
    let sum = 0;
    for (let i = 0; i < rim.count; i++) {
      const f = Math.hypot(rim.long[i] - x, rim.up[i] - y) - r;
      sum += Math.sqrt(1 + (f / F) ** 2) - 1;
    }
    return sum;
  };
  let circle = start;
  let current = cost(circle);
  let damping = 1e-3;
  for (let iteration = 0; iteration < 200 && damping < 1e8; iteration++) {
    // reweighted Gauss-Newton step, Levenberg-Marquardt damped
    const a = [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ];
    for (let i = 0; i < rim.count; i++) {
      const dx = circle[0] - rim.long[i];
      const dy = circle[1] - rim.up[i];
      const length = Math.hypot(dx, dy) || 1e-12;
      const f = length - circle[2];
      const weight = 1 / Math.sqrt(1 + (f / F) ** 2);
      const j = [dx / length, dy / length, -1];
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 3; col++) a[row][col] += weight * j[row] * j[col];
        a[row][3] -= weight * j[row] * f;
      }
    }
    for (let row = 0; row < 3; row++) a[row][row] *= 1 + damping;
    for (let col = 0; col < 3; col++)
      for (let row = col + 1; row < 3; row++) {
        const t = a[row][col] / a[col][col];
        for (let k = col; k < 4; k++) a[row][k] -= t * a[col][k];
      }
    const step = [0, 0, 0];
    for (let row = 2; row >= 0; row--) {
      let rest = a[row][3];
      for (let col = row + 1; col < 3; col++) rest -= a[row][col] * step[col];
      step[row] = rest / a[row][row];
    }
    const next = circle.map((v, k) => v + step[k]);
    const value = cost(next);
    if (value < current) {
      const small = Math.hypot(...step) < 1e-9;
      [circle, current, damping] = [next, value, damping / 10];
      if (small) break;
    } else damping *= 10;
  }
  return circle;
}

/**
 * Circle through the wheel arch on one end of the car, or null: a coarse search for the
 * centre whose rim is most nearly circular, then a robust least-squares fit.
 */
function fitArch(long: Float32Array, up: Float32Array, sign: number): Arch | null {
  const rim = new Rim();
  const nearLong = new Float32Array(long.length);
  const nearUp = new Float32Array(long.length);
  const radius = new Float64Array(ARCH_BINS);
  const off = new Float64Array(ARCH_BINS);
  let agreeing = 18; // half of the angular steps must agree
  let spread = 0;
  let circle: number[] | undefined;
  for (let i = 0; i < 40; i++) {
    const x = sign * (0.5 + i * 0.02);
    let near = 0;
    for (let m = 0; m < long.length; m++)
      if (Math.abs(long[m] - x) < ARCH_FAR) {
        nearLong[near] = long[m];
        nearUp[near++] = up[m];
      }
    for (let j = 0; j < 11; j++) {
      const y = -0.03 + j * 0.02;
      rim.find(nearLong, nearUp, near, x, y);
      let kept = 0;
      for (let k = 0; k < rim.count; k++) if (rim.radius[k] > ARCH_NEAR) radius[kept++] = rim.radius[k]; // texels close by: not in an arch
      if (!kept) continue;
      const sorted = radius.subarray(0, kept).sort();
      const median = (sorted[(kept - 1) >> 1] + sorted[kept >> 1]) / 2;
      let count = 0;
      for (let k = 0; k < kept; k++) {
        const d = Math.abs(sorted[k] - median);
        if (d < 0.01) off[count++] = d;
      }
      let sum = 0;
      for (let k = 0; k < count; k++) sum += off[k];
      if (count > agreeing || (count === agreeing && -sum > spread)) {
        [agreeing, spread, circle] = [count, -sum, [x, y, median]];
      }
    }
  }
  if (!circle) return null;
  for (let i = 0; i < 6; i++) {
    rim.find(long, up, long.length, circle[0], circle[1]);
    circle = fitCircle(rim, circle);
  }
  return { long: circle[0], up: circle[1], radius: circle[2] };
}

/** Rear then front arch; empty on an open-wheel car. */
function findArches({ count, long, side, up, facing, half }: Points): Arch[] {
  const flankLong = new Float32Array(count);
  const flankUp = new Float32Array(count);
  let n = 0;
  for (let m = 0; m < count; m++)
    if (side[m] > 0.75 * half && facing[m * 3 + 1] > 0.5) {
      flankLong[n] = long[m];
      flankUp[n++] = up[m];
    }
  const found = [-1, 1].map((sign) => fitArch(flankLong.subarray(0, n), flankUp.subarray(0, n), sign));
  return found[0] && found[1] ? (found as Arch[]) : [];
}

function findWing({ count, long, side, up, facing, tail }: Points): Wing | null {
  const flat = (m: number) => facing[m * 3 + 2] > 0.5 && side[m] > 0.05 && side[m] < 0.45;
  const values = new Float32Array(count);
  const heights = (from: number, to: number, gap: number) => {
    let n = 0;
    for (let m = 0; m < count; m++) if (long[m] >= from && long[m] < to && flat(m)) values[n++] = up[m];
    return groups(values, n, gap);
  };
  const rear = heights(-Infinity, tail + 0.15, 0.05);
  if (rear.length < 2) return null;
  const deckHigh = rear[rear.length - 2][1];
  const deckLow = rear[rear.length - 2][0];
  let [low, high] = rear[rear.length - 1];
  let front = tail + 0.12;
  for (;;) {
    // follow the plane forward while it stays clear of the body
    const here = heights(front, front + 0.03, 0.03).at(-1);
    if (!here || here[0] < low - 0.04 || here[1] > high + 0.04) break;
    low = Math.min(low, here[0]);
    high = Math.max(high, here[1]);
    front += 0.03;
  }
  let span = -Infinity;
  for (let m = 0; m < count; m++) if (long[m] < front && up[m] > low) span = Math.max(span, side[m]);
  if (span === -Infinity) return null;
  const isPlate = (m: number) =>
    long[m] < front && side[m] > span - 0.04 && side[m] < span + 0.01 && facing[m * 3 + 1] > 0.7;
  let n = 0;
  for (let m = 0; m < count; m++) if (isPlate(m)) values[n++] = up[m];
  const runs = groups(values, n, 0.02);
  if (!runs.length) return { front, low, span, plate: null };
  let base = runs[runs.length - 1][0];
  if (base < deckLow - 0.05) base = deckHigh; // the endplate runs down into the flank: stop at the deck
  const plate = { longLow: Infinity, longHigh: -Infinity, upLow: base, upHigh: -Infinity };
  for (let m = 0; m < count; m++) {
    if (!isPlate(m) || up[m] < base) continue;
    plate.longLow = Math.min(plate.longLow, long[m]);
    plate.longHigh = Math.max(plate.longHigh, long[m]);
    plate.upHigh = Math.max(plate.upHigh, up[m]);
  }
  return { front, low, span, plate };
}

function findFrontWing({ count, long, side, up, tail, nose, half }: Points): FrontWing | null {
  const outer = (m: number) => side[m] > 0.6 * half && long[m] > (tail + nose) / 2;
  const values = new Float32Array(count);
  let n = 0;
  for (let m = 0; m < count; m++) if (outer(m)) values[n++] = long[m];
  const last = groups(values, n, 0.1).at(-1);
  if (!last) return null;
  const [back, front] = last;
  let top = -Infinity;
  let span = 0;
  for (let m = 0; m < count; m++) {
    if (!outer(m) || long[m] < back) continue;
    top = Math.max(top, up[m]);
    span = Math.max(span, side[m]);
  }
  return { back, front, top, span };
}

/** Function long -> half width of the body, wings left out. */
function bodyHalf({ count, long, side, up, tail, nose, half }: Points, wing: Wing | null, frontWing: FrontWing | null) {
  const SLOTS = 40;
  const width = new Float64Array(SLOTS);
  const step = (nose - tail) / SLOTS;
  for (let m = 0; m < count; m++) {
    if (wing && long[m] < wing.front && up[m] > (wing.plate ? wing.plate.upLow : wing.low)) continue;
    if (frontWing && long[m] > frontWing.back - 0.05 && side[m] > 0.3 * half) continue;
    const slot = Math.max(0, Math.min(SLOTS - 1, Math.floor((long[m] - tail) / step)));
    width[slot] = Math.max(width[slot], side[m]);
  }
  const middles: number[] = [];
  const known: number[] = [];
  for (let slot = 0; slot < SLOTS; slot++) {
    if (!width[slot]) continue;
    middles.push(tail + (slot + 0.5) * step);
    known.push(width[slot]);
  }
  // Gaussian smoothing, sigma 1.5, reflecting at the ends
  const n = known.length;
  const weights = Array.from({ length: 13 }, (_, i) => Math.exp(-0.5 * ((i - 6) / 1.5) ** 2));
  const total = weights.reduce((a, b) => a + b);
  const smooth = known.map((_, i) =>
    weights.reduce((sum, weight, k) => {
      let at = (i + k - 6) % (2 * n);
      if (at < 0) at += 2 * n;
      return sum + (weight / total) * known[at < n ? at : 2 * n - 1 - at];
    }, 0),
  );
  return (at: number) => {
    if (at <= middles[0]) return smooth[0];
    for (let i = 1; i < n; i++)
      if (at <= middles[i])
        return smooth[i - 1] + ((smooth[i] - smooth[i - 1]) * (at - middles[i - 1])) / (middles[i] - middles[i - 1]);
    return smooth[n - 1];
  };
}

/** Where each region of a template layer sits. */
function findRegions({ pos: meshPos, nrm, onMesh }: PositionMap, solid: Uint8Array): Region[] {
  const { pos, covered } = fill(meshPos, onMesh, solid, SHEET, SHEET);
  const { labels, components } = label(solid, SHEET, SHEET, true);
  const found: Region[] = [];
  for (const box of components) {
    if (box.size < MIN_REGION) continue;
    const low: Vec3 = [Infinity, Infinity, Infinity];
    const high: Vec3 = [-Infinity, -Infinity, -Infinity];
    const normal: Vec3 = [0, 0, 0];
    let placed = 0;
    let faced = 0;
    for (let y = box.y0; y < box.y1; y++)
      for (let x = box.x0; x < box.x1; x++) {
        const at = y * SHEET + x;
        if (labels[at] !== box.label) continue;
        if (covered[at]) {
          placed++;
          for (let k = 0; k < 3; k++) {
            low[k] = Math.min(low[k], pos[at * 3 + k]);
            high[k] = Math.max(high[k], pos[at * 3 + k]);
          }
        }
        if (onMesh[at]) {
          faced++;
          for (let k = 0; k < 3; k++) normal[k] += Math.abs(nrm[at * 3 + k]);
        }
      }
    if (!placed) continue;
    found.push({
      low,
      high,
      normal: [normal[0] / faced, normal[1] / faced, normal[2] / faced],
      share: placed / box.size,
    });
  }
  return found;
}

/** Number panels from the regions of the template's number layer. */
function findNumbers(regions: Region[]): Panel[] {
  const panels: Panel[] = [];
  for (const { low, high, normal, share } of regions) {
    if (share < 0.5) continue;
    const facing =
      normal[1] === Math.max(...normal) ? "side" : normal[2] > 0.6 || (low[0] + high[0]) / 2 > 0 ? "top" : "rear";
    // digits can be separate regions
    const other = panels.find(
      (o) =>
        o.facing === facing &&
        Math.max(...[0, 1, 2].map((k) => Math.max(o.low[k] - high[k], low[k] - o.high[k]))) < 0.04,
    );
    if (other) {
      other.low = other.low.map((v, k) => Math.min(low[k], v)) as Vec3;
      other.high = other.high.map((v, k) => Math.max(high[k], v)) as Vec3;
    } else panels.push({ facing, low, high });
  }
  return panels;
}
