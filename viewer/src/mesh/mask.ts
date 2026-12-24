// Binary images: one byte per pixel, 0 or 1.
export interface Size {
  width: number;
  height: number;
}

/** Grow (or with erode, shrink) the set pixels by a square of the given odd side. */
function morph(mask: Uint8Array, { width, height }: Size, side: number, erode: boolean): Uint8Array {
  const reach = side >> 1;
  const hit = erode ? 0 : 1; // the value that decides a window
  const pass = (source: Uint8Array, length: number, lines: number, step: number, stride: number) => {
    const out = new Uint8Array(source.length);
    for (let line = 0; line < lines; line++) {
      const start = line * stride;
      let last = -Infinity;
      let next = 0;
      for (let i = 0; i < length; i++) {
        for (; next < length && next <= i + reach; next++) {
          if (source[start + next * step] === hit) last = next;
        }
        out[start + i * step] = last >= i - reach ? hit : 1 - hit;
      }
    }
    return out;
  };
  return pass(pass(mask, width, height, 1, width), height, width, width, 1);
}

export const dilate = (mask: Uint8Array, size: Size, side: number) => morph(mask, size, side, false);
export const erode = (mask: Uint8Array, size: Size, side: number) => morph(mask, size, side, true);

export interface Components {
  /** Per pixel, 0 where the mask is unset, else the component's number from 1. */
  labels: Int32Array;
  /** Pixel count of each component, by number. */
  areas: number[];
}

export function components(mask: Uint8Array, { width, height }: Size, neighbors: 4 | 8): Components {
  const labels = new Int32Array(mask.length);
  const areas = [0];
  const stack = new Int32Array(mask.length);
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    const label = areas.length;
    let area = 0;
    let top = 0;
    stack[top++] = start;
    labels[start] = label;
    while (top) {
      const at = stack[--top]!;
      area++;
      const x = at % width;
      const y = (at - x) / width;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (neighbors === 4 && dx && dy) continue;
          if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
          const to = at + dy * width + dx;
          if (mask[to] && !labels[to]) {
            labels[to] = label;
            stack[top++] = to;
          }
        }
      }
    }
    areas.push(area);
  }
  return { labels, areas };
}
