/**
 * The .irpack file: "IRPK", u32 version, u32 index length, a zstd-compressed JSON index,
 * then the blobs it describes. Numbers are little-endian.
 */
export const MAGIC = "IRPK";
export const VERSION = 1;
export const HEADER_BYTES = 12;

export type ElementType = "u8" | "u16" | "u32" | "f32";

export interface BlobEntry {
  offset: number; // from the end of the index
  length: number;
  codec: "zstd" | "none";
  type: ElementType;
  /** Elements between a value and the one it is stored as a difference from; 0 for none. */
  delta: number;
}

export interface ViewEntry {
  name: string;
  azimuth: number;
  elevation: number;
  rotation: number[][];
  center: number[];
  /** Where the cropped golden-view layers sit in the full frame. */
  crop: { x: number; y: number; width: number; height: number };
}

export interface CarEntry {
  /** Digest of the model the car was baked from; entries baked before it was recorded lack it. */
  source?: string;
  /** Whether views hold captured pictures, rather than lighting averaged from all views. */
  screenshots?: boolean;
  numbers?: boolean;
  names?: boolean;
  id: string;
  name: string;
  width: number;
  height: number;
  focal: number;
  principal: number[];
  front: number[];
  ground: number;
  light: number[];
  shadow: number[];
  views: ViewEntry[];
  blobs: Record<string, BlobEntry>;
}

export interface PackIndex {
  cars: CarEntry[];
}

/** Golden-view paint coordinates are u16 in 1/UV_STEPS units; NO_PAINT marks unpainted pixels. */
export const UV_STEPS = 4096;
export const NO_PAINT = 65535;

const ARRAYS = { u8: Uint8Array, u16: Uint16Array, u32: Uint32Array, f32: Float32Array } as const;
export type TypedArray = Uint8Array | Uint16Array | Uint32Array | Float32Array;

export const elementBytes = (type: ElementType): number => ARRAYS[type].BYTES_PER_ELEMENT;

/** Delta-code (integers only) and byte-shuffle, which makes smooth arrays compress far better. */
export function filter(raw: Uint8Array, type: ElementType, delta: number): Uint8Array {
  const size = elementBytes(type);
  const values = new ARRAYS[type](raw.slice().buffer);
  if (delta) for (let i = values.length - 1; i >= delta; i--) values[i] = values[i] - values[i - delta];
  const bytes = new Uint8Array(values.buffer);
  if (size === 1) return bytes;
  const shuffled = new Uint8Array(bytes.length);
  for (let i = 0; i < values.length; i++)
    for (let b = 0; b < size; b++) shuffled[b * values.length + i] = bytes[i * size + b];
  return shuffled;
}

export function unfilter(stored: Uint8Array, type: ElementType, delta: number): TypedArray {
  const size = elementBytes(type);
  const count = stored.length / size;
  const bytes = new Uint8Array(stored.length);
  if (size === 1) bytes.set(stored);
  else
    for (let b = 0; b < size; b++) {
      const plane = b * count;
      for (let i = 0; i < count; i++) bytes[i * size + b] = stored[plane + i];
    }
  const values = new ARRAYS[type](bytes.buffer);
  if (delta) for (let i = delta; i < values.length; i++) values[i] = values[i] + values[i - delta];
  return values;
}
