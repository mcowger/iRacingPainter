/** WebGL2 version of core/render.ts: the same steps, run on the GPU. */
import { type Background, MAX_WALLS, type Placement, placeBackground } from "../core/background.ts";
import { NO_PAINT, UV_STEPS, type CarEntry, type ViewEntry } from "../core/format.ts";
import type { Rgb } from "../core/rgb.ts";
import {
  type Camera,
  type Geometry,
  GAMMA,
  SHADOW_BLUR,
  SHELL_CLEARANCE,
  SURFACE_TOLERANCE,
  TEXTURE_BLUR,
  underlayMip,
  backdropSources,
  nearestViews,
  rankViews,
  shadowSlope,
  viewCamera,
} from "../core/scene.ts";
import { LAYERS, type SpecMap, vertexNormals } from "../core/spec.ts";

export interface ViewLayers {
  uv: Uint16Array;
  white: ImageBitmap;
  black: ImageBitmap;
  outline: ImageBitmap;
  /** Full frame, 7 bytes per pixel: kind, then the RGB to use over black and over white paint. */
  stamps?: Uint8Array;
}

const NEAR = 0.05;
const FAR = 100;
const MAX_CACHED_VIEWS = 16; // about 30 MB of GPU memory each
const MIP_LEVELS = 12;

