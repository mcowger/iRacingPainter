// Stage 2: pose the cameras from the paint cells the views share, with COLMAP, then move them into
// the model's frame.
import { reconstruct, type Features, type PairMatches } from "colmap-wasm";
import { EigenvalueDecomposition, Matrix, solve } from "ml-matrix";

import type { Camera, Optics, Vec3 } from "./camera";
import { CELLS, GRID, type View } from "./read";

const MIN_PAIR_CELLS = 50;
// COLMAP gets every CELL_STRIDE-th cell along each axis: all of them take far longer to match and
// pose the cameras no better.
const CELL_STRIDE = 4;
// Sets the model's units, which COLMAP leaves arbitrary; the voxel size and the previews' tolerances
// are in them.
const ORBIT_RADIUS = 4.05;
const SIFT_DESCRIPTOR = 128; // bytes, unused since the matches are given

interface Keypoints {
  features: Features;
  /** Per paint cell, its keypoint number or -1. */
  of: Int32Array;
}

function keypoints({ width, height, cells }: View): Keypoints {
  const of = new Int32Array(CELLS).fill(-1);
  const values: number[] = [];
  let count = 0;
  for (let v = 0; v < GRID; v += CELL_STRIDE) {
    for (let u = 0; u < GRID; u += CELL_STRIDE) {
      const cell = v * GRID + u;
      if (Number.isNaN(cells[cell * 2]!)) continue;
      of[cell] = count++;
      values.push(cells[cell * 2]!, cells[cell * 2 + 1]!, 1, 0, 0, 1);
    }
  }
  return {
    of,
    features: {
      width,
      height,
      count,
      keypoints: Float32Array.from(values),
      descriptors: new Uint8Array(count * SIFT_DESCRIPTOR),
      colors: new Uint8Array(count * 3),
    },
  };
}

function match(all: Keypoints[]): PairMatches[] {
  return all.flatMap((first, a) =>
    all.slice(a + 1).flatMap((second, offset) => {
      const ia: number[] = [];
      const ib: number[] = [];
      for (let cell = 0; cell < CELLS; cell++) {
        if (first.of[cell]! >= 0 && second.of[cell]! >= 0) {
          ia.push(first.of[cell]!);
          ib.push(second.of[cell]!);
        }
      }
      if (ia.length < MIN_PAIR_CELLS) return [];
      return [{ a, b: a + 1 + offset, ia: Uint32Array.from(ia), ib: Uint32Array.from(ib) }];
    }),
  );
}

const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;

/**
 * Move the cameras so that the point they orbit is at the origin, Z is up and they are
 * ORBIT_RADIUS away. The first camera's orbit is level.
 */
function align(cameras: Camera[], level: Camera[]): Camera[] {
  const normal = Matrix.zeros(3, 3);
  const target = Matrix.zeros(3, 1);
  for (const { rotation, center } of cameras) {
    const axis = rotation.slice(6);
    const project = Matrix.from1DArray(3, 3, [
      ...[0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => (i === j ? 1 : 0) - axis[i]! * axis[j]!)),
    ]);
    normal.add(project);
    target.add(project.mmul(Matrix.columnVector(center)));
  }
  const pivot = solve(normal, target).to1DArray();

  const mean = [0, 1, 2].map((i) => level.reduce((sum, { center }) => sum + center[i]!, 0) / level.length);
  const spread = new Matrix(level.map(({ center }) => center.map((value, i) => value - mean[i]!)));
  const eigen = new EigenvalueDecomposition(spread.transpose().mmul(spread), { assumeSymmetric: true });
  const smallest = eigen.realEigenvalues.indexOf(Math.min(...eigen.realEigenvalues));
  let up = eigen.eigenvectorMatrix.getColumn(smallest) as Vec3;
  // Image Y points down.
  if (cameras.reduce((sum, { rotation }) => sum - dot(up, rotation.slice(3, 6)), 0) < 0) {
    up = [-up[0], -up[1], -up[2]];
  }
  let side = cross(up, cameras[0]!.rotation.slice(6) as Vec3);
  const length = Math.hypot(...side);
  side = [side[0] / length, side[1] / length, side[2] / length];
  const basis = [side, cross(up, side), up];

  const offsets = cameras.map(({ center }) => center.map((value, i) => value - pivot[i]!));
  const scale = (ORBIT_RADIUS * cameras.length) / offsets.reduce((sum, offset) => sum + Math.hypot(...offset), 0);

  return cameras.map((camera, c) => ({
    ...camera,
    rotation: [0, 3, 6].flatMap((row) => basis.map((axis) => dot(camera.rotation.slice(row, row + 3), axis))),
    center: basis.map((axis) => scale * dot(axis, offsets[c]!)) as Vec3,
  }));
}

export interface Poses {
  optics: Optics;
  /** One per view, in order. */
  cameras: Camera[];
  /** Mean reprojection error in pixels. */
  error: number;
}

export async function solvePoses(views: View[]): Promise<Poses> {
  const all = views.map(keypoints);
  const model = await reconstruct(
    views.map((view) => view.name),
    all.map(({ features }) => features),
    match(all),
  );
  const posed = model.images.filter((image) => image.registered).length;
  if (posed < views.length) throw new Error(`COLMAP posed only ${posed} of ${views.length} views`);
  const { width, height, focal, cx, cy } = model.camera;
  const optics: Optics = { width, height, focal, principal: [cx, cy] };
  const cameras = model.images.map(({ R, t }): Camera => {
    const rotation = Array.from(R!);
    // The center is -R^T t.
    const center = [0, 1, 2].map((i) => -dot([rotation[i]!, rotation[i + 3]!, rotation[i + 6]!], t!)) as Vec3;
    return { ...optics, rotation, center };
  });
  return {
    optics,
    cameras: align(
      cameras,
      cameras.filter((_, i) => views[i]!.orbit === views[0]!.orbit),
    ),
    error: model.points.reduce((sum, point) => sum + point.error, 0) / model.points.length,
  };
}
