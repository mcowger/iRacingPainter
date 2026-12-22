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

export function presets(car: CarEntry): Preset[] {
  const named: Preset[] = [{ name: "default", view: car.views[0] }];
  for (const { suffix, elevation } of HEIGHTS)
    DIRECTIONS.forEach((direction, i) =>
      named.push({ name: direction + suffix, view: closestView(car, i * 45, elevation) }));
  named.push({ name: "top", view: closestView(car, 90, TOP_ELEVATION) });
  return named;
}

/** A preset name or a captured view name. */
export function findView(car: CarEntry, name: string): ViewEntry {
  const wanted = name.toLowerCase();
  const found = presets(car).find((p) => p.name === wanted)?.view ?? car.views.find((v) => v.name === wanted);
  if (!found)
    throw new Error(`unknown view "${name}"; presets: ${presets(car).map((p) => p.name).join(", ")}; `
      + "or a captured view such as orbit0_03 (see `irpaint views`)");
  return found;
}