const COMMON = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
const float GAMMA = ${GAMMA.toFixed(3)};
vec3 toLinear(vec3 c) { return pow(c, vec3(GAMMA)); }
vec3 toEncoded(vec3 c) { return pow(max(c, 0.0), vec3(1.0 / GAMMA)); }
`;

// Row 0 of every render target is the top of the image, so images and targets index alike.
const PROJECT = `
uniform mat3 rotation;
uniform vec3 center;
uniform float focal;
uniform vec2 principal;
uniform vec2 size;
vec4 project(vec3 position) {
  vec3 local = rotation * (position - center);
  const float near = ${NEAR.toFixed(3)}, far = ${FAR.toFixed(1)};
  return vec4(2.0 * (focal * local.xy + principal * local.z) / size - local.z,
    ((far + near) * local.z - 2.0 * far * near) / (far - near), local.z);
}
`;

const GEOMETRY_VS = `${COMMON}${PROJECT}
in vec3 position;
in vec2 uv;
in vec3 normal;
out vec3 vPosition;
out vec2 vUv;
out vec3 vNormal;
out float vDepth;
void main() {
  vPosition = position;
  vUv = uv;
  vNormal = normal;
  vDepth = (rotation * (position - center)).z;
  gl_Position = project(position);
}`;

const GEOMETRY_FS = `${COMMON}
in vec3 vPosition;
in vec2 vUv;
in vec3 vNormal;
in float vDepth;
layout(location = 0) out vec4 outPoint;
layout(location = 1) out vec4 outPaint;
layout(location = 2) out vec4 outNormal;
void main() {
  outPoint = vec4(vPosition, vDepth);
  outPaint = vec4(vUv, gl_FrontFacing ? 0.0 : 1.0, 0.0);
  outNormal = vec4(vNormal, 0.0);
}`;

const FULL_VS = `#version 300 es
void main() {
  vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

// Choose the mesh or the shell at each pixel.
const RESOLVE_FS = `${COMMON}
uniform sampler2D meshPoint, meshPaint, meshNormal, shellPoint;
layout(location = 0) out vec4 outPoint;
layout(location = 1) out vec4 outPaint;
layout(location = 2) out vec4 outNormal;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 mesh = texelFetch(meshPoint, p, 0);
  vec4 shell = texelFetch(shellPoint, p, 0);
  vec4 paint = texelFetch(meshPaint, p, 0);
  bool onMesh = mesh.a > 0.0 && (shell.a == 0.0 || (paint.z > 0.5 && mesh.a < shell.a + ${SHELL_CLEARANCE}));
  outPoint = onMesh ? mesh : shell;
  outPaint = vec4(onMesh ? paint.xy : vec2(0.0), onMesh ? 1.0 : 0.0, 0.0);
  outNormal = onMesh ? texelFetch(meshNormal, p, 0) : vec4(0.0);
}`;

/** One layer of the network in core/spec.ts, its weights four outputs to a texel. */
const layer = (l: number, from: string, to: string) => {
  const { inputs, outputs } = LAYERS[l];
  const texels = outputs / 4;
  return `
  vec4 ${to}[${texels}];
  for (int j = 0; j < ${texels}; j++) ${to}[j] = texelFetch(weights${l}, ivec2(j, ${inputs}), 0);
  for (int i = 0; i < ${inputs}; i++) {
    float value = ${from};
    for (int j = 0; j < ${texels}; j++) ${to}[j] += value * texelFetch(weights${l}, ivec2(j, i), 0);
  }`;
};

// core/spec.ts shadeSpec.
const SPEC = `
uniform sampler2D specMap, weights0, weights1, weights2;
uniform float glossy;
void shadeSpec(inout vec3 light, inout vec3 shade, vec3 normal, vec3 ray, vec2 forward, vec2 uv) {
  vec2 f = normalize(forward);
  vec3 d = normalize(ray);
  vec3 n = dot(normal, normal) > 0.0 ? normalize(normal) : -d;
  float facing = -dot(n, d);
  if (facing < 0.0) n = -n;
  facing = abs(facing);
  vec3 r = d + 2.0 * facing * n;
  vec3 white = toEncoded(light), black = toEncoded(shade);
  vec4 spec = textureLod(specMap, uv, 0.0);
  float x[${LAYERS[0].inputs}] = float[](white.r, white.g, white.b, black.r, black.g, black.b,
    n.x * f.y - n.y * f.x, n.x * f.x + n.y * f.y, n.z, r.x * f.y - r.y * f.x, r.x * f.x + r.y * f.y, r.z,
    facing, spec.r, spec.g, spec.b, spec.b > 0.5 / 255.0 ? 1.0 : 0.0, spec.a);
  ${layer(0, "x[i]", "a")}
  for (int j = 0; j < a.length(); j++) a[j] = max(a[j], 0.0);
  ${layer(1, "a[i / 4][i % 4]", "b")}
  for (int j = 0; j < b.length(); j++) b[j] = max(b[j], 0.0);
  ${layer(2, "b[i / 4][i % 4]", "c")}
  light = toLinear(clamp(white + c[0].xyz, 0.0, 1.0));
  shade = toLinear(clamp(black + vec3(c[0].w, c[1].xy), 0.0, 1.0));
}
`;

// render.ts makeTexture, one direction per pass: the paint in linear light, blurred slightly.
const PAINT_FS = `${COMMON}
uniform sampler2D image;
uniform vec2 direction;
uniform float sigma, encoded;
out vec4 color;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), across = ivec2(direction), last = textureSize(image, 0) - 1;
  int radius = max(1, int(ceil(sigma * 3.0)));
  vec3 total = vec3(0.0);
  float weights = 0.0;
  for (int k = -radius; k <= radius; k++) {
    float w = exp(-float(k * k) / (2.0 * sigma * sigma));
    vec3 texel = texelFetch(image, clamp(p + across * k, ivec2(0), last), 0).rgb;
    total += w * (encoded > 0.5 ? toLinear(texel) : texel);
    weights += w;
  }
  color = vec4(total / weights, 1.0);
}`;

// Stamps replace the captured paint limits where they are switched on. Kinds: 1 trim, 2 number, 3 driver name.
const STAMPS = `
uniform highp sampler2D stampBlack; // alpha is the kind
uniform sampler2D stampWhite;
uniform float stamped, showNumbers, showNames;
bool stampAt(ivec2 p) {
  if (stamped < 0.5) return false;
  int kind = int(texelFetch(stampBlack, p, 0).a * 255.0 + 0.5);
  return kind == 1 || (kind == 2 && showNumbers > 0.5) || (kind == 3 && showNames > 0.5);
}
`;

// render.ts goldenImage: the paint on a captured view.
const GOLDEN_FS = `${COMMON}${SPEC}${STAMPS}
uniform sampler2D white, black, paint, underlay, normals;
uniform usampler2D coordinates;
uniform ivec4 crop;
uniform mat3 rotation;
uniform float focal;
uniform vec2 principal;
out vec4 color;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  bool stamp = stampAt(p);
  vec3 lit = stamp ? texelFetch(stampWhite, p, 0).rgb : texelFetch(white, p, 0).rgb;
  color = vec4(lit, 1.0);
  ivec2 q = p - crop.xy;
  if (any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q, crop.zw))) return;
  uvec2 uv = texelFetch(coordinates, q, 0).rg;
  if (uv.x == ${NO_PAINT}u) return;
  vec3 low = toLinear(stamp ? texelFetch(stampBlack, p, 0).rgb : texelFetch(black, q, 0).rgb);
  vec3 high = toLinear(lit);
  vec2 at = (vec2(uv) + 0.5) / ${UV_STEPS}.0;
  if (glossy > 0.5 && !stamp) {
    vec3 ray = transpose(rotation) * vec3((vec2(p) + 0.5 - principal) / focal, 1.0);
    vec3 forward = transpose(rotation) * vec3(0.0, 0.0, 1.0);
    shadeSpec(high, low, texelFetch(normals, p, 0).xyz, ray, forward.xy, at);
  }
  vec3 tone = stamped>0.5 && int(texelFetch(stampBlack,p,0).a*255.0+0.5)==2
    ? toLinear(textureLod(underlay,at,0.0).rgb) : texture(paint, at).rgb;
  if (stamp && int(texelFetch(stampBlack,p,0).a*255.0+0.5)==3) {
    vec3 dark=texelFetch(black,q,0).rgb, bright=texelFetch(white,p,0).rgb;
    vec3 base=toEncoded(toLinear(dark)+max(toLinear(bright)-toLinear(dark),0.0)*tone);
    vec3 fraction=clamp((base-dark)/max(bright-dark,vec3(1.0/255.0)),0.0,1.0);
    color.rgb=mix(texelFetch(stampBlack,p,0).rgb,lit,mix(vec3(1.0),fraction,greaterThan(bright-dark,vec3(10.0/255.0))));
  } else color.rgb = toEncoded(low + max(high - low, 0.0) * tone);
}`;

// Project one captured view onto the pixels of the car; results from several views are added.
const SOURCE_FS = `${COMMON}${STAMPS}
uniform sampler2D points, attributes, appearance, white, black, outline, depths;
uniform usampler2D coordinates;
uniform ivec4 crop;
uniform mat3 rotation;
uniform vec3 center;
uniform float focal, weight, sharp;
uniform vec2 principal;
layout(location = 0) out vec4 light; // rgb, weight of views that show paint here
layout(location = 1) out vec4 shade; // rgb, weight of views that see the surface
layout(location = 2) out vec4 other; // rgb, sharpened weight
layout(location = 3) out vec4 share; // weight of views that show a stamp here
// Bilinear sample of a captured layer with the stamps in place; alpha is how much of it is stamp.
// The layer starts at \`origin\` in the frame.
vec4 sampleStamped(sampler2D image, sampler2D stamp, vec2 s, ivec2 origin) {
  vec2 corner = s - 0.5, f = fract(corner);
  ivec2 first = ivec2(floor(corner)), last = textureSize(image, 0) - 1;
  vec4 total = vec4(0.0);
  for (int i = 0; i < 4; i++) {
    ivec2 o = ivec2(i & 1, i >> 1);
    ivec2 c = clamp(first + o, ivec2(0), last);
    vec2 w = mix(1.0 - f, f, vec2(o));
    bool on = stampAt(c + origin);
    vec3 endpoint=on ? texelFetch(stamp,c+origin,0).rgb : texelFetch(image,c,0).rgb;
    if(on && int(texelFetch(stampBlack,c+origin,0).a*255.0+0.5)==3)endpoint=texelFetch(appearance,c+origin,0).rgb;
    total += w.x * w.y * vec4(endpoint, on ? 1.0 : 0.0);
  }
  return total;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 point = texelFetch(points, p, 0);
  if (point.a == 0.0) discard;
  vec3 local = rotation * (point.xyz - center);
  if (local.z <= 1e-6) discard;
  vec2 s = focal * local.xy / local.z + principal;
  vec2 size = vec2(textureSize(white, 0));
  if (any(lessThan(s, vec2(0.0))) || any(greaterThanEqual(s, size))) discard;
  ivec2 at = ivec2(s);
  if (texelFetch(outline, at, 0).r < 0.5) discard;
  float seen = texelFetch(depths, at, 0).r;
  if (abs((seen == 0.0 ? 1e6 : seen) - local.z) >= ${SURFACE_TOLERANCE}) discard;
  light = vec4(0.0);
  share = vec4(0.0);
  shade = vec4(0.0, 0.0, 0.0, weight);
  other = vec4(toLinear(texture(appearance, s / size).rgb) * sharp, sharp);
  ivec2 q = at - crop.xy;
  if (texelFetch(attributes, p, 0).z < 0.5 || any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q, crop.zw))) return;
  if (texelFetch(coordinates, q, 0).r == ${NO_PAINT}u) return;
  vec2 b = clamp(s - vec2(crop.xy), vec2(0.5), vec2(crop.zw) - 0.5);
  if (stamped < 0.5) {
    light = vec4(toLinear(texture(white, s / size).rgb) * weight, weight);
    shade.rgb = toLinear(texture(black, b / vec2(textureSize(black, 0))).rgb) * weight;
    return;
  }
  vec4 high = sampleStamped(white, stampWhite, s, ivec2(0));
  light = vec4(toLinear(high.rgb) * weight, weight);
  shade.rgb = toLinear(sampleStamped(black, stampBlack, b, crop.xy).rgb) * weight;
  share.r = high.a * weight;
}`;

const SHADOW_VS = `${COMMON}${PROJECT}
in vec3 position;
uniform float ground;
uniform vec2 slope;
out float vBelow;
void main() {
  float rise = position.z - ground;
  vBelow = rise > 0.0 ? 0.0 : 1.0;
  gl_Position = project(vec3(position.xy + rise * slope, ground));
}`;

const SHADOW_FS = `${COMMON}
in float vBelow;
out vec4 color;
void main() {
  if (vBelow > 0.0) discard;
  color = vec4(1.0);
}`;

const BLUR_FS = `${COMMON}
uniform sampler2D image;
uniform vec2 direction;
uniform float sigma;
out vec4 color;
void main() {
  vec2 size = vec2(textureSize(image, 0));
  float total = 0.0, weights = 0.0;
  int radius = int(ceil(sigma * 3.0));
  for (int k = -radius; k <= radius; k++) {
    float w = exp(-float(k * k) / (2.0 * sigma * sigma));
    total += w * texture(image, (gl_FragCoord.xy + direction * float(k)) / size).r;
    weights += w;
  }
  color = vec4(total / weights);
}`;

// render.ts scenery.
const SCENERY = `
uniform sampler2D panorama;
uniform vec4 walls[${MAX_WALLS}];
uniform float wallCount, ground, turn, gain, strength;
uniform vec3 pivot;
vec3 scenery(vec3 from, vec3 ray) {
  float near = max(0.0, -dot(from.xy, ray.xy) / max(dot(ray.xy, ray.xy), 1e-12));
  float wall = 1e30;
  for (int i = 0; i < int(wallCount); i++) {
    vec2 edge = walls[i].zw - walls[i].xy;
    float facing = ray.x * edge.y - ray.y * edge.x;
    if (facing >= 0.0) continue;
    vec2 r = walls[i].xy - from.xy;
    float t = (r.x * edge.y - r.y * edge.x) / facing;
    float along = (r.x * ray.y - r.y * ray.x) / facing;
    // A little over, so that no ray slips between two walls.
    if (t >= near && t < wall && along >= -1e-4 && along <= 1.0001) wall = t;
  }
  float distance = ray.z < 0.0 ? min(wall, (ground - from.z) / ray.z) : wall;
  if (distance >= 1e30) distance = near;
  vec3 p = from + ray * distance - pivot;
  vec2 at = vec2(fract(0.5 - (atan(p.y, p.x) - turn) / 6.283185307), acos(p.z / length(p)) / 3.141592654);
  return toLinear(textureLod(panorama, at, 0.0).rgb) * gain;
}
`;

const COMPOSITE_FS = `${COMMON}${SCENERY}${SPEC}
uniform sampler2D points, attributes, normals, light, shade, other, stampShare, paint, shadow, plate0, plate1;
uniform mat3 rotation, rotation0, rotation1;
uniform vec3 center, center0, center1, dim;
uniform float focal, scene;
uniform vec2 principal, size, share, sourceFocal, sourcePrincipal, plateSize;
out vec4 color;

vec3 plate(sampler2D image, mat3 turn, vec3 from, float sourceFocalLength, vec3 point, bool sky) {
  vec3 local = turn * (point - (sky ? vec3(0.0) : from));
  vec2 s = local.z > 1e-6 ? sourceFocalLength * local.xy / local.z + sourcePrincipal : vec2(0.0);
  return toLinear(textureLod(image, s / plateSize, 0.0).rgb);
}

void main() {
  // The canvas has row 0 at the bottom.
  vec2 pixel = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
  ivec2 p = ivec2(pixel);
  vec2 at = pixel / size;
  vec4 point = texelFetch(points, p, 0);
  if (point.a > 0.0) {
    vec4 surface = texelFetch(attributes, p, 0);
    float painted = texelFetch(light, p, 0).a;
    if (surface.z > 0.5 && painted >= texelFetch(shade, p, 0).a / 2.0) {
      // Where no view saw the paint, coarser levels supply the lighting around the pixel.
      vec4 high = vec4(0.0);
      int level = 0;
      for (; level < ${MIP_LEVELS}; level++) {
        high = textureLod(light, at, float(level));
        if (high.a > 0.0) break;
      }
      float weight = max(high.a, 1e-9);
      vec3 low = textureLod(shade, at, float(level)).rgb / weight;
      vec3 lit = high.rgb / weight;
      if (glossy > 0.5) {
        vec3 forward = transpose(rotation) * vec3(0.0, 0.0, 1.0);
        vec3 glossLit = lit, glossLow = low;
        shadeSpec(glossLit, glossLow, texelFetch(normals, p, 0).xyz, point.xyz - center, forward.xy, surface.xy);
        // The spec map leaves stamps alone.
        float kept = textureLod(stampShare, at, float(level)).r / weight;
        lit = mix(glossLit, lit, kept);
        low = mix(glossLow, low, kept);
      }
      vec3 tone = texture(paint, surface.xy).rgb;
      color = vec4(toEncoded(low + max(lit - low, 0.0) * tone), 1.0);
    } else {
      vec4 found = vec4(0.0);
      for (int level = 0; level < ${MIP_LEVELS}; level++) {
        found = textureLod(other, at, float(level));
        if (found.a > 0.0) break;
      }
      color = vec4(toEncoded(found.rgb / max(found.a, 1e-9)), 1.0);
    }
    return;
  }
  vec3 ray = transpose(rotation) * vec3((pixel - principal) / focal, 1.0);
  if (scene > 0.5) {
    float darken = ray.z < 0.0 ? texture(shadow, at).r : 0.0;
    color = vec4(toEncoded(scenery(center, ray) * (1.0 - darken * strength)), 1.0);
    return;
  }
  float distance = (ground - center.z) / ray.z;
  bool sky = !(distance > 0.0 && distance <= 1e4);
  vec3 target = sky ? ray : center + ray * distance;
  vec3 backdrop = plate(plate0, rotation0, center0, sourceFocal.x, target, sky) * share.x;
  if (share.y > 0.0) backdrop += plate(plate1, rotation1, center1, sourceFocal.y, target, sky) * share.y;
  float shaded = sky ? 0.0 : texture(shadow, at).r;
  color = vec4(toEncoded(backdrop * (1.0 - shaded * dim)), 1.0);
}`;

// Reconstruct the paint coordinates before sampling the livery, not the already painted pixels.
const GOLDEN_SCENE_FS = `${COMMON}${SCENERY}${SPEC}
uniform sampler2D appearance, white, black, plate, outline, paint, normals, stampBlack;
uniform usampler2D coordinates;
uniform ivec4 crop;
uniform mat3 rotation;
uniform vec3 center;
uniform float focal, scene, stamped;
uniform vec2 principal, size;
out vec4 color;
void main() {
  vec2 screen = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y) / size;
  vec2 nativeSize = vec2(textureSize(white, 0));
  vec2 pixel = screen * nativeSize;
  ivec2 p = ivec2(pixel);
  vec3 ray = transpose(rotation) * vec3((pixel - principal) / focal, 1.0);
  if (scene > 0.5 && texelFetch(outline, p, 0).r < 0.5) {
    float lit = dot(toLinear(texelFetch(white, p, 0).rgb), vec3(1.0));
    float empty = dot(toLinear(texelFetch(plate, p, 0).rgb), vec3(1.0));
    float darken = ray.z < 0.0 ? 1.0 - min(1.0, lit / max(empty, 1e-3)) : 0.0;
    color = vec4(toEncoded(scenery(center, ray) * (1.0 - darken * strength)), 1.0);
    return;
  }
  color = textureLod(appearance, screen, 0.0);
  vec2 corner = pixel - 0.5;
  ivec2 q = ivec2(floor(corner)) - crop.xy;
  if (size.x <= nativeSize.x || any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q + 1, crop.zw))) return;
  // Never interpolate across an unpainted area, a stamp or a jump between UV islands.
  vec2 uv[4];
  for (int i = 0; i < 4; i++) {
    ivec2 pos = q + ivec2(i & 1, i >> 1);
    uvec2 code = texelFetch(coordinates, pos, 0).rg;
    if (code.x == ${NO_PAINT}u || (stamped > 0.5 && texelFetch(stampBlack, pos + crop.xy, 0).a > 0.0)) return;
    uv[i] = (vec2(code) + 0.5) / ${UV_STEPS}.0;
    if (distance(uv[i], uv[0]) > 0.015625) return;
  }
  vec2 f = fract(corner);
  vec2 at = mix(mix(uv[0], uv[1], f.x), mix(uv[2], uv[3], f.x), f.y);
  vec2 dx = mix(uv[1] - uv[0], uv[3] - uv[2], f.y) * nativeSize.x / size.x;
  vec2 dy = mix(uv[2] - uv[0], uv[3] - uv[1], f.x) * nativeSize.y / size.y;
  vec3 tone = textureGrad(paint, at, dx, dy).rgb;
  vec3 high = toLinear(textureLod(white, screen, 0.0).rgb);
  vec3 low = toLinear(textureLod(black, (pixel - vec2(crop.xy)) / vec2(textureSize(black, 0)), 0.0).rgb);
  if (glossy > 0.5) {
    vec3 forward = transpose(rotation) * vec3(0.0, 0.0, 1.0);
    shadeSpec(high, low, texelFetch(normals, p, 0).xyz, ray, forward.xy, at);
  }
  color = vec4(toEncoded(low + max(high - low, 0.0) * tone), 1.0);
}`;

// Keep only the depth, which is in the alpha channel.
const DEPTH_FS = `${COMMON}
uniform sampler2D points;
out vec4 color;
void main() { color = vec4(texelFetch(points, ivec2(gl_FragCoord.xy), 0).a); }`;

const FXAA_FS = `${COMMON}
uniform sampler2D image;
uniform vec2 size;
out vec4 color;
float luma(vec3 value) { return dot(value, vec3(0.299, 0.587, 0.114)); }
void main() {
  vec2 at = gl_FragCoord.xy / size;
  vec2 step = 1.0 / size;
  vec3 center = texture(image, at).rgb;
  float m = luma(center);
  float n = luma(texture(image, at + vec2(0.0, step.y)).rgb);
  float s = luma(texture(image, at - vec2(0.0, step.y)).rgb);
  float e = luma(texture(image, at + vec2(step.x, 0.0)).rgb);
  float w = luma(texture(image, at - vec2(step.x, 0.0)).rgb);
  float low = min(m, min(min(n, s), min(e, w)));
  float high = max(m, max(max(n, s), max(e, w)));
  float range = high - low;
  if (range < max(0.0312, high * 0.125)) {
    color = vec4(center, 1.0);
    return;
  }
  float horizontal = abs(n + s - 2.0 * m) * 2.0 + abs(n - s);
  float vertical = abs(e + w - 2.0 * m) * 2.0 + abs(e - w);
  vec3 pair = horizontal >= vertical
    ? (texture(image, at + vec2(0.0, step.y)).rgb + texture(image, at - vec2(0.0, step.y)).rgb) * 0.5
    : (texture(image, at + vec2(step.x, 0.0)).rgb + texture(image, at - vec2(step.x, 0.0)).rgb) * 0.5;
  float blend = clamp(range * 0.75, 0.0, 0.35);
  color = vec4(mix(center, pair, blend), 1.0);
}`;

interface Target {
  framebuffer: WebGLFramebuffer;
  textures: WebGLTexture[];
  depth?: WebGLRenderbuffer;
  width: number;
  height: number;
}

interface Source {
  white: WebGLTexture;
  black: WebGLTexture;
  outline: WebGLTexture;
  coordinates: WebGLTexture;
  depths: Target;
  appearance: Target;
  paintVersion: number;
  stamps?: { black: WebGLTexture; white: WebGLTexture };
  stamped: boolean; // whether `stamps` holds this view's
}

interface Mesh {
  array: WebGLVertexArrayObject;
  count: number;
  buffers: WebGLBuffer[];
}

interface Program {
  program: WebGLProgram;
  uniforms: Map<string, { location: WebGLUniformLocation; type: number }>;
}

type Value = number | number[] | Int32Array | Float32Array | WebGLTexture;

type Format = "rgb8" | "rgba8" | "r8" | "r32f" | "rgba16f" | "rgba32f";

export class Renderer {
  private gl: WebGL2RenderingContext;
  private programs: Record<
    | "geometry"
    | "resolve"
    | "paint"
    | "golden"
    | "goldenScene"
    | "source"
    | "depth"
    | "shadow"
    | "blur"
    | "composite"
    | "fxaa",
    Program
  >;
  private car?: CarEntry;
  private points?: Float32Array; // the car's shell
  private background?: { background: Background; panorama: WebGLTexture };
  private placed?: Placement;
  private mesh?: Mesh;
  private shell?: Mesh;
  private sources = new Map<string, Source>();
  private plates = new Map<string, WebGLTexture>();
  private paint?: WebGLTexture;
  private underlay?: WebGLTexture;
  private original?: Rgb;
  private paintVersion = 0;
  private showNumbers = false;
  private showNames = false;
  private blank: WebGLTexture; // stands in for the stamps of a view without any
  private stampPixels?: { black: Uint8Array; white: Uint8Array }; // reused while unpacking stamps
  private spec?: WebGLTexture;
  private weights: WebGLTexture[];
  private frame?: { mesh: Target; shell: Target; surfaces: Target; sum: Target; shadow: Target[] };
  private output?: Target;
  private native?: { mesh: Target; shell: Target; surfaces: Target };

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error("this browser does not support WebGL2");
    if (!gl.getExtension("EXT_color_buffer_float")) throw new Error("this GPU cannot render to float textures");
    this.gl = gl;
    this.programs = {
      geometry: this.link(GEOMETRY_VS, GEOMETRY_FS),
      resolve: this.link(FULL_VS, RESOLVE_FS),
      paint: this.link(FULL_VS, PAINT_FS),
      golden: this.link(FULL_VS, GOLDEN_FS),
      goldenScene: this.link(FULL_VS, GOLDEN_SCENE_FS),
      source: this.link(FULL_VS, SOURCE_FS),
      depth: this.link(FULL_VS, DEPTH_FS),
      shadow: this.link(SHADOW_VS, SHADOW_FS),
      blur: this.link(FULL_VS, BLUR_FS),
      composite: this.link(FULL_VS, COMPOSITE_FS),
      fxaa: this.link(FULL_VS, FXAA_FS),
    };
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.weights = LAYERS.map((l) => this.texture(l.outputs / 4, l.inputs + 1, "rgba32f", l.weights, "nearest"));
    this.blank = this.texture(1, 1, "rgba8", new Uint8Array(4), "nearest");
  }

  /** Which of the optional stamps to show. */
  setStamps(numbers: boolean, names: boolean) {
    if (numbers === this.showNumbers && names === this.showNames) return;
    this.showNumbers = numbers;
    this.showNames = names;
    this.paintVersion++;
  }

  private stampUniforms(source: Source): Record<string, Value> {
    return {
      stampBlack: source.stamped ? source.stamps!.black : this.blank,
      stampWhite: source.stamped ? source.stamps!.white : this.blank,
      stamped: source.stamped ? 1 : 0,
      showNumbers: this.showNumbers ? 1 : 0,
      showNames: this.showNames ? 1 : 0,
    };
  }

  /** The spec map to show the paint with, or none. */
  setSpec(spec?: SpecMap) {
    const limit = this.maxTextureSize;
    if (spec && spec.width > limit) throw new Error(`this GPU is limited to ${limit} pixel textures`);
    if (this.spec) this.gl.deleteTexture(this.spec);
    this.spec = spec && this.texture(spec.width, spec.height, "rgba8", spec.data);
    this.paintVersion++;
  }

  private specUniforms(): Record<string, Value> {
    if (!this.spec) return { glossy: 0 };
    const [weights0, weights1, weights2] = this.weights;
    return { glossy: 1, specMap: this.spec, weights0, weights1, weights2 };
  }

  private link(vertex: string, fragment: string): Program {
    const gl = this.gl;
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`shader: ${gl.getShaderInfoLog(shader)}`);
      gl.attachShader(program, shader);
    }
    gl.bindAttribLocation(program, 0, "position");
    gl.bindAttribLocation(program, 1, "uv");
    gl.bindAttribLocation(program, 2, "normal");
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`link: ${gl.getProgramInfoLog(program)}`);
    const uniforms: Program["uniforms"] = new Map();
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < count; i++) {
      const { name, type } = gl.getActiveUniform(program, i)!;
      uniforms.set(name, { location: gl.getUniformLocation(program, name)!, type });
    }
    return { program, uniforms };
  }

  /** Bind a program and set its uniforms; textures take the units in order. */
  private use(program: Program, values: Record<string, Value>) {
    const gl = this.gl;
    gl.useProgram(program.program);
    let unit = 0;
    for (const [name, value] of Object.entries(values)) {
      const uniform = program.uniforms.get(name);
      if (!uniform) continue;
      const { location, type } = uniform;
      if (value instanceof WebGLTexture) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, value);
        gl.uniform1i(location, unit++);
      } else if (value instanceof Int32Array) gl.uniform4iv(location, value);
      else if (value instanceof Float32Array) gl.uniform4fv(location, value);
      else if (type === gl.FLOAT_MAT3) gl.uniformMatrix3fv(location, true, value as number[]);
      else if (type === gl.FLOAT_VEC3) gl.uniform3fv(location, value as number[]);
      else if (type === gl.FLOAT_VEC2) gl.uniform2fv(location, value as number[]);
      else gl.uniform1f(location, value as number);
    }
  }

  private get formats() {
    const gl = this.gl;
    return {
      rgb8: [gl.RGB8, gl.RGB, gl.UNSIGNED_BYTE],
      rgba8: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE],
      r8: [gl.R8, gl.RED, gl.UNSIGNED_BYTE],
      r32f: [gl.R32F, gl.RED, gl.FLOAT],
      rgba16f: [gl.RGBA16F, gl.RGBA, gl.FLOAT],
      rgba32f: [gl.RGBA32F, gl.RGBA, gl.FLOAT],
      rg16ui: [gl.RG16UI, gl.RG_INTEGER, gl.UNSIGNED_SHORT],
    } satisfies Record<string, [number, number, number]>;
  }

  private texture(
    width: number,
    height: number,
    format: Format | "rg16ui",
    data: ArrayBufferView | ImageBitmap | null = null,
    filter: "linear" | "nearest" | "mipmap" = "linear",
  ): WebGLTexture {
    const gl = this.gl;
    const [internal, layout, type] = this.formats[format];
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (data instanceof ImageBitmap) gl.texImage2D(gl.TEXTURE_2D, 0, internal, layout, type, data);
    else gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, layout, type, data);
    const near = filter === "nearest";
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      near ? gl.NEAREST : filter === "mipmap" ? gl.LINEAR_MIPMAP_NEAREST : gl.LINEAR,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, near ? gl.NEAREST : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (filter === "mipmap") gl.generateMipmap(gl.TEXTURE_2D);
    return texture;
  }

  private mipmap(texture: WebGLTexture) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);
    const anisotropy = gl.getExtension("EXT_texture_filter_anisotropic") as {
      TEXTURE_MAX_ANISOTROPY_EXT: number;
      MAX_TEXTURE_MAX_ANISOTROPY_EXT: number;
    } | null;
    if (anisotropy) {
      const maximum = gl.getParameter(anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number;
      gl.texParameterf(gl.TEXTURE_2D, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(maximum, 8));
    }
  }
  private target(
    width: number,
    height: number,
    formats: Format[],
    options: { depth?: boolean; filter?: "linear" | "nearest" | "mipmap" } = {},
  ): Target {
    const gl = this.gl;
    const textures = formats.map((format) =>
      this.texture(
        width,
        height,
        format,
        null,
        options.filter ?? (format === "rgba32f" || format === "r32f" ? "nearest" : "linear"),
      ),
    );
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    textures.forEach((texture, i) =>
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, texture, 0),
    );
    gl.drawBuffers(textures.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    let depth: WebGLRenderbuffer | undefined;
    if (options.depth) {
      depth = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT32F, width, height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    }
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw new Error("cannot create a render target");
    return { framebuffer, textures, depth, width, height };
  }

  private outputTarget() {
    if (this.output?.width !== this.canvas.width || this.output.height !== this.canvas.height) {
      if (this.output) this.free(this.output);
      this.output = this.target(this.canvas.width, this.canvas.height, ["rgba8"]);
    }
    return this.output;
  }

  private present(target: Target) {
    this.bind(null);
    this.use(this.programs.fxaa, { image: target.textures[0], size: [target.width, target.height] });
    this.fullscreen();
  }

  private free(target: Target) {
    target.textures.forEach((t) => this.gl.deleteTexture(t));
    this.gl.deleteFramebuffer(target.framebuffer);
    if (target.depth) this.gl.deleteRenderbuffer(target.depth);
  }

  private bind(target: Target | null, clear = true) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target?.framebuffer ?? null);
    gl.viewport(0, 0, target?.width ?? this.canvas.width, target?.height ?? this.canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    if (clear) {
      gl.clearColor(0, 0, 0, 0);
      gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    }
  }

  private fullscreen() {
    this.gl.bindVertexArray(null);
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
  }

  private upload(position: Float32Array, index: Uint32Array, uv?: Uint16Array, normals?: Float32Array): Mesh {
    const gl = this.gl;
    const array = gl.createVertexArray();
    gl.bindVertexArray(array);
    const buffers: WebGLBuffer[] = [];
    const buffer = (target: number, data: ArrayBufferView) => {
      const made = gl.createBuffer();
      gl.bindBuffer(target, made);
      gl.bufferData(target, data as ArrayBufferView<ArrayBuffer>, gl.STATIC_DRAW);
      buffers.push(made);
    };
    buffer(gl.ARRAY_BUFFER, position);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    if (uv) {
      buffer(gl.ARRAY_BUFFER, uv);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.UNSIGNED_SHORT, true, 0, 0);
    }
    if (normals) {
      buffer(gl.ARRAY_BUFFER, normals);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 0, 0);
    }
    buffer(gl.ELEMENT_ARRAY_BUFFER, index);
    gl.bindVertexArray(null);
    return { array, count: index.length, buffers };
  }

  setCar(car: CarEntry, geometry: Geometry, plates: Map<string, ImageBitmap>) {
    const gl = this.gl;
    for (const mesh of [this.mesh, this.shell]) {
      if (!mesh) continue;
      gl.deleteVertexArray(mesh.array);
      mesh.buffers.forEach((b) => gl.deleteBuffer(b));
    }
    for (const source of this.sources.values()) this.dropSource(source);
    this.sources.clear();
    if (this.native && (this.native.mesh.width !== car.width || this.native.mesh.height !== car.height)) {
      this.free(this.native.mesh);
      this.free(this.native.shell);
      this.free(this.native.surfaces);
      this.native = undefined;
    }
    for (const plate of this.plates.values()) gl.deleteTexture(plate);
    this.car = car;
    this.points = geometry.shell.position;
    this.mesh = this.upload(
      geometry.mesh.position,
      geometry.mesh.index,
      geometry.mesh.uv,
      vertexNormals(geometry.mesh.position, geometry.mesh.index),
    );
    this.shell = this.upload(geometry.shell.position, geometry.shell.index);
    this.plates = new Map(
      [...plates].map(([orbit, image]) => [orbit, this.texture(image.width, image.height, "rgba8", image)]),
    );
    this.place();
  }

  get maxTextureSize(): number {
    return this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
  }

  /** Show the car in a panorama, or in the captured backdrop when none is given. */
  setBackground(background?: Background, image?: ImageBitmap) {
    const gl = this.gl;
    if (this.background) gl.deleteTexture(this.background.panorama);
    this.background = undefined;
    if (background && image) {
      const panorama = this.texture(image.width, image.height, "rgb8", image);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      this.background = { background, panorama };
    }
    this.place();
  }

  private place() {
    this.placed = this.background && this.car && placeBackground(this.background.background, this.car, this.points!);
  }

  /** `strength` is how much a fully cast shadow darkens. */
  private sceneryUniforms(strength: number): Record<string, Value> {
    const placed = this.placed!;
    return {
      panorama: this.background!.panorama,
      "walls[0]": placed.walls,
      wallCount: placed.walls.length / 4,
      pivot: placed.center,
      ground: placed.ground,
      turn: placed.turn,
      gain: placed.gain,
      strength,
    };
  }

  /** Takes the livery in linear light, as core/render.ts prepares it. */
  setPaint({ width, height, data }: Rgb) {
    const limit = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
    if (width > limit || height > limit) throw new Error(`this GPU is limited to ${limit} pixel textures`);
    const source = this.texture(width, height, "rgb8", data, "nearest");
    const across = this.target(width, height, ["rgba16f"], { filter: "nearest" });
    const blurred = this.target(width, height, ["rgba16f"]);
    const sigma = (TEXTURE_BLUR * width) / 2048;
    for (const [target, image, direction, encoded] of [
      [across, source, [1, 0], 1],
      [blurred, across.textures[0], [0, 1], 0],
    ] as const) {
      this.bind(target);
      this.use(this.programs.paint, { image, direction: [...direction], sigma, encoded });
      this.fullscreen();
    }
    this.gl.deleteTexture(source);
    if (this.underlay) this.gl.deleteTexture(this.underlay);
    this.underlay = undefined;
    this.original = { width, height, data };
    this.free(across);
    this.gl.deleteFramebuffer(blurred.framebuffer);
    if (this.paint) this.gl.deleteTexture(this.paint);
    this.paint = blurred.textures[0];
    this.mipmap(this.paint);
    this.paintVersion++;
  }

  nearby(center: number[], count: number): ViewEntry[] {
    return rankViews(this.car!, center)
      .slice(0, count)
      .map((r) => this.car!.views[r.view]);
  }

  has(view: ViewEntry): boolean {
    return this.sources.has(view.name);
  }

  addView(view: ViewEntry, layers: ViewLayers) {
    if (this.sources.has(view.name)) return;
    const car = this.car!;
    const { width, height } = car;
    const source = this.slot(width, height, layers.black);
    this.overwrite(source.white, "rgba8", layers.white);
    this.overwrite(source.outline, "r8", layers.outline);
    this.overwrite(source.coordinates, "rg16ui", layers.uv, view.crop.width, view.crop.height);
    this.mipmap(source.white);
    this.mipmap(source.black);
    source.stamped = !!layers.stamps;
    if (layers.stamps) this.addStamps(source, layers.stamps, width, height);
    source.paintVersion = -1;
    // What this camera sees of the car never changes, so its depth is rendered once.
    this.native ??= this.surfaceTargets(width, height);
    this.surfaces(viewCamera(car, view), this.native);
    this.bind(source.depths);
    this.use(this.programs.depth, { points: this.native.surfaces.textures[0] });
    this.fullscreen();
    this.sources.set(view.name, source);
  }

  /** Split the interleaved stamps into a texture for each paint limit. */
  private addStamps(source: Source, stamps: Uint8Array, width: number, height: number) {
    const size = width * height * 4;
    if (this.stampPixels?.black.length !== size)
      this.stampPixels = { black: new Uint8Array(size), white: new Uint8Array(size) };
    const { black, white } = this.stampPixels;
    for (let i = 0, o = 0; o < size; i += 7, o += 4) {
      black[o] = stamps[i + 1];
      black[o + 1] = stamps[i + 2];
      black[o + 2] = stamps[i + 3];
      black[o + 3] = stamps[i];
      white[o] = stamps[i + 4];
      white[o + 1] = stamps[i + 5];
      white[o + 2] = stamps[i + 6];
    }
    source.stamps ??= {
      black: this.texture(width, height, "rgba8", null, "nearest"),
      white: this.texture(width, height, "rgba8", null, "nearest"),
    };
    this.overwrite(source.stamps.black, "rgba8", black, width, height);
    this.overwrite(source.stamps.white, "rgba8", white, width, height);
  }

  /** Textures for one view. Once the cache is full, the least recently used view's are reused: allocating stalls. */
  private slot(width: number, height: number, black: ImageBitmap): Source {
    if (this.sources.size >= MAX_CACHED_VIEWS) {
      const [name, oldest] = this.sources.entries().next().value!;
      this.sources.delete(name);
      // Redefine the full level so mipmaps never include pixels outside the new crop.
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, oldest.black);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, black);
      return oldest;
    }
    return {
      white: this.texture(width, height, "rgba8"),
      black: this.texture(black.width, black.height, "rgba8", black),
      outline: this.texture(width, height, "r8", null, "nearest"),
      coordinates: this.texture(width, height, "rg16ui", null, "nearest"),
      depths: this.target(width, height, ["r32f"]),
      appearance: this.target(width, height, ["rgba8"]),
      paintVersion: -1,
      stamped: false,
    };
  }

  /** Replace the top left of a texture. */
  private overwrite(texture: WebGLTexture, format: keyof typeof this.formats, data: ImageBitmap): void;
  private overwrite(
    texture: WebGLTexture,
    format: keyof typeof this.formats,
    data: Uint8Array | Uint16Array,
    width: number,
    height: number,
  ): void;
  private overwrite(
    texture: WebGLTexture,
    format: keyof typeof this.formats,
    data: ImageBitmap | Uint8Array | Uint16Array,
    width = 0,
    height = 0,
  ) {
    const gl = this.gl;
    const [, layout, type] = this.formats[format];
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (data instanceof ImageBitmap) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, layout, type, data);
    else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, layout, type, data);
  }

  private dropSource(source: Source) {
    for (const texture of [source.white, source.black, source.outline, source.coordinates])
      this.gl.deleteTexture(texture);
    if (source.stamps) {
      this.gl.deleteTexture(source.stamps.black);
      this.gl.deleteTexture(source.stamps.white);
    }
    this.free(source.depths);
    this.free(source.appearance);
  }

  private surfaceTargets(width: number, height: number) {
    return {
      // Point, paint coordinates, normal. Only the point of the shell is read.
      mesh: this.target(width, height, ["rgba32f", "rgba32f", "rgba16f"], { depth: true }),
      shell: this.target(width, height, ["rgba32f"], { depth: true }),
      surfaces: this.target(width, height, ["rgba32f", "rgba32f", "rgba16f"]),
    };
  }

  private cameraUniforms(camera: Camera): Record<string, Value> {
    return {
      rotation: camera.rotation.flat(),
      center: camera.center,
      focal: camera.focal,
      principal: camera.principal,
      size: [camera.width, camera.height],
    };
  }

  /** Render which surface each pixel of a camera sees. */
  private surfaces(camera: Camera, targets: { mesh: Target; shell: Target; surfaces: Target }) {
    const gl = this.gl;
    for (const [mesh, target] of [
      [this.mesh!, targets.mesh],
      [this.shell!, targets.shell],
    ] as const) {
      this.bind(target);
      gl.enable(gl.DEPTH_TEST);
      this.use(this.programs.geometry, this.cameraUniforms(camera));
      gl.bindVertexArray(mesh.array);
      gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_INT, 0);
    }
    this.bind(targets.surfaces);
    this.use(this.programs.resolve, {
      meshPoint: targets.mesh.textures[0],
      meshPaint: targets.mesh.textures[1],
      meshNormal: targets.mesh.textures[2],
      shellPoint: targets.shell.textures[0],
    });
    this.fullscreen();
  }

  private appearance(view: ViewEntry, relightOutput = false): Source {
    const source = this.sources.get(view.name)!;
    // Keep the most recently used views.
    this.sources.delete(view.name);
    this.sources.set(view.name, source);
    const repaint = source.paintVersion !== this.paintVersion;
    if (this.spec && (repaint || relightOutput)) this.surfaces(viewCamera(this.car!, view), this.native!);
    if (repaint) {
      const { x, y, width, height } = view.crop;
      const camera = viewCamera(this.car!, view);
      if (source.stamped && !this.underlay) {
        const mip = underlayMip(this.original!);
        this.underlay = this.texture(mip.width, mip.height, "rgb8", mip.data);
      }
      this.bind(source.appearance);
      this.use(this.programs.golden, {
        white: source.white,
        black: source.black,
        paint: this.paint!,
        underlay: this.underlay ?? this.blank,
        coordinates: source.coordinates,
        crop: new Int32Array([x, y, width, height]),
        ...(this.spec && { normals: this.native!.surfaces.textures[2], ...this.cameraUniforms(camera) }),
        ...this.specUniforms(),
        ...this.stampUniforms(source),
      });
      this.fullscreen();
      this.mipmap(source.appearance.textures[0]);
      source.paintVersion = this.paintVersion;
    }
    return source;
  }

  /** Keep the captured camera and lighting at any display density. */
  drawGolden(view: ViewEntry, width: number) {
    const car = this.car!;
    const camera = viewCamera(car, view);
    const source = this.appearance(view, width > car.width);
    this.resize(width, Math.round((width * car.height) / car.width));
    const output = this.outputTarget();
    const crop = view.crop;
    this.bind(output);
    this.use(this.programs.goldenScene, {
      appearance: source.appearance.textures[0],
      white: source.white,
      black: source.black,
      paint: this.paint!,
      coordinates: source.coordinates,
      crop: new Int32Array([crop.x, crop.y, crop.width, crop.height]),
      outline: source.outline,
      plate: this.plates.get(view.name.split("_")[0])!,
      ...this.cameraUniforms(camera),
      size: [output.width, output.height],
      ...this.stampUniforms(source),
      ...(this.spec && { normals: this.native!.surfaces.textures[2] }),
      ...this.specUniforms(),
      scene: this.placed ? 1 : 0,
      ...(this.placed && this.sceneryUniforms(this.placed.shadow)),
    });
    this.fullscreen();
    this.present(output);
  }

  private resize(width: number, height: number) {
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  }

  /** Keep the previous frame intact until every contributing capture is ready. */
  draw(camera: Camera): boolean {
    const gl = this.gl;
    const car = this.car!;
    const weights = nearestViews(car, camera.center, (view) => this.has(view));
    if (!weights.length) return false;
    const { width, height } = camera;
    this.resize(width, height);
    if (this.frame?.surfaces.width !== width || this.frame.surfaces.height !== height) {
      if (this.frame)
        [this.frame.mesh, this.frame.shell, this.frame.surfaces, this.frame.sum, ...this.frame.shadow].forEach((t) =>
          this.free(t),
        );
      this.frame = {
        ...this.surfaceTargets(width, height),
        sum: this.target(width, height, ["rgba16f", "rgba16f", "rgba16f", "rgba16f"], { filter: "mipmap" }),
        shadow: [0, 1].map(() => this.target(width >> 1, height >> 1, ["rgba8"])),
      };
    }
    const frame = this.frame;
    const views = weights.map((w) => ({ view: car.views[w.view], weight: w.weight }));
    const sources = views.map(({ view }) => this.appearance(view));

    this.surfaces(camera, frame);

    this.bind(frame.sum);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    const strongest = Math.max(...views.map((v) => v.weight));
    views.forEach(({ view, weight }, i) => {
      const source = sources[i];
      const from = viewCamera(car, view);
      const { x, y, width: w, height: h } = view.crop;
      this.use(this.programs.source, {
        points: frame.surfaces.textures[0],
        attributes: frame.surfaces.textures[1],
        appearance: source.appearance.textures[0],
        white: source.white,
        black: source.black,
        outline: source.outline,
        depths: source.depths.textures[0],
        coordinates: source.coordinates,
        crop: new Int32Array([x, y, w, h]),
        rotation: from.rotation.flat(),
        center: from.center,
        focal: from.focal,
        principal: from.principal,
        // Half floats cannot hold the fourth power of a tiny weight.
        weight,
        sharp: Math.max((weight / strongest) ** 4, 1e-3),
        ...this.stampUniforms(source),
      });
      this.fullscreen();
    });
    for (const texture of frame.sum.textures) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.generateMipmap(gl.TEXTURE_2D);
    }

    const [cast, blurred] = frame.shadow;
    const half: Camera = {
      ...camera,
      focal: camera.focal / 2,
      principal: camera.principal.map((v) => v / 2),
      width: cast.width,
      height: cast.height,
    };
    this.bind(cast);
    this.use(this.programs.shadow, {
      ...this.cameraUniforms(half),
      ground: car.ground,
      slope: shadowSlope(car, camera.center),
    });
    gl.bindVertexArray(this.shell!.array);
    gl.drawElements(gl.TRIANGLES, this.shell!.count, gl.UNSIGNED_INT, 0);
    const sigma = (SHADOW_BLUR * half.width) / car.width;
    for (const [from, to, direction] of [
      [cast, blurred, [1, 0]],
      [blurred, cast, [0, 1]],
    ] as const) {
      this.bind(to);
      this.use(this.programs.blur, { image: from.textures[0], direction: [...direction], sigma });
      this.fullscreen();
    }

    const backdrops = backdropSources(car, camera.center);
    const [first, second = first] = backdrops;
    const dim = car.shadow.map((v) => 1 - v ** GAMMA);
    const output = this.outputTarget();
    this.bind(output);
    this.use(this.programs.composite, {
      points: frame.surfaces.textures[0],
      attributes: frame.surfaces.textures[1],
      normals: frame.surfaces.textures[2],
      light: frame.sum.textures[0],
      shade: frame.sum.textures[1],
      other: frame.sum.textures[2],
      stampShare: frame.sum.textures[3],
      ...this.specUniforms(),
      paint: this.paint!,
      shadow: cast.textures[0],
      plate0: this.plates.get(first.orbit)!,
      plate1: this.plates.get(second.orbit)!,
      ...this.cameraUniforms(camera),
      rotation0: first.camera.rotation.flat(),
      center0: first.camera.center,
      rotation1: second.camera.rotation.flat(),
      center1: second.camera.center,
      share: [first.share, backdrops.length > 1 ? second.share : 0],
      sourceFocal: [first.camera.focal, second.camera.focal],
      sourcePrincipal: first.camera.principal,
      plateSize: [car.width, car.height],
      ground: car.ground,
      dim,
      scene: this.placed ? 1 : 0,
      ...(this.placed && this.sceneryUniforms(((dim[0] + dim[1] + dim[2]) / 3) * this.placed.shadow)),
    });
    this.fullscreen();
    this.present(output);
    return true;
  }
}
