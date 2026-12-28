/** Software renderer: previews without a GPU. */
import { type Background, type Placement, placeBackground } from "./background.ts";
import { NO_PAINT, UV_STEPS, type ViewEntry } from "./format.ts";
import type { Car, GoldenLayers } from "./pack.ts";
import type { Rgb } from "./rgb.ts";
import {
  type Camera,
  type Geometry,
  type Triangles,
  GAMMA,
  LINEAR,
  SHADOW_BLUR,
  SHELL_CLEARANCE,
  SURFACE_TOLERANCE,
  TEXTURE_BLUR,
  underlayMip,
  backdropSources,
  nearestViews,
  shadowSlope,
  viewCamera,
  zoomed,
  type Focus,
} from "./scene.ts";
import { type SpecMap, sampleSpec, shadeSpec, vertexNormals } from "./spec.ts";

const ENCODE_STEPS = 8192;
const ENCODE = Uint8Array.from({ length: ENCODE_STEPS }, (_, i) =>
  Math.round((i / (ENCODE_STEPS - 1)) ** (1 / GAMMA) * 255),
);
const encodeLevel = (linear: number) =>
  ENCODE[Math.max(0, Math.min(ENCODE_STEPS - 1, (linear * (ENCODE_STEPS - 1) + 0.5) | 0))];

/** A livery in linear light, blurred slightly against aliasing in fine lettering. */
export interface Texture {
  readonly underlay?: Rgb;
  width: number;
  height: number;
  data: Float32Array;
}

function gaussian(data: Float32Array, width: number, height: number, channels: number, sigma: number): Float32Array {
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const weights = Array.from({ length: radius * 2 + 1 }, (_, i) => Math.exp(-((i - radius) ** 2) / (2 * sigma ** 2)));
  const sum = weights.reduce((a, b) => a + b);
  const kernel = Float32Array.from(weights, (w) => w / sum);
  const pass = (source: Float32Array, horizontal: boolean) => {
    const out = new Float32Array(source.length);
    const last = (horizontal ? width : height) - 1;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const target = (y * width + x) * channels;
        for (let k = -radius; k <= radius; k++) {
          const moved = Math.max(0, Math.min(last, (horizontal ? x : y) + k));
          const from = (horizontal ? y * width + moved : moved * width + x) * channels;
          const weight = kernel[k + radius];
          for (let c = 0; c < channels; c++) out[target + c] += weight * source[from + c];
        }
      }
    return out;
  };
  return pass(pass(data, true), false);
}

export function makeTexture(paint: Rgb): Texture {
  const data = new Float32Array(paint.data.length);
  for (let i = 0; i < data.length; i++) data[i] = LINEAR[paint.data[i]];
  const sigma = (TEXTURE_BLUR * paint.width) / 2048;
  let mip: Rgb | undefined;
  return {
    width: paint.width,
    height: paint.height,
    data: gaussian(data, paint.width, paint.height, 3, sigma),
    get underlay() {
      return (mip ??= underlayMip(paint));
    },
  };
}

/** Bilinear sample at pixel coordinates (centers at .5), repeating the edges. */
function bilinear(
  data: ArrayLike<number>,
  width: number,
  height: number,
  x: number,
  y: number,
  out: Float32Array,
  lookup?: Float32Array,
) {
  const px = Math.max(0, Math.min(width - 1, x - 0.5));
  const py = Math.max(0, Math.min(height - 1, y - 0.5));
  const x0 = px | 0;
  const y0 = py | 0;
  const fx = px - x0;
  const fy = py - y0;
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  for (let c = 0; c < 3; c++) {
    let a = data[(y0 * width + x0) * 3 + c];
    let b = data[(y0 * width + x1) * 3 + c];
    let d = data[(y1 * width + x0) * 3 + c];
    let e = data[(y1 * width + x1) * 3 + c];
    if (lookup) {
      a = lookup[a];
      b = lookup[b];
      d = lookup[d];
      e = lookup[e];
    }
    out[c] = (a * (1 - fx) + b * fx) * (1 - fy) + (d * (1 - fx) + e * fx) * fy;
  }
}

