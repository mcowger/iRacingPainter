/** Connected components, the distance transform, and extrapolation of positions into mesh holes. */

export interface Component {
  label: number;
  size: number;
  x0: number; // bounding box, ends exclusive
  y0: number;
  x1: number;
  y1: number;
}

/** Connected regions of the nonzero texels, numbered from 1 in raster order of their first texel. */
export function label(mask: Uint8Array, width: number, height: number, diagonal = false) {
  const labels = new Int32Array(width * height);
  const stack = new Int32Array(width * height);
  const components: Component[] = [];
  for (let seed = 0; seed < mask.length; seed++) {
    if (!mask[seed] || labels[seed]) continue;
    const found = { label: components.length + 1, size: 0, x0: width, y0: height, x1: 0, y1: 0 };
    let top = 0;
    stack[top++] = seed;
    labels[seed] = found.label;
    while (top) {
      const at = stack[--top];
      const x = at % width;
      const y = (at - x) / width;
      found.size++;
      if (x < found.x0) found.x0 = x;
      if (x >= found.x1) found.x1 = x + 1;
      if (y < found.y0) found.y0 = y;
      if (y >= found.y1) found.y1 = y + 1;
      for (let dy = -1; dy <= 1; dy++) {
        if (y + dy < 0 || y + dy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if ((!dx && !dy) || (!diagonal && dx && dy) || x + dx < 0 || x + dx >= width) continue;
          const next = at + dy * width + dx;
          if (mask[next] && !labels[next]) {
            labels[next] = found.label;
            stack[top++] = next;
          }
        }
      }
    }
    components.push(found);
  }
  return { labels, components };
}

/**
 * Exact Euclidean distance transform (Felzenszwalb and Huttenlocher) with reusable buffers.
 * After run(), `squared[i]` and `nearest[i]` give the distance to and index of the closest
 * feature texel of texel i; there must be at least one feature.
 */
export class Distance {
  squared = new Int32Array(0);
  nearest = new Int32Array(0);
  private rows = new Int32Array(0); // nearest feature row within the column, -1 if none
  private last = new Int32Array(0);
  private sites = new Int32Array(0);
  private starts = new Float64Array(0);

  run(feature: Uint8Array, width: number, height: number): void {
    const size = width * height;
    if (this.squared.length < size) {
      this.squared = new Int32Array(size);
      this.nearest = new Int32Array(size);
      this.rows = new Int32Array(size);
    }
    if (this.last.length < Math.max(width, height) + 1) {
      const length = Math.max(width, height) + 1;
      this.last = new Int32Array(length);
      this.sites = new Int32Array(length);
      this.starts = new Float64Array(length);
    }
    const { squared, nearest, rows, last, sites, starts } = this;
    last.fill(-1, 0, width);
    for (let y = 0, i = 0; y < height; y++)
      for (let x = 0; x < width; x++, i++) {
        if (feature[i]) last[x] = y;
        rows[i] = last[x];
      }
    last.fill(-1, 0, width);
    for (let y = height - 1; y >= 0; y--)
      for (let x = 0, i = y * width; x < width; x++, i++) {
        if (feature[i]) last[x] = y;
        const below = last[x];
        if (below >= 0 && (rows[i] < 0 || below - y < y - rows[i])) rows[i] = below;
      }
    for (let y = 0; y < height; y++) {
      const base = y * width;
      let top = -1;
      for (let x = 0; x < width; x++) {
        const row = rows[base + x];
        if (row < 0) continue;
        const f = (row - y) ** 2 + x * x;
        let start = -Infinity;
        while (top >= 0) {
          const other = sites[top];
          start = (f - ((rows[base + other] - y) ** 2 + other * other)) / (2 * (x - other));
          if (start > starts[top]) break;
          top--;
        }
        sites[++top] = x;
        starts[top] = top ? start : -Infinity;
      }
      for (let x = 0, k = 0; x < width; x++) {
        while (k < top && starts[k + 1] < x) k++;
        const site = sites[k];
        const row = rows[base + site];
        squared[base + x] = (site - x) ** 2 + (row - y) ** 2;
        nearest[base + x] = row * width + site;
      }
    }
  }
}

const RING = 30; // texels of known surface around a hole used for the fit
const MIN_KNOWN = 100; // islands with fewer known texels stay unfilled
const MAX_SCALE = 0.004; // mesh units per texel, about twice the typical mapping at 2048
const SLACK = 0.02; // mesh units

/** An affine map around (x, y): per axis [d/dx, d/dy, value at the centre]. */
interface Fit {
  x: number;
  y: number;
  map: number[][];
}

/** Sums for a least-squares affine map from texel to position. */
class Affine {
  n = 0;
  private s = new Float64Array(14); // x y xx xy yy, p[3], xp[3], yp[3]

  clear(): void {
    this.n = 0;
    this.s.fill(0);
  }

  add(x: number, y: number, pos: Float32Array, at: number): void {
    const s = this.s;
    this.n++;
    s[0] += x;
    s[1] += y;
    s[2] += x * x;
    s[3] += x * y;
    s[4] += y * y;
    for (let k = 0; k < 3; k++) {
      const p = pos[at * 3 + k];
      s[5 + k] += p;
      s[8 + k] += x * p;
      s[11 + k] += y * p;
    }
  }

