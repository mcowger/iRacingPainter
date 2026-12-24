/** Per-texel 3D position and normal of a car's mesh in UV space, in car units (long, lat, up). */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Pack } from "../core/pack.ts";
import { SHEET } from "./types.ts";

const VERSION = 1; // of the cached maps
const HEADER = 32; // bytes: version, pack size, pack mtime, covered texels
const CLIP = 0.03; // mesh units; so parts seen on one side only do not drag the mirror plane

export interface PositionMap {
  pos: Float32Array; // SHEET * SHEET * 3, zero off the mesh
  nrm: Float32Array; // likewise
  onMesh: Uint8Array; // SHEET * SHEET
}

export interface Mesh {
  position: Float32Array; // 3 per vertex, nose heading `front` in the XY plane, Z up
  index: Uint32Array;
  uv: Uint16Array; // 2 per vertex, origin top left, 0..65535
}

/** A k-d tree over 3D points, for nearest distances up to a limit. */
class Tree {
  private points: Float64Array;
  private axis: Uint8Array;

  constructor(source: Float32Array) {
    const count = source.length / 3;
    const order = new Uint32Array(count);
    for (let i = 0; i < count; i++) order[i] = i;
    this.axis = new Uint8Array(count);
    this.split(source, order, 0, count);
    this.points = new Float64Array(count * 3);
    for (let i = 0; i < count; i++) for (let k = 0; k < 3; k++) this.points[i * 3 + k] = source[order[i] * 3 + k];
  }

  /** Median split on the widest axis; the node of [lo, hi) is at its middle. */
  private split(source: Float32Array, order: Uint32Array, lo: number, hi: number): void {
    if (hi - lo <= 8) return;
    let axis = 0;
    let widest = -1;
    for (let k = 0; k < 3; k++) {
      let low = Infinity;
      let high = -Infinity;
      for (let i = lo; i < hi; i++) {
        const value = source[order[i] * 3 + k];
        if (value < low) low = value;
        if (value > high) high = value;
      }
      if (high - low > widest) [axis, widest] = [k, high - low];
    }
    const middle = (lo + hi) >> 1;
    for (let left = lo, right = hi - 1; left < right;) {
      const pivot = source[order[(left + right) >> 1] * 3 + axis];
      let i = left;
      let j = right;
      while (i <= j) {
        while (source[order[i] * 3 + axis] < pivot) i++;
        while (source[order[j] * 3 + axis] > pivot) j--;
        if (i <= j) {
          const swap = order[i];
          order[i++] = order[j];
          order[j--] = swap;
        }
      }
      if (middle <= j) right = j;
      else if (middle >= i) left = i;
      else break;
    }
    this.axis[middle] = axis;
    this.split(source, order, lo, middle);
    this.split(source, order, middle + 1, hi);
  }

  private best = 0;
  found = -1; // index of the last nearest point

  /** Squared distance to the nearest point, or `limit` if none is closer; `guess` is a likely one. */
  nearest(x: number, y: number, z: number, limit: number, guess: number): number {
    this.best = limit;
    this.found = -1;
    if (guess >= 0) this.visit(guess, x, y, z);
    this.search(0, this.points.length / 3, x, y, z);
    return this.best;
  }

  private visit(i: number, x: number, y: number, z: number): void {
    const p = this.points;
    const squared = (p[i * 3] - x) ** 2 + (p[i * 3 + 1] - y) ** 2 + (p[i * 3 + 2] - z) ** 2;
    if (squared < this.best) {
      this.best = squared;
      this.found = i;
    }
  }

  private search(lo: number, hi: number, x: number, y: number, z: number): void {
    if (hi - lo <= 8) {
      for (let i = lo; i < hi; i++) this.visit(i, x, y, z);
      return;
    }
    const middle = (lo + hi) >> 1;
    const axis = this.axis[middle];
    const across = (axis === 0 ? x : axis === 1 ? y : z) - this.points[middle * 3 + axis];
    this.visit(middle, x, y, z);
    if (across < 0) {
      this.search(lo, middle, x, y, z);
      if (across * across < this.best) this.search(middle + 1, hi, x, y, z);
    } else {
      this.search(middle + 1, hi, x, y, z);
      if (across * across < this.best) this.search(lo, middle, x, y, z);
    }
  }
}

