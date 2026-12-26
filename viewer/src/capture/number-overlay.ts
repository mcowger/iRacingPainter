import type { Picture } from "./image";

export interface Calibration {
  black: Picture;
  white: Picture;
  stampedBlack: Picture;
  stampedWhite: Picture;
}

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: number[];
}

export interface StampView {
  calibration: Calibration;
  difference: Uint8Array;
  regions: Region[];
}

const SIGNAL = 24;
const EDGE = 5;
const COLS = 32;
const ROWS = 24;
const MIN_PAIR = 0.76;
const MIN_MARGIN = 0.06;

export function checkSize(base: Picture, other: Picture) {
  if (base.width !== other.width || base.height !== other.height) throw new Error("capture dimensions differ");
}

// Pixels unchanged between black and white may be painted trim rather than stamps. Compare each
// paint to its own stamped reference instead. A two-pixel step bridges small breaks in the outline.
export function stampView(calibration: Calibration, groupDigits = true): StampView {
  const { black, white, stampedBlack, stampedWhite } = calibration;
  for (const picture of [white, stampedBlack, stampedWhite]) checkSize(black, picture);
  const { width, height } = black;
  const difference = new Uint8Array(width * height);
  let changed = 0;
  for (let p = 0; p < difference.length; p++) {
    let peak = 0;
    for (let j = p * 3; j < p * 3 + 3; j++)
      peak = Math.max(
        peak,
        Math.abs(black.data[j] - stampedBlack.data[j]),
        Math.abs(white.data[j] - stampedWhite.data[j]),
      );
    difference[p] = peak;
    if (peak >= SIGNAL) changed++;
  }
  if (changed > difference.length * 0.25) throw new Error("too much of the frame changed between stamp states");
  const seen = new Uint8Array(difference.length);
  const regions: Region[] = [];
  for (let start = 0; start < difference.length; start++) {
    if (seen[start] || difference[start] < SIGNAL) continue;
    const pixels = [start];
    seen[start] = 1;
    let left = width,
      top = height,
      right = 0,
      bottom = 0;
    for (let i = 0; i < pixels.length; i++) {
      const p = pixels[i],
        x = p % width,
        y = Math.floor(p / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      for (let row = Math.max(0, y - 2); row <= Math.min(height - 1, y + 2); row++) {
        for (let col = Math.max(0, x - 2); col <= Math.min(width - 1, x + 2); col++) {
          const k = row * width + col;
          if (seen[k] || difference[k] < SIGNAL) continue;
          seen[k] = 1;
          pixels.push(k);
        }
      }
    }
    if (pixels.length >= 35 && left > 0 && right < width - 1 && top > 0 && bottom < height - 1)
      regions.push({ x: left, y: top, width: right - left + 1, height: bottom - top + 1, pixels });
  }
  if (!groupDigits) return { calibration, difference, regions };
  // Separate glyphs on the same baseline must be scored as a unit. Otherwise a confident
  // match on one digit can leave the rest of a number visible.
  regions.sort((a, b) => a.x - b.x);
  for (let i = 0; i < regions.length; i++) {
    const a = regions[i];
    if (a.height < 10) continue;
    for (let j = i + 1; j < regions.length; j++) {
      const b = regions[j];
      const gap = b.x - a.x - a.width;
      if (gap > a.height * 0.4) break;
      if (
        gap < -0.25 * a.height ||
        Math.abs(a.y - b.y) > 0.18 * a.height ||
        Math.abs(a.y + a.height - b.y - b.height) > 0.18 * a.height
      )
        continue;
      const top = Math.min(a.y, b.y),
        bottom = Math.max(a.y + a.height, b.y + b.height);
      a.width = Math.max(a.width, b.x + b.width - a.x);
      a.y = top;
      a.height = bottom - top;
      for (const p of b.pixels) a.pixels.push(p);
      regions.splice(j--, 1);
    }
  }
  return { calibration, difference, regions };
}

// Rotate before normalizing the bounding box. Opposite wing endplates can lean in opposite directions.
function silhouette(view: StampView, region: Region, degrees: number) {
  const { width, height } = view.calibration.black;
  const c = Math.cos((degrees * Math.PI) / 180),
    s = Math.sin((degrees * Math.PI) / 180);
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const p of region.pixels) {
    const x = p % width,
      y = Math.floor(p / width),
      u = x * c + y * s,
      v = y * c - x * s;
    left = Math.min(left, u);
    right = Math.max(right, u);
    top = Math.min(top, v);
    bottom = Math.max(bottom, v);
  }
  const bits = new Uint8Array(COLS * ROWS);
  let count = 0;
  for (let j = 0; j < ROWS; j++)
    for (let i = 0; i < COLS; i++) {
      const u = left + ((right - left) * i) / (COLS - 1),
        v = top + ((bottom - top) * j) / (ROWS - 1);
      const x = Math.round(u * c - v * s),
        y = Math.round(u * s + v * c);
      if (x >= 0 && x < width && y >= 0 && y < height && view.difference[y * width + x] >= SIGNAL) {
        bits[j * COLS + i] = 1;
        count++;
      }
    }
  return { bits, count, degrees };
}

