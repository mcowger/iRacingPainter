/** Several previews in one image, each cropped to the car. */
import { decodeImage, encodeImage } from "../core/image.ts";
import type { Rgb } from "../core/rgb.ts";

const COLUMNS = 2;
const PADDING = 30; // source pixels kept around the car
const TILE_ASPECT = 2; // width over height
const GAP = 2;

export interface Cell {
  x: number;
  y: number;
  width: number;
  height: number;
}

const blank = (width: number, height: number): Rgb => ({
  width,
  height,
  data: new Uint8Array(width * height * 3).fill(128),
});

function copy(
  from: Rgb,
  fromX: number,
  fromY: number,
  to: Rgb,
  toX: number,
  toY: number,
  width: number,
  height: number,
) {
  for (let y = 0; y < height; y++) {
    const start = ((fromY + y) * from.width + fromX) * 3;
    to.data.set(from.data.subarray(start, start + width * 3), ((toY + y) * to.width + toX) * 3);
  }
}

/** The box around the non-zero pixels of a mask. */
export function bounds(mask: Rgb): Cell {
  let [left, top, right, bottom] = [mask.width, mask.height, 0, 0];
  for (let y = 0; y < mask.height; y++)
    for (let x = 0; x < mask.width; x++) {
      if (!mask.data[(y * mask.width + x) * 3]) continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
    }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export async function contactSheet(
  shots: { image: Rgb; crop: Cell }[],
  width: number,
): Promise<{ image: Rgb; cells: Cell[] }> {
  const columns = Math.min(COLUMNS, shots.length);
  const tileWidth = Math.floor((width - GAP * (columns - 1)) / columns);
  const tileHeight = Math.round(tileWidth / TILE_ASPECT);
  const rows = Math.ceil(shots.length / columns);
  const sheet = blank(width, rows * tileHeight + GAP * (rows - 1));
  const cells: Cell[] = [];
  for (const [i, { image, crop }] of shots.entries()) {
    // Grow the box to the tile's shape; a car too big for that is letterboxed instead.
    const wanted = Math.max(crop.width + PADDING * 2, (crop.height + PADDING * 2) * TILE_ASPECT);
    const part: Rgb = blank(
      Math.round(Math.min(wanted, image.width)),
      Math.round(Math.min(wanted / TILE_ASPECT, image.height)),
    );
    const fit = (center: number, size: number, limit: number) =>
      Math.round(Math.max(0, Math.min(limit - size, center - size / 2)));
    const left = fit(crop.x + crop.width / 2, part.width, image.width);
    const top = fit(crop.y + crop.height / 2, part.height, image.height);
    copy(image, left, top, part, 0, 0, part.width, part.height);
    const scale = Math.min(tileWidth / part.width, tileHeight / part.height);
    const [width_, height_] = [Math.round(part.width * scale), Math.round(part.height * scale)];
    const tile = await decodeImage(await new Bun.Image(await encodeImage(part)).resize(width_, height_).png().bytes());
    const cell = { x: (i % columns) * (tileWidth + GAP), y: Math.floor(i / columns) * (tileHeight + GAP) };
    copy(
      tile,
      0,
      0,
      sheet,
      cell.x + ((tileWidth - tile.width) >> 1),
      cell.y + ((tileHeight - tile.height) >> 1),
      tile.width,
      tile.height,
    );
    cells.push({ ...cell, width: tileWidth, height: tileHeight });
  }
  return { image: sheet, cells };
}
