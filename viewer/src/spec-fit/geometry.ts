// Stage: per-pixel view geometry from the capture's camera and mesh.
import { vertexNormals } from "../core/spec.ts";
import { type Camera, project, rasterize, rays } from "../mesh/camera.ts";
import { loadObj } from "../mesh/obj.ts";
import type { Affine } from "./warp.ts";

export interface Mesh {
  width: number;
  height: number;
  focal: number;
  principal: [number, number];
  views: Record<string, { rotation: number[][]; center: number[] }>;
  points: Float64Array;
  faces: Int32Array;
  normals: Float32Array;
}

export interface ViewGeometry {
  width: number;
  height: number;
  /** Per pixel, whether the mesh is visible. */
  on: Uint8Array;
  /** Per pixel, the interpolated mesh normal. */
  normal: Float32Array;
  /** Per pixel, the world-space ray from the camera. */
  rays: Float64Array;
  rotation: number[];
}

export async function loadMesh(captureDir: string): Promise<Mesh> {
  const info = JSON.parse(await Bun.file(`${captureDir}/mesh/cameras.json`).text());
  const { points, faces } = await loadObj(`${captureDir}/mesh/mesh.obj`);
  const normals = vertexNormals(Float32Array.from(points), Uint32Array.from(faces));
  return {
    width: info.width,
    height: info.height,
    focal: info.focal,
    principal: info.principal,
    views: info.views,
    points,
    faces,
    normals,
  };
}

/** The capture's camera for a view, adjusted by the similarity that registered it onto the shot. */
export function shotCamera(mesh: Mesh, view: string, matrix: Affine, size: { width: number; height: number }): Camera {
  const pose = mesh.views[view];
  if (!pose) throw new Error(`no camera for view ${view}`);
  const scale = matrix[0];
  return {
    width: size.width,
    height: size.height,
    focal: mesh.focal * scale,
    principal: [mesh.principal[0] * scale + matrix[2], mesh.principal[1] * scale + matrix[5]],
    rotation: pose.rotation.flat(),
    center: pose.center as [number, number, number],
  };
}

/** Depth, visibility and the perspective-correct normal of every pixel of a shot. */
export function viewGeometry(
  mesh: Mesh,
  view: string,
  matrix: Affine,
  size: { width: number; height: number },
): ViewGeometry {
  const camera = shotCamera(mesh, view, matrix, size);
  const { depth } = rasterize(camera, mesh.points, mesh.faces);
  const normalMap = interpolateNormals(camera, mesh, depth);
  const on = new Uint8Array(depth.length);
  for (let i = 0; i < depth.length; i++) on[i] = Number.isFinite(depth[i]!) && depth[i]! > 0 ? 1 : 0;
  return {
    width: size.width,
    height: size.height,
    on,
    normal: normalMap,
    rays: rays(camera),
    rotation: camera.rotation,
  };
}

/** Interpolate vertex normals over the triangles that won the depth buffer. */
function interpolateNormals(camera: Camera, mesh: Mesh, depth: Float64Array): Float32Array {
  const { width, height } = camera;
  const screen = project(camera, mesh.points);
  const { faces, normals } = mesh;
  const out = new Float32Array(width * height * 3);
  for (let f = 0; f < faces.length; f += 3) {
    const a = faces[f]! * 3;
    const b = faces[f + 1]! * 3;
    const c = faces[f + 2]! * 3;
    const ad = screen[a + 2]!;
    const bd = screen[b + 2]!;
    const cd = screen[c + 2]!;
    if (!(ad > 1e-3 && bd > 1e-3 && cd > 1e-3)) continue;
    const ax = screen[a]!,
      ay = screen[a + 1]!;
    const abx = screen[b]! - ax,
      aby = screen[b + 1]! - ay;
    const acx = screen[c]! - ax,
      acy = screen[c + 1]! - ay;
    const area = abx * acy - aby * acx;
    if (!(Math.abs(area) >= 1e-9)) continue;
    const left = Math.max(Math.ceil(ax + Math.min(0, abx, acx) - 0.501), 0);
    const right = Math.min(Math.floor(ax + Math.max(0, abx, acx) - 0.499), width - 1);
    const top = Math.max(Math.ceil(ay + Math.min(0, aby, acy) - 0.501), 0);
    const bottom = Math.min(Math.floor(ay + Math.max(0, aby, acy) - 0.499), height - 1);
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const dx = x + 0.5 - ax;
        const dy = y + 0.5 - ay;
        const second = (dx * acy - dy * acx) / area;
        const third = (abx * dy - aby * dx) / area;
        const first = 1 - second - third;
        if (first < -1e-6 || second < -1e-6 || third < -1e-6) continue;
        const near = first / ad + second / bd + third / cd;
        const at = y * width + x;
        // Only triangles that own the depth buffer contribute their normal.
        if (!(near > 0) || near * depth[at]! < 1 - 1e-9) continue;
        const wa = first / ad / near,
          wb = second / bd / near,
          wc = third / cd / near;
        const o = at * 3;
        for (let k = 0; k < 3; k++) out[o + k] = wa * normals[a + k]! + wb * normals[b + k]! + wc * normals[c + k]!;
      }
    }
  }
  return out;
}