export interface Shape {
  bits: Uint8Array;
  count: number;
  degrees: number;
}
function overlap(a: Shape, b: Shape) {
  let both = 0;
  for (let i = 0; i < a.bits.length; i++) both += a.bits[i] & b.bits[i];
  return both;
}

// On small, thin digits a single rounding difference can move most of a stroke.
// Count near misses in both directions, but give exact overlaps more weight.
function nearby(a: Shape, b: Shape) {
  let count = 0;
  for (let i = 0; i < a.bits.length; i++) {
    if (!a.bits[i] || b.bits[i]) continue;
    if ((i % COLS && b.bits[i - 1]) || (i % COLS !== COLS - 1 && b.bits[i + 1]) || b.bits[i - COLS] || b.bits[i + COLS])
      count++;
  }
  return count;
}

function sideCandidates(view: StampView) {
  const { black, white, stampedBlack, stampedWhite } = view.calibration;
  return view.regions
    .filter((r) => {
      if (
        r.height < black.height * 0.04 ||
        r.width < 5 ||
        r.width > 3 * r.height ||
        r.pixels.length < r.width * r.height * 0.18 ||
        r.pixels.length > r.width * r.height * 0.96
      )
        return false;
      let painted = 0,
        opaque = 0;
      for (const p of r.pixels) {
        const i = 3 * p,
          range = white.data[i] - black.data[i];
        if (range > 40) painted++;
        if (stampedWhite.data[i] - stampedBlack.data[i] < range * 0.35) opaque++;
      }
      return painted >= 0.9 * r.pixels.length && opaque >= 0.5 * r.pixels.length;
    })
    .map((region) => {
      const tone = [0, 0, 0];
      for (const p of region.pixels)
        for (let c = 0; c < 3; c++) tone[c] += stampedBlack.data[p * 3 + c] / region.pixels.length;
      return { region, tone, shapes: Array.from({ length: 13 }, (_, i) => silhouette(view, region, (i - 6) * 5)) };
    });
}