/** A spec map with what relighting a camera's pixels needs. */
interface Gloss {
  spec: SpecMap;
  geometry: Geometry;
  normals: Float32Array;
}

const vertexNormalCache = new WeakMap<Geometry, Float32Array>();

function gloss(spec: SpecMap, geometry: Geometry): Gloss {
  let normals = vertexNormalCache.get(geometry);
  if (!normals) vertexNormalCache.set(geometry, (normals = vertexNormals(geometry.mesh.position, geometry.mesh.index)));
  return { spec, geometry, normals };
}

/** Takes a pixel's linear light under white and black paint, and changes it. */
type Relight = (light: Float32Array, shade: Float32Array, pixel: number, u: number, v: number) => void;

/** Relights the pixels of one camera. */
function relighter({ spec, geometry, normals }: Gloss, camera: Camera, { surface, onMesh }: Surfaces): Relight {
  const { index } = geometry.mesh;
  const [rx, ry, rz] = camera.rotation;
  const ray = new Float32Array(3);
  const normal = new Float32Array(3);
  const value = new Float32Array(4);
  return (light, shade, pixel, u, v) => {
    const x = ((pixel % camera.width) + 0.5 - camera.principal[0]) / camera.focal;
    const y = (((pixel / camera.width) | 0) + 0.5 - camera.principal[1]) / camera.focal;
    for (let k = 0; k < 3; k++) ray[k] = rx[k] * x + ry[k] * y + rz[k];
    if (onMesh[pixel]) {
      const t = surface.triangle[pixel] * 3;
      const a = index[t] * 3,
        b = index[t + 1] * 3,
        c = index[t + 2] * 3;
      const second = surface.second[pixel],
        third = surface.third[pixel];
      for (let k = 0; k < 3; k++)
        normal[k] = (1 - second - third) * normals[a + k] + second * normals[b + k] + third * normals[c + k];
    } else for (let k = 0; k < 3; k++) normal[k] = -ray[k]; // the paint map reaches a little past the mesh
    sampleSpec(spec, u, v, value);
    shadeSpec(light, shade, normal, ray, rz, value);
  };
}

/** Which optional stamps to show. Permanent trim always shows. */
export interface Toggles {
  numbers?: boolean;
  names?: boolean;
}

/** Whether each stamp kind shows: none, permanent trim, race number, driver name. */
const shownKinds = ({ numbers, names }: Toggles = {}) => [false, true, !!numbers, !!names];

/** Apply the paint to a captured view. */
function goldenImage(
  { uv, white, black, stamps }: GoldenLayers,
  view: ViewEntry,
  paint: Texture,
  shown: boolean[],
  relight?: Relight,
): Uint8Array {
  const { x: left, y: top, width, height } = view.crop;
  const data = white.data.slice();
  // Where there is no paint, a stamp is its white endpoint. Painted pixels are redone below.
  if (stamps)
    for (let i = 0; i < white.width * white.height; i++)
      if (shown[stamps[i * 7]]) for (let c = 0; c < 3; c++) data[i * 3 + c] = stamps[i * 7 + 4 + c];
  const color = new Float32Array(3);
  const light = new Float32Array(3);
  const shade = new Float32Array(3);
  for (let row = 0; row < height; row++)
    for (let column = 0; column < width; column++) {
      const i = row * width + column;
      if (uv[i * 2] === NO_PAINT) continue;
      const u = (uv[i * 2] + 0.5) / UV_STEPS,
        v = (uv[i * 2 + 1] + 0.5) / UV_STEPS;
      const pixel = (row + top) * white.width + column + left;
      const mip = stamps?.[pixel * 7] === 2 ? paint.underlay : undefined;
      if (mip) {
        bilinear(mip.data, mip.width, mip.height, u * mip.width, v * mip.height, color);
        for (let c = 0; c < 3; c++) color[c] = (color[c] / 255) ** GAMMA;
      } else bilinear(paint.data, paint.width, paint.height, u * paint.width, v * paint.height, color);
      const stamped = stamps !== undefined && shown[stamps[pixel * 7]];
      // Paint Shop composites driver lettering over the shaded paint in display space.
      if (stamped && stamps[pixel * 7] === 3) {
        for (let c = 0; c < 3; c++) {
          const dark = black.data[i * 3 + c],
            lit = white.data[pixel * 3 + c];
          const base = encodeLevel(LINEAR[dark] + Math.max(0, LINEAR[lit] - LINEAR[dark]) * color[c]);
          const share = lit - dark > 10 ? Math.max(0, Math.min(1, (base - dark) / (lit - dark))) : 1;
          const low = stamps[pixel * 7 + 1 + c],
            high = stamps[pixel * 7 + 4 + c];
          data[pixel * 3 + c] = Math.round(low + (high - low) * share);
        }
        continue;
      }
      for (let c = 0; c < 3; c++) {
        light[c] = LINEAR[stamped ? stamps[pixel * 7 + 4 + c] : white.data[pixel * 3 + c]];
        shade[c] = LINEAR[stamped ? stamps[pixel * 7 + 1 + c] : black.data[i * 3 + c]];
      }
      if (!stamped) relight?.(light, shade, pixel, u, v);
      for (let c = 0; c < 3; c++)
        data[pixel * 3 + c] = encodeLevel(shade[c] + Math.max(light[c] - shade[c], 0) * color[c]);
    }
  return data;
}