/** Nelder-Mead as scipy runs it (non-adaptive), from a given simplex. */
function minimize(cost: (p: number[]) => number, start: number[][], xatol: number, fatol: number): number[] {
  const n = start[0].length;
  let simplex = start.map((p) => ({ p, f: cost(p) })).sort((a, b) => a.f - b.f);
  for (let iteration = 0; iteration < 200 * n; iteration++) {
    const [first, ...rest] = simplex;
    if (rest.every((s) => Math.abs(s.f - first.f) <= fatol && s.p.every((v, k) => Math.abs(v - first.p[k]) <= xatol)))
      break;
    const worst = simplex[n];
    const centre = first.p.map((_, k) => simplex.slice(0, n).reduce((sum, s) => sum + s.p[k], 0) / n);
    const toward = (t: number) => {
      const p = centre.map((c, k) => c + t * (c - worst.p[k]));
      return { p, f: cost(p) };
    };
    const reflected = toward(1);
    let shrink = false;
    if (reflected.f < first.f) {
      const expanded = toward(2);
      simplex[n] = expanded.f < reflected.f ? expanded : reflected;
    } else if (reflected.f < simplex[n - 1].f) {
      simplex[n] = reflected;
    } else if (reflected.f < worst.f) {
      const outside = toward(0.5);
      if (outside.f <= reflected.f) simplex[n] = outside;
      else shrink = true;
    } else {
      const inside = toward(-0.5);
      if (inside.f < worst.f) simplex[n] = inside;
      else shrink = true;
    }
    if (shrink)
      simplex = simplex.map((s, i) => {
        if (!i) return s;
        const p = s.p.map((v, k) => first.p[k] + 0.5 * (v - first.p[k]));
        return { p, f: cost(p) };
      });
    simplex.sort((a, b) => a.f - b.f);
  }
  return simplex[0].p;
}

/** Nose angle and lateral offset of the plane that best mirrors the mesh onto itself. */
export function fitSymmetry(position: Float32Array, front: [number, number]): [number, number] {
  const tree = new Tree(position);
  const samples = Math.ceil(position.length / 3 / 7);
  const last = new Int32Array(samples).fill(-1);
  const cost = ([angle, offset]: number[]) => {
    const rx = Math.sin(angle);
    const ry = -Math.cos(angle);
    let sum = 0;
    for (let i = 0; i < samples; i++) {
      const at = i * 21;
      const x = position[at];
      const y = position[at + 1];
      const twice = 2 * (x * rx + y * ry - offset);
      const squared = tree.nearest(x - twice * rx, y - twice * ry, position[at + 2], CLIP * CLIP, last[i]);
      if (tree.found >= 0) last[i] = tree.found;
      sum += Math.sqrt(squared);
    }
    return sum / samples;
  };
  const a = Math.atan2(front[1], front[0]);
  const [angle, offset] = minimize(
    cost,
    [
      [a, 0],
      [a + 0.03, 0],
      [a, 0.03],
    ],
    1e-6,
    1e-8,
  );
  return [angle, offset];
}

/** Draw every triangle into UV space; later faces win. */
export function rasterize(mesh: Mesh, angle: number, offset: number): PositionMap {
  const { position, index, uv } = mesh;
  const fx = Math.cos(angle);
  const fy = Math.sin(angle);
  const points = new Float64Array(position.length);
  for (let i = 0; i < position.length; i += 3) {
    points[i] = position[i] * fx + position[i + 1] * fy;
    points[i + 1] = position[i] * fy - position[i + 1] * fx - offset;
    points[i + 2] = position[i + 2];
  }
  const pos = new Float32Array(SHEET * SHEET * 3);
  const nrm = new Float32Array(SHEET * SHEET * 3);
  const onMesh = new Uint8Array(SHEET * SHEET);
  const scale = SHEET / 65535;
  for (let f = 0; f < index.length; f += 3) {
    const a = index[f];
    const b = index[f + 1];
    const c = index[f + 2];
    const x0 = uv[a * 2] * scale - 0.5;
    const y0 = uv[a * 2 + 1] * scale - 0.5;
    const x1 = uv[b * 2] * scale - 0.5;
    const y1 = uv[b * 2 + 1] * scale - 0.5;
    const x2 = uv[c * 2] * scale - 0.5;
    const y2 = uv[c * 2 + 1] * scale - 0.5;
    const d = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(d) < 1e-9) continue;
    const i = a * 3;
    const j = b * 3;
    const k = c * 3;
    const ux = points[j] - points[i];
    const uy = points[j + 1] - points[i + 1];
    const uz = points[j + 2] - points[i + 2];
    const vx = points[k] - points[i];
    const vy = points[k + 1] - points[i + 1];
    const vz = points[k + 2] - points[i + 2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const length = Math.sqrt(nx * nx + ny * ny + nz * nz) + 1e-12;
    nx /= length;
    ny /= length;
    nz /= length;
    const left = Math.max(Math.floor(Math.min(x0, x1, x2)), 0);
    const right = Math.min(Math.ceil(Math.max(x0, x1, x2)) + 1, SHEET);
    const top = Math.max(Math.floor(Math.min(y0, y1, y2)), 0);
    const bottom = Math.min(Math.ceil(Math.max(y0, y1, y2)) + 1, SHEET);
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++) {
        const w0 = ((y1 - y2) * (x - x2) + (x2 - x1) * (y - y2)) / d;
        const w1 = ((y2 - y0) * (x - x2) + (x0 - x2) * (y - y2)) / d;
        const w2 = 1 - w0 - w1;
        if (!(w0 > -0.02 && w1 > -0.02 && w2 > -0.02)) continue;
        const at = y * SHEET + x;
        onMesh[at] = 1;
        const o = at * 3;
        pos[o] = w0 * points[i] + w1 * points[j] + w2 * points[k];
        pos[o + 1] = w0 * points[i + 1] + w1 * points[j + 1] + w2 * points[k + 1];
        pos[o + 2] = w0 * points[i + 2] + w1 * points[j + 2] + w2 * points[k + 2];
        nrm[o] = nx;
        nrm[o + 1] = ny;
        nrm[o + 2] = nz;
      }
  }
  return { pos, nrm, onMesh };
}