export function numberPair(first: StampView, second: StampView) {
  checkSize(first.calibration.black, second.calibration.black);
  const aWhite = first.calibration.white.data,
    bWhite = second.calibration.white.data;
  let changes = 0;
  for (let i = 0; i < aWhite.length; i += 3) if (Math.abs(aWhite[i] - bWhite[i]) > 32) changes++;
  if (changes < first.difference.length * 0.01) throw new Error("duplicate opposite-side views");
  const left = sideCandidates(first),
    right = sideCandidates(second);
  const pairs: { regions: [Region, Region]; score: number }[] = [];
  for (const a of left)
    for (const b of right) {
      const u = a.region,
        v = b.region;
      const size = Math.max(u.height, v.height);
      // orbit0_06 is nearer broadside than orbit0_00. The same marking should not shrink in width.
      if (v.width < u.width || v.width > 1.5 * u.width || a.tone.some((value, i) => Math.abs(value - b.tone[i]) > 55))
        continue;
      const verticalShift = Math.abs(u.y + u.height / 2 - v.y - v.height / 2) / size;
      if (size > 1.55 * Math.min(u.height, v.height) || verticalShift > 0.85) continue;
      let score = 0;
      for (const x of a.shapes)
        for (const y of b.shapes) {
          const hit = overlap(x, y),
            union = x.count + y.count - hit;
          if (!union) continue;
          let similarity = hit / union;
          if (!x.degrees && !y.degrees && Math.max(x.count, y.count) < COLS * ROWS * 0.45 && similarity > 0.4) {
            similarity += (0.4 * (nearby(x, y) + nearby(y, x))) / union;
          }
          score = Math.max(score, similarity - 0.001 * (Math.abs(x.degrees) + Math.abs(y.degrees)));
        }
      pairs.push({ regions: [u, v], score: score - 0.1 * verticalShift });
    }
  pairs.sort((a, b) => b.score - a.score);
  const best = pairs[0];
  if (!best || best.score < MIN_PAIR) throw new Error("no reliable opposite-side number pair");
  if (pairs[1] && best.score - pairs[1].score < MIN_MARGIN) throw new Error("ambiguous opposite-side number pairs");
  return best;
}

export function numberTemplates(views: [StampView, StampView], pair: [Region, Region]) {
  return views.map((v, i) => silhouette(v, pair[i], 0));
}

// Correlation discounts solid patches that would otherwise match almost any dense glyph.
export function additionalNumbers(view: StampView, templates: Shape[], primary?: Region) {
  const hits: { region: Region; score: number }[] = [];
  for (const region of view.regions) {
    if (region === primary || Math.min(region.width, region.height) < 4) continue;
    // Small repeated side and bumper digits are upright. A full rotation search here also
    // matches mirrors and trim, particularly for a narrow 1.
    if (primary && region.pixels.length >= primary.pixels.length) continue;
    let score = 0;
    for (let angle = primary ? -36 : 0; angle < (primary ? 37 : 360); angle += 3) {
      const a = silhouette(view, region, angle),
        n = a.bits.length;
      for (const b of templates) {
        const scale = Math.sqrt(a.count * b.count * (n - a.count) * (n - b.count));
        if (scale > 0) score = Math.max(score, (overlap(a, b) * n - a.count * b.count) / scale);
      }
    }
    if (score >= 0.45) hits.push({ region, score });
  }
  return hits.sort((a, b) => b.score - a.score);
}

export function numberMask(view: StampView, regions: Region[]) {
  const { width, height } = view.calibration.black;
  const mask = new Uint8Array(width * height);
  for (const region of regions)
    for (const p of region.pixels) {
      const x = p % width,
        y = Math.floor(p / width);
      for (let j = Math.max(0, y - 2); j <= Math.min(height - 1, y + 2); j++)
        for (let i = Math.max(0, x - 2); i <= Math.min(width - 1, x + 2); i++) {
          const k = j * width + i;
          if (view.difference[k] >= EDGE && (view.difference[k] < SIGNAL || k === p)) mask[k] = 1;
        }
    }
  return mask;
}

/** Black and white stamped responses define an affine transform on the clean render. */
export function reconstruct(view: StampView, clean: Picture, mask: Uint8Array) {
  const { black, white, stampedBlack, stampedWhite } = view.calibration;
  checkSize(black, clean);
  const on = clean.data.slice(),
    off = clean.data.slice();
  for (let p = 0; p < mask.length; p++) {
    if (view.difference[p] < EDGE) continue;
    for (let i = 3 * p; i < 3 * p + 3; i++) {
      const span = white.data[i] - black.data[i];
      const gain = span > 10 ? Math.max(0, Math.min(1, (stampedWhite.data[i] - stampedBlack.data[i]) / span)) : 0;
      const predicted = stampedBlack.data[i] + gain * (clean.data[i] - black.data[i]);
      on[i] = Math.max(0, Math.min(255, Math.round(predicted)));
      if (!mask[p]) off[i] = on[i];
    }
  }
  return { on: { ...clean, data: on }, off: { ...clean, data: off } };
}