  /** Minimum norm if the source texels are degenerate. */
  solve(): Fit {
    const { s, n } = this;
    const x = s[0] / n;
    const y = s[1] / n;
    const a = s[2] - n * x * x;
    const b = s[3] - n * x * y;
    const c = s[4] - n * y * y;
    // pseudo-inverse of [a b; b c] from its eigenvectors
    const angle = 0.5 * Math.atan2(2 * b, a - c);
    const u = Math.cos(angle);
    const v = Math.sin(angle);
    const large = a * u * u + 2 * b * u * v + c * v * v;
    const small = a * v * v - 2 * b * u * v + c * u * u;
    const cutoff = 1e-12 * Math.max(large, n); // lstsq's rcond of 1e-6, squared
    const i = large > cutoff ? 1 / large : 0;
    const j = small > cutoff ? 1 / small : 0;
    const map = [0, 1, 2].map((k) => {
      const xp = s[8 + k] - x * s[5 + k];
      const yp = s[11 + k] - y * s[5 + k];
      const first = i * (u * xp + v * yp);
      const second = j * (-v * xp + u * yp);
      return [u * first - v * second, v * first + u * second, s[5 + k] / n];
    });
    return { x, y, map };
  }
}

/**
 * Fill the texels of `pos` that have no position (`known` 0) but lie in `solid`.
 * Each hole gets the least-squares affine map (texel -> position) of the known texels
 * around it in the same UV island, so a pattern keeps its scale across the hole.
 * Islands the mesh does not cover at all stay empty. One mask island can hold several
 * panels, so a guess further from the nearest known position than its texel distance
 * allows is replaced by that position. Returns the filled copy and which texels have one.
 */
export function fill(pos: Float32Array, known: Uint8Array, solid: Uint8Array, width: number, height: number) {
  const out = pos.slice();
  const covered = known.slice();
  const islands = label(solid, width, height);
  const unknown = new Uint8Array(width * height);
  for (let i = 0; i < unknown.length; i++) if (solid[i] && !known[i]) unknown[i] = 1;
  const holes = label(unknown, width, height);
  // every hole lies within one island; find it from the first texel on the hole's top row
  const inside: Component[][] = islands.components.map(() => []);
  for (const hole of holes.components) {
    let at = hole.y0 * width + hole.x0;
    while (holes.labels[at] !== hole.label) at++;
    inside[islands.labels[at] - 1].push(hole);
  }

  const island = new Distance(); // to the nearest known texel of the island
  const near = new Distance(); // to the hole
  let have = new Uint8Array(0);
  let window = new Uint8Array(0);
  const ring = new Affine();
  const whole = new Affine();
  for (const box of islands.components) {
    const mine = inside[box.label - 1];
    if (!mine.length) continue;
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    if (have.length < w * h) have = new Uint8Array(w * h);
    whole.clear();
    for (let y = 0, i = 0; y < h; y++)
      for (let x = 0; x < w; x++, i++) {
        const at = (box.y0 + y) * width + box.x0 + x;
        have[i] = islands.labels[at] === box.label && known[at] ? 1 : 0;
        if (have[i]) whole.add(x, y, pos, at);
      }
    if (whole.n < MIN_KNOWN) continue;
    island.run(have, w, h);
    let fallback: Fit | undefined;
    for (const hole of mine) {
      // the hole's surroundings, in island box coordinates
      const left = Math.max(hole.x0 - box.x0 - RING, 0);
      const top = Math.max(hole.y0 - box.y0 - RING, 0);
      const ww = Math.min(hole.x1 - box.x0 + RING, w) - left;
      const wh = Math.min(hole.y1 - box.y0 + RING, h) - top;
      if (window.length < ww * wh) window = new Uint8Array(ww * wh);
      for (let y = 0, i = 0; y < wh; y++)
        for (let x = 0; x < ww; x++, i++)
          window[i] = holes.labels[(box.y0 + top + y) * width + box.x0 + left + x] === hole.label ? 1 : 0;
      near.run(window, ww, wh);
      ring.clear();
      for (let y = 0, i = 0; y < wh; y++)
        for (let x = 0; x < ww; x++, i++)
          if (near.squared[i] <= RING * RING && have[(top + y) * w + left + x])
            ring.add(left + x, top + y, pos, (box.y0 + top + y) * width + box.x0 + left + x);
      const fit = ring.n >= MIN_KNOWN ? ring.solve() : (fallback ??= whole.solve());
      for (let y = hole.y0; y < hole.y1; y++)
        for (let x = hole.x0; x < hole.x1; x++) {
          const at = y * width + x;
          if (holes.labels[at] !== hole.label) continue;
          const lx = x - box.x0;
          const ly = y - box.y0;
          const local = ly * w + lx;
          const source = island.nearest[local];
          const from = ((box.y0 + Math.floor(source / w)) * width + box.x0 + (source % w)) * 3;
          const dx = lx - fit.x;
          const dy = ly - fit.y;
          let off = 0;
          for (let k = 0; k < 3; k++) {
            const [a, b, c] = fit.map[k];
            const guess = a * dx + b * dy + c;
            out[at * 3 + k] = guess;
            off += (guess - pos[from + k]) ** 2;
          }
          if (Math.sqrt(off) > SLACK + MAX_SCALE * Math.sqrt(island.squared[local]))
            out.copyWithin(at * 3, from, from + 3); // out still holds pos at known texels
          covered[at] = 1;
        }
    }
  }
  return { pos: out, covered };
}
