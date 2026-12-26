// Worker entry for the bake stages: each message is one independent unit of work.
import { erode } from "../mesh/mask";
import { type Camera } from "../mesh/camera";
import { loadOutline, saveMaskPng, saveWebp, writeTyped } from "./image";
import {
  buildContext,
  buildShellColor,
  clearTrim,
  drawView,
  fitShadow,
  type LightingContext,
  type LightingState,
  measureView,
  type MeasuredView,
  type PaintedView,
  registerTrim,
  sumLightMapChunk,
  sumSheetChunk,
} from "./lighting";
import { type CarModel, loadModel, NO_PAINT, type ModelInfo, UV_STEPS } from "./model";
import { decodeUv, loadPaints, smoothUv } from "./uv";
import { findWheel, type WheelData } from "./wheels";

let model: CarModel | null = null;
let context: LightingContext | null = null;
let lighting: LightingState | null = null;
const chunks = new Map<number, { ring: string; views: Map<number, PaintedView> }>();
const outlines = new Map<string, Uint8Array>();

interface TaskResult {
  result: unknown;
  transfer?: Transferable[];
}

function buffers_of(...arrays: ArrayBufferView[]): Transferable[] {
  return arrays.map((array) => array.buffer as Transferable);
}

// A number can span several stripe steps per screen pixel on an endplate. Average
// opposite samples together so clipping at a panel edge doesn't shift the center.
function refineUnderlay(uv: Float32Array, valid: Uint8Array, width: number, height: number, stamps: Uint8Array) {
  const refined = uv.slice();
  const limit = 3 / 256;
  for (let p = 0; p < valid.length; p++) {
    if (!valid[p] || stamps[p * 7] !== 2) continue;
    const x = p % width,
      y = Math.floor(p / width),
      i = 2 * p;
    const rx = Math.min(3, x, width - 1 - x),
      ry = Math.min(3, y, height - 1 - y);
    let u = uv[i],
      v = uv[i + 1],
      n = 1;
    for (let dy = 0; dy <= ry; dy++)
      for (let dx = dy ? -rx : 1; dx <= rx; dx++) {
        const d = dy * width + dx;
        if (!valid[p + d] || !valid[p - d]) continue;
        const a = i + 2 * d,
          b = i - 2 * d;
        if (
          Math.max(
            Math.abs(uv[a] - uv[i]),
            Math.abs(uv[b] - uv[i]),
            Math.abs(uv[a + 1] - uv[i + 1]),
            Math.abs(uv[b + 1] - uv[i + 1]),
          ) >= limit
        )
          continue;
        u += uv[a] + uv[b];
        v += uv[a + 1] + uv[b + 1];
        n += 2;
      }
    refined[i] = u / n;
    refined[i + 1] = v / n;
  }
  return refined;
}

// Fit local diffuse and shadow levels underneath switchable markings. Only
// painted neighbors of similar brightness contribute, never the background.
function fitUnderlay(target: Uint8Array, raw: Uint8Array, stamps: Uint8Array, valid: Uint8Array, width: number) {
  for (let p = 0; p < valid.length; p++) {
    if (!valid[p] || stamps[p * 7] < 2) continue;
    for (let i = p * 3; i < p * 3 + 3; i++) {
      let n = 0,
        sum = 0;
      for (let row = -1; row <= 1; row++)
        for (let col = -1; col <= 1; col++) {
          const d = row * width + col;
          if (d === 0 || !valid[p + d] || Math.abs(raw[i + 3 * d] - raw[i]) >= 20) continue;
          sum += raw[i + 3 * d];
          n++;
        }
      if (n >= 2) target[i] = Math.round(sum / n);
    }
  }
}

