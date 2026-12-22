/** An 8-bit RGB image. */
export interface Rgb {
  width: number;
  height: number;
  data: Uint8Array; // width * height * 3
}

export function rgbFromRgba(width: number, height: number, rgba: ArrayLike<number>): Rgb {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    data[i * 3] = rgba[i * 4];
    data[i * 3 + 1] = rgba[i * 4 + 1];
    data[i * 3 + 2] = rgba[i * 4 + 2];
  }
  return { width, height, data };
}