/** A background and its decoded panorama. */
export interface Scene {
  background: Background;
  image: Rgb;
}

/** The panorama along a ray: its floor inside the traced outline, upright walls beyond. */
function scenery(placed: Placement, image: Rgb, from: number[], dx: number, dy: number, dz: number, out: Float32Array) {
  const { walls, center, ground, turn } = placed;
  const [ox, oy, oz] = from;
  // Walls crossed before the ray is closest to the car are behind or beside the camera.
  const near = Math.max(0, -(ox * dx + oy * dy) / Math.max(dx * dx + dy * dy, 1e-12));
  let wall = Infinity;
  for (let i = 0; i < walls.length; i += 4) {
    const ex = walls[i + 2] - walls[i],
      ey = walls[i + 3] - walls[i + 1];
    const facing = dx * ey - dy * ex;
    if (facing >= 0) continue; // only where the ray leaves the outline
    const rx = walls[i] - ox,
      ry = walls[i + 1] - oy;
    const t = (rx * ey - ry * ex) / facing;
    const along = (rx * dy - ry * dx) / facing;
    if (t >= near && t < wall && along >= 0 && along <= 1) wall = t;
  }
  const floor = dz < 0 ? (ground - oz) / dz : Infinity;
  let t = Math.min(wall, floor);
  if (t === Infinity) t = near;
  const x = ox + dx * t - center[0],
    y = oy + dy * t - center[1],
    z = oz + dz * t - center[2];
  const column = 0.5 - (Math.atan2(y, x) - turn) / (2 * Math.PI);
  bilinear(
    image.data,
    image.width,
    image.height,
    (column - Math.floor(column)) * image.width,
    (Math.acos(z / Math.hypot(x, y, z)) / Math.PI) * image.height,
    out,
    LINEAR,
  );
}

const brightness = (data: Uint8Array, i: number) => LINEAR[data[i]] + LINEAR[data[i + 1]] + LINEAR[data[i + 2]];

/** The preview from a captured angle, exact to the pixel. */
export async function renderGolden(
  car: Car,
  view: ViewEntry,
  paint: Texture,
  scene?: Scene,
  spec?: SpecMap,
  toggles?: Toggles,
): Promise<Rgb> {
  const layers = await car.golden(view.name);
  const { white, outline, stamps } = layers;
  const shown = shownKinds(toggles);
  let relight: Relight | undefined;
  if (spec) {
    const geometry = await car.geometry();
    const camera = viewCamera(car.info, view);
    relight = relighter(gloss(spec, geometry), camera, surfaces(geometry, camera));
  }
  const data = goldenImage(layers, view, paint, shown, relight);
  if (scene) {
    const placed = placeBackground(scene.background, car.info, (await car.geometry()).shell.position);
    const plate = await car.backdrop(view.name.split("_")[0]);
    const camera = viewCamera(car.info, view);
    const [a, b, c] = camera.rotation;
    const color = new Float32Array(3);
    for (let i = 0; i < white.width * white.height; i++) {
      if (outline.data[i * 3] || (stamps && shown[stamps[i * 7]])) continue;
      const u = ((i % white.width) + 0.5 - camera.principal[0]) / camera.focal;
      const v = (((i / white.width) | 0) + 0.5 - camera.principal[1]) / camera.focal;
      const dz = a[2] * u + b[2] * v + c[2];
      scenery(placed, scene.image, camera.center, a[0] * u + b[0] * v + c[0], a[1] * u + b[1] * v + c[1], dz, color);
      // What the capture darkens of its empty backdrop is the car's shadow. Its blue tint is dropped.
      const cast =
        dz < 0 ? 1 - Math.min(1, brightness(white.data, i * 3) / Math.max(brightness(plate.data, i * 3), 1e-3)) : 0;
      const gain = placed.gain * (1 - cast * placed.shadow);
      for (let k = 0; k < 3; k++) data[i * 3 + k] = encodeLevel(color[k] * gain);
    }
  }
  return { width: white.width, height: white.height, data };
}

