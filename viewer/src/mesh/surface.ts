// Stage 3: triangulate each paint cell (one unit per range of cells), then join neighbors into the
// mesh of the painted bodywork.
import type { Camera } from "./camera";
import { median } from "./outlines";
import { CELLS, GRID } from "./read";

const MAX_REPROJECTION = 1.5; // pixels
const MIN_VIEW_ANGLE = 5; // degrees between the rays that locate a cell
const MAX_EDGE_RATIO = 4; // relative to the median mesh edge around it
const MIN_COMPONENT = 20; // vertices
const ITERATIONS = 20;

/**
 * x, y, z of each cell from first up to end, NaN where fewer than two views agree. cells holds one
 * array of picture positions per camera.
 */
export function triangulate(cells: Float64Array[], cameras: Camera[], first = 0, end = CELLS): Float64Array {
  const points = new Float64Array((end - first) * 3).fill(NaN);
  const rays = new Float64Array(cameras.length * 3);
  const weights = new Float64Array(cameras.length);
  const errors = new Float64Array(cameras.length);
  const seen = new Int32Array(cameras.length);
  const minSpread = Math.cos((MIN_VIEW_ANGLE / 2) * (Math.PI / 180));

  for (let cell = first; cell < end; cell++) {
    let count = 0;
    for (let v = 0; v < cameras.length; v++) {
      const x = cells[v]![cell * 2]!;
      if (Number.isNaN(x)) continue;
      const {
        rotation: r,
        focal,
        principal: [px, py],
      } = cameras[v]!;
      const lx = (x - px) / focal;
      const ly = (cells[v]![cell * 2 + 1]! - py) / focal;
      const dx = r[0]! * lx + r[3]! * ly + r[6]!;
      const dy = r[1]! * lx + r[4]! * ly + r[7]!;
      const dz = r[2]! * lx + r[5]! * ly + r[8]!;
      const length = Math.hypot(dx, dy, dz);
      rays[count * 3] = dx / length;
      rays[count * 3 + 1] = dy / length;
      rays[count * 3 + 2] = dz / length;
      weights[count] = 1;
      seen[count++] = v;
    }
    if (count < 2) continue;

    let px = 0;
    let py = 0;
    let pz = 0;
    // Least squares distance to the rays, reweighted to ignore those that miss.
    for (let iteration = 0; iteration < ITERATIONS; iteration++) {
      let a00 = 1e-9;
      let a01 = 0;
      let a02 = 0;
      let a11 = 1e-9;
      let a12 = 0;
      let a22 = 1e-9;
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      for (let i = 0; i < count; i++) {
        const w = weights[i]!;
        const rx = rays[i * 3]!;
        const ry = rays[i * 3 + 1]!;
        const rz = rays[i * 3 + 2]!;
        const [cx, cy, cz] = cameras[seen[i]!]!.center;
        const along = rx * cx + ry * cy + rz * cz;
        a00 += w * (1 - rx * rx);
        a01 -= w * rx * ry;
        a02 -= w * rx * rz;
        a11 += w * (1 - ry * ry);
        a12 -= w * ry * rz;
        a22 += w * (1 - rz * rz);
        b0 += w * (cx - rx * along);
        b1 += w * (cy - ry * along);
        b2 += w * (cz - rz * along);
      }
      const c00 = a11 * a22 - a12 * a12;
      const c01 = a02 * a12 - a01 * a22;
      const c02 = a01 * a12 - a02 * a11;
      const c11 = a00 * a22 - a02 * a02;
      const c12 = a01 * a02 - a00 * a12;
      const c22 = a00 * a11 - a01 * a01;
      const det = a00 * c00 + a01 * c01 + a02 * c02;
      px = (c00 * b0 + c01 * b1 + c02 * b2) / det;
      py = (c01 * b0 + c11 * b1 + c12 * b2) / det;
      pz = (c02 * b0 + c12 * b1 + c22 * b2) / det;

      for (let i = 0; i < count; i++) {
        const camera = cameras[seen[i]!]!;
        const r = camera.rotation;
        const x = px - camera.center[0];
        const y = py - camera.center[1];
        const z = pz - camera.center[2];
        const depth = r[6]! * x + r[7]! * y + r[8]! * z;
        let error = 1e6;
        if (depth > 1e-6) {
          const at = cells[seen[i]!]!;
          error = Math.hypot(
            (camera.focal * (r[0]! * x + r[1]! * y + r[2]! * z)) / depth + camera.principal[0] - at[cell * 2]!,
            (camera.focal * (r[3]! * x + r[4]! * y + r[5]! * z)) / depth + camera.principal[1] - at[cell * 2 + 1]!,
          );
        }
        errors[i] = error;
        weights[i] = 1 / (1 + (error / 0.5) ** 2);
      }
    }

    let mx = 0;
    let my = 0;
    let mz = 0;
    let inliers = 0;
    for (let i = 0; i < count; i++) {
      if (errors[i]! >= MAX_REPROJECTION) continue;
      inliers++;
      mx += rays[i * 3]!;
      my += rays[i * 3 + 1]!;
      mz += rays[i * 3 + 2]!;
    }
    if (inliers < 2) continue;
    const length = Math.max(Math.hypot(mx, my, mz), 1e-9);
    let spread = 1;
    for (let i = 0; i < count; i++) {
      if (errors[i]! >= MAX_REPROJECTION) continue;
      const along = (rays[i * 3]! * mx + rays[i * 3 + 1]! * my + rays[i * 3 + 2]! * mz) / length;
      spread = Math.min(spread, along);
    }
    if (spread < minSpread) points.set([px, py, pz], (cell - first) * 3);
  }
  return points;
}

