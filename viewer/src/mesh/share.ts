// Put arrays into SharedArrayBuffer so every worker can read them without copying. A buffer is
// converted once; later calls for views of the same buffer reuse it.
import type { Picture } from "../capture/image";

type Typed = Float64Array | Float32Array | Int32Array | Uint32Array | Uint8Array;

const converted = new WeakMap<ArrayBufferLike, SharedArrayBuffer>();

export function share<T extends Typed>(view: T): T {
  if (view.buffer instanceof SharedArrayBuffer) return view;
  let buffer = converted.get(view.buffer);
  if (!buffer) {
    buffer = new SharedArrayBuffer(view.buffer.byteLength);
    new Uint8Array(buffer).set(new Uint8Array(view.buffer));
    converted.set(view.buffer, buffer);
  }
  const Ctor = view.constructor as new (buffer: SharedArrayBuffer, byteOffset: number, length: number) => T;
  return new Ctor(buffer, view.byteOffset, view.length);
}

export const sharePicture = (picture: Picture): Picture => ({ ...picture, data: share(picture.data) });