interface Raster {
  depth: Float32Array; // reciprocal depth; 0 where empty
  triangle: Int32Array;
  second: Float32Array; // perspective-correct barycentric weights
  third: Float32Array;
  facing: Uint8Array;
}

const emptyRaster = (pixels: number): Raster => ({
  depth: new Float32Array(pixels),
  triangle: new Int32Array(pixels),
  second: new Float32Array(pixels),
  third: new Float32Array(pixels),
  facing: new Uint8Array(pixels),
});

function project(camera: Camera, position: Float32Array): Float32Array {
  const count = position.length / 3;
  const out = new Float32Array(count * 3); // x, y, reciprocal depth
  const [a, b, c] = camera.rotation;
  for (let i = 0; i < count; i++) {
    const x = position[i * 3] - camera.center[0];
    const y = position[i * 3 + 1] - camera.center[1];
    const z = position[i * 3 + 2] - camera.center[2];
    const depth = c[0] * x + c[1] * y + c[2] * z;
    const inverse = depth > 1e-3 ? 1 / depth : 0;
    out[i * 3] = camera.focal * (a[0] * x + a[1] * y + a[2] * z) * inverse + camera.principal[0];
    out[i * 3 + 1] = camera.focal * (b[0] * x + b[1] * y + b[2] * z) * inverse + camera.principal[1];
    out[i * 3 + 2] = inverse;
  }
  return out;
}

function rasterize(raster: Raster, camera: Camera, screen: Float32Array, index: Uint32Array) {
  const { width, height } = camera;
  for (let t = 0; t < index.length / 3; t++) {
    const a = index[t * 3] * 3;
    const b = index[t * 3 + 1] * 3;
    const c = index[t * 3 + 2] * 3;
    const wa = screen[a + 2];
    const wb = screen[b + 2];
    const wc = screen[c + 2];
    if (!wa || !wb || !wc) continue;
    const ax = screen[a],
      ay = screen[a + 1];
    const abx = screen[b] - ax,
      aby = screen[b + 1] - ay;
    const acx = screen[c] - ax,
      acy = screen[c + 1] - ay;
    const area = abx * acy - aby * acx;
    if (Math.abs(area) < 1e-9) continue;
    const minX = Math.max(0, Math.ceil(ax + Math.min(0, abx, acx) - 0.501));
    const maxX = Math.min(width - 1, Math.floor(ax + Math.max(0, abx, acx) - 0.499));
    const minY = Math.max(0, Math.ceil(ay + Math.min(0, aby, acy) - 0.501));
    const maxY = Math.min(height - 1, Math.floor(ay + Math.max(0, aby, acy) - 0.499));
    for (let y = minY; y <= maxY; y++)
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5 - ax;
        const py = y + 0.5 - ay;
        const second = (px * acy - py * acx) / area;
        const third = (abx * py - aby * px) / area;
        const first = 1 - second - third;
        if (first < -1e-6 || second < -1e-6 || third < -1e-6) continue;
        const inverse = first * wa + second * wb + third * wc;
        const i = y * width + x;
        if (inverse <= raster.depth[i]) continue;
        raster.depth[i] = inverse;
        raster.triangle[i] = t;
        raster.second[i] = (second * wb) / inverse;
        raster.third[i] = (third * wc) / inverse;
        raster.facing[i] = area < 0 ? 1 : 0;
      }
  }
}

