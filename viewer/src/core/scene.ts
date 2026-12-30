/** Camera math and view selection shared by the software and WebGL renderers. */
import type { CarEntry, ViewEntry } from "./format.ts";
import type { Rgb } from "./rgb.ts";

// A painted panel occupies roughly 512 pixels in the native Paint Shop frame.
// Filter the source colors before lighting, including high-contrast paint edges.
export function underlayMip(paint: Rgb): Rgb {
  const step = Math.max(1, Math.floor(Math.max(paint.width, paint.height) / 512));
  if (step === 1 || paint.width % step || paint.height % step) return paint;
  const width = paint.width / step,
    height = paint.height / step;
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let r = 0,
        g = 0,
        b = 0;
      for (let dy = 0; dy < step; dy++) {
        const start = ((y * step + dy) * paint.width + x * step) * 3;
        for (let i = start; i < start + step * 3; i += 3) {
          r += paint.data[i];
          g += paint.data[i + 1];
          b += paint.data[i + 2];
        }
      }
      const j = (y * width + x) * 3;
      data[j] = Math.round(r / (step * step));
      data[j + 1] = Math.round(g / (step * step));
      data[j + 2] = Math.round(b / (step * step));
    }
  return { width, height, data };
}

export const GAMMA = 2.4; // closest match to Paint Shop's own render of a known livery
export const TEXTURE_BLUR = 0.6; // texels at 2048
export const SHELL_CLEARANCE = 0.08; // how far the shell may sit in front of the mesh
export const SURFACE_TOLERANCE = 0.03; // model units (the camera orbits at about 4)
export const SHADOW_BLUR = 2.5; // pixels of the captured frame
export const MAX_ELEVATION = 80;
export const SOURCES = 4; // captured views blended into each preview
const FRAME_MARGIN = 20;

export const LINEAR = Float32Array.from({ length: 256 }, (_, i) => (i / 255) ** GAMMA);

export interface Triangles {
  position: Float32Array;
  index: Uint32Array;
}

export interface Geometry {
  mesh: Triangles & { uv: Uint16Array }; // painted bodywork; uv origin top left, 0..65535
  shell: Triangles; // rougher closed shape of the whole car
}

export interface Camera {
  rotation: number[][]; // world to camera
  center: number[];
  focal: number;
  principal: number[];
  width: number;
  height: number;
}

export function viewCamera(car: CarEntry, view: ViewEntry, scale = 1): Camera {
  return {
    rotation: view.rotation,
    center: view.center,
    focal: car.focal * scale,
    principal: [car.principal[0] * scale, car.principal[1] * scale],
    width: Math.round(car.width * scale),
    height: Math.round(car.height * scale),
  };
}

export const MAX_ZOOM = 4;

/** A point of the picture, as fractions of its size from the top left. */
export interface Focus {
  x: number;
  y: number;
}

export const CENTRE: Focus = { x: 0.5, y: 0.5 };

/** The same camera position through a longer lens, with the magnified picture centred on `focus`. */
export function zoomed(camera: Camera, zoom: number, focus = CENTRE): Camera {
  const principal = [focus.x * camera.width, focus.y * camera.height].map(
    (at, i) => [camera.width, camera.height][i] / 2 - zoom * (at - camera.principal[i]),
  );
  return { ...camera, focal: camera.focal * zoom, principal };
}

const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * Place a camera around the car: azimuth 0 is the front, 90 the car's right side. It keeps
 * the captured distance unless the car needs more room to fit. `zoom` scales the distance down.
 */
