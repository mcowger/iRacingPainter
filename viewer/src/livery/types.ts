/** Contract of the paint engine: geometry.ts measures a car, index.ts builds paints, src/ai calls index.ts. */
import type { Lib } from "./lib.ts";

export const SHEET = 2048; // paint sheets are SHEET x SHEET texels

export type Vec3 = [number, number, number];

export interface Arch {
  long: number;
  up: number;
  radius: number;
}

export interface Wing {
  front: number; // long of the leading edge
  low: number; // up of the underside
  span: number; // |lat| of the endplates
  plate: { longLow: number; longHigh: number; upLow: number; upHigh: number } | null; // endplate, if it is on the mesh
}

export interface FrontWing {
  back: number; // long range
  front: number;
  top: number; // up
  span: number; // |lat| of the endplates
}

/** Where the sim draws a car number. Coordinates are (long, lat, up). */
export interface Panel {
  facing: "side" | "top" | "rear";
  low: Vec3;
  high: Vec3;
}

export interface Region {
  low: Vec3;
  high: Vec3;
  normal: Vec3; // mean |normal|
  share: number; // share of the region that has a position
}

export interface Canvas {
  long: [number, number];
  half: number;
  up: [number, number];
}

/**
 * Per-texel arrays cover the M texels that have a position, in ascending sheet order (y * SHEET + x).
 * Units: long (+ nose), lat (+ right), up. Vector arrays hold 3 values per texel.
 */
export interface Car {
  id: string;
  count: number; // M
  covered: Uint8Array; // SHEET * SHEET, 1 where a texel has a position
  y: Int32Array;
  x: Int32Array;
  p: Float32Array; // M * 3, folded onto the right side (lat >= 0)
  nrm: Float32Array; // M * 3, folded likewise
  lat: Float32Array; // signed, for anything that must not mirror
  sharp: Uint8Array; // 0 where the position is a guess that smears fine detail
  tail: number;
  nose: number;
  half: number;
  floor: number;
  roof: number;
  /** Maps car points (3 per point) into a design's own canvas: tail..nose, half width, floor..roof. */
  canvas(canvas: Canvas): (points: Float32Array) => Float32Array;
  arches: Arch[]; // rear then front; empty on open-wheel cars
  wing: Wing | null;
  frontWing: FrontWing | null; // open-wheel cars only
  wingPlane: Uint8Array; // M, texels of the rear wing between its endplates
  endplate: Uint8Array; // M, texels of the rear wing's endplates
  bodyHalf(long: number): number; // half width of the body without wings
  numbers: Panel[];
  /** Where each region of a template layer sits; `solid` is SHEET * SHEET, 1 inside the layer. */
  regions(solid: Uint8Array): Region[];
}

export interface MeasureInput {
  id: string;
  pack: string; // path of cars.irpack
  paintable: Uint8Array; // SHEET * SHEET, 1 where the template's Mask guide leaves the car paintable
  numberLayer?: Uint8Array; // SHEET * SHEET, 1 inside the template's top number-block layer
  cache?: string; // folder for position maps
}

/** What a design.ts exports. It runs in a child process and must not import anything from irpaint. */
export interface Design {
  CARBON: Vec3; // colour of texels with no position
  default(car: Car, lib: Lib): Paint | Promise<Paint>;
}

export interface Paint {
  colour: Float32Array; // M * 3, 0..255
  metallic: Float32Array | number; // M or one value, 0..255
  rough: Float32Array | number;
}

export interface EngineEnv {
  pack: string; // cars.irpack
  detailed?: string; // cars-full.irpack, for better previews
  cache: string; // templates and position maps
}

export interface CheckReport {
  paintable: number;
  missed: number; // paintable texels with no position
  mirror: { pairs: number; median: number; mean: number; p90: number }; // left/right colour difference, 0..255
}

export interface BuildResult {
  paint: string; // car.tga
  spec: string; // car_spec.tga
  previews: string[]; // contact sheet first
  missedOverlay: string; // png, missed texels in green
  report: CheckReport;
  log: string; // whatever the design printed
}

export interface Engine {
  /** JSON-serializable measurements and template layer names; with `layer`, where matching layers sit. */
  describeCar(carId: string, env: EngineEnv, signal?: AbortSignal, layer?: string): Promise<unknown>;
  buildPaint(input: {
    carId: string;
    design: string; // path of design.ts; its folder is the working folder
    out: string; // folder to write into
    env: EngineEnv;
    signal?: AbortSignal;
  }): Promise<BuildResult>;
  /** Render a paint; returns the images written. Without `views`, one contact sheet. */
  renderPaint(input: {
    carId: string;
    paint: string;
    spec?: string;
    out: string; // png path
    env: EngineEnv;
    views?: string[];
    width?: number;
    zoom?: number; // magnifies each view; needs `views`
    focus?: { x: number; y: number }; // where to zoom in, as fractions of the view; default its centre
  }): Promise<string[]>;
  /** Flat unlit side views with rulers in car units, right over left. */
  orthoView(input: {
    carId: string;
    paint: string;
    out: string;
    env: EngineEnv;
    signal?: AbortSignal;
  }): Promise<string>;
}