const distance = (points: Float64Array, a: number, b: number) =>
  Math.hypot(
    points[a * 3]! - points[b * 3]!,
    points[a * 3 + 1]! - points[b * 3 + 1]!,
    points[a * 3 + 2]! - points[b * 3 + 2]!,
  );

/** Triangles of cell numbers joining neighboring cells, broken where the surface jumps. */
export function connect(points: Float64Array): Int32Array {
  const quads: number[][] = [[], [], [], []];
  for (let y = 0; y < GRID - 1; y++) {
    for (let x = 0; x < GRID - 1; x++) {
      const a = y * GRID + x;
      const [b, c, d] = [a + 1, a + GRID + 1, a + GRID];
      // Split each quad along its shorter diagonal; three known corners give one triangle.
      const ac = distance(points, a, c);
      if (Number.isNaN(ac) || distance(points, b, d) < ac) {
        quads[2]!.push(a, b, d);
        quads[3]!.push(b, c, d);
      } else {
        quads[0]!.push(a, b, c);
        quads[1]!.push(a, c, d);
      }
    }
  }

  // The length of the steps from each cell to its four neighbors.
  const steps = [-1, 1, -GRID, GRID].map((offset) =>
    Float64Array.from({ length: CELLS }, (_, cell) => {
      const inRow = Math.abs(offset) === 1;
      const at = inRow ? cell % GRID : Math.floor(cell / GRID);
      return at === (offset < 0 ? 0 : GRID - 1) ? NaN : distance(points, cell, cell + offset);
    }),
  );
  // Repeated paint coordinates can make a whole neighborhood jump between panels.
  // Bound the local estimate by the car-wide spacing, counting each grid edge once.
  const lengths = new Float64Array(2 * CELLS);
  let size = 0;
  for (const step of [steps[1]!, steps[3]!]) {
    for (const length of step) if (Number.isFinite(length)) lengths[size++] = length;
  }
  const spacing = median(lengths.subarray(0, size));
  const around = new Float64Array(100);
  const typical = new Map<number, number>();
  const typicalAt = (cell: number) => {
    let value = typical.get(cell);
    if (value === undefined) {
      const u = cell % GRID;
      const v = Math.floor(cell / GRID);
      let count = 0;
      for (let y = Math.max(0, v - 2); y <= Math.min(GRID - 1, v + 2); y++) {
        for (let x = Math.max(0, u - 2); x <= Math.min(GRID - 1, u + 2); x++) {
          for (const step of steps) {
            const length = step[y * GRID + x]!;
            if (!Number.isNaN(length)) around[count++] = length;
          }
        }
      }
      const ordered = around.subarray(0, count).sort();
      value = count ? (ordered[(count - 1) >> 1]! + ordered[count >> 1]!) / 2 : NaN;
      typical.set(cell, value);
    }
    return value;
  };

  const faces: number[] = [];
  for (const list of quads) {
    for (let i = 0; i < list.length; i += 3) {
      const [a, b, c] = [list[i]!, list[i + 1]!, list[i + 2]!];
      const longest = Math.max(distance(points, a, c), distance(points, b, a), distance(points, c, b));
      if (!(longest < MAX_EDGE_RATIO * spacing)) continue;
      const local = Math.min(typicalAt(a), typicalAt(b), typicalAt(c));
      if (longest < MAX_EDGE_RATIO * local) faces.push(a, b, c);
    }
  }
  return Int32Array.from(faces);
}

/** Without the pieces of fewer than MIN_COMPONENT vertices. */
export function dropFragments(faces: Int32Array): Int32Array {
  const parent = Int32Array.from({ length: CELLS }, (_, i) => i);
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  for (let f = 0; f < faces.length; f += 3) {
    parent[root(faces[f + 1]!)] = root(faces[f]!);
    parent[root(faces[f + 2]!)] = root(faces[f]!);
  }
  const sizes = new Int32Array(CELLS);
  for (const cell of new Set(faces)) sizes[root(cell)]!++;
  return faces.filter((_, i) => sizes[root(faces[i - (i % 3)]!)]! >= MIN_COMPONENT);
}

/** Wind each face toward the cameras that saw it. */
export function orient(faces: Int32Array, points: Float64Array, cells: Float64Array[], cameras: Camera[]): Int32Array {
  const oriented = faces.slice();
  for (let f = 0; f < faces.length; f += 3) {
    const [a, b, c] = [faces[f]!, faces[f + 1]!, faces[f + 2]!];
    const corner = (cell: number, axis: number) => points[cell * 3 + axis]!;
    const [ux, uy, uz] = [0, 1, 2].map((i) => corner(b, i) - corner(a, i));
    const [vx, vy, vz] = [0, 1, 2].map((i) => corner(c, i) - corner(a, i));
    const nx = uy! * vz! - uz! * vy!;
    const ny = uz! * vx! - ux! * vz!;
    const nz = ux! * vy! - uy! * vx!;
    const middle = [0, 1, 2].map((i) => (corner(a, i) + corner(b, i) + corner(c, i)) / 3);
    let votes = 0;
    for (const [v, { center }] of cameras.entries()) {
      const at = cells[v]!;
      if (Number.isNaN(at[a * 2]!) || Number.isNaN(at[b * 2]!) || Number.isNaN(at[c * 2]!)) continue;
      votes += Math.sign(nx * (center[0] - middle[0]!) + ny * (center[1] - middle[1]!) + nz * (center[2] - middle[2]!));
    }
    if (votes < 0) oriented.set([c, b, a], f);
  }
  return oriented;
}