/** The floor shadow of the car's shell, as coverage per pixel. */
function shadowMask(car: Car, shell: Triangles, camera: Camera, scale: number): Float32Array {
  const raster = emptyRaster(camera.width * camera.height);
  const slope = shadowSlope(car.info, camera.center);
  const ground = car.info.ground;
  const cast = new Float32Array(shell.position.length);
  const below = new Uint8Array(shell.position.length / 3);
  for (let i = 0; i < below.length; i++) {
    const rise = shell.position[i * 3 + 2] - ground;
    below[i] = rise > 0 ? 0 : 1;
    cast[i * 3] = shell.position[i * 3] + rise * slope[0];
    cast[i * 3 + 1] = shell.position[i * 3 + 1] + rise * slope[1];
    cast[i * 3 + 2] = ground;
  }
  const screen = project(camera, cast);
  for (let i = 0; i < below.length; i++) if (below[i]) screen[i * 3 + 2] = 0;
  rasterize(raster, camera, screen, shell.index);
  const mask = new Float32Array(raster.depth.length);
  for (let i = 0; i < mask.length; i++) mask[i] = raster.depth[i] > 0 ? 1 : 0;
  return gaussian(mask, camera.width, camera.height, 1, SHADOW_BLUR * scale);
}

/** Which surface each pixel of a camera sees. */
interface Surfaces {
  surface: Raster; // the mesh
  onMesh: Uint8Array;
  depth: Float32Array; // 0 where there is no car
}

function surfaces({ mesh, shell }: Geometry, camera: Camera): Surfaces {
  const pixels = camera.width * camera.height;
  const surface = emptyRaster(pixels);
  const under = emptyRaster(pixels);
  rasterize(surface, camera, project(camera, mesh.position), mesh.index);
  rasterize(under, camera, project(camera, shell.position), shell.index);
  const onMesh = new Uint8Array(pixels);
  const depth = new Float32Array(pixels);
  for (let i = 0; i < pixels; i++) {
    // The shell sits slightly outside the mesh. The back of a panel only shows through a hole.
    onMesh[i] =
      surface.depth[i] > 0 &&
      (under.depth[i] === 0 || (surface.facing[i] === 1 && 1 / surface.depth[i] < 1 / under.depth[i] + SHELL_CLEARANCE))
        ? 1
        : 0;
    const inverse = onMesh[i] ? surface.depth[i] : under.depth[i];
    depth[i] = inverse > 0 ? 1 / inverse : 0;
  }
  return { surface, onMesh, depth };
}

/** Depth seen by each captured camera, which depends on the car only. */
const sourceDepths = new WeakMap<Car, Map<string, Float32Array>>();

function sourceDepth(car: Car, geometry: Geometry, view: ViewEntry): Float32Array {
  let views = sourceDepths.get(car);
  if (!views) sourceDepths.set(car, (views = new Map()));
  let depth = views.get(view.name);
  if (!depth) views.set(view.name, (depth = surfaces(geometry, viewCamera(car.info, view)).depth));
  return depth;
}

/** Normalize a weighted sum of RGB values, filling unweighted pixels from their surroundings. */
function fillGaps(sum: Float32Array, weight: Float32Array, width: number, height: number): Float32Array {
  const out = new Float32Array(sum.length);
  let missing = 0;
  for (let i = 0; i < weight.length; i++) {
    if (weight[i] > 0) for (let c = 0; c < 3; c++) out[i * 3 + c] = sum[i * 3 + c] / weight[i];
    else missing++;
  }
  if (!missing || Math.min(width, height) <= 1) return out;
  const halfWidth = Math.max(1, width >> 1);
  const halfHeight = Math.max(1, height >> 1);
  const total = new Float32Array(halfWidth * halfHeight * 3);
  const count = new Float32Array(halfWidth * halfHeight);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!(weight[i] > 0)) continue;
      const j = Math.min(halfHeight - 1, y >> 1) * halfWidth + Math.min(halfWidth - 1, x >> 1);
      count[j]++;
      for (let c = 0; c < 3; c++) total[j * 3 + c] += out[i * 3 + c];
    }
  const coarse = fillGaps(total, count, halfWidth, halfHeight);
  const color = new Float32Array(3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (weight[i] > 0) continue;
      bilinear(
        coarse,
        halfWidth,
        halfHeight,
        ((x + 0.5) * halfWidth) / width,
        ((y + 0.5) * halfHeight) / height,
        color,
      );
      out.set(color, i * 3);
    }
  return out;
}

