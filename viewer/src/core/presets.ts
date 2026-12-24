/** Named golden angles: captured views, which render without interpolation. */
import type { CarEntry, ViewEntry } from "./format.ts";

const DIRECTIONS = ["front", "front-right", "right", "rear-right", "rear", "rear-left", "left", "front-left"];
const HEIGHTS = [
  { suffix: "", elevation: 7 },
  { suffix: "-mid", elevation: 23 },
  { suffix: "-high", elevation: 51 },
];
const TOP_ELEVATION = 66;

export interface Preset {
  name: string;
  view: ViewEntry;
}

/** The captured view closest to a direction. */
export function closestView(car: CarEntry, azimuth: number, elevation: number): ViewEntry {
  const vector = (az: number, el: number) => {
    const [a, e] = [(az * Math.PI) / 180, (el * Math.PI) / 180];
    return [Math.cos(e) * Math.cos(a), Math.cos(e) * Math.sin(a), Math.sin(e)];
  };
  const wanted = vector(azimuth, elevation);
  const match = (v: ViewEntry) => vector(v.azimuth, v.elevation).reduce((sum, x, i) => sum + x * wanted[i], 0);
  return car.views.reduce((best, v) => (match(v) > match(best) ? v : best));
}

export interface Ring {
  views: ViewEntry[]; // in order of azimuth
  elevation: number;
}

/** The captured views grouped by the height they were captured from, lowest first. */
export function rings(views: ViewEntry[]): Ring[] {
  return [...Map.groupBy(views, (v) => v.name.split("_")[0]).values()]
    .map((ring) => ({
      views: ring.toSorted((a, b) => a.azimuth - b.azimuth),
      elevation: ring.reduce((sum, v) => sum + v.elevation, 0) / ring.length,
    }))
    .sort((a, b) => a.elevation - b.elevation);
}

const turnBetween = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

/** The view of a ring that is closest in direction. */
export const facing = (ring: Ring, azimuth: number) =>
  ring.views.reduce((best, v) => (turnBetween(v.azimuth, azimuth) < turnBetween(best.azimuth, azimuth) ? v : best));

/**
 * The captured view next to one: `turn` steps around its ring towards higher azimuth, `climb` rings up
 * (negative for the other way). Climbing stops at the lowest and highest rings.
 */
export function adjacentView(views: ViewEntry[], from: ViewEntry, turn: number, climb: number): ViewEntry {
  const all = rings(views);
  const level = all.findIndex((r) => r.views.some((v) => v.name === from.name));
  const ring = all[level].views;
  const index = ring.findIndex((v) => v.name === from.name);
  const turned = ring[(((index + turn) % ring.length) + ring.length) % ring.length];
  const height = Math.max(0, Math.min(all.length - 1, level + climb));
  return height === level ? turned : facing(all[height], turned.azimuth);
}

export function presets(car: CarEntry): Preset[] {
  const named: Preset[] = [{ name: "default", view: car.views[0] }];
  for (const { suffix, elevation } of HEIGHTS)
    DIRECTIONS.forEach((direction, i) =>
      named.push({ name: direction + suffix, view: closestView(car, i * 45, elevation) }),
    );
  named.push({ name: "top", view: closestView(car, 90, TOP_ELEVATION) });
  return named;
}

/** A preset name or a captured view name. */
export function findView(car: CarEntry, name: string): ViewEntry {
  const wanted = name.toLowerCase();
  const found = presets(car).find((p) => p.name === wanted)?.view ?? car.views.find((v) => v.name === wanted);
  if (!found)
    throw new Error(
      `unknown view "${name}"; presets: ${presets(car)
        .map((p) => p.name)
        .join(", ")}; ` + "or a captured view such as orbit0_03 (see `irpaint views`)",
    );
  return found;
}
