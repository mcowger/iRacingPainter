// Warping the capture onto a shot and keeping only confident paint pixels.

/** A 2x3 affine, source to destination: [m00, m01, m02, m10, m11, m12]. */
export type Affine = [number, number, number, number, number, number];

export interface FloatImage {
  width: number;
  height: number;
  /** RGB, row-major, values from 0 to 1. */
  data: Float32Array;
}

/** Bilinear sampling to a destination size, with zero outside the source, as OpenCV's warpAffine does. */
export function warpBilinear(source: FloatImage, matrix: Affine, width: number, height: number): FloatImage {
  const [a, b, tx, c, d, ty] = matrix;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-12) throw new Error("singular registration");
  const ia = d / det,
    ib = -b / det,
    ic = -c / det,
    id = a / det;
  const itx = (b * ty - d * tx) / det,
    ity = (c * tx - a * ty) / det;
  const { width: sourceWidth, height: sourceHeight, data } = source;
  const out = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = ia * x + ib * y + itx;
      const sy = ic * x + id * y + ity;
      const x0 = Math.floor(sx),
        y0 = Math.floor(sy);
      const fx = sx - x0,
        fy = sy - y0;
      const x1 = x0 + 1,
        y1 = y0 + 1;
      const at = (y * width + x) * 3;
      const b00 = x0 >= 0 && x0 < sourceWidth && y0 >= 0 && y0 < sourceHeight ? (y0 * sourceWidth + x0) * 3 : -1;
      const b10 = x1 >= 0 && x1 < sourceWidth && y0 >= 0 && y0 < sourceHeight ? (y0 * sourceWidth + x1) * 3 : -1;
      const b01 = x0 >= 0 && x0 < sourceWidth && y1 >= 0 && y1 < sourceHeight ? (y1 * sourceWidth + x0) * 3 : -1;
      const b11 = x1 >= 0 && x1 < sourceWidth && y1 >= 0 && y1 < sourceHeight ? (y1 * sourceWidth + x1) * 3 : -1;
      for (let k = 0; k < 3; k++) {
        const v00 = b00 < 0 ? 0 : data[b00 + k],
          v10 = b10 < 0 ? 0 : data[b10 + k];
        const v01 = b01 < 0 ? 0 : data[b01 + k],
          v11 = b11 < 0 ? 0 : data[b11 + k];
        out[at + k] = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
      }
    }
  }
  return { width, height, data: out };
}

/** A 5x5 erosion, treating pixels outside the image as set. */
export function erode(mask: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      let kept = 1;
      for (let dy = -2; dy <= 2 && kept; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < width && !mask[yy * width + xx]) {
            kept = 0;
            break;
          }
        }
      }
      out[y * width + x] = kept;
    }
  }
  return out;
}