async function handle(task: { type: string; [key: string]: unknown }): Promise<TaskResult> {
  switch (task.type) {
    case "model": {
      model = await loadModel(task.captures as string, task.directory as string);
      context = buildContext(model);
      lighting = null;
      chunks.clear();
      outlines.clear();
      return { result: { shellCount: context.shell.length / 3 } };
    }
    case "measure": {
      const ctx = context!;
      const name = task.name as string;
      registerTrim(name, task.white as SharedArrayBuffer, task.unpainted as SharedArrayBuffer);
      const measured: MeasuredView = await measureView(ctx, name);
      return {
        result: measured,
        transfer: buffers_of(
          measured.painted.uv,
          measured.painted.facing,
          measured.painted.weight,
          measured.painted.light,
          measured.sums.indices,
          measured.sums.values,
          measured.shadow.basis,
          measured.shadow.ratio,
        ),
      };
    }
    case "addPainted": {
      const chunkId = task.chunkId as number;
      let chunk = chunks.get(chunkId);
      if (!chunk) {
        chunk = { ring: task.ring as string, views: new Map() };
        chunks.set(chunkId, chunk);
      }
      const view: PaintedView = {
        ring: task.ring as string,
        uv: task.uv as Float32Array,
        facing: task.facing as Float32Array,
        weight: task.weight as Float32Array,
        light: task.light as Float32Array,
      };
      chunk.views.set(task.viewIndex as number, view);
      return { result: null };
    }
    case "sumSheet": {
      const chunk = chunks.get(task.chunkId as number)!;
      const views = [...chunk.views.entries()].sort((a, b) => a[0] - b[0]).map(([, view]) => view);
      const total = sumSheetChunk(views, task.lightMaps as Record<string, Float32Array> | null, task.ring as string);
      return { result: total, transfer: [total.buffer as Transferable] };
    }
    case "sumLightMap": {
      const chunk = chunks.get(task.chunkId as number)!;
      const views = [...chunk.views.entries()].sort((a, b) => a[0] - b[0]).map(([, view]) => view);
      const total = sumLightMapChunk(views, task.sheet as Float32Array, task.ring as string);
      return { result: total, transfer: [total.buffer as Transferable] };
    }
    case "shellColor": {
      const color = buildShellColor(context!, task.sums as Float32Array);
      return { result: color, transfer: [color.buffer as Transferable] };
    }
    case "wheel": {
      const trim = task.trim as {
        camera: Camera;
        white: SharedArrayBuffer;
        unpainted: SharedArrayBuffer;
      }[];
      const views = trim.map(({ camera, white, unpainted }) => ({
        camera,
        image: new Float32Array(white),
        unpainted: new Uint8Array(unpainted),
      }));
      const wheel: WheelData = findWheel(
        views,
        task.info as ModelInfo,
        task.shellVertices as Float64Array,
        task.index as number,
      );
      return {
        result: wheel,
        transfer: [wheel.profile.buffer as Transferable, wheel.texture.buffer as Transferable],
      };
    }
    case "fitShadow": {
      const weights = fitShadow(task.basis as Float32Array, task.ratio as Float32Array, task.rows as number);
      return { result: weights, transfer: [weights.buffer as Transferable] };
    }
    case "clearTrim": {
      clearTrim();
      return { result: null };
    }
    case "lighting": {
      lighting = task.state as LightingState;
      return { result: null };
    }
    case "draw": {
      const name = task.name as string;
      const captures = task.captures as string;
      const golden = task.goldenDir as string;
      const modelDir = task.modelDir as string;
      const pictures = await loadPaints(captures, name);
      const decoded = decodeUv(pictures);
      const width = decoded.width;
      const height = decoded.height;
      const smoothed = smoothUv(decoded.uv, decoded.valid, width, height);
      const valid = decoded.valid;
      const stamps = task.stamps ? await Bun.file(`${golden}/${name}.stamps`).bytes() : undefined;
      const uv = stamps ? refineUnderlay(smoothed, valid, width, height, stamps) : smoothed;
      let white: Uint8Array;
      let black: Uint8Array;
      if (task.screenshots) {
        white = pictures.get("white")!.data;
        black = pictures.get("black")!.data;
      } else {
        await importOutline(modelDir, name);
        const drawn = drawView(context!, lighting!, name, uv, valid);
        white = drawn.white;
        black = drawn.black;
        if (stamps) {
          fitUnderlay(black, pictures.get("black")!.data, stamps, valid, width);
          fitUnderlay(white, pictures.get("white")!.data, stamps, valid, width);
        }
      }
      let top = -1;
      let bottom = -1;
      let left = width;
      let right = -1;
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          if (!valid[row + x]) continue;
          if (top < 0) top = y;
          bottom = y + 1;
          if (x < left) left = x;
          if (x + 1 > right) right = x + 1;
        }
      }
      const cropWidth = right - left;
      const cropHeight = bottom - top;
      const quantized = new Uint16Array(cropWidth * cropHeight * 2);
      for (let y = 0; y < cropHeight; y++) {
        for (let x = 0; x < cropWidth; x++) {
          const from = (top + y) * width + left + x;
          const to = (y * cropWidth + x) * 2;
          if (!valid[from]) {
            quantized[to] = NO_PAINT;
            quantized[to + 1] = NO_PAINT;
            continue;
          }
          quantized[to] = Math.trunc(Math.min(Math.max(uv[from * 2]! * UV_STEPS, 0), UV_STEPS - 1));
          quantized[to + 1] = Math.trunc(Math.min(Math.max(uv[from * 2 + 1]! * UV_STEPS, 0), UV_STEPS - 1));
        }
      }
      await writeTyped(`${golden}/${name}.uv`, quantized);
      await Bun.write(
        `${golden}/${name}.json`,
        `{"x": ${left}, "y": ${top}, "width": ${cropWidth}, "height": ${cropHeight}}`,
      );
      await saveWebp({ width, height, data: white }, `${golden}/${name}.white.webp`);
      const cropped = new Uint8Array(cropWidth * cropHeight * 3);
      for (let y = 0; y < cropHeight; y++) {
        const from = ((top + y) * width + left) * 3;
        cropped.set(black.subarray(from, from + cropWidth * 3), y * cropWidth * 3);
      }
      await saveWebp({ width: cropWidth, height: cropHeight, data: cropped }, `${golden}/${name}.black.webp`);
      const outlinePath = `${modelDir}/outline_${name}.png`;
      const outline = outlines.get(outlinePath) ?? (await loadOutline(outlinePath));
      outlines.set(outlinePath, outline);
      const eroded = erode(outline, { width, height }, 3);
      await saveMaskPng(eroded, width, height, `${golden}/${name}.outline.png`);
      return { result: null };
    }
    default:
      throw new Error(`unknown bake task ${task.type}`);
  }
}

async function importOutline(modelDir: string, name: string): Promise<void> {
  const path = `${modelDir}/outline_${name}.png`;
  if (outlines.has(path)) {
    model?.outlines.set(name, outlines.get(path)!);
    return;
  }
  const outline = await loadOutline(path);
  outlines.set(path, outline);
  if (model) model.outlines.set(name, outline);
}

const port = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};
let chain = Promise.resolve();
port.onmessage = (event: MessageEvent) => {
  const task = event.data as { type: string; id: number };
  chain = chain.then(async () => {
    try {
      const { result, transfer } = await handle(task);
      port.postMessage({ id: task.id, result }, transfer);
    } catch (error) {
      port.postMessage({
        id: task.id,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      });
    }
  });
};