/**
 * A captured view, magnified around `focus`. Zoomed pictures are rendered anew at `scale` times the car's size,
 * so they keep the paint's detail; the others come at the car's size.
 */
export function renderView(
  car: Car,
  view: ViewEntry,
  paint: Texture,
  zoom: number,
  scale: number,
  scene?: Scene,
  spec?: SpecMap,
  focus?: Focus,
): Promise<Rgb> {
  if (zoom === 1) return renderGolden(car, view, paint, scene, spec);
  return renderCamera(car, paint, zoomed(viewCamera(car.info, view, scale), zoom, focus), undefined, scene, spec);
}

/** The preview from any camera. `supersample` renders larger and averages down. */
export async function renderCamera(
  car: Car,
  paint: Texture,
  camera: Camera,
  supersample = 2,
  scene?: Scene,
  spec?: SpecMap,
  toggles?: Toggles,
): Promise<Rgb> {
  const shown = shownKinds(toggles);
  const geometry = await car.geometry();
  const { mesh } = geometry;
  const shiny = spec && gloss(spec, geometry);
  const large: Camera = {
    ...camera,
    focal: camera.focal * supersample,
    width: camera.width * supersample,
    height: camera.height * supersample,
    principal: camera.principal.map((v) => v * supersample),
  };
  const { width, height } = large;
  const pixels = width * height;
  const seenByCamera = surfaces(geometry, large);
  const { surface, onMesh, depth } = seenByCamera;
  const relight = shiny && relighter(shiny, large, seenByCamera);
  const low = new Float32Array(3);
  const high = new Float32Array(3);
  const [rx, ry, rz] = large.rotation;

  // World position of every pixel on the car.
  const points = new Float32Array(pixels * 3);
  for (let i = 0; i < pixels; i++) {
    if (!depth[i]) continue;
    const u = ((i % width) + 0.5 - large.principal[0]) / large.focal;
    const v = (((i / width) | 0) + 0.5 - large.principal[1]) / large.focal;
    for (let c = 0; c < 3; c++) points[i * 3 + c] = (rx[c] * u + ry[c] * v + rz[c]) * depth[i] + large.center[c];
  }

  const light = new Float32Array(pixels * 3);
  const shade = new Float32Array(pixels * 3);
  const other = new Float32Array(pixels * 3);
  const painted = new Float32Array(pixels);
  const seen = new Float32Array(pixels);
  const unpainted = new Float32Array(pixels);
  // Stamps on the mesh, kept apart so that they take this pixel's paint and no spec.
  let stamped: { cover: Float32Array; light: Float32Array; shade: Float32Array } | undefined;
  const weights = nearestViews(car.info, camera.center);
  const strongest = Math.max(...weights.map((w) => w.weight));
  const color = new Float32Array(3);
  for (const { view: index, weight } of weights) {
    const view = car.info.views[index];
    const source = viewCamera(car.info, view);
    const sourceSurface = sourceDepth(car, geometry, view);
    const layers = await car.golden(view.name);
    const { uv, white, black, outline, stamps } = layers;
    const appearance = goldenImage(
      layers,
      view,
      paint,
      shown,
      shiny && relighter(shiny, source, surfaces(geometry, source)),
    );
    const { x: left, y: top, width: cropWidth, height: cropHeight } = view.crop;
    if (stamps)
      stamped ??= {
        cover: new Float32Array(pixels),
        light: new Float32Array(pixels * 3),
        shade: new Float32Array(pixels * 3),
      };
    // Details off the paint are only roughly placed, so blending views would ghost.
    const sharp = (weight / strongest) ** 4;
    const [a, b, c] = source.rotation;
    for (let i = 0; i < pixels; i++) {
      if (!depth[i]) continue;
      const x = points[i * 3] - source.center[0];
      const y = points[i * 3 + 1] - source.center[1];
      const z = points[i * 3 + 2] - source.center[2];
      const distance = c[0] * x + c[1] * y + c[2] * z;
      if (distance <= 1e-6) continue;
      const sx = (source.focal * (a[0] * x + a[1] * y + a[2] * z)) / distance + source.principal[0];
      const sy = (source.focal * (b[0] * x + b[1] * y + b[2] * z)) / distance + source.principal[1];
      if (!(sx >= 0 && sx < source.width && sy >= 0 && sy < source.height)) continue;
      const at = (sy | 0) * source.width + (sx | 0);
      if (!outline.data[at * 3]) continue;
      if (Math.abs((sourceSurface[at] || 1e6) - distance) >= SURFACE_TOLERANCE) continue;
      seen[i] += weight;
      unpainted[i] += sharp;
      bilinear(appearance, source.width, source.height, sx, sy, color, LINEAR);
      for (let k = 0; k < 3; k++) other[i * 3 + k] += color[k] * sharp;
      if (stamps && onMesh[i]) {
        // Bilinear over the stamped neighbors only; the rest of the footprint stays clean.
        const x0 = Math.floor(sx - 0.5),
          y0 = Math.floor(sy - 0.5);
        for (let n = 0; n < 4; n++) {
          const px = Math.max(0, Math.min(source.width - 1, x0 + (n & 1)));
          const py = Math.max(0, Math.min(source.height - 1, y0 + (n >> 1)));
          const pixel = py * source.width + px;
          if (!shown[stamps[pixel * 7]]) continue;
          const share = sharp * (n & 1 ? sx - 0.5 - x0 : x0 + 1.5 - sx) * (n >> 1 ? sy - 0.5 - y0 : y0 + 1.5 - sy);
          const inside = px >= left && px < left + cropWidth && py >= top && py < top + cropHeight;
          // Without paint, both endpoints are the white one.
          const dark = inside && uv[((py - top) * cropWidth + px - left) * 2] !== NO_PAINT ? 1 : 4;
          stamped!.cover[i] += share;
          if (stamps[pixel * 7] === 3) {
            for (let k = 0; k < 3; k++) {
              const value = LINEAR[appearance[pixel * 3 + k]] * share;
              stamped!.light[i * 3 + k] += value;
              stamped!.shade[i * 3 + k] += value;
            }
            continue;
          }
          for (let k = 0; k < 3; k++) {
            stamped!.light[i * 3 + k] += LINEAR[stamps[pixel * 7 + 4 + k]] * share;
            stamped!.shade[i * 3 + k] += LINEAR[stamps[pixel * 7 + dark + k]] * share;
          }
        }
      }
      const column = (sx | 0) - left;
      const row = (sy | 0) - top;
      if (
        !onMesh[i] ||
        column < 0 ||
        column >= cropWidth ||
        row < 0 ||
        row >= cropHeight ||
        uv[(row * cropWidth + column) * 2] === NO_PAINT
      )
        continue;
      painted[i] += weight;
      bilinear(white.data, white.width, white.height, sx, sy, color, LINEAR);
      for (let k = 0; k < 3; k++) light[i * 3 + k] += color[k] * weight;
      bilinear(black.data, cropWidth, cropHeight, sx - left, sy - top, color, LINEAR);
      for (let k = 0; k < 3; k++) shade[i * 3 + k] += color[k] * weight;
    }
  }

  const filledLight = fillGaps(light, painted, width, height);
  const filledShade = fillGaps(shade, painted, width, height);
  const filledOther = fillGaps(other, unpainted, width, height);

  const placed = scene && placeBackground(scene.background, car.info, geometry.shell.position);
  const sources = scene ? [] : backdropSources(car.info, camera.center);
  const plates = await Promise.all(sources.map((s) => car.backdrop(s.orbit)));
  // The shadow is blurry, so it needs no supersampling.
  const shadow = shadowMask(car, geometry.shell, camera, camera.width / car.info.width);
  const dim = car.info.shadow.map((v) => 1 - v ** GAMMA);
  const sceneDim = ((dim[0] + dim[1] + dim[2]) / 3) * (placed?.shadow ?? 0);

  const out = new Float32Array(camera.width * camera.height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const target = (((y / supersample) | 0) * camera.width + ((x / supersample) | 0)) * 3;
      if (depth[i]) {
        if (onMesh[i] && painted[i] >= seen[i] / 2) {
          const t = surface.triangle[i] * 3;
          const a = mesh.index[t],
            b = mesh.index[t + 1],
            c = mesh.index[t + 2];
          const second = surface.second[i];
          const third = surface.third[i];
          const first = 1 - second - third;
          const u = first * mesh.uv[a * 2] + second * mesh.uv[b * 2] + third * mesh.uv[c * 2];
          const v = first * mesh.uv[a * 2 + 1] + second * mesh.uv[b * 2 + 1] + third * mesh.uv[c * 2 + 1];
          bilinear(paint.data, paint.width, paint.height, (u / 65535) * paint.width, (v / 65535) * paint.height, color);
          for (let k = 0; k < 3; k++) {
            low[k] = filledShade[i * 3 + k];
            high[k] = filledLight[i * 3 + k];
          }
          relight?.(high, low, i, u / 65535, v / 65535);
          const cover = stamped?.cover[i] ?? 0;
          const share = cover && cover / unpainted[i];
          for (let k = 0; k < 3; k++) {
            let value = low[k] + Math.max(high[k] - low[k], 0) * color[k];
            if (cover) {
              const dark = stamped!.shade[i * 3 + k] / cover;
              const stamp = dark + Math.max(stamped!.light[i * 3 + k] / cover - dark, 0) * color[k];
              value += (stamp - value) * share;
            }
            out[target + k] += value;
          }
        } else for (let k = 0; k < 3; k++) out[target + k] += filledOther[i * 3 + k];
        continue;
      }
      // Backdrop: follow the pixel's ray to the scene, or to the floor seen in the captured plates.
      const u = (x + 0.5 - large.principal[0]) / large.focal;
      const v = (y + 0.5 - large.principal[1]) / large.focal;
      let dx = rx[0] * u + ry[0] * v + rz[0];
      let dy = rx[1] * u + ry[1] * v + rz[1];
      let dz = rx[2] * u + ry[2] * v + rz[2];
      if (placed) {
        scenery(placed, scene!.image, large.center, dx, dy, dz, color);
        const gain = placed.gain * (1 - (dz < 0 ? shadow[target / 3] * sceneDim : 0));
        for (let k = 0; k < 3; k++) out[target + k] += color[k] * gain;
        continue;
      }
      const distance = (car.info.ground - large.center[2]) / dz;
      const sky = !(distance > 0 && distance <= 1e4);
      if (!sky) {
        dx = dx * distance + large.center[0];
        dy = dy * distance + large.center[1];
        dz = dz * distance + large.center[2];
      }
      const dimmed = sky ? 0 : shadow[target / 3];
      for (let s = 0; s < sources.length; s++) {
        const { camera: from, share } = sources[s];
        const px = dx - (sky ? 0 : from.center[0]);
        const py = dy - (sky ? 0 : from.center[1]);
        const pz = dz - (sky ? 0 : from.center[2]);
        const [a, b, c] = from.rotation;
        const ahead = c[0] * px + c[1] * py + c[2] * pz;
        const sx = ahead > 1e-6 ? (from.focal * (a[0] * px + a[1] * py + a[2] * pz)) / ahead + from.principal[0] : 0;
        const sy = ahead > 1e-6 ? (from.focal * (b[0] * px + b[1] * py + b[2] * pz)) / ahead + from.principal[1] : 0;
        bilinear(plates[s].data, plates[s].width, plates[s].height, sx, sy, color, LINEAR);
        for (let k = 0; k < 3; k++) out[target + k] += color[k] * share * (1 - dimmed * dim[k]);
      }
    }
  const data = new Uint8Array(out.length);
  const samples = supersample * supersample;
  for (let i = 0; i < out.length; i++) data[i] = encodeLevel(out[i] / samples);
  return { width: camera.width, height: camera.height, data };
}