/** A cached map is zstd of the coverage mask, then position and normal of the covered texels. */
function load(path: string, stamp: number[]): PositionMap | undefined {
  try {
    const file = readFileSync(path);
    const header = new Float64Array(file.buffer.slice(file.byteOffset, file.byteOffset + HEADER));
    if (stamp.some((value, i) => header[i] !== value)) return;
    const count = header[3];
    const bytes = Bun.zstdDecompressSync(file.subarray(HEADER));
    if (bytes.length !== SHEET * SHEET + count * 24) return;
    const onMesh = new Uint8Array(bytes.buffer, bytes.byteOffset, SHEET * SHEET);
    const values = new Float32Array(
      bytes.buffer.slice(bytes.byteOffset + SHEET * SHEET, bytes.byteOffset + bytes.length),
    );
    const pos = new Float32Array(SHEET * SHEET * 3);
    const nrm = new Float32Array(SHEET * SHEET * 3);
    for (let at = 0, m = 0; at < onMesh.length; at++) {
      if (!onMesh[at]) continue;
      for (let k = 0; k < 3; k++) {
        pos[at * 3 + k] = values[m * 3 + k];
        nrm[at * 3 + k] = values[(count + m) * 3 + k];
      }
      m++;
    }
    return { pos, nrm, onMesh };
  } catch {
    return; // missing or damaged: rebuild
  }
}

function save(path: string, stamp: number[], { pos, nrm, onMesh }: PositionMap): void {
  let count = 0;
  for (let at = 0; at < onMesh.length; at++) count += onMesh[at];
  const bytes = new Uint8Array(SHEET * SHEET + count * 24);
  bytes.set(onMesh);
  const values = new Float32Array(bytes.buffer, SHEET * SHEET, count * 6);
  for (let at = 0, m = 0; at < onMesh.length; at++) {
    if (!onMesh[at]) continue;
    for (let k = 0; k < 3; k++) {
      values[m * 3 + k] = pos[at * 3 + k];
      values[(count + m) * 3 + k] = nrm[at * 3 + k];
    }
    m++;
  }
  const packed = Bun.zstdCompressSync(bytes, { level: 1 });
  const file = new Uint8Array(HEADER + packed.length);
  new Float64Array(file.buffer, 0, 4).set([...stamp, count]);
  file.set(packed, HEADER);
  const partial = `${path}.${process.pid}`;
  writeFileSync(partial, file);
  renameSync(partial, path);
}

/** The car's position map, from `cache` unless the pack has changed since it was written. */
export function positionMap(id: string, pack: string, cache?: string): PositionMap {
  const status = statSync(pack);
  const stamp = [VERSION, status.size, status.mtimeMs];
  const path = cache && join(cache, `${id}.posmap`);
  const cached = path ? load(path, stamp) : undefined;
  if (cached) return cached;
  const opened = Pack.open(pack);
  let mesh: Mesh;
  let front: [number, number];
  try {
    const car = opened.car(id);
    front = car.info.front as [number, number];
    mesh = {
      position: car.array("mesh/position") as Float32Array,
      index: car.array("mesh/index") as Uint32Array,
      uv: car.array("mesh/uv") as Uint16Array,
    };
  } finally {
    opened.close();
  }
  const map = rasterize(mesh, ...fitSymmetry(mesh.position, front));
  if (path) {
    mkdirSync(cache!, { recursive: true });
    save(path, stamp, map);
  }
  return map;
}