export function orbitCamera(
  car: CarEntry,
  azimuth: number,
  elevation: number,
  points: Float32Array,
  scale = 1,
  zoom = 1,
): Camera {
  const [fx, fy] = car.front;
  const front = [fx, fy, 0];
  const right = [fy, -fx, 0];
  const turn = (azimuth * Math.PI) / 180;
  const rise = (elevation * Math.PI) / 180;
  const outward = [0, 1, 2].map(
    (i) => Math.cos(rise) * (Math.cos(turn) * front[i] + Math.sin(turn) * right[i]) + (i === 2 ? Math.sin(rise) : 0),
  );
  const side = [0, 1, 2].map((i) => Math.sin(turn) * front[i] - Math.cos(turn) * right[i]);
  const forward = outward.map((v) => -v);
  const down = [
    forward[1] * side[2] - forward[2] * side[1],
    forward[2] * side[0] - forward[0] * side[2],
    forward[0] * side[1] - forward[1] * side[0],
  ];
  const rotation = [side, down, forward];
  const base = viewCamera(car, car.views[0], scale);
  const margin = FRAME_MARGIN * scale;
  const [across, up] = [0, 1].map((i) => [
    base.focal / (base.principal[i] - margin),
    base.focal / ([base.width, base.height][i] - margin - base.principal[i]),
  ]);
  // side and down are perpendicular to the camera's position, so only depth depends on distance.
  let distance = car.views.reduce((sum, v) => sum + Math.hypot(...v.center), 0) / car.views.length;
  const [s0, s1, s2, d0, d1, d2, f0, f1, f2] = rotation.flat();
  for (let i = 0; i < points.length; i += 3) {
    const x = points[i],
      y = points[i + 1],
      z = points[i + 2];
    const lx = s0 * x + s1 * y + s2 * z;
    const ly = d0 * x + d1 * y + d2 * z;
    const depth = f0 * x + f1 * y + f2 * z;
    distance = Math.max(distance, Math.max(-lx * across[0], lx * across[1], -ly * up[0], ly * up[1]) - depth);
  }
  return { ...base, rotation, center: outward.map((v) => (v * distance) / zoom) };
}

export interface ViewWeight {
  view: number;
  weight: number;
}

/** Captured views by angle from a camera position, closest first. */
export function rankViews(car: CarEntry, center: number[]): { view: number; angle: number }[] {
  const length = Math.hypot(...center);
  return car.views
    .map((v, view) => {
      const cosine = dot(center, v.center) / length / Math.hypot(...v.center);
      return { view, angle: (Math.acos(Math.max(-1, Math.min(1, cosine))) * 180) / Math.PI };
    })
    .sort((a, b) => a.angle - b.angle);
}

/** Never substitute distant captures for missing sources. The next angle sets the weight cutoff. */
export function nearestViews(car: CarEntry, center: number[], usable?: (view: ViewEntry) => boolean): ViewWeight[] {
  const ranked = rankViews(car, center).slice(0, SOURCES + 1);
  const limit = Math.max(ranked[ranked.length - 1].angle, 1e-6);
  const sources = ranked.slice(0, SOURCES);
  if (usable && sources.some(({ view }) => !usable(car.views[view]))) return [];
  return sources.map(({ view, angle }) => ({
    view,
    weight: (1 - angle / limit) ** 2 / (angle + 0.1) + 1e-4,
  }));
}

export interface BackdropSource {
  orbit: string;
  share: number;
  camera: Camera; // the captured camera of this ring, turned to the preview's azimuth
}

/** The backdrop stays fixed to the camera, so blend the rings above and below its elevation. */
export function backdropSources(car: CarEntry, center: number[]): BackdropSource[] {
  const rise = (c: number[]) => Math.asin(c[2] / Math.hypot(...c));
  const rings = new Map<string, ViewEntry>();
  for (const view of car.views) {
    const orbit = view.name.split("_")[0];
    if (!rings.has(orbit)) rings.set(orbit, view);
  }
  const target = rise(center);
  let below: [string, ViewEntry] | undefined;
  let above: [string, ViewEntry] | undefined;
  for (const ring of rings) {
    const height = rise(ring[1].center);
    if (height <= target) {
      if (!below || height > rise(below[1].center)) below = ring;
    } else if (!above || height < rise(above[1].center)) above = ring;
  }
  let shares: [[string, ViewEntry], number][];
  if (!below || !above) shares = [[(below ?? above)!, 1]];
  else {
    const low = rise(below[1].center);
    const share = (target - low) / (rise(above[1].center) - low);
    shares = [
      [below, 1 - share],
      [above, share],
    ];
  }
  return shares.map(([[orbit, view], share]) => {
    const turn = Math.atan2(center[1], center[0]) - Math.atan2(view.center[1], view.center[0]);
    const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
    const spin = (p: number[]) => [cos * p[0] - sin * p[1], sin * p[0] + cos * p[1], p[2]];
    const camera = viewCamera(car, view);
    return { orbit, share, camera: { ...camera, rotation: view.rotation.map(spin), center: spin(view.center) } };
  });
}

/** Direction, per unit of height, in which shadows fall on the floor. */
export function shadowSlope(car: CarEntry, center: number[]): [number, number] {
  const length = Math.hypot(center[0], center[1]);
  const away = [-center[0] / length, -center[1] / length];
  const sideways = [away[1], -away[0]];
  return [0, 1].map((i) => car.light[0] * sideways[i] + car.light[1] * away[i]) as [number, number];
}
