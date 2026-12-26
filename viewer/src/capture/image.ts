import { decode, encode } from "fast-png";

/** An 8-bit RGB picture, rows top to bottom. */
export interface Picture {
  width: number;
  height: number;
  data: Uint8Array;
}

export function encodePng({ width, height, data }: Picture): Uint8Array {
  return encode({ width, height, data, depth: 8, channels: 3 });
}

export function decodePng(bytes: Uint8Array): Picture {
  const image = decode(bytes);
  if (image.channels !== 3 || image.depth !== 8) {
    throw new Error("expected an 8-bit RGB PNG");
  }
  return { width: image.width, height: image.height, data: image.data as Uint8Array };
}

export function luminance({ width, height, data }: Picture): Uint8Array {
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = (data[i * 3]! * 299 + data[i * 3 + 1]! * 587 + data[i * 3 + 2]! * 114 + 500) / 1000;
  }
  return gray;
}

/** How many pixels clearly changed, so a small repainted area is not lost in the whole-view mean. */
export function changedPixels(a: Picture, b: Picture, threshold = 16): number {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error("pictures differ in size");
  }
  let count = 0;
  for (let i = 0; i < a.data.length; i += 3) {
    const diff = Math.max(
      Math.abs(a.data[i]! - b.data[i]!),
      Math.abs(a.data[i + 1]! - b.data[i + 1]!),
      Math.abs(a.data[i + 2]! - b.data[i + 2]!),
    );
    if (diff > threshold) count++;
  }
  return count;
}

/** The mean difference of the color channel that differs most. */
export function difference(a: Picture, b: Picture): number {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error("pictures differ in size");
  }
  const sums = [0, 0, 0];
  for (let i = 0; i < a.data.length; i += 3) {
    sums[0]! += Math.abs(a.data[i]! - b.data[i]!);
    sums[1]! += Math.abs(a.data[i + 1]! - b.data[i + 1]!);
    sums[2]! += Math.abs(a.data[i + 2]! - b.data[i + 2]!);
  }
  return Math.max(...sums) / (a.width * a.height);
}

export function isBlank(picture: Picture): boolean {
  let low = 255;
  let high = 0;
  for (const level of luminance(picture)) {
    if (level < low) low = level;
    if (level > high) high = level;
  }
  return high - low < 10;
}

/** Whether a toggle switch is drawn in its green "on" color. */
export function isToggleOn({ data }: Picture): boolean {
  let green = 0;
  for (let i = 0; i < data.length; i += 3) {
    if (data[i + 1]! - data[i]! > 25 && data[i + 1]! - data[i + 2]! > 15) green++;
  }
  return green > 20;
}
